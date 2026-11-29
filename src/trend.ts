// Compared with before: per scope, the report's window against earlier windows of the same length
// taken from the history read (see collectHistory): cards done, cycle time, reopened, moved back,
// started, and work in progress at the window's end. Pure, and built on the full changelogs, so
// it adds no Jira request. The cycle rule is flow.ts's: a done counts when it lasted at least
// MIN_DONE_MS or is still done at the end, and a card's cycle begins at its last such done that a
// reopening followed. A gap in a changelog gives unknown, never a guess.
//
// The verdict compares the window with the spread of the earlier windows: "higher" or "lower" only
// when the value is beyond the whole range of the earlier windows by at least a minimum change.
// It says what changed, never why.
//
// Limits: the counts see only the moves the changelogs record (a gap hides moves), and the history
// is read with the scope's JQL as it matches now, so cards that have left the scope since are
// missing from the earlier windows.

import { doneMoves, hasGap, percentile } from "./flow.ts";
import { formatDuration, formatElapsed } from "./time.ts";
import { statusSteps, type StatusStep } from "./timeinstatus.ts";
import type { BoardColumn, IssueRecord, StatusCategory, StatusInfo } from "./types.ts";
import { CALENDAR, type Clock } from "./workingtime.ts";

export const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
/** Earlier windows a measure needs (with a value) before it gets a verdict. */
export const MIN_WINDOWS = 6;
/** A count (done, reopened, moved back, started, in progress) is flagged only this many cards beyond the usual range. */
export const MIN_COUNT_CHANGE = 3;
/** Done cards with a known cycle time a window needs for its median cycle time. */
export const MIN_CYCLE_CARDS = 5;
/**
 * A cycle time is flagged only this far beyond the usual range: at least a day, and at least a
 * quarter of the usual median. With a working clock, a working day (the clock's day length).
 */
export const MIN_CYCLE_CHANGE_SECONDS = 86_400;
export const MIN_CYCLE_CHANGE_RATIO = 0.25;
/** Earlier windows drawn in a trend strip at most (the newest). */
export const SPARK_POINTS = 24;

export type TrendMeasureName = "done" | "cycle_time" | "reopened" | "moved_back" | "started" | "wip";
export type TrendVerdict = "higher" | "lower" | "usual" | "not_enough_history";

/** What happened in one window (since, until]: an event at exactly `until` belongs to this window, one at `since` to the one before. */
export interface TrendWindow {
  since: number;
  until: number;
  /** Moves into done that count (the cycle rule): a card done twice in a window counts twice. */
  done: number;
  /** Median whole seconds from start to done of the cards done in the window; null with fewer than MIN_CYCLE_CARDS known. */
  cycleMedianSeconds: number | null;
  /** Done cards with a known cycle time: a start (a move into an in-progress status in the cycle) and no changelog gap. */
  cycleCards: number;
  /** Moves out of done, after a done that counts. */
  reopened: number;
  /** Moves to an earlier board column (without a board: an earlier status category), not out of done. */
  movedBack: number;
  /** Cycles whose work began in the window: the first move into an in-progress status since the cycle began. */
  started: number;
  /** Cards in an in-progress status at `until`; null when a changelog gap hides a card's status then, or the history was cut. */
  wip: number | null;
}

/** One measure: this window, the previous one, and the usual range of the earlier windows. */
export interface TrendMeasure {
  measure: TrendMeasureName;
  /** Cards, or whole seconds for cycle_time; null when unknown or too few cards. */
  value: number | null;
  /** The same measure in the window just before. */
  previous: number | null;
  /** The earlier windows: lowest, median and highest, and how many had a value. */
  usual: { low: number; median: number; high: number; windows: number } | null;
  verdict: TrendVerdict;
  /** The previous window, judged the same way against its own earlier windows. */
  previousVerdict: TrendVerdict | null;
  /** Flagged in the direction that can delay work: fewer done, longer cycle time, more reopened, moved back or in progress. */
  attention: boolean;
  /** Why there is no verdict. */
  reason?: string;
  /**
   * Only on done and started with no notable change: the lowest earlier window is under the
   * minimum change, so no value could have been flagged lower. "No notable change" then says
   * nothing about a drop; a longer window does.
   */
  tooFewToShowDrop?: true;
  /** The line as the outputs print it. */
  text: string;
}

