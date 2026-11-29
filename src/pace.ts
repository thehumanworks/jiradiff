// The scope's pace (`jiradiff pace`): from the scope's cards done per whole week in the history,
// how many cards finish by a date (a count range) and when N cards are done (a date range). With
// neither question asked: the counts for the next 2, 4 and 8 weeks, and the dates for the cards
// open now. Pure, with no I/O: the reads are in service.ts.
//
// The model is the one risk per epic uses (pacemath.ts), at scope level: weekly done counts taken
// as Poisson with a rate drawn from Gamma(done + 0.5, weeks), exact, no sampling. Always a range,
// never one number; "unknown" with the reason when the evidence is too thin or a read failed or
// was cut. It says what Jira recorded, never why.
//
// Named `pace`, not `forecast`: `forecast` is already the per-card due-date forecast (the
// `forecast` pseudo-field, and the forecast line of `jiradiff explain`).

import { doneTime, dayText, historyText, workStart } from "./epics.ts";
import { cell, utcMinute } from "./explain.ts";
import { UsageError } from "./errors.ts";
import { endOfDueDay } from "./forecast.ts";
import { dispersion, MAX_WEEKS, MIN_DONE, MIN_WEEKS, paceWeeks, WEEK, widenedCards, widenedWeeks } from "./pacemath.ts";
import { formatIsoInZone, zonedParts } from "./time.ts";
import type { IssueRecord, StatusInfo } from "./types.ts";

/** The default questions: cards done in the next 2, 4 and 8 weeks. */
export const DEFAULT_HORIZONS = [2, 4, 8];
/** The most cards `--cards` takes. */
export const MAX_CARDS = 100_000;
const DAY = 86_400_000;

export interface PaceInput {
  scopeId: string;
  scopeLabel?: string;
  /** Now: the open cards are read as they are now, so a past --until is refused. */
  until: number;
  /** The Jira profile's zone: dates are shown there. */
  timeZone: string;
  statuses: Map<string, StatusInfo>;
  /** The scope's cards in the history read (its own: a card in two scopes counts in the first); null when there is none. */
  history: { since: number; issues: IssueRecord[]; truncated: boolean } | null;
  /** The scope's open cards now (standard cards: no sub-tasks, no epics); null when not known. */
  open: number | null;
  /** Why `open` is null: the read "failed" or was "truncated". */
  openRead?: "failed" | "truncated";
  /** "How many cards finish by": instants after `until`. Default: DEFAULT_HORIZONS weeks, when `cards` is not given either. */
  by?: number[];
  /** "When are N cards done". Default: the open cards, when `by` is not given either. */
  cards?: number[];
}

/** Cards done between `until` and `at`: from the 15% value to the 85% value, the middle the 50% one. */
export interface CountRange {
  at: number;
  /** Weeks from `until` (not always whole). */
  weeks: number;
  /** "2w" for a default horizon, else null. */
  label: string | null;
  p15: number | null;
  p50: number | null;
  p85: number | null;
  /** Why there is no range; null when there is one. */
  reason: string | null;
}

/** When `cards` cards are done: weeks from `until` by which 15%, half and 85% of the futures had; null beyond MAX_WEEKS. */
export interface DateRange {
  /** Null when the open cards were not known. */
  cards: number | null;
  /** "asked" (--cards), or "open" (the cards open now). */
  source: "asked" | "open";
  p15Weeks: number | null;
  p50Weeks: number | null;
  p85Weeks: number | null;
  p15At: number | null;
  p50At: number | null;
  p85At: number | null;
  reason: string | null;
}

