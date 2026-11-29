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
import { sanitize } from "./render/ansi.ts";
import { formatElapsed, zonedParts, zonedToInstant } from "./time.ts";
import { statusSteps } from "./timeinstatus.ts";
import type { BoardColumn, IssueRecord, StatusInfo } from "./types.ts";
import { CALENDAR } from "./workingtime.ts";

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
   * The card is in a column that is not in progress (To Do) and never was in an in-progress
   * column in its current cycle: the forecast is of start-to-done, as if work started at `asof`,
   * so it leaves out any further wait before the start.
   */
  notStarted?: true;
  /** The same forecast, for a card moved back to a to-do column after work started in this cycle. */
  backInToDo?: true;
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
  /**
   * When p50At or p85At is null for too many still open: the last done look-alike's finish. Every
   * done look-alike was done by then, the open ones not ("only 5 of 10 were done by 30 Nov").
   */
  laterThanAt: number | null;
  /**
   * The earliest the p50 can be: the same type-7 percentile with each still-open look-alike
   * placed at the time it has been seen open past the elapsed time (openSeconds - E) instead of
   * at +infinity. It is known to take at least that long, so its finish, and so the percentile,
   * cannot be earlier. Together with p50At (the latest, open cards at +infinity, null when it
   * falls on one) it is an interval that holds whatever the open cards do. With no open
   * look-alike, and for rough, it equals p50At. Null only for method none.
   */
  p50LowAt: number | null;
  /** The same for p85At. */
  p85LowAt: number | null;
  /** The parts summed for a rough forecast, in board order. */
  rough?: RoughPart[];
  asof: number;
  /** What the numbers rest on, in plain words. */
  note: string;
  /**
   * Only in working time: the times were found by adding working time, so one exactly at
   * midnight is the end of the working day before, and shows as that day (see `shortDay`).
   */
  working?: true;
}

export interface ForecastOptions {
  /** Look-alikes (done and still open) a look-alike forecast needs, and done cards any forecast needs. Default: the baseline's. */
  minCards?: number;
}

export const NO_HISTORY_NOTE = "not enough history to forecast";