/** The comparison of one scope (`flow[].compare` in the JSON). */
export interface ScopeTrend {
  windowMs: number;
  /** Distance between the earlier windows: a week for windows shorter than a week (the same time of the week), else the window's length. */
  strideMs: number;
  current: TrendWindow;
  /** The window just before; null when the history does not reach it. */
  previous: TrendWindow | null;
  /** The earlier windows of the same length the usual range comes from, oldest first. */
  earlier: TrendWindow[];
  /** The history read was cut at --history-max: windows before its oldest kept update are left out, and work in progress is unknown. */
  truncated: boolean;
  /** Why no measure has a verdict, when one reason covers them all. */
  limit?: string;
  /** Attention first, then other changes, then usual, then not enough history; in a fixed order within each. */
  measures: TrendMeasure[];
  /** Only under working time: the length of a day "d" in cycle times (see formatElapsed). */
  daySeconds?: number;
}

export interface TrendOptions {
  /** The report's window. */
  since: number;
  until: number;
  /** Start of the history read. */
  historySince: number;
  truncated: boolean;
  /** With a truncated history: changes after this time are complete (see ScopeHistory.completeSince). */
  completeSince?: number;
  statuses: Map<string, StatusInfo>;
  /** The clock cycle times are measured with; calendar time by default. The windows are always calendar time. */
  clock?: Clock;
}

/** One card's events from its changelog, judged at `until`. */
interface CardEvents {
  /** Each counted done, with whole seconds from start to done: undefined when the cycle had no start, null when unknown. */
  done: Array<{ at: number; cycleSeconds: number | null | undefined }>;
  reopened: number[];
  movedBack: number[];
  started: number[];
  /** In an in-progress status at t; null when unknown. */
  inProgressAt: (t: number) => boolean | null;
}

const CATEGORY_RANK: Record<StatusCategory, number> = { new: 0, indeterminate: 1, done: 2, unknown: -1 };

/**
 * A card's events up to `until`. Started: per cycle (from creation, then from each done that
 * counts and that a reopening followed), the first move into an in-progress status; a cycle whose
 * start a changelog gap may hide is left out. Cycle time of a done: from that start to the done.
 */
export function cardEvents(
  issue: IssueRecord,
  columns: BoardColumn[] | undefined,
  until: number,
  statuses: Map<string, StatusInfo>,
  clock: Clock = CALENDAR,
): CardEvents {
  const category = (id: string | null): StatusCategory => (id ? (statuses.get(id)?.category ?? "unknown") : "unknown");
  const isDone = (id: string | null): boolean => category(id) === "done";
  const isProgress = (id: string | null): boolean => category(id) === "indeterminate";
  const known = (t: number): boolean => Number.isFinite(t) && t > 0;
  const created = known(issue.created) ? issue.created : null;
  const all = statusSteps(issue.histories, issue.created);
  const steps = all.filter((s) => s.at <= until);
  const initial = all[0]?.fromId ?? issue.status?.id ?? null;
  const { done } = doneMoves(issue, until, statuses);
  const bounds = done.filter((d) => d.reopenedAt !== undefined).map((d) => d.at);

  /** The first move into progress at or after `from` (null: creation) and by `to`; undefined: none; null: unknown. */
  const startIn = (from: number | null, to: number): number | null | undefined => {
    let start: number | null | undefined;
    if (from === null && isProgress(initial)) start = created;
    else start = steps.find((s) => (from === null || s.at >= from) && s.at <= to && isProgress(s.toId))?.at;
    if (start === null) return null;
    return hasGap(issue, start ?? to, from ?? Number.NEGATIVE_INFINITY) ? null : start;
  };
  const cycleFrom = (at: number): number | null => bounds.filter((b) => b < at).pop() ?? null;

  const doneOut = done.map((d) => {
    const from = cycleFrom(d.at);
    // A gap anywhere in the cycle may hide a done and a reopening, so the cycle's start is unknown.
    const start = hasGap(issue, d.at, from ?? Number.NEGATIVE_INFINITY) ? null : startIn(from, d.at);
    return {
      at: d.at,
      cycleSeconds: typeof start === "number" ? Math.floor(clock.between(start, d.at) / 1000) : start,
    };
  });
  const started: number[] = [];
  [null, ...bounds].forEach((from, i) => {
    const s = startIn(from, bounds[i] ?? until);
    if (typeof s === "number") started.push(s);
  });

  const index = (id: string | null): number => (id ? (columns?.findIndex((c) => c.statusIds.includes(id)) ?? -1) : -1);
  const movedBack = steps
    .filter((s) => {
      if (isDone(s.fromId) && !isDone(s.toId)) return false; // a reopening, or the end of a done too short to count
      const [f, t] = columns
        ? [index(s.fromId), index(s.toId)]
        : [CATEGORY_RANK[category(s.fromId)], CATEGORY_RANK[category(s.toId)]];
      return f >= 0 && t >= 0 && t < f;
    })
    .map((s) => s.at);

  const inProgressAt = (t: number): boolean | null => {
    const s = statusAt(issue, all, t);
    return s === undefined ? false : s === null ? null : isProgress(s.id);
  };

  return {
    done: doneOut,
    reopened: done.flatMap((d) => (d.reopenedAt === undefined ? [] : [d.reopenedAt])),
    movedBack,
    started,
    inProgressAt,
  };
}