export interface ScopePace {
  scopeId: string;
  scopeLabel?: string;
  until: number;
  /** The history's start; null without a history. */
  historySince: number | null;
  method: "pace" | "none";
  /** Why no range at all, in words; null when the pace is known. */
  reason: string | null;
  /** Whole weeks of the history; null without a history. */
  historyWeeks: number | null;
  /** Whole weeks the pace is taken over (from the first whole week after the scope's first card started); null when the history is not known whole. */
  weeks: number | null;
  /** Cards done in those weeks; null when the history is not known whole. */
  done: number | null;
  /** Cards done per week, oldest first (`weeks` of them, the last one ending at `until`); null when not known whole. */
  weekly: number[] | null;
  /** The scope's open cards now; null when not known. */
  openCards: number | null;
  /** Σ(x − m)² / m over the weekly counts (about χ²(weeks − 1) under Poisson); null without them. */
  dispersion: number | null;
  /** The 99% value of χ²(weeks − 1) that `dispersion` is held against; null without it. */
  dispersionLimit: number | null;
  /** The weekly counts vary more than Poisson allows: the ranges are widened by `widenedBy` (φ = dispersion / (weeks − 1)). */
  widened: boolean;
  widenedBy: number | null;
  counts: CountRange[];
  dates: DateRange[];
}

/** The scope's pace and the answers to its questions. See the file comment and pacemath.ts. */
export function scopePace(o: PaceInput): ScopePace {
  const h = o.history;
  const cards = (h?.issues ?? []).filter((i) => i.hierarchyLevel === undefined || i.hierarchyLevel === 0);
  const doneAt: number[] = [];
  let workSince: number | null = null;
  for (const i of cards) {
    const at = doneTime(i, o.until, o.statuses);
    if (at !== null && h && at > h.since) doneAt.push(at);
    const s = workStart(i, o.statuses);
    if (s !== null && s <= o.until) workSince = Math.min(workSince ?? s, s);
  }
  const w = h ? paceWeeks(doneAt, workSince, h.since, o.until) : { historyWeeks: 0, weeks: 0, done: 0 };
  const whole = h !== null && !h.truncated;
  const weekly = whole
    ? Array.from(
        { length: w.weeks },
        (_, k) =>
          doneAt.filter((t) => t <= o.until - (w.weeks - 1 - k) * WEEK && t > o.until - (w.weeks - k) * WEEK).length,
      )
    : null;
  let reason: string | null = null;
  if (!h) reason = "no history was read";
  else if (h.truncated) reason = "history read cut at --history-max: the done counts are too low";
  else if (w.historyWeeks < MIN_WEEKS)
    reason = `history too short: ${w.historyWeeks} whole ${w.historyWeeks === 1 ? "week" : "weeks"} (needs ${MIN_WEEKS})`;
  else if (workSince === null) reason = "none of the scope's cards started in the history";
  else if (w.weeks < MIN_WEEKS) reason = `the scope's first card started under ${MIN_WEEKS} whole weeks ago`;
  else if (w.done < MIN_DONE)
    reason = `only ${w.done} ${w.done === 1 ? "card" : "cards"} done in ${w.weeks}w (needs ${MIN_DONE})`;
  const disp = weekly && !reason ? dispersion(weekly) : null;
  const phi = disp?.phi ?? 1;

  const asked = Boolean(o.by?.length || o.cards?.length);
  const by = o.by?.length ? o.by : asked ? [] : DEFAULT_HORIZONS.map((k) => o.until + k * WEEK);
  const counts: CountRange[] = by.map((at) => {
    const weeks = (at - o.until) / WEEK;
    const label = !o.by?.length && Number.isInteger(weeks) ? `${weeks}w` : null;
    if (reason) return { at, weeks, label, p15: null, p50: null, p85: null, reason };
    try {
      const [p15, p50, p85] = widenedCards(w.done, w.weeks, weeks, phi);
      return { at, weeks, label, p15, p50, p85, reason: null };
    } catch (err) {
      return { at, weeks, label, p15: null, p50: null, p85: null, reason: (err as Error).message };
    }
  });

  const openReason =
    o.open !== null
      ? null
      : o.openRead === "truncated"
        ? "open-card read cut at --history-max: the open count is too low"
        : "the open cards could not be read";
  const wanted: Array<{ cards: number | null; source: "asked" | "open" }> = o.cards?.length
    ? o.cards.map((n) => ({ cards: n, source: "asked" }))
    : asked
      ? []
      : [{ cards: o.open, source: "open" }];
  const dates: DateRange[] = wanted.map(({ cards: n, source }) => {
    const none = { p15Weeks: null, p50Weeks: null, p85Weeks: null, p15At: null, p50At: null, p85At: null };
    // Both unknown: both reasons.
    if (n === null) return { cards: null, source, ...none, reason: reason ? `${reason}; ${openReason}` : openReason };
    if (reason) return { cards: n, source, ...none, reason };
    const [a, b, c] = widenedWeeks(w.done, w.weeks, n, phi);
    const at = (k: number | null | undefined): number | null =>
      k === null || k === undefined ? null : o.until + k * WEEK;
    return {
      cards: n,
      source,
      p15Weeks: a ?? null,
      p50Weeks: b ?? null,
      p85Weeks: c ?? null,
      p15At: at(a),
      p50At: at(b),
      p85At: at(c),
      reason: null,
    };
  });

  return {
    scopeId: o.scopeId,
    ...(o.scopeLabel ? { scopeLabel: o.scopeLabel } : {}),
    until: o.until,
    historySince: h?.since ?? null,
    method: reason ? "none" : "pace",
    reason,
    historyWeeks: h ? w.historyWeeks : null,
    weeks: whole ? w.weeks : null,
    done: whole ? w.done : null,
    weekly,
    openCards: o.open,
    dispersion: disp?.d ?? null,
    dispersionLimit: disp?.limit ?? null,
    widened: disp?.widened ?? false,
    widenedBy: disp?.widened ? disp.phi : null,
    counts,
    dates,
  };
}

