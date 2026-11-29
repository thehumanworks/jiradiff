// Flow: how long cards stay in each board column, and what is usual for that column.
// Pure: built on the full changelog (statusSteps), with no I/O. Window comparison, slow cards,
// forecasts and the stalled message all build on these stays and baselines. A card is judged by
// its total time in a column over all its visits in its current cycle (since it was last reopened),
// against the totals of cards done in the history.

import { formatElapsed } from "./time.ts";
import { statusSteps } from "./timeinstatus.ts";
import type { BoardColumn, IssueRecord, Scope, StatusCategory, StatusInfo } from "./types.ts";
import { CALENDAR, type Clock } from "./workingtime.ts";

/** A column needs this many done cards in its baseline before a card in it is judged slow or fast. */
export const MIN_CARDS = 10;
/**
 * A card is never slow in a column with less than this total time there (4 hours): columns that
 * automation passes through. Measured with the report's clock, so under working time it is 4
 * working hours: a card that automation leaves in a column over a weekend is not slow.
 */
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
  /**
   * Ended stays only: the card left by a move forward. On a board, to a later column; without a
   * board, to a done status (a move between statuses of one category may be a move back to rework).
   */
  leftForward?: boolean;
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
  /** When the first visit (of the cycle) began. */
  firstEnteredAt: number;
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
 * One card in one column and one cycle, for the look-alike forecast (see `lookAlikes`). The
 * forecast conditions on the time elapsed since the card first entered the column in its current
 * cycle: "of the cards still not done E after entering Review, when were they done?". The clock
 * starts at that first entry, and stops at the done that ends the cycle, or at `until` for a card
 * not done then.
 */
export interface ToDone {
  /** The card, so a forecast can leave out the card it is about. */
  issueId: string;
  /** Informational: whole seconds in the column, over the cycle's visits, until the clock stops. */
  staySeconds: number;
  /** Whole seconds from the first entry to the done that ends the cycle; null when not done by `until`. */
  toDoneSeconds: number | null;
  /** Only when not done: whole seconds from the first entry to `until`, the time observed so far. */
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
  /** Per in-progress column, one entry per card and cycle: done in the history, or not done by `until`. */
  toDone: Map<string, ToDone[]>;
  /**
   * The same per card and cycle from the start of work: the clock starts at the cycle's first
   * entry into an in-progress column, and `staySeconds` is the time in in-progress columns. Only
   * cards that started, from cycles without a gap. For the forecast of a card not started yet.
   */
  startToDone: ToDone[];
  /**
   * The clock every duration here was measured with, when it is not calendar time. Whoever
   * judges or forecasts a card against this baseline measures the card with the same clock.
   */
  clock?: Clock;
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
  clock: Clock = CALENDAR,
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
  const forward = (fromId: string | null, toId: string | null): boolean => {
    if (columns) {
      const [f, t] = [index(fromId), index(toId)];
      return f >= 0 && t > f;
    }
    return !!toId && statuses?.get(toId)?.category === "done";
  };