/**
 * A card's status at `t`, replayed from `all` (its statusSteps): undefined before the card was
 * created; null when unknown (a gap in the changelog hides it, or the creation time is unknown and
 * `t` is before the first change); else the status id (null when Jira recorded none).
 */
export function statusAt(issue: IssueRecord, all: StatusStep[], t: number): { id: string | null } | null | undefined {
  const created = Number.isFinite(issue.created) && issue.created > 0 ? issue.created : null;
  if (created !== null && created > t) return undefined;
  let i = -1;
  while (i + 1 < all.length && all[i + 1]!.at <= t) i++;
  if (i < 0 && created === null) return null;
  const status = i >= 0 ? all[i]!.toId : (all[0]?.fromId ?? issue.status?.id ?? null);
  const next = all[i + 1];
  if (next && next.fromId !== status) return null; // a gap in the changelog hides the status at t
  return { id: status };
}

/** The counts of one window (since, until]. */
export function countWindow(cards: CardEvents[], since: number, until: number, withWip = true): TrendWindow {
  const inside = (t: number): boolean => t > since && t <= until;
  const count = (pick: (c: CardEvents) => number[]): number =>
    cards.reduce((n, c) => n + pick(c).filter(inside).length, 0);
  const cycles: number[] = [];
  let done = 0;
  for (const c of cards) {
    for (const d of c.done) {
      if (!inside(d.at)) continue;
      done++;
      if (typeof d.cycleSeconds === "number") cycles.push(d.cycleSeconds);
    }
  }
  cycles.sort((a, b) => a - b);
  let wip: number | null = withWip ? 0 : null;
  for (const c of cards) {
    if (wip === null) break;
    const p = c.inProgressAt(until);
    if (p === null) wip = null;
    else if (p) wip++;
  }
  return {
    since,
    until,
    done,
    cycleMedianSeconds: cycles.length >= MIN_CYCLE_CARDS ? percentile(cycles, 50) : null,
    cycleCards: cycles.length,
    reopened: count((c) => c.reopened),
    movedBack: count((c) => c.movedBack),
    started: count((c) => c.started),
    wip,
  };
}

/**
 * The verdict rule. `higher` when the value is at least `minChange(median)` above the highest
 * earlier window; `lower` when at least that far below the lowest; otherwise `usual`. Not enough
 * history with fewer than MIN_WINDOWS earlier windows that have a value, or no value now.
 */
export function judgeTrend(
  value: number | null,
  earlier: Array<number | null>,
  minChange: (median: number) => number,
): { verdict: TrendVerdict; usual: TrendMeasure["usual"] } {
  const xs = earlier.filter((x): x is number => x !== null).sort((a, b) => a - b);
  const usual = xs.length
    ? { low: xs[0]!, median: percentile(xs, 50), high: xs[xs.length - 1]!, windows: xs.length }
    : null;
  if (value === null || !usual || xs.length < MIN_WINDOWS) return { verdict: "not_enough_history", usual };
  const min = minChange(usual.median);
  if (value - usual.high >= min) return { verdict: "higher", usual };
  if (usual.low - value >= min) return { verdict: "lower", usual };
  return { verdict: "usual", usual };
}

const countChange = (): number => MIN_COUNT_CHANGE;
/** The minimum change for cycle time, in seconds, given the usual median. */
export const cycleChange = (median: number, daySeconds = MIN_CYCLE_CHANGE_SECONDS): number =>
  Math.max(daySeconds, MIN_CYCLE_CHANGE_RATIO * median);

interface MeasureDef {
  name: TrendMeasureName;
  label: string;
  get: (w: TrendWindow) => number | null;
  minChange: (median: number) => number;
  /** The direction that can delay work, if any. */
  bad?: "higher" | "lower";
  words: [higher: string, lower: string];
}

