// When will a card be done, and is its due date at risk (feature D of the flow design). Pure, with
// no I/O. The method is look-alike cards: of the cards in the history that were still not done
// as long after entering the card's column as this card is now, when were they done? No random
// simulation and no summing of percentiles, except in the labelled "rough" fallback.

import {
  type Baseline,
  cardColumnTimes,
  flowColumns,
  inProgressColumns,
  lookAlikes,
  percentile,
  type ToDone,
} from "./flow.ts";
import { formatElapsed, zonedParts, zonedToInstant } from "./time.ts";
import { statusSteps } from "./timeinstatus.ts";
import type { BoardColumn, IssueRecord, StatusInfo } from "./types.ts";

export type ForecastMethod = "look_alike" | "rough" | "none";

/** One part of a rough forecast: a column's median time, or for the current column what is left of it. */
export interface RoughPart {
  column: string;
  seconds: number;
}

export interface Forecast {
  method: ForecastMethod;
  /** The column the card is in at `asof`. */
  column: string;
  /** Whole seconds since the card first entered `column` in its current cycle (0 when unknown). */
  elapsedSeconds: number;
  /**
   * The card is in a column that is not in progress (To Do): the forecast is of start-to-done,
   * as if work started at `asof`, so it leaves out any further wait before the start.
   */
  notStarted?: true;
  /** Look-alike cards that were done (look_alike and rough; 0 for none). */
  lookAlikes: number;
  /** Look-alike cards not done by the end of the history: they count as later than every done one. */
  stillOpen: number;
  /** Cards not done whose time so far is under `elapsedSeconds`: too recent to tell, left out. */
  censored: number;
  /** Half of the look-alikes were done by then (epoch ms); null when unknown (too many still open) or method none. */
  p50At: number | null;
  /** 85% of them by then. For rough: `asof` plus twice the rough time left, an allowance, not a percentile. */
  p85At: number | null;
  /** When p50At or p85At is null for too many still open: that percentile is later than this. */
  laterThanAt: number | null;
  /** The parts summed for a rough forecast, in board order. */
  rough?: RoughPart[];
  asof: number;
  /** What the numbers rest on, in plain words. */
  note: string;
}

export interface ForecastOptions {
  /** Look-alikes (done and still open) a look-alike forecast needs, and done cards any forecast needs. Default: the baseline's. */
  minCards?: number;
}

export const NO_HISTORY_NOTE = "not enough history to forecast";

/** The status the card is in at `at`: after the last change by then, before the first change, or now. */
function statusAt(issue: IssueRecord, at: number): string | null {
  const all = statusSteps(issue.histories, issue.created);
  const steps = all.filter((s) => s.at <= at);
  if (steps.length) return steps[steps.length - 1]!.toId;
  return all.length ? all[0]!.fromId : (issue.status?.id ?? null);
}

/**
 * A percentile of `sorted` (ascending, still-open cards as +Infinity at the end), or null when
 * the percentile falls on a still-open card: then it is later than the last done one.
 */
function percentileOrLater(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const h = ((sorted.length - 1) * p) / 100;
  return Number.isFinite(sorted[Math.ceil(h)]!) ? percentile(sorted, p) : null;
}