  const all = statusSteps(issue.histories, issue.created, cols, clock);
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
        leftForward: forward(s.fromId, s.toId),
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
      seconds: Math.floor(clock.between(enteredAt, until) / 1000),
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
 * Per column, a card's time from its stays (as staysFor gives them, oldest first), in the order of
 * first visit. With `fromMs`, only the stays entered at or after it count: one cycle of the card
 * (see `cardColumnTimes`, which callers should use). `final`: the last visit ended with a move
 * forward (`leftForward`).
 */
export function columnTimes(stays: Stay[], fromMs?: number): ColumnTime[] {
  const byColumn = new Map<string, ColumnTime & { known: number; firstVisit: number }>();
  for (const s of stays) {
    if (fromMs !== undefined && s.enteredAt < fromMs) continue;
    const t = byColumn.get(s.column) ?? {
      column: s.column,
      seconds: 0,
      visits: 0,
      complete: true,
      open: false,
      firstEnteredAt: s.enteredAt,
      enteredAt: s.enteredAt,
      leftAt: null,
      final: false,
      known: 0,
      firstVisit: s.visit,
    };
    t.seconds += s.seconds;
    t.known++;
    t.visits = Math.max(t.visits, s.visit);
    t.open = s.leftAt === null;
    t.enteredAt = s.enteredAt;
    t.leftAt = s.leftAt;
    t.final = s.leftAt !== null && s.leftForward === true;
    byColumn.set(s.column, t);
  }
  // Over the card's whole life, visits count from 1, so a first visit of unknown start shows as
  // missing. Within a later cycle, from the cycle's first visit (gaps there are cardColumnTimes' job).
  return [...byColumn.values()].map(({ known, firstVisit, ...t }) => {
    const visits = fromMs === undefined ? t.visits : t.visits - firstVisit + 1;
    return { ...t, visits, complete: known === visits };
  });
}

/**
 * A done counts (as a cycle boundary, and as a completion for samples and toDone) only when the
 * card stayed done at least this long, or is still done at `until`: a card dragged to Done for a
 * minute and back never left its flow. Always calendar time, also under --working-days: it
 * decides which moves count, not how long anything took, so the option changes durations only,
 * never which cards are done, reopened or in a cycle.
 */
export const MIN_DONE_MS = 24 * 3_600_000;

/**
 * The moves into a done status (from one that is not) that count, oldest first, each with the
 * reopening (the next move out of done) that followed it by `until`, if any; see MIN_DONE_MS.
 */
export function doneMoves(issue: IssueRecord, until: number, statuses: Map<string, StatusInfo>) {
  const isDone = (id: string | null): boolean => !!id && statuses.get(id)?.category === "done";
  const all = statusSteps(issue.histories, issue.created);
  const steps = all.filter((s) => s.at <= until);
  const reopens = steps.filter((s) => isDone(s.fromId) && !isDone(s.toId)).map((s) => s.at);
  const done = steps
    .filter((s) => isDone(s.toId) && !isDone(s.fromId))
    .map((s) => ({ at: s.at, reopenedAt: reopens.find((r) => r >= s.at) }))
    .filter((d) => d.reopenedAt === undefined || d.reopenedAt - d.at >= MIN_DONE_MS);
  return {
    done,
    /** Done at `until`: after the last change by then, or before the first one (now, without changes). */
    doneAtEnd: isDone(steps.length ? steps[steps.length - 1]!.toId : (all[0]?.fromId ?? issue.status?.id ?? null)),
  };
}

/**
 * The start of a card's current cycle at `until`: its last move into done that a reopening
 * followed, or undefined for a card never reopened (its whole life is one cycle). Only a done that
 * lasted at least MIN_DONE_MS counts: after a shorter one the cycle goes on, and the minutes in
 * done are simply no column time. A card done at `until` is in the cycle that its last done
 * ended, so it is still judged on that work.
 */
export function cycleStart(issue: IssueRecord, until: number, statuses: Map<string, StatusInfo>): number | undefined {
  return doneMoves(issue, until, statuses)
    .done.filter((d) => d.reopenedAt !== undefined)
    .pop()?.at;
}

/**
 * A card's time per column in its current cycle at `until`: the work since it was last reopened,
 * so time spent before an earlier done never counts. The rule (see `cycleStart`): stays entered at
 * or after the card's last move into done that a reopening followed; a card never reopened counts
 * its whole life. When the cycle has a gap in the changelog, every time is `complete: false`,
 * since a gap can hide whole visits, and `judgeColumnTime` says unknown. Use this, not
 * columnTimes, to judge cards and to build samples.
 */
export function cardColumnTimes(
  issue: IssueRecord,
  columns: BoardColumn[] | undefined,
  until: number,
  statuses: Map<string, StatusInfo>,
  clock: Clock = CALENDAR,
): ColumnTime[] {
  const from = cycleStart(issue, until, statuses);
  const times = columnTimes(staysFor(issue, columns, until, statuses, clock), from);
  return hasGap(issue, until, from) ? times.map((t) => ({ ...t, complete: false })) : times;
}

/**
 * The changelog has a gap (a change leaves a status the previous change did not enter) after
 * `fromMs`, by `until`. The move into done at a cycle's start belongs to the cycle before.
 */
export function hasGap(issue: IssueRecord, until: number, fromMs = Number.NEGATIVE_INFINITY): boolean {
  return statusSteps(issue.histories, issue.created).some(
    (s, i) => i > 0 && s.seconds === null && s.at > fromMs && s.at <= until,
  );
}

export interface BaselineOptions {
  /** Status categories, to tell in-progress columns and done statuses. */
  statuses: Map<string, StatusInfo>;
  /** Start of the history: cards done after it count. The same as the history read's. */
  since: number;
  /** Done cards a column needs before cards in it are judged. Default 10. */
  minCards?: number;
  /** The history read stopped at its cap. */
  truncated?: boolean;
  /** The clock durations are measured with; calendar time by default. */
  clock?: Clock;
}

/**
 * What is usual in each in-progress column of a scope, over the issues of the scope (by
 * `inScopeIds`). A column without a board is a status. All times follow the cycle rule of
 * `cardColumnTimes`, and nothing is guessed: a column time that is not complete is left out.
 *
 * Samples: one per card and column, for cards with a move into done in (since, until] that lasted
 * (see MIN_DONE_MS): the card's total time in the column, over all visits, in the cycle that ends
 * at its first such done in (since, until] (from its previous done that a reopening followed, or its creation). Cards not
 * done by `until` are no samples: their times are still growing.
 *
 * `toDone`: one entry per card, column and cycle, for the cycle ending at that first done in the
 * window, and for the open cycle of a card not done at `until`. `startToDone`: the same cycles,
 * one entry per card, timed from the first entry into an in-progress column (cycles with a gap,
 * and cards that never started, give none).
 */
export function baseline(issues: IssueRecord[], scope: Scope, until: number, o: BaselineOptions): Baseline {
  const { since, statuses } = o;
  const clock = o.clock ?? CALENDAR;
  const samples = new Map<string, number[]>();
  const toDone = new Map<string, ToDone[]>();
  const startToDone: ToDone[] = [];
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
    const cols = flowColumns(issue, scope.columns, statuses);
    const progress = inProgressColumns(cols, statuses);
    for (const c of cols) if (progress.has(c.name) && !order.includes(c.name)) order.push(c.name);
    const { done, doneAtEnd } = doneMoves(issue, until, statuses);
    const seconds = (from: number, to: number): number => Math.floor(clock.between(from, to) / 1000);

    const id = issue.id;
    /** The cycle's start of work and its time in progress, when every column time is known. */
    const started = (times: ColumnTime[]): { at: number; seconds: number } | null => {
      const work = times.filter((t) => progress.has(t.column));
      if (!work.length || !times.every((t) => t.complete)) return null;
      return { at: Math.min(...work.map((t) => t.firstEnteredAt)), seconds: work.reduce((a, t) => a + t.seconds, 0) };
    };

    const doneInWindow = done.find((d) => d.at > since)?.at;
    if (doneInWindow !== undefined) {
      const times = cardColumnTimes(issue, scope.columns, doneInWindow, statuses, clock);
      for (const t of times) {
        if (!progress.has(t.column) || !t.complete) continue;
        add(samples, t.column, t.seconds);
        add(toDone, t.column, {
          issueId: id,
          staySeconds: t.seconds,
          toDoneSeconds: seconds(t.firstEnteredAt, doneInWindow),
        });
      }
      const s = started(times);
      if (s) startToDone.push({ issueId: id, staySeconds: s.seconds, toDoneSeconds: seconds(s.at, doneInWindow) });
    }
    if (!doneAtEnd) {
      const times = cardColumnTimes(issue, scope.columns, until, statuses, clock);
      for (const t of times) {
        if (!progress.has(t.column) || !t.complete) continue;
        add(toDone, t.column, {
          issueId: id,
          staySeconds: t.seconds,
          toDoneSeconds: null,
          openSeconds: seconds(t.firstEnteredAt, until),
        });
      }
      const s = started(times);
      if (s)
        startToDone.push({
          issueId: id,
          staySeconds: s.seconds,
          toDoneSeconds: null,
          openSeconds: seconds(s.at, until),
        });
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
    startToDone,
    ...(clock.working ? { clock } : {}),
  };
}

/**
 * The look-alikes for a forecast of a card that entered a column `elapsedSeconds` ago (first entry
 * in its current cycle) and is not done: of the cards that were still not done that long after
 * entering the column, when were they done?
 * - remaining: for done cards with toDoneSeconds >= elapsed, toDoneSeconds - elapsed, ascending;
 * - stillOpen: cards not done by `until` that are already past `elapsed` (openSeconds >= elapsed);
 *   they take longer than any time they have shown so far;
 * - censored: cards not done whose observed time is under `elapsed`: their outcome is unknown.
 */
export function lookAlikes(
  entries: ToDone[],
  elapsedSeconds: number,
): { remaining: number[]; stillOpen: number; censored: number } {
  const remaining: number[] = [];
  let stillOpen = 0;
  let censored = 0;
  for (const e of entries) {
    if (e.toDoneSeconds !== null) {
      if (e.toDoneSeconds >= elapsedSeconds) remaining.push(e.toDoneSeconds - elapsedSeconds);
    } else if ((e.openSeconds ?? 0) >= elapsedSeconds) stillOpen++;
    else censored++;
  }
  return { remaining: remaining.sort((a, b) => a - b), stillOpen, censored };
}

/**
 * Is a card's time in a column slow, fast or usual, against the column's done cards? Pass a time
 * from `cardColumnTimes`. Callers choose which cards to judge: slow is meant for a card in the
 * column now (`open`), or one that left it in the caller's window; see `judgedInWindow`.
 * - unknown: the column is not in progress, has fewer than `minCards` samples, or the card's time
 *   is not complete (a gap in the changelog);
 * - slow: above the 85th percentile, at least twice the median, and at least MIN_SLOW_SECONDS;
 * - fast: a final time below the 15th percentile ("passed quickly");
 * - usual: otherwise.
 */
export function judgeColumnTime(time: ColumnTime, b: Baseline): Verdict {
  const stats = b.columns.find((c) => c.column === time.column) ?? null;
  if (!stats) return { kind: "unknown", ratio: null, stats: null };
  const ratio = stats.medianSeconds > 0 ? time.seconds / stats.medianSeconds : null;
  if (stats.n < b.minCards || !time.complete) return { kind: "unknown", ratio, stats };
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

/** The middle half of a column's times, e.g. "usual 1d 2h to 2d 4h"; `daySeconds` as formatElapsed. */
export function usualPhrase(s: Pick<ColumnStats, "p25Seconds" | "p75Seconds">, daySeconds?: number): string {
  const [lo, hi] = [formatElapsed(s.p25Seconds, daySeconds), formatElapsed(s.p75Seconds, daySeconds)];
  return lo === hi ? `usual ${lo}` : `usual ${lo} to ${hi}`;
}
