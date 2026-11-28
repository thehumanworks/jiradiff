// Flow: how long cards stay in each board column, and what is usual for that column.
// Pure: built on the full changelog (statusSteps), with no I/O. Window comparison, slow cards,
// forecasts and the stalled message all build on these stays and baselines.

import { formatElapsed } from "./time.ts";
import { statusSteps } from "./timeinstatus.ts";
import type { BoardColumn, IssueRecord, Scope, StatusCategory, StatusInfo } from "./types.ts";

const DAY_MS = 86_400_000;
/** Default history length for a baseline: 12 weeks. */
export const HISTORY_MS = 84 * DAY_MS;
/** A column needs this many completed stays before a stay in it is judged slow or fast. */
export const MIN_STAYS = 10;

/** One unbroken stay of a card in one column. */
export interface Stay {
  issueId: string;
  key: string;
  /** The issue type now. */
  type: string | null;
  column: string;
  /** When the card entered the column (epoch ms). */
  enteredAt: number;
  /** When it left, or null while it is still there at `until`. */
  leftAt: number | null;
  /** Whole seconds in the column, rounded down: to `leftAt`, or to `until` for an open stay. */
  seconds: number;
  /** 1 for the card's first stay in this column, 2 for the next, and so on. */
  visit: number;
  /** The card came here by a move back: to an earlier board column (or, without a board, an earlier status category). */
  backTo?: boolean;
}

/** The spread of completed stays in one column. Percentiles use linear interpolation (see `percentile`). */
export interface ColumnStats {
  column: string;
  /** Completed stays counted. */
  n: number;
  medianSeconds: number;
  p15Seconds: number;
  p25Seconds: number;
  p75Seconds: number;
  p85Seconds: number;
  meanSeconds: number;
  minSeconds: number;
  maxSeconds: number;
}

/** One stay in a column of a card that later reached done: for the look-alike forecast. */
export interface ToDone {
  /** Whole seconds the stay lasted (to leaving the column, or to done when done came first). */
  staySeconds: number;
  /** Whole seconds from entering the column to the first done status after it. */
  toDoneSeconds: number;
}

/** What is usual in a scope's in-progress columns, from the completed stays of a history. */
export interface Baseline {
  scopeId: string;
  since: number;
  until: number;
  /** Issues of the scope that were read. */
  issues: number;
  /** The history read stopped at its cap, so older cards are missing. */
  truncated: boolean;
  /** The completed stays a column needs before its stays are judged. */
  minStays: number;
  /** In-progress columns with at least one completed stay, in board order. */
  columns: ColumnStats[];
  /** Per in-progress column: each stay of a card that reached done in the history, with the time from entering to done. */
  toDone: Map<string, ToDone[]>;
}

export type VerdictKind = "slow" | "fast" | "usual" | "unknown";

export interface Verdict {
  kind: VerdictKind;
  /** The stay's time as a multiple of the column's median, or null when there is no median above zero. */
  ratio: number | null;
  stats: ColumnStats | null;
}

const CATEGORY_RANK: Record<StatusCategory, number> = { new: 0, indeterminate: 1, done: 2, unknown: -1 };

/**
 * The columns stays are counted in. A board's own columns; without one, one column per status,
 * named after the status (statuses of the same name share a column).
 */
export function flowColumns(
  issue: IssueRecord,
  columns: BoardColumn[] | undefined,
  statuses?: Map<string, StatusInfo>,
): BoardColumn[] {
  if (columns) return columns;
  const names = new Map<string, string>(); // status id -> name
  const note = (id: string | null, text: string | null): void => {
    if (id && !names.has(id)) names.set(id, statuses?.get(id)?.name ?? text ?? id);
  };
  if (issue.status) note(issue.status.id, issue.status.name);
  for (const h of issue.histories) {
    for (const it of h.items) {
      if (it.fieldId !== "status") continue;
      note(it.from, it.fromText);
      note(it.to, it.toText);
    }
  }
  const byName = new Map<string, string[]>();
  for (const [id, name] of names) byName.set(name, [...(byName.get(name) ?? []), id]);
  return [...byName].map(([name, statusIds]) => ({ name, statusIds }));
}

/**
 * A card's stays in columns up to `until`, oldest first: each visit separately, plus the open
 * stay in the column it is in at `until`. Built on statusSteps, so an ended stay has exactly the
 * column time statusSteps gives the step that leaves the column.
 *
 * Nothing is guessed: a stay whose start is unknown (a gap in the changelog, or an unusable
 * creation time) is left out, though it still counts as a visit. Time in a status that is on no
 * board column is no stay. Without board columns (`columns` undefined), each status is a column.
 */
