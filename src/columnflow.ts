// Cards per column per day: how work flows through a scope's board columns over the history
// period, rebuilt from the full changelogs of the history read (see collectHistory). Pure, and it
// adds no Jira request. Per day (midnight to midnight in the report's time zone, which defaults to
// the API user's Jira profile zone): the cards in each column at the day's end, and the cards that
// arrived in and left each column during the day. Then a few findings in plain words: which
// column grew most, where more cards arrived than left several days in a row, and each column's
// count now against its usual range. They say what happened, never why.
//
// Nothing is guessed:
// - Counts are kept only for columns whose statuses are all in progress (category
//   "indeterminate"). The history read holds every card in progress and every card whose status
//   changed in the period, so those counts are complete; a card that sat in a To Do or Done status
//   since before the history began is not read, so columns with such statuses get their arrivals
//   and departures only.
// - A gap in a card's changelog makes the counts unknown while it hides the card's status, and
//   the arrivals and departures unknown on the days it spans.
// - A history cut at --history-max (see ScopeHistory.completeSince) makes every count unknown (a
//   card left out may sit in progress), and the moves unknown before its oldest kept update.
// - The chart starts at the history's start: the first day is the first whole day after it.
//
// Limits: the history is read with the scope's JQL as it matches now, so cards that left the
// scope are missing from the past; a card in two scopes is counted in its primary one only.

import { percentile } from "./flow.ts";
import { cell, utcMinute } from "./explain.ts";
import { formatIsoDay, formatIsoInZone, startOfDay } from "./time.ts";
import { statusSteps } from "./timeinstatus.ts";
import { MIN_COUNT_CHANGE, statusAt } from "./trend.ts";
import type { BoardColumn, IssueRecord, StatusCategory, StatusInfo } from "./types.ts";

/** Days at the end of the period that "now" is compared against the days before: one week. */
export const RECENT_DAYS = 7;
/**
 * The usual range leaves out the last 21 days when the days before them hold MIN_USUAL_DAYS known
 * counts, so that a pile-up older than a week does not widen its own usual range; else the last 7.
 */
export const USUAL_SKIP_DAYS = 21;
/** Earlier days with a known count a column needs before its count now is judged against them. */
export const MIN_USUAL_DAYS = 14;
/** The usual range of a column's count: the 10th to the 95th percentile of the earlier days' counts. */
export const USUAL_LOW_P = 10;
export const USUAL_HIGH_P = 95;
/** A count is flagged only this many cards beyond its usual range (as in "Compared with before"). */
export const MIN_ABOVE = MIN_COUNT_CHANGE;
/** Growth: the mean count of the last week against the first; notable from this many cards and this share of the first week's mean. */
export const MIN_GROWTH = MIN_COUNT_CHANGE;
export const MIN_GROWTH_RATIO = 0.5;
/** Days with a known count a week needs for its mean. */
export const MIN_WEEK_DAYS = 4;
/**
 * More arrivals than departures: flagged from this many days with moves in a row, up to the last
 * day. Each such day adds at least one card, so the run adds at least this many cards.
 */
export const MIN_INFLOW_DAYS = 5;

/** One day of the chart: (start, end], the moves at exactly `end` belong to it. */
export interface ChartDay {
  /** YYYY-MM-DD in the zone. */
  date: string;
  /** Midnight in the zone (epoch ms). */
  start: number;
  /** The next midnight, or `until` for the last day. */
  end: number;
  /** The last day ends at `until`, before its midnight. */
  partial: boolean;
}

export type UnknownReason = "history_cut" | "changelog_gap";

export interface ColumnSeries {
  column: string;
  /** Counts at each day's end are kept: every status of the column is in progress. */
  counted: boolean;
  /** Only when not counted: why. */
  reason?: string;
  /** Only for columns that hold an in-progress status: arrivals against departures are judged there. */
  inProgress: boolean;
  /** The column holds a done status: its arrivals are the cards finished (or moved there). */
  done: boolean;
  /** Cards in the column at the start of the first day (the end of the day before); null when unknown or not counted. */
  startCount: number | null;
  /** Per day, cards in the column at its end; null when unknown or not counted. */
  counts: Array<number | null>;
  /** Per day, moves into the column (a creation into it counts); null when unknown. */
  arrived: Array<number | null>;
  /** Per day, moves out of the column; null when unknown. */
  left: Array<number | null>;
}