const MEASURES: MeasureDef[] = [
  { name: "done", label: "Done", get: (w) => w.done, minChange: countChange, bad: "lower", words: ["more", "fewer"] },
  {
    name: "cycle_time",
    label: "Cycle time",
    get: (w) => w.cycleMedianSeconds,
    minChange: cycleChange,
    bad: "higher",
    words: ["longer", "shorter"],
  },
  {
    name: "reopened",
    label: "Reopened",
    get: (w) => w.reopened,
    minChange: countChange,
    bad: "higher",
    words: ["more", "fewer"],
  },
  {
    name: "moved_back",
    label: "Moved back",
    get: (w) => w.movedBack,
    minChange: countChange,
    bad: "higher",
    words: ["more", "fewer"],
  },
  { name: "started", label: "Started", get: (w) => w.started, minChange: countChange, words: ["more", "fewer"] },
  {
    name: "wip",
    label: "In progress at the end",
    get: (w) => w.wip,
    minChange: countChange,
    bad: "higher",
    words: ["more", "fewer"],
  },
];

/** "24h", "3d", "14d", "3d 9h": a window's length. */
export function spanLabel(ms: number): string {
  if (ms > DAY_MS && ms % DAY_MS === 0) return `${ms / DAY_MS}d`;
  return formatDuration(ms);
}

/** The windows a comparison at `end` uses: the window, and the earlier ones (oldest first) that start at or after `earliest`. */
function windowsAt(end: number, length: number, stride: number, earliest: number): { since: number; until: number }[] {
  const out: { since: number; until: number }[] = [];
  for (let k = 1; end - k * stride - length >= earliest; k++)
    out.unshift({ since: end - k * stride - length, until: end - k * stride });
  return out;
}

/**
 * The comparison for one scope. Pass the scope's history cards that belong to it (a card in two
 * scopes belongs to its primary one). The earlier windows: for a window shorter than a week, the
 * windows at the same time of the week in the weeks before (a Monday against Mondays); for a week
 * or longer, the windows just before, end to end. Only windows that start at or after the history's
 * start (and, when the history was cut, after its oldest kept update) count. A window shorter
 * than a day gets no verdicts.
 */