export function staysFor(
  issue: IssueRecord,
  columns: BoardColumn[] | undefined,
  until: number,
  statuses?: Map<string, StatusInfo>,
): Stay[] {
  const known = (t: number | null | undefined): t is number => typeof t === "number" && Number.isFinite(t) && t > 0;
  const cols = flowColumns(issue, columns, statuses);
  const index = (id: string | null): number => (id ? cols.findIndex((c) => c.statusIds.includes(id)) : -1);
  const rank = (id: string | null): number => (id ? CATEGORY_RANK[statuses?.get(id)?.category ?? "unknown"] : -1);
  const backward = (fromId: string | null, toId: string | null): boolean => {
    if (columns) {
      const [f, t] = [index(fromId), index(toId)];
      return f >= 0 && t >= 0 && t < f;
    }
    const [f, t] = [rank(fromId), rank(toId)];
    return f >= 0 && t >= 0 && t < f;
  };

  const all = statusSteps(issue.histories, issue.created, cols);
  const steps = all.filter((s) => s.at <= until);
  const visits = new Map<string, number>();
  const visit = (column: string): number => {
    const v = (visits.get(column) ?? 0) + 1;
    visits.set(column, v);
    return v;
  };
  const base = { issueId: issue.id, key: issue.key, type: issue.issueType };
  const out: Stay[] = [];

  // The column the card was in at its first change, or now when it never changed status.
  let curColumn = cols[index(all[0]?.fromId ?? issue.status?.id ?? null)]?.name ?? null;
  let curVisit = curColumn === null ? 0 : visit(curColumn);
  let curBack = false;
  // When the card entered its current column, mirroring statusSteps: null once a gap makes it unknown.
  let enteredAt: number | null = known(issue.created) ? issue.created : null;
  for (const s of steps) {
    if (s.seconds === null) enteredAt = null;
    const fromColumn = s.column ?? null;
    if (fromColumn !== curColumn) {
      // A gap in the changelog hid a move into this column: a visit, of unknown start.
      curColumn = fromColumn;
      curVisit = fromColumn === null ? 0 : visit(fromColumn);
      curBack = false;
    }
    const toColumn = cols[index(s.toId)]?.name ?? null;
    if (fromColumn === toColumn) continue;
    if (fromColumn !== null && typeof s.columnSeconds === "number") {
      out.push({
        ...base,
        column: fromColumn,
        enteredAt: s.columnEnteredAt!,
        leftAt: s.at,
        seconds: s.columnSeconds,
        visit: curVisit,
        ...(curBack ? { backTo: true } : {}),
      });
    }
    curColumn = toColumn;
    curVisit = toColumn === null ? 0 : visit(toColumn);
    curBack = backward(s.fromId, s.toId);
    enteredAt = s.at;
  }
  if (curColumn !== null && enteredAt !== null && enteredAt <= until) {
    out.push({
      ...base,
      column: curColumn,
      enteredAt,
      leftAt: null,
      seconds: Math.floor((until - enteredAt) / 1000),
      visit: curVisit,
      ...(curBack ? { backTo: true } : {}),
    });
  }
  return out;
}

/**
 * The p-th percentile (0 to 100) of ascending `sorted`, by linear interpolation between the
 * closest ranks: rank h = (n - 1) * p / 100, value = x[floor h] + (h - floor h) * (x[ceil h] - x[floor h]).
 * This is Hyndman and Fan's type 7, the default of Excel's PERCENTILE.INC, NumPy and R, so the
 * 50th is the ordinary median (the mean of the two middle values for an even count).
 * Rounded to whole seconds. Rounding keeps the order of percentiles, and every result lies within
 * the smallest and largest value.
 */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) throw new RangeError("percentile of no values");
  const h = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  return Math.round(sorted[lo]! + (h - lo) * (sorted[hi]! - sorted[lo]!));
}

/** Count, median, percentiles and mean of whole-second durations; null for none. */
export function columnStats(column: string, seconds: number[]): ColumnStats | null {
  if (!seconds.length) return null;
  const sorted = [...seconds].sort((a, b) => a - b);
  return {
    column,
    n: sorted.length,
    medianSeconds: percentile(sorted, 50),
    p15Seconds: percentile(sorted, 15),
    p25Seconds: percentile(sorted, 25),
    p75Seconds: percentile(sorted, 75),
    p85Seconds: percentile(sorted, 85),
    meanSeconds: Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    minSeconds: sorted[0]!,
    maxSeconds: sorted[sorted.length - 1]!,
  };
}