/** Days whose counts, or whose arrivals and departures, are unknown, in runs. */
export interface UnknownRun {
  what: "counts" | "moves";
  reason: UnknownReason;
  /** First and last day of the run (indexes into `days`). */
  from: number;
  to: number;
  /** For changelog gaps: the cards whose gaps cover the run (keys, at most 5). */
  cards?: string[];
}

export type FindingKind = "grew" | "inflow" | "above_usual" | "below_usual" | "usual" | "not_enough_history";

/** A finding with its evidence. `attention`: notable in the direction that piles up work. */
export interface FlowFinding {
  kind: FindingKind;
  column: string;
  attention: boolean;
  /** The sentence the outputs print, without the column's name. */
  text: string;
  /** grew: the mean counts of the first and last week, and their days. */
  firstMean?: number;
  lastMean?: number;
  firstDays?: [from: number, to: number];
  lastDays?: [from: number, to: number];
  change?: number;
  /** inflow: the run's first and last day, the days with moves in it, and the cards in and out. */
  days?: [from: number, to: number];
  moveDays?: number;
  arrived?: number;
  left?: number;
  /** usual: the count now and the usual range of the earlier days (grew: the highest count of the days before the last week as `high`). */
  now?: number;
  low?: number;
  high?: number;
  /** Known days the usual range comes from, and the period they lie in (day indexes). */
  usualDays?: number;
  usualPeriod?: [from: number, to: number];
}

export interface ColumnFlow {
  scopeId: string;
  scopeLabel?: string;
  timezone: string;
  /** Start of the history read. */
  historySince: number;
  until: number;
  days: ChartDay[];
  columns: ColumnSeries[];
  /** Cards replayed: the scope's history cards whose primary scope it is. */
  cards: number;
  /** History cards counted in an earlier scope instead (a card belongs to its primary scope). */
  elsewhere: number;
  /** The columns those cards were in during the period (board order): their counts here lack them. */
  elsewhereColumns: string[];
  truncated: boolean;
  completeSince?: number;
  unknown: UnknownRun[];
  /** Attention first, then in a fixed order: growth, inflow, then each counted column's count now. */
  findings: FlowFinding[];
}

export interface ColumnFlowOptions {
  scopeId: string;
  scopeLabel?: string;
  /** The board's columns; without them, one column per status. */
  columns?: BoardColumn[];
  statuses: Map<string, StatusInfo>;
  historySince: number;
  until: number;
  timezone: string;
  truncated: boolean;
  completeSince?: number;
  /** The scope's history cards counted in an earlier scope (a card belongs to its primary scope). */
  elsewhere?: IssueRecord[];
}

const RANK: Record<StatusCategory, number> = { new: 0, indeterminate: 1, done: 2, unknown: 3 };

/**
 * The chart's columns. A board's own; without one, one per status of the cards (statuses of one
 * name share a column), To Do statuses first, then in progress, then done, by name within each.
 */
export function chartColumns(
  issues: IssueRecord[],
  columns: BoardColumn[] | undefined,
  statuses: Map<string, StatusInfo>,
): BoardColumn[] {
  if (columns) return columns;
  const byName = new Map<string, { ids: Set<string>; rank: number }>();
  const note = (id: string | null, text: string | null): void => {
    if (!id) return;
    const s = statuses.get(id);
    const name = s?.name ?? text ?? id;
    const e = byName.get(name) ?? { ids: new Set<string>(), rank: RANK[s?.category ?? "unknown"] };
    e.ids.add(id);
    e.rank = Math.min(e.rank, RANK[s?.category ?? "unknown"]);
    byName.set(name, e);
  };
  for (const i of issues) {
    if (i.status) note(i.status.id, i.status.name);
    for (const h of i.histories)
      for (const it of h.items)
        if (it.fieldId === "status") {
          note(it.from, it.fromText);
          note(it.to, it.toText);
        }
  }
  return [...byName]
    .sort((a, b) => a[1].rank - b[1].rank || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([name, e]) => ({ name, statusIds: [...e.ids] }));
}