export function scopeTrend(issues: IssueRecord[], columns: BoardColumn[] | undefined, o: TrendOptions): ScopeTrend {
  const length = o.until - o.since;
  const stride = Math.max(length, WEEK_MS);
  const earliest = Math.max(
    o.historySince,
    o.truncated ? (o.completeSince ?? Number.POSITIVE_INFINITY) : o.historySince,
  );
  const clock = o.clock ?? CALENDAR;
  const day = clock.dayMs / 1000;
  const cards = issues.map((i) => cardEvents(i, columns, o.until, o.statuses, clock));
  const cache = new Map<number, TrendWindow>();
  const win = (since: number, until: number): TrendWindow => {
    let w = cache.get(until);
    if (!w) {
      w = countWindow(cards, since, until, !o.truncated);
      cache.set(until, w);
    }
    return w;
  };
  const current = win(o.since, o.until);
  const reaches = (since: number): boolean => since >= earliest;
  const previous = reaches(o.until - 2 * length) ? win(o.until - 2 * length, o.until - length) : null;
  const earlier = windowsAt(o.until, length, stride, earliest).map((w) => win(w.since, w.until));
  const earlierPrev = previous
    ? windowsAt(previous.until, length, stride, earliest).map((w) => win(w.since, w.until))
    : [];
  const len = spanLabel(length);

  let limit: string | undefined;
  if (length < DAY_MS) limit = "the window is shorter than a day";
  else if (!reaches(o.since))
    limit = o.truncated
      ? "the history was cut at --history-max after the window began"
      : "the history does not reach back to the start of the window";
  else if (earlier.length < MIN_WINDOWS) {
    // The shortest history in whole weeks that holds MIN_WINDOWS earlier windows.
    const weeks = Math.ceil((MIN_WINDOWS * stride + length) / WEEK_MS);
    limit = `the history holds ${earlier.length} earlier ${len} ${stride === WEEK_MS && length < WEEK_MS ? "windows at the same time of the week" : "windows"}${o.truncated ? " (it was cut at --history-max)" : ""}; ${MIN_WINDOWS} needed${o.truncated ? "" : `; use --history ${weeks}w or more`}`;
  }

  const measures = MEASURES.map((d): TrendMeasure => {
    const def = d.name === "cycle_time" ? { ...d, minChange: (median: number) => cycleChange(median, day) } : d;
    const value = def.get(current);
    const prev = previous ? def.get(previous) : null;
    const j = limit
      ? { verdict: "not_enough_history" as const, usual: judgeTrend(null, earlier.map(def.get), def.minChange).usual }
      : judgeTrend(value, earlier.map(def.get), def.minChange);
    const pj = !limit && previous ? judgeTrend(prev, earlierPrev.map(def.get), def.minChange).verdict : null;
    let reason: string | undefined;
    if (j.verdict === "not_enough_history") {
      if (limit) reason = limit;
      else if (def.name === "wip" && value === null)
        reason = o.truncated
          ? "the history was cut at --history-max, so cards in progress may be missing"
          : "a gap in a card's changelog hides its status at the end";
      else if (def.name === "cycle_time" && value === null)
        reason = `${current.cycleCards} done ${current.cycleCards === 1 ? "card" : "cards"} with a known start; ${MIN_CYCLE_CARDS} needed`;
      else
        reason = `${j.usual?.windows ?? 0} earlier windows with a value${def.name === "cycle_time" ? ` (${MIN_CYCLE_CARDS} or more done cards)` : ""}; ${MIN_WINDOWS} needed`;
    }
    const m: TrendMeasure = {
      measure: def.name,
      value,
      previous: prev,
      usual: j.usual,
      verdict: j.verdict,
      previousVerdict: pj,
      attention: def.bad !== undefined && j.verdict === def.bad,
      ...(reason ? { reason } : {}),
      ...((def.name === "done" || def.name === "started") &&
      j.verdict === "usual" &&
      j.usual &&
      j.usual.low < MIN_COUNT_CHANGE
        ? { tooFewToShowDrop: true as const }
        : {}),
      text: "",
    };
    m.text = `${def.label}: ${measureDetail(m, len, day)}`;
    return m;
  });
  const rank = (m: TrendMeasure): number =>
    m.attention ? 0 : m.verdict === "higher" || m.verdict === "lower" ? 1 : m.verdict === "usual" ? 2 : 3;
  measures.sort((a, b) => rank(a) - rank(b)); // stable: the fixed order within each group

  return {
    windowMs: length,
    strideMs: stride,
    current,
    previous,
    earlier,
    truncated: o.truncated,
    ...(limit ? { limit } : {}),
    measures,
    ...(clock.working ? { daySeconds: day } : {}),
  };
}

const defOf = (name: TrendMeasureName): MeasureDef => MEASURES.find((d) => d.name === name)!;

/** A measure's value as the outputs print it: "4 cards", "3d 2h", "unknown". `daySeconds` as formatElapsed. */
export function trendValue(name: TrendMeasureName, v: number | null, daySeconds?: number): string {
  if (v === null) return "unknown";
  return name === "cycle_time" ? formatElapsed(v, daySeconds) : String(v);
}

/** The measure's name as printed: "Done", "Cycle time", ... */
export function trendLabel(name: TrendMeasureName): string {
  return defOf(name).label;
}

/** The verdict in words: "fewer than usual", "longer than usual". */
export function verdictWords(m: Pick<TrendMeasure, "measure" | "verdict">): string {
  const [hi, lo] = defOf(m.measure).words;
  return m.verdict === "higher" ? `${hi} than usual` : m.verdict === "lower" ? `${lo} than usual` : "no notable change";
}

/**
 * The line after the measure's name: "4 cards; previous 24h: 9; usual 6 to 11: fewer than usual;
 * the previous 24h was usual". Cycle time: "median 3d 2h; ..." ("too few cards" without one).
 * Without a verdict, no usual range: "...: not enough history (<reason>)".
 */
export function measureDetail(m: TrendMeasure, len: string, daySeconds?: number): string {
  const v = (x: number | null): string => trendValue(m.measure, x, daySeconds);
  const now =
    m.measure === "cycle_time"
      ? m.value === null
        ? "too few cards"
        : `median ${v(m.value)}`
      : m.measure === "done" || m.measure === "wip"
        ? `${v(m.value)}${m.value === 1 ? " card" : m.value === null ? "" : " cards"}`
        : v(m.value);
  const parts = [now];
  if (m.previous !== null) parts.push(`previous ${len}: ${v(m.previous)}`);
  if (m.usual && m.verdict !== "not_enough_history")
    parts.push(
      m.usual.low === m.usual.high ? `usual ${v(m.usual.low)}` : `usual ${v(m.usual.low)} to ${v(m.usual.high)}`,
    );
  let verdict = m.verdict === "not_enough_history" ? `not enough history (${m.reason})` : verdictWords(m);
  if (m.tooFewToShowDrop) verdict += `; too few cards per ${len} to show a drop`;
  if (m.verdict === "higher" || m.verdict === "lower") {
    if (m.previousVerdict === m.verdict) verdict += `, as in the previous ${len}`;
    else if (m.previousVerdict === "usual") verdict += `; the previous ${len} was usual`;
  }
  return `${parts.join("; ")}: ${verdict}`;
}