// ---------------------------------------------------------------------------------------------
// The questions.

/**
 * A `--by` value, after `until` (now): a calendar day `YYYY-MM-DD` (to the end of that day in the
 * Jira profile's zone, as due dates), a time ahead (`4w`, `30d`), or an ISO 8601 time with a zone.
 * Null when it is none of these.
 */
export function parseBy(spec: string, until: number, timeZone: string): number | null {
  const s = spec.trim();
  const ahead = /^(\d+(?:\.\d+)?)\s*(w|weeks?|d|days?)$/i.exec(s);
  if (ahead) return until + Number(ahead[1]) * (ahead[2]!.toLowerCase().startsWith("w") ? WEEK : DAY);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return endOfDueDay(s, timeZone);
  if (/^\d{4}-\d{2}-\d{2}T.*([zZ]|[+-]\d{2}:?\d{2})$/.test(s)) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/** Refuses a `--by` that is not a date or a time ahead, in the past, or beyond MAX_WEEKS; else its instant. */
export function checkBy(spec: string, until: number, timeZone: string): number {
  const t = parseBy(spec, until, timeZone);
  if (t === null)
    throw new UsageError(
      `--by takes a day (2026-12-31: to the end of that day in the Jira profile's zone), a time ahead (4w, 30d) or an ISO time with a zone; got "${spec}".`,
    );
  if (t <= until) throw new UsageError(`--by "${spec}" is not after now: the pace looks ahead only.`);
  if (t > until + MAX_WEEKS * WEEK) throw new UsageError(`--by "${spec}" is more than ${MAX_WEEKS} weeks ahead.`);
  return t;
}

/** Refuses a `--cards` that is not a whole number from 1 to MAX_CARDS; else the number. */
export function checkCards(spec: string): number {
  const n = Number(spec.trim());
  if (!/^\d+$/.test(spec.trim()) || !Number.isInteger(n) || n < 1 || n > MAX_CARDS)
    throw new UsageError(`--cards needs a whole number from 1 to ${MAX_CARDS}, got "${spec}".`);
  return n;
}

// ---------------------------------------------------------------------------------------------
// Words.

/** The method in one line, for every output. */
export const PACE_METHOD = `the scope's cards (no sub-tasks, no epics) done per whole week in the history, from the first whole week after its first card started, with the doubt so few weeks leave about that pace (cards done per week taken as Poisson, its rate as Gamma(done + 0.5, weeks); computed exactly, no sampling); cards done by a date: from the 15% to the 85% value of that count, its middle the 50% value; when N cards are done: from the week by which 15% of those futures had done N to the week by which 85% had; when the weekly counts vary more than Poisson allows (D = Σ(x − mean)² / mean above the 99% value of χ²(weeks − 1)), the ranges are widened by φ = D / (weeks − 1): counts φ times those at done / φ, dates those for N / φ cards at done / φ; unknown under ${MIN_DONE} done cards or ${MIN_WEEKS} weeks, or when a read failed or was cut`;

/** The assumptions in one line, for every output. */
export const PACE_ASSUMES =
  "the range assumes the pace holds, cards are alike in size and, for a date, no cards are added (a count takes cards done whether open now or added later); it is not a promise";

const n = (k: number, one: string, many = `${one}s`): string => `${k} ${k === 1 ? one : many}`;

/** "4w", "33d": weeks from now, as days when not whole. */
export function aheadText(weeks: number): string {
  return Number.isInteger(weeks) ? `${weeks}w` : `${Math.round(weeks * 7)}d`;
}

/** The widening line, for every output; null when the counts were not widened. */
export function widenedText(s: ScopePace): string | null {
  return s.widened
    ? `weekly counts vary ${(Math.round(s.widenedBy! * 10) / 10).toFixed(1)} times as much as this method assumes; range widened`
    : null;
}

/** "9 to 19 cards (middle 14)", or "unknown: <reason>". */
export function countText(c: CountRange): string {
  if (c.reason !== null) return `unknown: ${c.reason}`;
  if (c.p15 === c.p85) return `${n(c.p15!, "card")}`;
  return `${c.p15} to ${n(c.p85!, "card")} (middle ${c.p50})`;
}

/** The day an instant falls on in the zone; the day before at midnight (the end of that day). */
export function endDay(at: number, timeZone: string, until: number): string {
  const p = zonedParts(at, timeZone);
  return dayText(p.hour === 0 && p.minute === 0 && p.second === 0 ? at - 1 : at, timeZone, until);
}

/** "by 24 Dec (4w)". */
export function byText(c: CountRange, timeZone: string, until: number): string {
  return `by ${endDay(c.at, timeZone, until)} (${aheadText(c.weeks)})`;
}

/** "31 cards (open now)", "20 cards". */
export function cardsText(d: DateRange): string {
  if (d.cards === null) return "the open cards";
  return d.source === "open" ? `${n(d.cards, "card")} (open now)` : n(d.cards, "card");
}

/** "31 Dec to 4 Feb 2027 (5w to 10w), middle 14 Jan", or "unknown: <reason>". */
export function dateText(d: DateRange, timeZone: string, until: number): string {
  if (d.reason !== null) return `unknown: ${d.reason}`;
  const day = (t: number): string => dayText(t, timeZone, until);
  if (d.cards === 0) return "none to finish";
  if (d.p15At === null) return `not within ${MAX_WEEKS}w`;
  if (d.p85At === null) return `${day(d.p15At)} (${d.p15Weeks}w) or later; 85% not within ${MAX_WEEKS}w`;
  if (d.p15Weeks === d.p85Weeks) return `by ${day(d.p15At)} (${d.p15Weeks}w)`;
  return `${day(d.p15At)} to ${day(d.p85At)} (${d.p15Weeks}w to ${d.p85Weeks}w), middle ${day(d.p50At!)}`;
}

/** "41 cards done in 12w", "done unknown: ...". */
export function doneWords(s: ScopePace): string {
  if (s.done === null || s.weeks === null) return `done unknown: ${s.reason}`;
  return `${n(s.done, "card")} done in ${s.weeks}w`;
}

/** What the outputs say they do not show. */
export function paceNotes(): string[] {
  return [PACE_ASSUMES, "cards are the scope's standard issues; sub-tasks and epics are not counted"];
}

// ---------------------------------------------------------------------------------------------
// Text for agents and JSON.

const day = (t: number, tz: string, ref: number): string => dayText(t, tz, ref);
const vals = (d: DateRange, tz: string, ref: number): string =>
  [d.p15At, d.p50At, d.p85At]
    .map((t, i) =>
      t === null ? `not within ${MAX_WEEKS}w` : `${day(t, tz, ref)} (${[d.p15Weeks, d.p50Weeks, d.p85Weeks][i]}w)`,
    )
    .join(" | ");

/**
 * The pace as compact text for agents, per scope: a fixed order of lines, `key value` pairs and
 * `|` columns, times in UTC, dates in the Jira profile's zone.
 */
export function paceText(scopes: ScopePace[], timeZone: string): string {
  const L: string[] = [];
  if (!scopes.length) L.push("pace none | no scope was read (see the warnings)");
  for (const s of scopes) {
    const hw = s.historySince === null ? null : historyText(s.until - s.historySince);
    L.push(
      `pace ${cell(s.scopeId)}${s.scopeLabel ? ` ${cell(s.scopeLabel)}` : ""} | asof ${utcMinute(s.until)} | history ${s.historySince === null ? "none" : `${utcMinute(s.historySince)}..${utcMinute(s.until)} (${hw})`} | ${s.done === null ? "done unknown" : `done ${s.done} in ${s.weeks}w`} | open cards ${s.openCards ?? "unknown"} | dates in ${timeZone}`,
    );
    L.push(`method ${cell(PACE_METHOD)}`);
    for (const x of paceNotes()) L.push(`note ${cell(x)}`);
    L.push(
      s.weekly === null ? "weekly unknown" : `weekly done per week, oldest first | ${s.weekly.join(", ") || "none"}`,
    );
    L.push(s.reason === null ? "pace known" : `pace unknown | ${cell(s.reason)}`);
    if (s.dispersion !== null)
      L.push(
        `dispersion ${s.dispersion.toFixed(1)} | limit ${s.dispersionLimit!.toFixed(1)} | ${widenedText(s) ?? "within what the method assumes; range not widened"}`,
      );
    if (s.counts.length) L.push("count: by | ahead | cards done 15% | 50% | 85%");
    for (const c of s.counts) {
      const head = `  ${endDay(c.at, timeZone, s.until)} | ${aheadText(c.weeks)}`;
      L.push(c.reason !== null ? `${head} | unknown | ${cell(c.reason)}` : `${head} | ${c.p15} | ${c.p50} | ${c.p85}`);
    }
    if (s.dates.length) L.push("date: cards | done by 15% | 50% | 85%");
    for (const d of s.dates) {
      const head = `  ${d.cards === null ? "open" : d.source === "open" ? `${d.cards} open now` : d.cards}`;
      L.push(d.reason !== null ? `${head} | unknown | ${cell(d.reason)}` : `${head} | ${vals(d, timeZone, s.until)}`);
    }
  }
  return `${L.join("\n")}\n`;
}

/** As JSON (`schemaVersion: 1`): times ISO 8601 with the zone's offset. */
export function paceJson(scopes: ScopePace[], timezone: string, dueTimeZone: string, warnings: string[] = []): string {
  const iso = (t: number | null): string | null => (t === null ? null : formatIsoInZone(t, timezone));
  return JSON.stringify(
    {
      schemaVersion: 1,
      timezone,
      dueTimeZone,
      method: PACE_METHOD,
      notes: paceNotes(),
      scopes: scopes.map((s) => ({
        scopeId: s.scopeId,
        scopeLabel: s.scopeLabel ?? null,
        until: iso(s.until),
        historySince: iso(s.historySince),
        method: s.method,
        reason: s.reason,
        historyWeeks: s.historyWeeks,
        weeks: s.weeks,
        done: s.done,
        weekly: s.weekly,
        openCards: s.openCards,
        dispersion: s.dispersion,
        dispersionLimit: s.dispersionLimit,
        widened: s.widened,
        widenedBy: s.widenedBy,
        widenedText: widenedText(s),
        counts: s.counts.map((c) => ({
          ...c,
          at: iso(c.at),
          text: `${byText(c, dueTimeZone, s.until)}: ${countText(c)}`,
        })),
        dates: s.dates.map((d) => ({
          ...d,
          p15At: iso(d.p15At),
          p50At: iso(d.p50At),
          p85At: iso(d.p85At),
          text: `${cardsText(d)}: ${dateText(d, dueTimeZone, s.until)}`,
        })),
      })),
      warnings,
    },
    null,
    2,
  );
}