/** The days of the chart: from the first midnight at or after `since` to `until` (the last one ends there). */
export function chartDays(since: number, until: number, tz: string): ChartDay[] {
  const out: ChartDay[] = [];
  let start = startOfDay(since, tz);
  if (start < since) start = startOfDay(since, tz, 1);
  // A midnight a zone skips can come out a little off; never step back or stand still.
  while (start < until) {
    let next = startOfDay(start + 1, tz, 1);
    if (next <= start) next = start + 86_400_000;
    const partial = next > until;
    out.push({ date: formatIsoDay(start, tz), start, end: partial ? until : next, partial });
    start = next;
  }
  return out;
}

/**
 * Cards per column per day for one scope. Pass the scope's history cards that belong to it (a card
 * in two scopes belongs to its primary one). See the module's comment for what is unknown.
 */
export function columnFlow(issues: IssueRecord[], o: ColumnFlowOptions): ColumnFlow {
  // Without board columns, the columns come from all the scope's cards, also those counted in an earlier scope.
  const cols = chartColumns([...issues, ...(o.elsewhere ?? [])], o.columns, o.statuses);
  const days = chartDays(o.historySince, o.until, o.timezone);
  const n = days.length;
  const category = (id: string): StatusCategory => o.statuses.get(id)?.category ?? "unknown";
  const colOf = new Map<string, number>();
  cols.forEach((c, k) => {
    for (const id of c.statusIds) if (!colOf.has(id)) colOf.set(id, k);
  });
  const col = (id: string | null): number => (id === null ? -1 : (colOf.get(id) ?? -1));

  const countUnknown: Array<{ reason: UnknownReason; cards: Set<string> } | null> = days.map(() =>
    o.truncated ? { reason: "history_cut", cards: new Set() } : null,
  );
  const moveUnknown: Array<{ reason: UnknownReason; cards: Set<string> } | null> = days.map((d) =>
    o.truncated && !(d.start >= (o.completeSince ?? Number.POSITIVE_INFINITY))
      ? { reason: "history_cut", cards: new Set() }
      : null,
  );
  const mark = (list: typeof countUnknown, i: number, key: string): void => {
    const cur = list[i];
    if (cur?.reason === "history_cut") return;
    if (cur) cur.cards.add(key);
    else list[i] = { reason: "changelog_gap", cards: new Set([key]) };
  };
  /** The first day whose (start, end] holds t: binary search; n when after the last. */
  const dayOf = (t: number): number => {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (days[mid]!.end >= t) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  };

  const counts = cols.map(() => new Array<number>(n + 1).fill(0)); // index 0: the start of day 0
  const arrived = cols.map(() => new Array<number>(n).fill(0));
  const left = cols.map(() => new Array<number>(n).fill(0));
  const first = n ? days[0]!.start : o.until;
  const ends = [first, ...days.map((d) => d.end)];
  const startUnknown = { value: o.truncated };

  for (const issue of issues) {
    // All changes, also those after `until`: a change after it can still show a gap before it.
    const all = statusSteps(issue.histories, issue.created);
    const created = Number.isFinite(issue.created) && issue.created > 0 ? issue.created : null;
    // Status at each day's end (and at the start of the first day).
    ends.forEach((t, k) => {
      const s = statusAt(issue, all, t);
      if (s === undefined) return;
      if (s === null) {
        if (k === 0) startUnknown.value = true;
        else mark(countUnknown, k - 1, issue.key);
        return;
      }
      const c = col(s.id);
      if (c >= 0) counts[c]![k]!++;
    });
    // Moves: the creation into the first status, then each change between columns.
    const initial = all[0]?.fromId ?? issue.status?.id ?? null;
    if (created !== null && created > first) {
      const d = dayOf(created);
      const c = col(initial);
      if (d < n && c >= 0) arrived[c]![d]!++;
    }
    for (let i = 0; i < all.length; i++) {
      const s = all[i]!;
      // A gap: the unrecorded change happened somewhere between the previous change (or the creation) and this one.
      const prevAt = i > 0 ? all[i - 1]!.at : created;
      const gap = i > 0 ? all[i - 1]!.toId !== s.fromId : created === null;
      if (gap) {
        const a = prevAt ?? Number.NEGATIVE_INFINITY;
        for (let d = Math.max(0, dayOf(a) - 1); d < n && days[d]!.start < s.at; d++)
          // At the same instant as the change before (also at a midnight): the day that holds both.
          if (a < days[d]!.end || (a === s.at && a <= days[d]!.end)) mark(moveUnknown, d, issue.key);
      }
      if (s.at <= first) continue;
      const d = dayOf(s.at);
      if (d >= n) continue;
      const [f, t] = [col(s.fromId), col(s.toId)];
      if (f === t) continue;
      if (f >= 0) left[f]![d]!++;
      if (t >= 0) arrived[t]![d]!++;
    }
    // A card without a creation time and without changes: never known.
    if (created === null && !all.length) for (let d = 0; d < n; d++) mark(moveUnknown, d, issue.key);
  }

  const series: ColumnSeries[] = cols.map((c, k) => {
    const cats = c.statusIds.map(category);
    const counted = cats.length > 0 && cats.every((x) => x === "indeterminate");
    const reason = counted
      ? undefined
      : cats.length === 0
        ? "the column has no statuses"
        : "the column holds To Do or Done statuses: cards that sat there unchanged since before the history are not read";
    return {
      column: c.name,
      counted,
      ...(reason ? { reason } : {}),
      inProgress: cats.includes("indeterminate"),
      done: cats.includes("done"),
      startCount: counted && !startUnknown.value ? counts[k]![0]! : null,
      counts: days.map((_, d) => (counted && !countUnknown[d] ? counts[k]![d + 1]! : null)),
      arrived: days.map((_, d) => (moveUnknown[d] ? null : arrived[k]![d]!)),
      left: days.map((_, d) => (moveUnknown[d] ? null : left[k]![d]!)),
    };
  });

  const unknown = [...runs("counts", countUnknown), ...runs("moves", moveUnknown)];
  /** A card was in column k at some day's end, or moved into or out of it, in the period. */
  const visited = (issue: IssueRecord, k: number): boolean => {
    const all = statusSteps(issue.histories, issue.created);
    if (ends.some((t) => col(statusAt(issue, all, t)?.id ?? null) === k)) return true;
    return all.some((s) => s.at > first && s.at <= o.until && (col(s.fromId) === k || col(s.toId) === k));
  };
  return {
    scopeId: o.scopeId,
    ...(o.scopeLabel ? { scopeLabel: o.scopeLabel } : {}),
    timezone: o.timezone,
    historySince: o.historySince,
    until: o.until,
    days,
    columns: series,
    cards: issues.length,
    elsewhere: o.elsewhere?.length ?? 0,
    elsewhereColumns: cols.filter((_, k) => (o.elsewhere ?? []).some((i) => visited(i, k))).map((c) => c.name),
    truncated: o.truncated,
    ...(o.completeSince !== undefined ? { completeSince: o.completeSince } : {}),
    unknown,
    findings: findings(series, days),
  };
}