/** The measure's earlier windows, oldest first, for a trend strip: at most SPARK_POINTS, the newest. */
export function trendSeries(t: ScopeTrend, name: TrendMeasureName): Array<number | null> {
  const get = defOf(name).get;
  return t.earlier.slice(-SPARK_POINTS).map(get);
}

const BARS = "▁▂▃▄▅▆▇█";

/**
 * A trend strip in block characters: the earlier windows, a space, then this window, on one scale
 * from 0 to the largest. An unknown value is a space.
 */
export function sparkline(earlier: Array<number | null>, now: number | null): string {
  const max = Math.max(0, ...earlier.filter((x): x is number => x !== null), now ?? 0);
  const bar = (x: number | null): string =>
    x === null ? " " : BARS[max > 0 ? Math.min(BARS.length - 1, Math.round((x / max) * (BARS.length - 1))) : 0]!;
  return `${earlier.map(bar).join("")} ${bar(now)}`;
}

/** "the last 24h against 11 earlier 24h at the same time of the week": what the section compares. */
export function trendHeading(t: ScopeTrend): string {
  const len = spanLabel(t.windowMs);
  const n = t.earlier.length;
  const what =
    t.strideMs === t.windowMs
      ? `the ${n} ${len} windows before it`
      : `${n} earlier ${len} windows at the same time of the week`;
  // With a working clock the windows are still calendar time; only the cycle times are working time.
  const clock = t.daySeconds === undefined ? "" : " of calendar time";
  const cycle = t.daySeconds === undefined ? "" : "; cycle times in working time";
  return `the last ${len}${clock} against ${what}${cycle}; usual = lowest to highest${t.truncated ? "; history cut at --history-max" : ""}`;
}

/** The measures with no notable change (within the usual range, or beyond it by less than the minimum change), folded into one line: "started 5 (usual 3 to 9) · ...". */
export function foldedUsual(t: ScopeTrend): string {
  return foldUsual(
    t.measures.filter((m) => m.verdict === "usual" && !m.tooFewToShowDrop),
    t.daySeconds,
  );
}

/**
 * Done and started when they are too few to show a drop (see `tooFewToShowDrop`), folded so that
 * they do not read as reassurance: "done 1 (usual 0 to 3) · started 0 (usual 0 to 2): too few
 * cards per 24h to show a drop; compare 7d for a trend".
 */
export function foldedTooFew(t: ScopeTrend): string {
  const few = t.measures.filter((m) => m.tooFewToShowDrop);
  if (!few.length) return "";
  const len = spanLabel(t.windowMs);
  const longer = t.windowMs < WEEK_MS ? "7d" : "a longer window";
  return `${foldUsual(few, t.daySeconds)}: too few cards per ${len} to show a drop; compare ${longer} for a trend`;
}

function foldUsual(measures: TrendMeasure[], daySeconds?: number): string {
  return measures
    .map((m) => {
      const v = (x: number): string => trendValue(m.measure, x, daySeconds);
      const range = m.usual
        ? m.usual.low === m.usual.high
          ? v(m.usual.low)
          : `${v(m.usual.low)} to ${v(m.usual.high)}`
        : "";
      return `${trendLabel(m.measure).toLowerCase()} ${trendValue(m.measure, m.value, daySeconds)}${range ? ` (usual ${range})` : ""}`;
    })
    .join(" · ");
}

/** The measures without a verdict, folded: "cycle time: 3 done cards with a known start; 5 needed". */
export function foldedNotEnough(t: ScopeTrend): string {
  return t.measures
    .filter((m) => m.verdict === "not_enough_history")
    .map(
      (m) =>
        `${trendLabel(m.measure).toLowerCase()}${m.value === null ? "" : ` ${trendValue(m.measure, m.value, t.daySeconds)}`} (${m.reason})`,
    )
    .join(" · ");
}