/**
 * Forecast when a card that is not done will be done, at `now`, from its scope's baseline (built
 * with the same columns and statuses). Null for a card that is done at `now`, or in a status on no
 * board column. The card's own entries in the baseline never count.
 *
 * In an in-progress column (look_alike): the card first entered column C in its current cycle E
 * seconds ago. The look-alikes are the baseline's cards for C that were still not done E after
 * their own first entry (`lookAlikes`). Their remaining times, from E to done, give the finish
 * estimates: now + the 50th and 85th percentile (type 7, as `percentile`).
 *
 * Still-open look-alikes (not done by the end of the history, and already past E) are counted as
 * finishing later than every done look-alike: the percentiles are taken over done + still open,
 * with the open ones at +infinity. So "85% by 3 Dec" is literally what happened to the cards
 * seen: 85% of all look-alikes, open ones included, were done that soon. When the percentile
 * falls on an open card it is unknown (null), and only "later than" the last done look-alike
 * is known (`laterThanAt`). This errs late, never early: an open card may yet finish soon, but
 * leaving it out would make the forecast too early, since the cards that take longest are the
 * ones still open. (A survival estimate such as Kaplan-Meier would use the open cards' time so
 * far, but is harder to explain; the count of open cards is always reported.) Cards not done
 * whose time so far is under E tell nothing yet and are left out (`censored`).
 *
 * Fallbacks:
 * - none: fewer than `minCards` cards done in the history with a known start (`startToDone`), or
 *   the card's column has no done card at all, or a changelog gap hides when the card entered it.
 * - rough: fewer than `minCards` look-alikes (done + still open). The time left is the sum of
 *   (a) the column's median total time minus the card's total time in it so far (over all visits
 *   in the cycle), at least 0, and (b) on a board, the medians of the in-progress columns after
 *   it in board order that have done cards. Without a board the order of statuses is unknown, so
 *   only (a) counts. p50At = now + that; p85At = now + twice that, a plain allowance.
 * - not started (a column that is not in progress, the card in a to-do status): the look-alikes
 *   are all cards started in the history, timed from their start of work (`startToDone`), as
 *   if this card started now; `notStarted` is set. Still-open cards count as above.
 */
export function forecastCard(
  issue: IssueRecord,
  b: Baseline,
  columns: BoardColumn[] | undefined,
  now: number,
  statuses: Map<string, StatusInfo>,
  o: ForecastOptions = {},
): Forecast | null {
  const minCards = o.minCards ?? b.minCards;
  const status = statusAt(issue, now);
  const category = status ? statuses.get(status)?.category : undefined;
  if (category === "done") return null;
  const cols = flowColumns(issue, columns, statuses);
  const colName = status ? cols.find((c) => c.statusIds.includes(status))?.name : undefined;
  if (colName === undefined) return null;
  const notStarted = !inProgressColumns(cols, statuses).has(colName);
  if (notStarted && category !== "new") return null;
  // The open stay; none when a gap or an unknown creation time hides when the card entered the column.
  const open = cardColumnTimes(issue, columns, now, statuses).find((t) => t.open && t.column === colName);
  const elapsedSeconds = open?.complete ? Math.max(0, Math.floor((now - open.firstEnteredAt) / 1000)) : 0;
  const others = (entries: ToDone[] | undefined): ToDone[] => (entries ?? []).filter((e) => e.issueId !== issue.id);
  const empty = { lookAlikes: 0, stillOpen: 0, censored: 0, p50At: null, p85At: null, laterThanAt: null };
  const none = (note: string): Forecast => ({
    method: "none",
    column: colName,
    elapsedSeconds,
    ...(notStarted ? { notStarted: true as const } : {}),
    ...empty,
    asof: now,
    note,
  });

  const history = others(b.startToDone);
  if (history.filter((e) => e.toDoneSeconds !== null).length < minCards) return none(NO_HISTORY_NOTE);

  const fromLookAlikes = (entries: ToDone[], elapsed: number, what: string): Forecast => {
    const l = lookAlikes(entries, elapsed);
    const sorted = [...l.remaining, ...Array<number>(l.stillOpen).fill(Number.POSITIVE_INFINITY)];
    const at = (s: number | null): number | null => (s === null ? null : now + s * 1000);
    const p50At = at(percentileOrLater(sorted, 50));
    const p85At = at(percentileOrLater(sorted, 85));
    const last = l.remaining.length ? l.remaining[l.remaining.length - 1]! : 0;
    const openNote = l.stillOpen
      ? `; ${l.stillOpen} still open, counted as later than every done one`
      : "; none still open";
    return {
      method: "look_alike",
      column: colName,
      elapsedSeconds,
      ...(notStarted ? { notStarted: true as const } : {}),
      lookAlikes: l.remaining.length,
      stillOpen: l.stillOpen,
      censored: l.censored,
      p50At,
      p85At,
      laterThanAt: p50At === null || p85At === null ? now + last * 1000 : null,
      asof: now,
      note: `${what}${openNote}${notStarted ? "; not started: as if work started now" : ""}`,
    };
  };

  if (notStarted) return fromLookAlikes(history, 0, `from ${history.length} cards started in the history`);

  if (!open?.complete) return none("changelog gap: time in the column unknown");
  const entries = others(b.toDone.get(colName));
  const l = lookAlikes(entries, elapsedSeconds);
  if (l.remaining.length + l.stillOpen >= minCards)
    return fromLookAlikes(
      entries,
      elapsedSeconds,
      `from ${l.remaining.length + l.stillOpen} cards still open ${formatElapsed(elapsedSeconds)} after entering ${colName}`,
    );

  // Rough: medians of what is left of this column and of the later in-progress columns.
  const stats = b.columns.find((c) => c.column === colName);
  if (!stats) return none(`no done card in the history went through ${colName}`);
  const rough: RoughPart[] = [{ column: colName, seconds: Math.max(0, stats.medianSeconds - open.seconds) }];
  if (columns) {
    const order = columns.map((c) => c.name);
    const here = order.indexOf(colName);
    for (const c of b.columns)
      if (order.indexOf(c.column) > here) rough.push({ column: c.column, seconds: c.medianSeconds });
  }
  const left = rough.reduce((a, p) => a + p.seconds, 0);
  return {
    method: "rough",
    column: colName,
    elapsedSeconds,
    lookAlikes: l.remaining.length,
    stillOpen: l.stillOpen,
    censored: l.censored,
    p50At: now + left * 1000,
    p85At: now + 2 * left * 1000,
    laterThanAt: null,
    rough,
    asof: now,
    note: `rough: only ${l.remaining.length + l.stillOpen} look-alike cards; sum of medians: ${rough
      .map((p, i) => (i === 0 ? `${p.column} (what is left)` : p.column))
      .join(" + ")}${columns ? "" : " (no board: later statuses not counted)"}; p85 is twice the time left`,
  };
}