function runs(
  what: UnknownRun["what"],
  list: Array<{ reason: UnknownReason; cards: Set<string> } | null>,
): UnknownRun[] {
  const out: UnknownRun[] = [];
  list.forEach((u, d) => {
    if (!u) return;
    const last = out[out.length - 1];
    if (last && last.to === d - 1 && last.reason === u.reason) {
      last.to = d;
      if (last.cards) for (const c of u.cards) if (!last.cards.includes(c)) last.cards.push(c);
    } else
      out.push({
        what,
        reason: u.reason,
        from: d,
        to: d,
        ...(u.reason === "changelog_gap" ? { cards: [...u.cards] } : {}),
      });
  });
  for (const r of out) if (r.cards) r.cards = r.cards.sort().slice(0, 5);
  return out;
}

const round1 = (x: number): number => Math.round(x * 10) / 10;
const cards = (x: number): string => `${x} ${x === 1 ? "card" : "cards"}`;
const known = (xs: Array<number | null>): number[] => xs.filter((x): x is number => x !== null);
const mean = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** The findings of a chart (see the rules at the top of the file). */
export function findings(columns: ColumnSeries[], days: ChartDay[]): FlowFinding[] {
  const n = days.length;
  const out: FlowFinding[] = [];
  const span = (a: number, b: number): string => (a === b ? days[a]!.date : `${days[a]!.date} to ${days[b]!.date}`);

  // Grew most: the mean count of the last week against the first.
  const counted = columns.filter((c) => c.counted);
  if (counted.length && n >= 2 * RECENT_DAYS) {
    const firstDays: [number, number] = [0, RECENT_DAYS - 1];
    const lastDays: [number, number] = [n - RECENT_DAYS, n - 1];
    const growth = counted.flatMap((c) => {
      const a = known(c.counts.slice(0, RECENT_DAYS));
      const b = known(c.counts.slice(n - RECENT_DAYS));
      if (a.length < MIN_WEEK_DAYS || b.length < MIN_WEEK_DAYS) return [];
      return [{ c, firstMean: round1(mean(a)), lastMean: round1(mean(b)) }];
    });
    const best = growth.sort((x, y) => y.lastMean - y.firstMean - (x.lastMean - x.firstMean))[0];
    if (best) {
      const change = round1(best.lastMean - best.firstMean);
      // Also above every day before the last week (as "Compared with before" flags only values beyond the
      // range of earlier windows), so that a steady column's ups and downs do not count.
      const before = known(best.c.counts.slice(0, n - RECENT_DAYS));
      const max = before.length >= MIN_USUAL_DAYS ? Math.max(...before) : null;
      const big = change >= MIN_GROWTH && change >= MIN_GROWTH_RATIO * best.firstMean;
      const notable = big && max !== null && best.lastMean > max;
      const weeks = `a mean of ${cards(best.firstMean)} at the end of each day in the first week (${span(...firstDays)}), ${best.lastMean} in the last week (${span(...lastDays)})`;
      const why = !big
        ? `needs +${MIN_GROWTH} and +${MIN_GROWTH_RATIO * 100}%`
        : max === null
          ? `${before.length} earlier days with a known count, ${MIN_USUAL_DAYS} needed to compare with`
          : `the last week is not above the highest count of the days before it, ${max}`;
      const text =
        change <= 0
          ? `no column grew; the largest change: ${weeks}, ${change}`
          : `grew most: ${weeks}, +${change}${notable ? `, above the highest count of the days before it, ${max}` : `: not notable (${why})`}`;
      out.push({
        kind: "grew",
        column: best.c.column,
        attention: notable,
        text,
        ...(max !== null ? { high: max } : {}),
        firstMean: best.firstMean,
        lastMean: best.lastMean,
        firstDays,
        lastDays,
        change,
      });
    }
  }

  // More arrivals than departures, day after day, up to the last day (days without moves are skipped).
  for (const c of columns.filter((x) => x.inProgress)) {
    let moveDays = 0;
    let inn = 0;
    let out_ = 0;
    let from = n;
    for (let d = n - 1; d >= 0; d--) {
      const a = c.arrived[d];
      const l = c.left[d];
      if (a === null || l === null || a === undefined || l === undefined) break;
      if (a === 0 && l === 0) continue;
      if (a <= l) break;
      moveDays++;
      inn += a;
      out_ += l;
      from = d;
    }
    if (moveDays < MIN_INFLOW_DAYS) continue;
    out.push({
      kind: "inflow",
      column: c.column,
      attention: true,
      text: `more cards arrived than left on each of the last ${moveDays} days with moves (${span(from, n - 1)}; days without moves skipped): ${inn} in, ${out_} out, +${inn - out_}`,
      days: [from, n - 1],
      moveDays,
      arrived: inn,
      left: out_,
    });
  }

  // The count now against the usual range of the days before the last week.
  for (const c of counted) {
    const now = c.counts[n - 1];
    const older = known(c.counts.slice(0, Math.max(0, n - USUAL_SKIP_DAYS)));
    const skip = older.length >= MIN_USUAL_DAYS ? USUAL_SKIP_DAYS : RECENT_DAYS;
    const earlier = (skip === USUAL_SKIP_DAYS ? older : known(c.counts.slice(0, Math.max(0, n - skip)))).sort(
      (a, b) => a - b,
    );
    const usualPeriod: [number, number] = [0, n - skip - 1];
    if (now === null || now === undefined || earlier.length < MIN_USUAL_DAYS) {
      out.push({
        kind: "not_enough_history",
        column: c.column,
        attention: false,
        text:
          now === null || now === undefined
            ? "count now unknown"
            : `now ${cards(now)}; ${earlier.length} earlier days with a known count, ${MIN_USUAL_DAYS} needed for a usual range`,
        ...(now === null || now === undefined ? {} : { now }),
        usualDays: earlier.length,
      });
      continue;
    }
    const low = percentile(earlier, USUAL_LOW_P);
    const high = percentile(earlier, USUAL_HIGH_P);
    const kind: FindingKind =
      now - high >= MIN_ABOVE ? "above_usual" : low - now >= MIN_ABOVE ? "below_usual" : "usual";
    const range = low === high ? `${low}` : `${low} to ${high}`;
    const verdict =
      kind === "above_usual"
        ? `above usual by ${now - high}`
        : kind === "below_usual"
          ? `below usual by ${low - now}`
          : "within or near the usual range";
    out.push({
      kind,
      column: c.column,
      attention: kind === "above_usual",
      text: `now ${cards(now)}; usual ${range} (${USUAL_LOW_P}th to ${USUAL_HIGH_P}th percentile of ${earlier.length} days, ${span(...usualPeriod)}, before the last ${skip}): ${verdict}`,
      now,
      low,
      high,
      usualDays: earlier.length,
      usualPeriod,
    });
  }
  const rank = (f: FlowFinding): number => (f.attention ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b)); // stable: the fixed order within each group
}

