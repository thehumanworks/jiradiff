// Flow: how long cards stay in each board column, and what is usual for that column.
// Pure: built on the full changelog (statusSteps), with no I/O. Window comparison, slow cards,
// forecasts and the stalled message all build on these stays and baselines. A card is judged by
// its total time in a column over all its visits, against the totals of cards done in the history.

import { formatElapsed } from "./time.ts";
import { statusSteps } from "./timeinstatus.ts";
import type { BoardColumn, IssueRecord, Scope, StatusCategory, StatusInfo } from "./types.ts";

const DAY_MS = 86_400_000;
/** Default history length for a baseline: 12 weeks. */
export const HISTORY_MS = 84 * DAY_MS;
/** A column needs this many done cards in its baseline before a card in it is judged slow or fast. */
export const MIN_CARDS = 10;
/** A card is never slow in a column with less than this total time there (4 hours): columns that automation passes through. */
export const MIN_SLOW_SECONDS = 4 * 3600;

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

/**
 * One card's time in one column, over all its visits (see `columnTimes`). Cards are judged by
 * this total, so a card that bounces between columns does not restart its clock on each visit.
 */
export interface ColumnTime {
  column: string;
  /** Whole seconds in the column, summed over the visits whose times are known. */
  seconds: number;
  /** Visits to the column that the stays show, including any whose time a gap hides. */
  visits: number;
  /** As far as the stays show, every visit's time is known, so `seconds` is the whole time. */
  complete: boolean;
  /** The card is in the column at `until`. */
  open: boolean;
  /** When the current (or the last) visit began. */
  enteredAt: number;
  /** When the last visit ended; null while open. */
  leftAt: number | null;
  /** The last visit ended with a move forward, so the time is final unless the card comes back. */
  final: boolean;
}