export type DueRiskKind = "on_track" | "at_risk" | "likely_late" | "overdue" | "unknown";

export interface DueRisk {
  risk: DueRiskKind;
  /** The due date as Jira gives it (YYYY-MM-DD). */
  dueDate: string;
  /** The end of the due day in the zone (epoch ms): the start of the next day there. Done before it is on time. */
  dueAt: number;
  /** Why, in a few words: "due before p85". */
  reason: string;
}

/** The end of calendar day `YYYY-MM-DD` in `timeZone`: the first instant of the next day there. Null for any other text. */
export function endOfDueDay(dueDate: string, timeZone: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dueDate.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  return zonedToInstant(y, mo, d + 1, 0, 0, 0, timeZone);
}

/**
 * The risk to a card's due date, from its forecast. The due date is a calendar day, read in
 * `timeZone` (the Jira profile's zone): a card done any time that day is on time, so the due
 * moment is the end of the day (`endOfDueDay`). Null without a forecast (the card is done) or due date.
 * - overdue: the due moment is already past at the forecast's `asof`;
 * - unknown: method none (or a due date that is not a calendar day);
 * - likely_late: the due moment is before the p50 finish (or the p50 is unknown, later than a
 *   moment already past the due one);
 * - at_risk: before the p85 finish, or the p85 is unknown (too many look-alikes still open);
 * - on_track: otherwise.
 * A later due date never gives a higher risk.
 */