// ---------------------------------------------------------------------------------------------
// Weekly values, for the text for agents and the page's table.

export interface WeekBucket {
  /** Indexes into `days`, inclusive. */
  from: number;
  to: number;
}

/** Weeks of 7 days counted back from the last day; the first may be shorter. */
export function weekBuckets(n: number): WeekBucket[] {
  const out: WeekBucket[] = [];
  for (let to = n - 1; to >= 0; to -= RECENT_DAYS) out.unshift({ from: Math.max(0, to - RECENT_DAYS + 1), to });
  return out;
}

/** A sum over the bucket's days; null when any day is unknown. */
export function bucketSum(xs: Array<number | null>, b: WeekBucket): number | null {
  let s = 0;
  for (let d = b.from; d <= b.to; d++) {
    const x = xs[d];
    if (x === null || x === undefined) return null;
    s += x;
  }
  return s;
}

/** The words for an unknown run: "counts unknown 2026-10-03 to 2026-10-05 (changelog gap: ABC-12)". */
export function unknownWords(u: UnknownRun, days: ChartDay[]): string {
  const span = u.from === u.to ? days[u.from]!.date : `${days[u.from]!.date} to ${days[u.to]!.date}`;
  const what = u.what === "counts" ? "counts" : "arrivals and departures";
  const why =
    u.reason === "history_cut" ? "history cut at --history-max" : `changelog gap: ${(u.cards ?? []).join(", ")}`;
  return `${what} unknown ${span} (${why})`;
}