/** Columns that hold at least one in-progress status (category "indeterminate"). */
export function inProgressColumns(columns: BoardColumn[], statuses: Map<string, StatusInfo>): Set<string> {
  return new Set(
    columns.filter((c) => c.statusIds.some((id) => statuses.get(id)?.category === "indeterminate")).map((c) => c.name),
  );
}

export interface BaselineOptions {
  /** Status categories, to tell in-progress columns and done statuses. */
  statuses: Map<string, StatusInfo>;
  /** Start of the history: stays that ended after it count. Default: `until` minus 12 weeks. */
  since?: number;
  /** Completed stays a column needs before its stays are judged. Default 10. */
  minStays?: number;
  /** The history read stopped at its cap. */
  truncated?: boolean;
}

/**
 * What is usual in each in-progress column of a scope: the spread of stays that ended in
 * (since, until], over the issues of the scope (by `inScopeIds`). Each visit is a stay of its
 * own. A column without a board is a status. Also, per column, the time from entering it to the
 * first done status after, for stays of cards that reached done in the history.
 */
export function baseline(issues: IssueRecord[], scope: Scope, until: number, o: BaselineOptions): Baseline {
  const since = o.since ?? until - HISTORY_MS;
  const isDone = (id: string | null): boolean => !!id && o.statuses.get(id)?.category === "done";
  const ended = new Map<string, number[]>();
  const toDone = new Map<string, ToDone[]>();
  const order: string[] = scope.columns?.map((c) => c.name) ?? [];
  let count = 0;
  for (const issue of issues) {
    if (!issue.inScopeIds.includes(scope.id)) continue;
    count++;
    const cols = flowColumns(issue, scope.columns, o.statuses);
    const progress = inProgressColumns(cols, o.statuses);
    for (const c of cols) if (progress.has(c.name) && !order.includes(c.name)) order.push(c.name);
    const doneAts = statusSteps(issue.histories, issue.created)
      .filter((s) => s.at <= until && isDone(s.toId) && !isDone(s.fromId))
      .map((s) => s.at);
    for (const stay of staysFor(issue, scope.columns, until, o.statuses)) {
      if (!progress.has(stay.column)) continue;
      if (stay.leftAt !== null && stay.leftAt > since) {
        ended.set(stay.column, [...(ended.get(stay.column) ?? []), stay.seconds]);
      }
      const done = doneAts.find((t) => t >= stay.enteredAt);
      if (done !== undefined && done > since) {
        const end = stay.leftAt === null ? done : Math.min(stay.leftAt, done);
        const list = toDone.get(stay.column) ?? [];
        list.push({
          staySeconds: Math.floor((end - stay.enteredAt) / 1000),
          toDoneSeconds: Math.floor((done - stay.enteredAt) / 1000),
        });
        toDone.set(stay.column, list);
      }
    }
  }
  const columns = order.flatMap((name) => columnStats(name, ended.get(name) ?? []) ?? []);
  return {
    scopeId: scope.id,
    since,
    until,
    issues: count,
    truncated: o.truncated ?? false,
    minStays: o.minStays ?? MIN_STAYS,
    columns,
    toDone,
  };
}

/**
 * Is a stay slow, fast or usual for its column? Callers choose which stays to judge: open ones,
 * or ones that ended in the window.
 * - slow: above the column's 85th percentile and at least twice its median;
 * - fast: an ended stay below the 15th percentile ("passed quickly");
 * - unknown: the column is not in progress, or has fewer completed stays than `minStays`.
 */
export function judgeStay(stay: Stay, b: Baseline): Verdict {
  const stats = b.columns.find((c) => c.column === stay.column) ?? null;
  if (!stats) return { kind: "unknown", ratio: null, stats: null };
  const ratio = stats.medianSeconds > 0 ? stay.seconds / stats.medianSeconds : null;
  if (stats.n < b.minStays) return { kind: "unknown", ratio, stats };
  if (stay.seconds > stats.p85Seconds && stay.seconds >= 2 * stats.medianSeconds) return { kind: "slow", ratio, stats };
  if (stay.leftAt !== null && stay.seconds < stats.p15Seconds) return { kind: "fast", ratio, stats };
  return { kind: "usual", ratio, stats };
}

/** The middle half of a column's stays, e.g. "usual 1d 2h to 2d 4h". */
export function usualPhrase(s: ColumnStats): string {
  const [lo, hi] = [formatElapsed(s.p25Seconds), formatElapsed(s.p75Seconds)];
  return lo === hi ? `usual ${lo}` : `usual ${lo} to ${hi}`;
}