export function dueRisk(forecast: Forecast | null, dueDate: string | null, timeZone: string): DueRisk | null {
  if (!forecast || !dueDate) return null;
  const dueAt = endOfDueDay(dueDate, timeZone);
  const r = (risk: DueRiskKind, reason: string, at = dueAt ?? 0): DueRisk => ({ risk, dueDate, dueAt: at, reason });
  if (dueAt === null) return r("unknown", "due date is not a calendar day");
  if (forecast.asof >= dueAt) return r("overdue", "due day is over");
  if (forecast.method === "none") return r("unknown", forecast.note);
  const { p50At, p85At, laterThanAt } = forecast;
  if (p50At === null ? laterThanAt !== null && dueAt < laterThanAt : dueAt < p50At)
    return r("likely_late", p50At === null ? "due before p50 (p50 unknown, later still)" : "due before p50");
  if (p85At === null) return r("at_risk", "p85 unknown: too many look-alikes still open");
  if (dueAt < p85At) return r("at_risk", "due before p85");
  return r("on_track", "due after p85");
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "30 Nov" in the zone. */
function shortDay(t: number, timeZone: string): string {
  const p = zonedParts(t, timeZone);
  return `${p.day} ${MONTHS[p.month - 1]}`;
}

/** A day of a forecast in words: "30 Nov", or "after 2 Dec" when it is unknown. */
function when(t: number | null, f: Forecast, timeZone: string): string {
  if (t !== null) return shortDay(t, timeZone);
  return f.laterThanAt === null ? "unknown" : `after ${shortDay(f.laterThanAt, timeZone)}`;
}

/**
 * The forecast in one sentence, dates in `timeZone`: "Of 41 cards still open 10d after entering
 * Review, half were done by 30 Nov and 85% by 3 Dec (6 are still open)". Never "will".
 */
export function forecastPhrase(f: Forecast, timeZone: string): string {
  if (f.method === "none")
    return f.note === NO_HISTORY_NOTE ? "Not enough history to forecast" : `No forecast: ${f.note}`;
  if (f.method === "rough")
    return `Rough estimate from usual times, too few look-alike cards (${f.lookAlikes + f.stillOpen}): about ${when(f.p50At, f, timeZone)}, allow until ${when(f.p85At, f, timeZone)}`;
  const n = f.lookAlikes + f.stillOpen;
  // An unknown percentile: by the last done look-alike (laterThanAt), fewer cards than that share were done.
  const last = shortDay(f.laterThanAt ?? f.asof, timeZone);
  const half =
    f.p50At === null ? `fewer than half were done by ${last}` : `half were done by ${shortDay(f.p50At, timeZone)}`;
  const most =
    f.p50At === null
      ? ""
      : f.p85At === null
        ? ` and fewer than 85% by ${last}`
        : ` and 85% by ${shortDay(f.p85At, timeZone)}`;
  const open = f.stillOpen ? ` (${f.stillOpen} ${f.stillOpen === 1 ? "is" : "are"} still open)` : "";
  const of = f.notStarted
    ? `Not started. If it starts now: of ${n} cards that started`
    : `Of ${n} cards still open ${formatElapsed(f.elapsedSeconds)} after entering ${f.column}`;
  return `${of}, ${half}${most}${open}`;
}

/** The due date and its risk in words: "due 1 Dec; likely done 30 Nov to 3 Dec: at risk". Never "will miss". */
export function duePhrase(risk: DueRisk, f: Forecast, timeZone: string): string {
  // The due day is a calendar day: shown as given, not moved by the zone.
  const [, mo, d] = risk.dueDate.split("-").map(Number);
  const due = mo && d ? `due ${d} ${MONTHS[mo - 1]}` : `due ${risk.dueDate}`;
  const words: Record<DueRiskKind, string> = {
    on_track: "on track",
    at_risk: "at risk",
    likely_late: "likely late",
    overdue: "overdue",
    unknown: "risk unknown",
  };
  if (risk.risk === "overdue") return `${due}; overdue`;
  if (risk.risk === "unknown")
    return `${due}; ${f.method === "none" ? "not enough history to tell" : risk.reason}: ${words.unknown}`;
  const verb = `${f.method === "rough" ? "roughly" : "likely"} done`;
  const range =
    f.p50At === null
      ? `${verb} ${when(null, f, timeZone)}`
      : `${verb} ${when(f.p50At, f, timeZone)} to ${when(f.p85At, f, timeZone)}`;
  return `${due}; ${range}: ${words[risk.risk]}`;
}