/** The labels every output carries: what the chart shows and what it cannot. */
export function chartNotes(f: ColumnFlow): string[] {
  const notes = [
    "cards in the scope now: cards that left it are missing from the past",
    ...(f.elsewhere
      ? [
          `${cards(f.elsewhere)} also in an earlier scope are counted there${f.elsewhereColumns.length ? `, so ${f.elsewhereColumns.join(", ")} here lack ${f.elsewhere === 1 ? "it" : "them"} on some days` : ""}`,
        ]
      : []),
  ];
  const flowOnly = f.columns.filter((c) => !c.counted && c.reason?.startsWith("the column holds"));
  if (flowOnly.length)
    notes.push(
      `${flowOnly.map((c) => c.column).join(", ")}: arrivals and departures only (cards that sat in a To Do or Done status since before the history are not read)`,
    );
  if (f.truncated) notes.push("history cut at --history-max: counts unknown, as a card left out may sit in progress");
  return notes;
}

// ---------------------------------------------------------------------------------------------
// Text for agents and JSON.

const num = (x: number | null | undefined): string => (x === null || x === undefined ? "?" : String(x));

/**
 * The chart as compact text for agents, per scope: a fixed order of lines, `key value` pairs and
 * `|` columns; day dates in the named zone, `asof` in UTC; one line per column with weekly values
 * (`?` unknown, `-` not kept); then the unknown days and the findings with their evidence.
 */