/** The spread of cards' total times in one column. Percentiles use linear interpolation (see `percentile`). */
export interface ColumnStats {
  column: string;
  /** Cards counted: one sample per done card that visited the column. */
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

/**
 * One card in one column, for the look-alike forecast. The clock starts when the card first
 * entered the column and stops at the first done status after that, or at `until` when there is
 * none: then `toDoneSeconds` is null and `openSeconds` is the time observed so far.
 */
export interface ToDone {
  /** Whole seconds in the column (over all visits) from the first entry until that stop. */
  staySeconds: number;
  /** Whole seconds from the first entry to the first done after it; null when not done by `until`. */
  toDoneSeconds: number | null;
  /** Only when not done: whole seconds from the first entry to `until`. */
  openSeconds?: number;
}

/** What is usual in a scope's in-progress columns, from the cards done in a history. */
export interface Baseline {
  scopeId: string;
  since: number;
  until: number;
  /** Issues of the scope that were read. */
  issues: number;
  /** The history read stopped at its cap, so older cards are missing. */
  truncated: boolean;
  /** The done cards a column needs before cards in it are judged. */
  minCards: number;
  /** In-progress columns with at least one sample, in board order. */
  columns: ColumnStats[];
  /** Per in-progress column, one entry per card: done in the history, or not done by `until`. */
  toDone: Map<string, ToDone[]>;
}

export type VerdictKind = "slow" | "fast" | "usual" | "unknown";

export interface Verdict {
  kind: VerdictKind;
  /** The card's time in the column as a multiple of the column's median, or null when the median is 0. */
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

/**
 * A card's time per column, from its stays (as staysFor gives them, oldest first), in the order
 * of first visit. `final` says the card's last visit ended with a move forward into the next
 * stay; a move back, or a move to a status on no column, leaves the time open to more visits.
 */
export function columnTimes(stays: Stay[]): ColumnTime[] {
  const byColumn = new Map<string, ColumnTime & { known: number }>();
  stays.forEach((s, i) => {
    const t = byColumn.get(s.column) ?? {
      column: s.column,
      seconds: 0,
      visits: 0,
      complete: true,
      open: false,
      enteredAt: s.enteredAt,
      leftAt: null,
      final: false,
      known: 0,
    };
    const next = stays[i + 1];
    t.seconds += s.seconds;
    t.known++;
    t.visits = Math.max(t.visits, s.visit);
    t.open = s.leftAt === null;
    t.enteredAt = s.enteredAt;
    t.leftAt = s.leftAt;
    t.final = s.leftAt !== null && next !== undefined && next.enteredAt === s.leftAt && !next.backTo;
    byColumn.set(s.column, t);
  });
  return [...byColumn.values()].map(({ known, ...t }) => ({ ...t, complete: known === t.visits }));
}

export interface BaselineOptions {
  /** Status categories, to tell in-progress columns and done statuses. */
  statuses: Map<string, StatusInfo>;
  /** Start of the history: cards done after it count. Default: `until` minus 12 weeks. */
  since?: number;
  /** Done cards a column needs before cards in it are judged. Default 10. */
  minCards?: number;
  /** The history read stopped at its cap. */
  truncated?: boolean;
}

/**
 * What is usual in each in-progress column of a scope, over the issues of the scope (by
 * `inScopeIds`). A column without a board is a status.
 *
 * Samples: one per card and column, the card's total time in the column over all its visits, for
 * cards that reached a done status in (since, until]. Their totals are final. A card that was
 * reopened counts with its totals up to its first done in (since, until]. Nothing is guessed:
 * after a gap in the changelog a card gives no totals, and a column whose first visit has an
 * unknown start (an unusable creation time) gets no sample from it. Cards not done by `until` are
 * no samples: their times are still growing.
 *
 * `toDone`: per column, one entry per card that visited it (with every visit's time known), from
 * its first entry to the first done after it. Cards done by `since` are left out; cards not done
 * by `until` are kept, with a null `toDoneSeconds`, so a forecast can count them.
 */
export function baseline(issues: IssueRecord[], scope: Scope, until: number, o: BaselineOptions): Baseline {
  const since = o.since ?? until - HISTORY_MS;
  const isDone = (id: string | null): boolean => !!id && o.statuses.get(id)?.category === "done";
  const samples = new Map<string, number[]>();
  const toDone = new Map<string, ToDone[]>();
  const add = <T>(m: Map<string, T[]>, key: string, value: T): void => {
    const list = m.get(key);
    if (list) list.push(value);
    else m.set(key, [value]);
  };
  const order: string[] = scope.columns?.map((c) => c.name) ?? [];
  let count = 0;
  for (const issue of issues) {
    if (!issue.inScopeIds.includes(scope.id)) continue;
    count++;
    const cols = flowColumns(issue, scope.columns, o.statuses);
    const progress = inProgressColumns(cols, o.statuses);
    for (const c of cols) if (progress.has(c.name) && !order.includes(c.name)) order.push(c.name);
    const steps = statusSteps(issue.histories, issue.created).filter((s) => s.at <= until);
    const doneAts = steps.filter((s) => isDone(s.toId) && !isDone(s.fromId)).map((s) => s.at);
    // A gap in the changelog can hide whole visits: no totals from then on.
    const gapAt = steps.find((s, i) => i > 0 && s.seconds === null)?.at ?? Number.POSITIVE_INFINITY;
    const timesAt = new Map<number, ColumnTime[]>();
    const timesUntil = (t: number): ColumnTime[] => {
      if (t >= gapAt) return [];
      const cached = timesAt.get(t);
      if (cached) return cached;
      const times = columnTimes(staysFor(issue, scope.columns, t, o.statuses));
      timesAt.set(t, times);
      return times;
    };

    const doneInWindow = doneAts.find((t) => t > since);
    if (doneInWindow !== undefined) {
      for (const t of timesUntil(doneInWindow)) {
        if (progress.has(t.column) && t.complete) add(samples, t.column, t.seconds);
      }
    }

    const stays = staysFor(issue, scope.columns, until, o.statuses);
    for (const column of progress) {
      const first = stays.find((s) => s.column === column);
      if (!first) continue;
      const done = doneAts.find((t) => t >= first.enteredAt);
      if (done !== undefined && done <= since) continue;
      const time = timesUntil(done ?? until).find((t) => t.column === column);
      if (!time?.complete) continue;
      add(
        toDone,
        column,
        done === undefined
          ? {
              staySeconds: time.seconds,
              toDoneSeconds: null,
              openSeconds: Math.floor((until - first.enteredAt) / 1000),
            }
          : { staySeconds: time.seconds, toDoneSeconds: Math.floor((done - first.enteredAt) / 1000) },
      );
    }
  }
  const columns = order.flatMap((name) => columnStats(name, samples.get(name) ?? []) ?? []);
  return {
    scopeId: scope.id,
    since,
    until,
    issues: count,
    truncated: o.truncated ?? false,
    minCards: o.minCards ?? MIN_CARDS,
    columns,
    toDone,
  };
}

/**
 * Is a card's time in a column slow, fast or usual, against the column's done cards? Callers
 * choose which cards to judge: slow is meant for a card in the column now (`open`), or one that
 * left it in the caller's window (`leftAt`); see `judgedInWindow`.
 * - unknown: the column is not in progress, or has fewer than `minCards` samples;
 * - slow: above the 85th percentile, at least twice the median, and at least MIN_SLOW_SECONDS;
 * - fast: a final time below the 15th percentile ("passed quickly");
 * - usual: otherwise.
 */
export function judgeColumnTime(time: ColumnTime, b: Baseline): Verdict {
  const stats = b.columns.find((c) => c.column === time.column) ?? null;
  if (!stats) return { kind: "unknown", ratio: null, stats: null };
  const ratio = stats.medianSeconds > 0 ? time.seconds / stats.medianSeconds : null;
  if (stats.n < b.minCards) return { kind: "unknown", ratio, stats };
  if (time.seconds > stats.p85Seconds && time.seconds >= 2 * stats.medianSeconds && time.seconds >= MIN_SLOW_SECONDS) {
    return { kind: "slow", ratio, stats };
  }
  if (time.final && time.seconds < stats.p15Seconds) return { kind: "fast", ratio, stats };
  return { kind: "usual", ratio, stats };
}

/** The cards whose time in a column a window judges: in the column now, or left it after `since`. */
export function judgedInWindow(time: ColumnTime, since: number): boolean {
  return time.open || (time.leftAt !== null && time.leftAt > since);
}

/** The middle half of a column's times, e.g. "usual 1d 2h to 2d 4h". */
export function usualPhrase(s: ColumnStats): string {
  const [lo, hi] = [formatElapsed(s.p25Seconds), formatElapsed(s.p75Seconds)];
  return lo === hi ? `usual ${lo}` : `usual ${lo} to ${hi}`;
}