/** The status the card is in at `at`: after the last change by then, before the first change, or now. */
export function statusAt(issue: IssueRecord, at: number): string | null {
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
 * with the same columns and statuses). Null for a card that is done at `now`, in a status on no
 * board column, or in a column that is not in progress while its status is not a to-do one. The
 * card's own entries in the baseline never count.
 *
 * In an in-progress column (look_alike): the card first entered column C in its current cycle E
 * seconds ago (`now - firstEnteredAt`, not its total time in C). The look-alikes are the
 * baseline's cards for C that were still not done E after their own first entry (`lookAlikes`).
 * Their remaining times, from E to done, give the finish estimates: now + the 50th and 85th
 * percentile (type 7, as `percentile`).
 *
 * Still-open look-alikes (not done by the end of the history, and already past E) are counted as
 * finishing later than every done look-alike: the percentiles are taken over done + still open,
 * with the open ones at +infinity. So "85% by 3 Dec" is literally what happened to the cards
 * seen: 85% of all look-alikes, open ones included, were done that soon. When the percentile
 * falls on an open card it is unknown (null), and only "later than" the last done look-alike
 * is known (`laterThanAt`). Among the look-alikes it uses this errs late, never early: an open
 * card may yet finish soon, but leaving it out would make the forecast too early, since the cards
 * that take longest are the ones still open. (A survival estimate such as Kaplan-Meier would use
 * the open cards' time so far, but is harder to explain; the count of open cards is always
 * reported.)
 * An open card counts only when it reached E within the history, after `since`
 * (firstEnteredAt + E > since), the period the done cards come from: a card abandoned in the
 * column long ago would otherwise count against every forecast. Done cards are kept whenever
 * they were done in the history, even if they reached E before `since`, so this filter can make
 * the forecast a little early: an old open card is dropped while an old card that finished late
 * stays. So the forecast errs late only for the look-alikes it keeps, not overall. Cards not done
 * whose time so far is under E tell nothing yet and are left out (`censored`).
 *
 * Fallbacks:
 * - none: fewer than `minCards` cards done in the history with a known start (`startToDone`);
 *   the card's column has no done card at all; a changelog gap hides when the card entered it;
 *   or too few look-alikes while the card's total time in the column is already at or past the
 *   column's median (a sum of medians would say "done now", which the history does not support).
 * - rough: fewer than `minCards` look-alikes (done + still open), the card still under the
 *   column's median. The time left is the sum of (a) the column's median total time minus the
 *   card's total time in it so far (over all visits in the cycle), and (b) on a board, the
 *   medians of the in-progress columns after it in board order that have done cards. Without a
 *   board the order of statuses is unknown, so only (a) counts. p50At = now + that; p85At =
 *   now + twice that, a plain allowance.
 * - to-do column (the card in a to-do status): the look-alikes are all cards started in the
 *   history, timed from their start of work (`startToDone`), as if this card started now. Sets
 *   `notStarted`, or `backInToDo` when the card was in an in-progress column earlier in the cycle.
 *   Still-open cards count as above.
 *
 * Clock: every duration (elapsed, the look-alikes' times, what is left) is measured with the
 * baseline's clock (`b.clock`, calendar time when absent), and the finish times are that much
 * working time after `now`, converted back to instants: with Mon to Fri, 3 working days after a
 * Friday noon is Wednesday noon.
 */
export function forecastCard(
  issue: IssueRecord,
  b: Baseline,
  columns: BoardColumn[] | undefined,
  now: number,
  statuses: Map<string, StatusInfo>,
  o: ForecastOptions = {},
): Forecast | null {
  const f = forecastOn(issue, b, columns, now, statuses, o);
  return f && b.clock?.working ? { ...f, working: true } : f;
}

function forecastOn(
  issue: IssueRecord,
  b: Baseline,
  columns: BoardColumn[] | undefined,
  now: number,
  statuses: Map<string, StatusInfo>,
  o: ForecastOptions,
): Forecast | null {
  const minCards = o.minCards ?? b.minCards;
  const clock = b.clock ?? CALENDAR;
  /** The instant `s` seconds of the clock's time after now. */
  const after = (s: number): number => clock.add(now, s * 1000);
  const status = statusAt(issue, now);
  const category = status ? statuses.get(status)?.category : undefined;
  if (category === "done") return null;
  const cols = flowColumns(issue, columns, statuses);
  const colName = status ? cols.find((c) => c.statusIds.includes(status))?.name : undefined;
  if (colName === undefined) return null;
  const progress = inProgressColumns(cols, statuses);
  const toDo = !progress.has(colName);
  if (toDo && category !== "new") return null;
  const times = cardColumnTimes(issue, columns, now, statuses, clock);
  const flag = !toDo
    ? {}
    : times.some((t) => progress.has(t.column))
      ? { backInToDo: true as const }
      : { notStarted: true as const };
  // The open stay; none when a gap or an unknown creation time hides when the card entered the column.
  const open = times.find((t) => t.open && t.column === colName);
  const elapsedSeconds = open?.complete ? Math.max(0, Math.floor(clock.between(open.firstEnteredAt, now) / 1000)) : 0;
  /**
   * Other cards' entries; open ones only when they reached `elapsed` after the history's start:
   * entered + elapsed > since, on the clock's time line, where entered = until - openSeconds.
   */
  const historyMs = clock.between(b.since, b.until);
  const others = (entries: ToDone[] | undefined, elapsed: number): ToDone[] =>
    (entries ?? []).filter(
      (e) =>
        e.issueId !== issue.id &&
        (e.toDoneSeconds !== null || historyMs - (e.openSeconds ?? 0) * 1000 + elapsed * 1000 > 0),
    );
  const empty = {
    lookAlikes: 0,
    stillOpen: 0,
    censored: 0,
    p50At: null,
    p85At: null,
    laterThanAt: null,
    p50LowAt: null,
    p85LowAt: null,
  };
  const none = (note: string): Forecast => ({
    method: "none",
    column: colName,
    elapsedSeconds,
    ...flag,
    ...empty,
    asof: now,
    note,
  });

  const history = others(b.startToDone, 0);
  if (history.filter((e) => e.toDoneSeconds !== null).length < minCards) return none(NO_HISTORY_NOTE);

  const fromLookAlikes = (entries: ToDone[], elapsed: number, what: string): Forecast => {
    const l = lookAlikes(entries, elapsed);
    const sorted = [...l.remaining, ...Array<number>(l.stillOpen).fill(Number.POSITIVE_INFINITY)];
    const at = (s: number | null): number | null => (s === null ? null : after(s));
    const p50At = at(percentileOrLater(sorted, 50));
    const p85At = at(percentileOrLater(sorted, 85));
    const last = l.remaining.length ? l.remaining[l.remaining.length - 1]! : 0;
    // Lower bounds: each still-open look-alike (seen open at least `elapsed`) at its time seen open past it.
    const openFor = entries.flatMap((e) =>
      e.toDoneSeconds === null && (e.openSeconds ?? 0) >= elapsed ? [(e.openSeconds ?? 0) - elapsed] : [],
    );
    const low = [...l.remaining, ...openFor].sort((a, b) => a - b);
    const lowAt = (p: number): number => after(percentile(low, p));
    const unknown = p50At === null || p85At === null;
    const laterThanAt = unknown ? after(last) : null;
    const openNote = l.stillOpen
      ? `; ${l.stillOpen} still open, counted as later than every done one`
      : "; none still open";
    const toDoNote = flag.notStarted
      ? "; not started: as if work started now"
      : flag.backInToDo
        ? `; back in ${colName}: as if work started again now`
        : "";
    return {
      method: "look_alike",
      column: colName,
      elapsedSeconds,
      ...flag,
      lookAlikes: l.remaining.length,
      stillOpen: l.stillOpen,
      censored: l.censored,
      p50At,
      p85At,
      laterThanAt,
      p50LowAt: lowAt(50),
      p85LowAt: lowAt(85),
      asof: now,
      note: `${what}${openNote}${toDoNote}`,
    };
  };

  if (toDo) return fromLookAlikes(history, 0, `from ${history.length} cards started in the history`);

  if (!open?.complete) return none("changelog gap: time in the column unknown");
  const entries = others(b.toDone.get(colName), elapsedSeconds);
  const l = lookAlikes(entries, elapsedSeconds);
  if (l.remaining.length + l.stillOpen >= minCards)
    return fromLookAlikes(
      entries,
      elapsedSeconds,
      `from ${l.remaining.length + l.stillOpen} cards still open ${formatElapsed(elapsedSeconds, clock.dayMs / 1000)} after entering ${colName}`,
    );

  // Rough: medians of what is left of this column and of the later in-progress columns.
  const stats = b.columns.find((c) => c.column === colName);
  if (!stats) return none(`no done card in the history went through ${colName}`);
  if (open.seconds >= stats.medianSeconds)
    return {
      ...none(`already past the usual time in ${colName}; too few look-alike cards to forecast`),
      lookAlikes: l.remaining.length,
      stillOpen: l.stillOpen,
      censored: l.censored,
    };
  const rough: RoughPart[] = [{ column: colName, seconds: stats.medianSeconds - open.seconds }];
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
    p50At: after(left),
    p85At: after(2 * left),
    laterThanAt: null,
    p50LowAt: after(left),
    p85LowAt: after(2 * left),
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
  /**
   * The end of the due day in the zone (epoch ms): the first instant of the next day there. Done
   * by it, that instant included, is on time (see `dueRisk`). Null for a due date that is not a calendar day.
   */
  dueAt: number | null;
  /** Why, in a few words: "due before p85". */
  reason: string;
}

/**
 * The end of calendar day `YYYY-MM-DD` in `timeZone`: the first instant of the next day there.
 * Where daylight saving skips midnight (America/Santiago, Havana, Asuncion, Beirut), the next day
 * begins at the jump, say 01:00, which is what this gives. Null for any other text.
 */
export function endOfDueDay(dueDate: string, timeZone: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dueDate.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null;
  // The day after, as a comparable number, and the local day of an instant.
  const next = new Date(Date.UTC(y, mo - 1, d + 1));
  const nextKey = next.getUTCFullYear() * 10_000 + (next.getUTCMonth() + 1) * 100 + next.getUTCDate();
  const dayKey = (t: number): number => {
    const p = zonedParts(t, timeZone);
    return p.year * 10_000 + p.month * 100 + p.day;
  };
  const guess = zonedToInstant(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), 0, 0, 0, timeZone);
  // A skipped midnight makes the guess fall in the due day (or a repeated one, late). Look in 15
  // minute steps from 3 hours before for the first instant in the next day, then to the millisecond.
  const STEP = 15 * 60_000;
  let hi = guess - 12 * STEP;
  if (dayKey(hi) >= nextKey) return guess; // no real zone: 3 hours before midnight is the day before
  while (dayKey(hi) < nextKey) hi += STEP;
  let lo = hi - STEP;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKey(mid) >= nextKey) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * The risk to a card's due date, from its forecast. The due date is a calendar day, read in
 * `timeZone` (the Jira profile's zone): a card done any time that day is on time, so the due
 * moment is the end of the day (`endOfDueDay`). Null without a forecast (the card is done) or due date.
 *
 * Each percentile lies in an interval that holds whatever the still-open look-alikes do: from
 * its earliest possible value (`p50LowAt`, open cards at their time seen open) to its latest
 * (`p50At`, open cards at +infinity; null when that is unknown). One rule over both:
 * - overdue: the due moment is already past at the forecast's `asof`;
 * - likely_late: the due moment is before the earliest possible p50;
 * - at_risk: otherwise, before the earliest possible p85;
 * - on_track: otherwise, the p85 is known and the due moment at or after it;
 * - unknown: otherwise (the p85 could fall either side of the due moment), and for method none
 *   or a due date that is not a calendar day.
 * With no still-open look-alike both ends are equal, so this is the plain comparison with the
 * p50 and the p85. A later due date never gives a higher risk (unknown lies between at_risk and
 * on_track).
 */
export function dueRisk(forecast: Forecast | null, dueDate: string | null, timeZone: string): DueRisk | null {
  if (!forecast || !dueDate) return null;
  const dueAt = endOfDueDay(dueDate, timeZone);
  const r = (risk: DueRiskKind, reason: string): DueRisk => ({ risk, dueDate, dueAt, reason });
  if (dueAt === null) return r("unknown", "due date is not a calendar day");
  if (forecast.asof >= dueAt) return r("overdue", "due day is over");
  if (forecast.method === "none" || forecast.p50LowAt === null || forecast.p85LowAt === null)
    return r("unknown", "no forecast");
  const { p50At, p85At, p50LowAt, p85LowAt } = forecast;
  const rough = forecast.method === "rough";
  if (dueAt < p50LowAt)
    return r(
      "likely_late",
      rough
        ? "due before the rough estimate"
        : p50LowAt === p50At
          ? "due before p50"
          : "due before the earliest possible p50",
    );
  if (dueAt < p85LowAt)
    return r(
      "at_risk",
      rough
        ? "due before the rough allowance"
        : p85LowAt === p85At
          ? "due before p85"
          : "due before the earliest possible p85",
    );
  if (p85At !== null && dueAt >= p85At) return r("on_track", rough ? "due after the rough allowance" : "due after p85");
  return r("unknown", "comparable cards still open: p85 could be before or after the due day");
}

/**
 * The risk to the due date of an open card with no forecast (its status is on no board column):
 * overdue once the due day is over at `now`, otherwise unknown. Never at risk or on track, which
 * need a forecast.
 */
export function dueWithoutForecast(dueDate: string, now: number, timeZone: string): { risk: DueRisk; message: string } {
  const dueAt = endOfDueDay(dueDate, timeZone);
  const over = dueAt !== null && now >= dueAt;
  const risk: DueRisk = over
    ? { risk: "overdue", dueDate, dueAt, reason: "due day is over" }
    : { risk: "unknown", dueDate, dueAt, reason: "no forecast: status on no board column" };
  return { risk, message: `${dueWords(dueDate)}; ${over ? "overdue" : "no forecast: risk unknown"}` };
}

/** "due 6 Dec": the due day as given, not moved by the zone. */
function dueWords(dueDate: string): string {
  const [, mo, d] = dueDate.split("-").map(Number);
  return mo && d && MONTHS[mo - 1] ? `due ${d} ${MONTHS[mo - 1]}` : `due ${clean(dueDate)}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/**
 * "30 Nov" in the zone. In working time (`working`), a time exactly at midnight closes the day
 * before: done by the end of Monday is "by 30 Nov" (the Monday), not the Tuesday.
 */
function shortDay(t: number, timeZone: string, working?: true): string {
  let p = zonedParts(t, timeZone);
  if (working && p.hour === 0 && p.minute === 0 && p.second === 0 && t % 1000 === 0) p = zonedParts(t - 1, timeZone);
  return `${p.day} ${MONTHS[p.month - 1]}`;
}

/** A Jira-supplied name safe in one line of text: no line breaks, escape sequences or control characters. */
const clean = (s: string): string => sanitize(s, true).replace(/\s+/g, " ").trim();

/**
 * The forecast in one sentence, dates in `timeZone`: "Of 41 cards still open 10d after entering
 * Review, half were done by 30 Nov and about 85% by 3 Dec (6 still open)". "About": with the
 * type-7 interpolation, at 10 cards "85%" means 8 of them (rank 7.65). "Half" is always true:
 * at least half the cards lie on each side of the interpolated median. When a percentile is
 * unknown it gives counts, which are always true: "only 5 of 10 were done by 30 Nov (5 still
 * open)". Never "will". Column names are sanitised here.
 */
export function forecastPhrase(f: Forecast, timeZone: string, daySeconds?: number): string {
  if (f.method === "none")
    return f.note === NO_HISTORY_NOTE ? "Not enough history to forecast" : `No forecast: ${clean(f.note)}`;
  if (f.method === "rough") {
    const [a, b] = [shortDay(f.p50At!, timeZone, f.working), shortDay(f.p85At!, timeZone, f.working)];
    return `Rough estimate from usual times, too few look-alike cards (${f.lookAlikes + f.stillOpen}): about ${a}${a === b ? "" : `, allow until ${b}`}`;
  }
  const n = f.lookAlikes + f.stillOpen;
  const open = f.stillOpen ? ` (${f.stillOpen} still open)` : "";
  // An unknown percentile: every done look-alike was done by laterThanAt, the open ones not.
  const counts = f.lookAlikes
    ? `only ${f.lookAlikes} of ${n} were done by ${f.laterThanAt === null ? shortDay(f.asof, timeZone) : shortDay(f.laterThanAt, timeZone, f.working)}`
    : `none of ${n} is done yet`;
  if (!f.lookAlikes) return `${ofPhrase(f, n, daySeconds)}, ${counts} (all still open)`;
  const said =
    f.p50At === null
      ? counts
      : `half were done by ${shortDay(f.p50At, timeZone, f.working)}${f.p85At === null ? `, and ${counts}` : ` and about 85% by ${shortDay(f.p85At, timeZone, f.working)}`}`;
  return `${ofPhrase(f, n, daySeconds)}, ${said}${open}`;
}

function ofPhrase(f: Forecast, n: number, daySeconds?: number): string {
  const column = clean(f.column);
  return f.notStarted
    ? `Not started. If it starts now: of ${n} cards that started`
    : f.backInToDo
      ? `Back in ${column}. If it starts again now: of ${n} cards that started`
      : `Of ${n} cards still open ${formatElapsed(f.elapsedSeconds, daySeconds)} after entering ${column}`;
}

/**
 * The due date and its risk in words, each part literally true for the interval rule of
 * `dueRisk`. With no still-open look-alike (both ends equal): "due 1 Dec; likely done 30 Nov to
 * 3 Dec: at risk", or "likely done 1 Dec" when both fall on one day. Otherwise it states the
 * bounds that decided: "half the comparable cards took until 27 Nov or later, the slowest of them
 * until 3 Dec or later: at risk". "The slowest of them", not "the slowest 15%": at 14 cards the
 * cards at or above the interpolated 85th percentile are 2, under 15%. Never "will miss".
 * A time exactly at `dueAt` (midnight after the due day) is on time, so it shows as the due day.
 * Sanitised here.
 */
export function duePhrase(risk: DueRisk, f: Forecast, timeZone: string): string {
  // The due day is a calendar day: shown as given, not moved by the zone.
  const [, mo, d] = risk.dueDate.split("-").map(Number);
  const due = dueWords(risk.dueDate);
  const words: Record<DueRiskKind, string> = {
    on_track: "on track",
    at_risk: "at risk",
    likely_late: "likely late",
    overdue: "overdue",
    unknown: "risk unknown",
  };
  if (risk.risk === "overdue") return `${due}; overdue`;
  const day = (t: number | null): string =>
    t === null
      ? "-"
      : t === risk.dueAt && mo && d && MONTHS[mo - 1]
        ? `${d} ${MONTHS[mo - 1]}`
        : shortDay(t, timeZone, f.working);
  if (f.method === "none" || risk.dueAt === null) {
    const why =
      f.method !== "none"
        ? "not a calendar day"
        : f.note === NO_HISTORY_NOTE
          ? "not enough history to tell"
          : "no forecast";
    return `${due}; ${why}: ${words.unknown}`;
  }
  const slowest = `the slowest comparable cards took until ${day(f.p85LowAt)} or later`;
  if (risk.risk === "unknown")
    return `${due}; ${slowest}; comparable cards are still open, so it could go either way: ${words.unknown}`;
  const exact = f.p50LowAt === f.p50At && f.p85LowAt === f.p85At;
  let said: string;
  if (exact) {
    const verb = `${f.method === "rough" ? "roughly" : "likely"} done`;
    const [a, b] = [day(f.p50At), day(f.p85At)];
    said = a === b ? `${verb} ${a}` : `${verb} ${a} to ${b}`;
  } else if (risk.risk === "likely_late") said = `half the comparable cards took until ${day(f.p50LowAt)} or later`;
  else if (risk.risk === "at_risk")
    said = `half the comparable cards took until ${day(f.p50LowAt)} or later, the slowest of them until ${day(f.p85LowAt)} or later`;
  // on_track: the p85 is known with the open cards counted as not done, so about 85% were done by it.
  else said = `about 85% of the comparable cards were done by ${day(f.p85At)}`;
  return `${due}; ${said}: ${words[risk.risk]}`;
}