export function columnFlowText(flows: ColumnFlow[]): string {
  const L: string[] = [];
  if (!flows.length) L.push("flow none | no history was read (see the warnings)");
  for (const f of flows) {
    const n = f.days.length;
    const head = `flow ${cell(f.scopeId)}${f.scopeLabel ? ` ${cell(f.scopeLabel)}` : ""} | asof ${utcMinute(f.until)}`;
    if (!n) {
      L.push(`${head} | days none (the history is shorter than a day)`);
      continue;
    }
    L.push(
      `${head} | days ${f.days[0]!.date}..${f.days[n - 1]!.date} (${n}, each to midnight ${cell(f.timezone)}${f.days[n - 1]!.partial ? "; the last to asof" : ""}) | cards ${f.cards}${f.truncated ? ", capped" : ""}`,
    );
    for (const note of chartNotes(f)) L.push(`note ${cell(note)}`);
    const weeks = weekBuckets(n);
    const short = weeks[0]!.to - weeks[0]!.from + 1;
    L.push(
      `weeks ${weeks.length} ending ${weeks.map((w) => f.days[w.to]!.date).join(" ")}${short < RECENT_DAYS ? ` (the first has ${short} ${short === 1 ? "day" : "days"})` : ""}`,
    );
    L.push("columns: column | now | end of each week | arrived per week | left per week");
    for (const c of f.columns) {
      const ends = c.counted ? weeks.map((w) => num(c.counts[w.to])).join(" ") : "-";
      L.push(
        `  ${cell(c.column)} | ${c.counted ? num(c.counts[n - 1]) : "-"} | ${ends} | ${weeks.map((w) => num(bucketSum(c.arrived, w))).join(" ")} | ${weeks.map((w) => num(bucketSum(c.left, w))).join(" ")}`,
      );
    }
    if (!f.unknown.length) L.push("unknown none");
    for (const u of f.unknown) L.push(`unknown ${cell(unknownWords(u, f.days))}`);
    if (!f.findings.length) L.push("finding none");
    for (const x of f.findings)
      L.push(`finding ${x.kind}${x.attention ? " attention" : ""} | ${cell(x.column)} | ${cell(x.text)}`);
  }
  return `${L.join("\n")}\n`;
}

/** The rules behind the findings, for the JSON. */
export const FLOW_RULES = {
  recentDays: RECENT_DAYS,
  usualSkipDays: USUAL_SKIP_DAYS,
  minUsualDays: MIN_USUAL_DAYS,
  usualPercentiles: [USUAL_LOW_P, USUAL_HIGH_P],
  minAbove: MIN_ABOVE,
  minGrowth: MIN_GROWTH,
  minGrowthRatio: MIN_GROWTH_RATIO,
  /** Grew is flagged only when the last week's mean is above the highest count of the days before it. */
  growthAbove: "max_before",
  minWeekDays: MIN_WEEK_DAYS,
  minInflowDays: MIN_INFLOW_DAYS,
};

/** The charts as JSON (`schemaVersion: 1`): the daily series, times ISO 8601 with the zone's offset, day indexes as dates. */
export function columnFlowJson(flows: ColumnFlow[], timezone: string, warnings: string[] = []): string {
  const iso = (t: number): string => formatIsoInZone(t, timezone);
  const date = (f: ColumnFlow, d: number): string => f.days[d]!.date;
  return JSON.stringify(
    {
      schemaVersion: 1,
      timezone,
      rules: FLOW_RULES,
      scopes: flows.map((f) => ({
        scopeId: f.scopeId,
        scopeLabel: f.scopeLabel ?? null,
        historySince: iso(f.historySince),
        until: iso(f.until),
        cards: f.cards,
        elsewhere: f.elsewhere,
        truncated: f.truncated,
        completeSince: f.completeSince === undefined ? null : iso(f.completeSince),
        notes: chartNotes(f),
        days: f.days.map((d) => ({ date: d.date, start: iso(d.start), end: iso(d.end), partial: d.partial })),
        columns: f.columns,
        unknown: f.unknown.map((u) => ({ ...u, from: date(f, u.from), to: date(f, u.to) })),
        findings: f.findings.map((x) => ({
          ...x,
          ...(x.firstDays ? { firstDays: x.firstDays.map((d) => date(f, d)) } : {}),
          ...(x.lastDays ? { lastDays: x.lastDays.map((d) => date(f, d)) } : {}),
          ...(x.days ? { days: x.days.map((d) => date(f, d)) } : {}),
          ...(x.usualPeriod ? { usualPeriod: x.usualPeriod.map((d) => date(f, d)) } : {}),
        })),
      })),
      warnings,
    },
    null,
    2,
  );
}
