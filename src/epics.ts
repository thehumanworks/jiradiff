// Risk per epic (`jiradiff epics`): for each epic with cards in a scope, its open and done cards,
// the open ones with a finding (slow for their column, stalled, blocked, flagged, due date at
// risk), a range for when its open cards are done, and how that range compares with the epic's
// own due date. Pure, with no I/O: the reads are in collect.ts and service.ts.
//
// Membership: a card belongs to an epic through Jira's `parent` field. A sub-task's parent is a
// story, not an epic: sub-tasks are counted apart, not rolled up. The classic "Epic Link" field
// is not read: Jira Cloud (REST API v3, which jiradiff uses) holds an epic's children in `parent`
// for company-managed and team-managed projects alike, and the reads ask for a fixed field list.
//
// The forecast is the epic's own pace, from the history read (see `paceForecast`): never a date,
// always a range, and "unknown" with the reason when the evidence is too thin or a read failed,
// was cut, or the epic has open cards outside the scope. It says what Jira recorded, "while",
// never "because".

import { isBlockedByLink, looksBlocked } from "./attention.ts";
import type { IssueDiff } from "./diff.ts";
import { cell, utcMinute } from "./explain.ts";
import { endOfDueDay, type DueRiskKind, statusAt } from "./forecast.ts";
import { slowMessage } from "./flowreport.ts";
import { sanitize } from "./render/ansi.ts";
import { formatIsoInZone, zonedParts } from "./time.ts";
import { statusSteps } from "./timeinstatus.ts";
import type { IssueRecord, StatusCategory, StatusInfo } from "./types.ts";

/** Epics the printed outputs show per scope; the rest are folded into "and N more". JSON has all. */
export const EPICS_SHOWN = 10;
/** Card keys shown per kind of finding in the printed outputs; JSON has all. */
export const KEYS_SHOWN = 5;
/** Done cards the pace needs, and whole weeks of the epic's work in the history. */
export const MIN_DONE = 3;
export const MIN_WEEKS = 4;
/** The range is looked for up to two years ahead; later is "later than that". */
export const MAX_WEEKS = 104;
const WEEK = 7 * 86_400_000;

// ---------------------------------------------------------------------------------------------
// Inputs.

/** An open card of the scope now, as the epics view's open-card read returns it. */
export interface OpenCard {
  key: string;
  summary: string;
  url: string;
  status: StatusInfo | null;
  /** The parent's key (upper case), or null. */
  parentKey: string | null;
  /** -1 a sub-task, 0 a standard card, 1 an epic, more above. */
  level: number;
  /** Whether the Flagged field is set now; null when the site has no Flagged field to read. */
  flagged: boolean | null;
  /** The issues Jira holds an "is blocked by" link to now, and whether each is done (null: not known). */
  blockers: Array<{ key: string; done: boolean | null }>;
}

/** An epic's own fields. */
export interface EpicInfo {
  key: string;
  summary: string;
  url: string;
  status: string | null;
  statusCategory: StatusCategory | null;
  dueDate: string | null;
}

/** What the daily report's rules found on an open card: slow for its column, stalled, due date at risk. */
export interface CardNote {
  kind: "slow" | "stalled" | "due";
  text: string;
  risk?: DueRiskKind;
}

export interface EpicsInput {
  scopeId: string;
  scopeLabel?: string;
  until: number;
  /** The period ends now: the open-card read describes it. */
  untilIsNow: boolean;
  /** The Jira profile's zone: due dates are calendar days there, and ranges are shown there. */
  timeZone: string;
  statuses: Map<string, StatusInfo>;
  /** The scope's cards in the history read (its own: a card in two scopes counts in the first); null when there is none. */
  history: { since: number; issues: IssueRecord[]; truncated: boolean } | null;
  /** The scope's open cards now; null when the read failed. */
  open: OpenCard[] | null;
  /** The open-card read was cut at --history-max. */
  openTruncated: boolean;
  /** Epics' own fields, by key. An epic missing here could not be read. */
  epics: Map<string, EpicInfo>;
  /** The epics' children outside the scope, by epic key; null when that read failed or was cut. */
  outside: Map<string, { open: string[]; done: number }> | null;
  /** Why `outside` is null: "failed" or "truncated". */
  outsideRead?: "failed" | "truncated";
  /** The report's findings per card key. */
  notes: Map<string, CardNote[]>;
  /** What was not checked or read whole, in words (stalled not checked, a read cut, ...): never an all-clear over these. */
  unchecked: string[];
}

// ---------------------------------------------------------------------------------------------
// Outputs.

export type FindingKind = "slow" | "stalled" | "blocked" | "flagged" | "due";
export const FINDING_KINDS: FindingKind[] = ["due", "blocked", "flagged", "stalled", "slow"];

export interface ChildFinding {
  kind: FindingKind;
  issueKey: string;
  /** What was found, in words: "10d in Review; usual 1d to 2d", "linked as blocked by ABC-9". */
  text: string;
  risk?: DueRiskKind;
}

export interface EpicForecast {
  method: "pace" | "none";
  /** Why there is no range, in words; null when there is one. */
  reason: string | null;
  /** Whole weeks of the epic's work in the history, counted back from `until`. */
  weeks: number;
  /** The epic's cards done in those weeks. */
  done: number;
  /** Open cards to finish. */
  open: number;
  /** Weeks from `until` by which half, and 85%, of the draws had finished the open cards; null beyond MAX_WEEKS. */
  p50Weeks: number | null;
  p85Weeks: number | null;
  p50At: number | null;
  p85At: number | null;
}

export type EpicDueRisk = "overdue" | "likely_late" | "at_risk" | "none" | "unknown";

export interface EpicDue {
  dueDate: string;
  /** The end of the due day in the Jira profile's zone; null for a due date that is not a calendar day. */
  dueAt: number | null;
  risk: EpicDueRisk;
  text: string;
}

export interface EpicLine {
  key: string;
  summary: string;
  url: string;
  status: string | null;
  statusCategory: StatusCategory | null;
  /** The epic's own fields were read (summary, status, due date). */
  read: boolean;
  /** Its cards in the scope done in the history period. */
  done: number;
  /** Its open cards in the scope now. */
  open: string[];
  /** Its cards outside the scope; null when not known (the read failed or was cut). */
  outside: { open: string[]; done: number } | null;
  /** Findings on its open cards, in FINDING_KINDS order, then by key. */
  findings: ChildFinding[];
  /** Open cards with at least one finding. */
  cardsWithFindings: string[];
  forecast: EpicForecast;
  due: EpicDue | null;
}

export interface ScopeEpics {
  scopeId: string;
  scopeLabel?: string;
  until: number;
  /** The history's start; null without a history. */
  historySince: number | null;
  /** Most serious first (see `compareEpics`). */
  epics: EpicLine[];
  /** Cards with no epic: counts only. */
  noEpic: { open: number; done: number };
  /** Open sub-tasks, not rolled up (their parent is a story). */
  subtasks: number;
  /** Open cards read (all of the scope's open cards, epics and sub-tasks included). */
  openCards: number | null;
  /** What could not be judged, scope-wide, in words; empty when all was. */
  unknown: string[];
}

// ---------------------------------------------------------------------------------------------
// The pace forecast.

/**
 * When an epic's `open` cards are done, at its own pace. The pace is its cards done per week over
 * the whole weeks of its work in the history: 7-day weeks counted back from `until`, from the
 * week its first card started (or the history's start, if earlier). Each week ahead is taken to
 * finish as many cards as one of those weeks did, any of them alike (a bootstrap of the weekly
 * counts, computed exactly by convolution, no random sampling). The range runs from the first
 * week by which at least half of those futures had finished the open cards to the first week by
 * which 85% had. Unknown with fewer than MIN_WEEKS weeks or MIN_DONE done cards; beyond
 * MAX_WEEKS a bound is null. It does not foresee cards added later or a change of pace.
 */
export function paceForecast(
  doneAt: number[],
  workSince: number | null,
  historySince: number,
  until: number,
  open: number,
): EpicForecast {
  const historyWeeks = Math.floor((until - historySince) / WEEK);
  const epicWeeks = workSince === null ? 0 : Math.ceil((until - Math.max(workSince, historySince)) / WEEK);
  const weeks = Math.max(0, Math.min(historyWeeks, epicWeeks));
  const counts = Array<number>(weeks).fill(0);
  for (const t of doneAt) {
    const j = Math.floor((until - t) / WEEK);
    if (t <= until && j >= 0 && j < weeks && t > until - (j + 1) * WEEK) counts[j]!++;
  }
  const done = counts.reduce((a, b) => a + b, 0);
  const base = { weeks, done, open, p50Weeks: null, p85Weeks: null, p50At: null, p85At: null };
  const none = (reason: string): EpicForecast => ({ method: "none", reason, ...base });
  if (historyWeeks < MIN_WEEKS)
    return none(
      `history too short: ${historyWeeks} whole ${historyWeeks === 1 ? "week" : "weeks"} (needs ${MIN_WEEKS})`,
    );
  if (workSince === null) return none("none of its cards started in the history");
  if (weeks < MIN_WEEKS) return none(`its first card started under ${MIN_WEEKS} weeks ago`);
  if (done < MIN_DONE)
    return none(`only ${done} of its cards done in its ${weeks}w in the history (needs ${MIN_DONE})`);
  const [p50, p85] = weeksToFinish(counts, open, [0.5, 0.85]);
  return {
    method: "pace",
    reason: null,
    ...base,
    p50Weeks: p50 ?? null,
    p85Weeks: p85 ?? null,
    p50At: p50 === null || p50 === undefined ? null : until + p50 * WEEK,
    p85At: p85 === null || p85 === undefined ? null : until + p85 * WEEK,
  };
}

/**
 * For each probability q: the fewest weeks k with P(S_k >= n) >= q, where S_k is the sum of k
 * weekly counts each drawn alike from `counts`; null when beyond MAX_WEEKS. 0 weeks when n is 0.
 */
export function weeksToFinish(counts: number[], n: number, qs: number[]): Array<number | null> {
  if (n <= 0) return qs.map(() => 0);
  const pmf = new Map<number, number>();
  for (const c of counts) pmf.set(c, (pmf.get(c) ?? 0) + 1 / counts.length);
  // dist[s]: probability that s cards are done (s = n: n or more).
  let dist = Array<number>(n + 1).fill(0);
  dist[0] = 1;
  const out: Array<number | null> = qs.map(() => null);
  const EPS = 1e-9;
  for (let k = 1; k <= MAX_WEEKS && out.some((x) => x === null); k++) {
    const next = Array<number>(n + 1).fill(0);
    for (let s = 0; s <= n; s++) {
      const p = dist[s]!;
      if (!p) continue;
      if (s === n) {
        next[n]! += p;
        continue;
      }
      for (const [v, q] of pmf) next[Math.min(n, s + v)]! += p * q;
    }
    dist = next;
    qs.forEach((q, i) => {
      if (out[i] === null && dist[n]! >= q - EPS) out[i] = k;
    });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The roll-up.

/** The issues an `issuelinks` value says block this one ("is blocked by"), and whether each is done now. */
export function openBlockers(issuelinks: unknown): Array<{ key: string; done: boolean | null }> {
  const out = new Map<string, boolean | null>();
  for (const l of Array.isArray(issuelinks) ? issuelinks : []) {
    const side = l?.inwardIssue?.key && isBlockedByLink(l.type?.inward) ? l.inwardIssue : null;
    const other = !side && l?.outwardIssue?.key && isBlockedByLink(l.type?.outward) ? l.outwardIssue : null;
    const x = side ?? other;
    if (!x) continue;
    const cat = x.fields?.status?.statusCategory?.key;
    out.set(String(x.key).toUpperCase(), cat === undefined ? null : cat === "done");
  }
  return [...out].map(([key, done]) => ({ key, done })).sort((a, b) => a.key.localeCompare(b.key));
}

const isDoneAt = (i: IssueRecord, at: number, statuses: Map<string, StatusInfo>): boolean => {
  const s = statusAt(i, at);
  const cat = s ? (statuses.get(s)?.category ?? (i.status?.id === s ? i.status.category : undefined)) : undefined;
  return cat === "done";
};

/** The card's last move into a Done status by `until`, when it is done then; else null. */
export function doneTime(i: IssueRecord, until: number, statuses: Map<string, StatusInfo>): number | null {
  if (!isDoneAt(i, until, statuses)) return null;
  const steps = statusSteps(i.histories, i.created).filter((s) => s.at <= until);
  for (let k = steps.length - 1; k >= 0; k--) {
    const s = steps[k]!;
    const cat = s.toId ? statuses.get(s.toId)?.category : undefined;
    const fromCat = s.fromId ? statuses.get(s.fromId)?.category : undefined;
    if (cat === "done" && fromCat !== "done") return s.at;
  }
  return null;
}

/** When work on the card started: its first move out of a To Do status (into In Progress or Done); null if never. */
export function workStart(i: IssueRecord, statuses: Map<string, StatusInfo>): number | null {
  for (const s of statusSteps(i.histories, i.created)) {
    const cat = s.toId ? statuses.get(s.toId)?.category : undefined;
    if (cat === "indeterminate" || cat === "done") return s.at;
  }
  return null;
}

/**
 * The daily report's findings on open cards, by key: stalled, slow for its column (also when it
 * is folded into the stalled item) and due date at risk, in the report's words.
 */
export function reportNotes(issues: IssueDiff[], daySeconds: number): Map<string, CardNote[]> {
  const notes = new Map<string, CardNote[]>();
  for (const d of issues) {
    if (d.statusCategory === "done") continue;
    const list: CardNote[] = [];
    for (const a of d.attention) {
      if (a.code === "stalled") list.push({ kind: "stalled", text: a.message });
      if (a.code === "slow_for_column") list.push({ kind: "slow", text: a.message });
      if (a.code === "due_date_at_risk")
        list.push({ kind: "due", text: a.message, ...(a.risk ? { risk: a.risk } : {}) });
    }
    if (d.flow?.verdict === "slow" && !list.some((n) => n.kind === "slow"))
      list.push({ kind: "slow", text: slowMessage(d.flow, daySeconds) });
    if (list.length) notes.set(d.key.toUpperCase(), list);
  }
  return notes;
}

const isChild = (level: number | undefined): boolean => level === undefined || level === 0;

/** Severity of an epic's due-date risk: lower is more serious. */
const DUE_RANK: Record<EpicDueRisk, number> = { overdue: 0, likely_late: 1, at_risk: 2, unknown: 3, none: 4 };

/**
 * Most serious first: the epic's due-date risk (overdue, likely late, at risk); then more open
 * cards with a finding; then an unknown forecast over open cards before a known one (never an
 * all-clear over what could not be judged); then more open cards; then the key.
 */
export function compareEpics(a: EpicLine, b: EpicLine): number {
  const due = (e: EpicLine): number => (e.due ? DUE_RANK[e.due.risk] : 4);
  const unknown = (e: EpicLine): number => (e.forecast.method === "none" && e.open.length > 0 ? 0 : 1);
  return (
    due(a) - due(b) ||
    b.cardsWithFindings.length - a.cardsWithFindings.length ||
    unknown(a) - unknown(b) ||
    b.open.length - a.open.length ||
    a.key.localeCompare(b.key)
  );
}

/** Risk per epic for one scope. See the file comment and `paceForecast` for the rules. */
export function epicRollup(o: EpicsInput): ScopeEpics {
  const unknown: string[] = [...o.unchecked];
  const out: ScopeEpics = {
    scopeId: o.scopeId,
    ...(o.scopeLabel ? { scopeLabel: o.scopeLabel } : {}),
    until: o.until,
    historySince: o.history?.since ?? null,
    epics: [],
    noEpic: { open: 0, done: 0 },
    subtasks: 0,
    openCards: o.open?.length ?? null,
    unknown,
  };
  if (!o.untilIsNow) unknown.push("the period ends in the past: open cards are read as they are now, so no range");
  if (!o.history) unknown.push("no history was read: done counts and ranges unknown");
  else if (o.history.truncated)
    unknown.push("history read cut at --history-max: done cards may be missing, so no range");
  if (!o.open) {
    unknown.push("the open cards could not be read: no epic is listed");
    return out;
  }
  if (o.openTruncated) unknown.push("open-card read cut at --history-max: open counts are too low, so no range");
  if (!o.outside)
    unknown.push(
      `the read of the epics' cards outside the scope ${o.outsideRead === "truncated" ? "was cut at --history-max" : "failed"}: epics may have more cards than the scope shows, so no range`,
    );

  // Open cards by epic.
  const openBy = new Map<string, OpenCard[]>();
  for (const c of o.open) {
    if (c.level < 0) out.subtasks++;
    else if (!isChild(c.level)) continue;
    else if (!c.parentKey) out.noEpic.open++;
    else openBy.set(c.parentKey, [...(openBy.get(c.parentKey) ?? []), c]);
  }
  // Done cards and work starts from the history.
  const doneBy = new Map<string, number[]>();
  const startBy = new Map<string, number>();
  for (const i of o.history?.issues ?? []) {
    if (!isChild(i.hierarchyLevel)) continue;
    const at = doneTime(i, o.until, o.statuses);
    const inPeriod = at !== null && at > o.history!.since && at <= o.until;
    if (!i.parentKey) {
      if (inPeriod) out.noEpic.done++;
      continue;
    }
    if (inPeriod) doneBy.set(i.parentKey, [...(doneBy.get(i.parentKey) ?? []), at!]);
    const s = workStart(i, o.statuses);
    if (s !== null && s <= o.until) startBy.set(i.parentKey, Math.min(startBy.get(i.parentKey) ?? s, s));
  }

  const keys = [...new Set([...openBy.keys(), ...doneBy.keys()])];
  for (const key of keys) {
    const cards = openBy.get(key) ?? [];
    const info = o.epics.get(key);
    const findings: ChildFinding[] = [];
    for (const c of cards) {
      for (const n of o.notes.get(c.key) ?? [])
        findings.push({ kind: n.kind, issueKey: c.key, text: n.text, ...(n.risk ? { risk: n.risk } : {}) });
      const blocking = c.blockers.filter((b) => b.done !== true);
      if (c.status && looksBlocked(c.status.name))
        findings.push({ kind: "blocked", issueKey: c.key, text: `in ${c.status.name}` });
      else if (blocking.length)
        findings.push({
          kind: "blocked",
          issueKey: c.key,
          text: `linked as blocked by ${blocking.map((b) => b.key).join(", ")}${blocking.some((b) => b.done === null) ? "" : ", not done"}`,
        });
      if (c.flagged) findings.push({ kind: "flagged", issueKey: c.key, text: "flagged" });
    }
    findings.sort(
      (a, b) => FINDING_KINDS.indexOf(a.kind) - FINDING_KINDS.indexOf(b.kind) || a.issueKey.localeCompare(b.issueKey),
    );
    const outside = o.outside ? (o.outside.get(key) ?? { open: [], done: 0 }) : null;
    const done = doneBy.get(key) ?? [];
    let forecast: EpicForecast;
    const unknownBase = {
      weeks: 0,
      done: done.length,
      open: cards.length,
      p50Weeks: null,
      p85Weeks: null,
      p50At: null,
      p85At: null,
    };
    const noRange = (reason: string): EpicForecast => ({ method: "none", reason, ...unknownBase });
    if (!cards.length && !(outside?.open.length ?? 0))
      forecast = noRange(outside ? "no open card" : "no open card in the scope; cards outside it not known");
    else if (!o.untilIsNow) forecast = noRange("the period ends in the past");
    else if (!o.history) forecast = noRange("no history read");
    else if (o.history.truncated) forecast = noRange("history read cut");
    else if (o.openTruncated) forecast = noRange("open-card read cut");
    else if (!outside) forecast = noRange(`cards outside the scope not known (read ${o.outsideRead ?? "failed"})`);
    else if (outside.open.length)
      forecast = noRange(
        `${outside.open.length} open ${outside.open.length === 1 ? "card" : "cards"} outside the scope, not read`,
      );
    else forecast = paceForecast(done, startBy.get(key) ?? null, o.history.since, o.until, cards.length);
    out.epics.push({
      key,
      summary: info?.summary ?? "",
      url: info?.url ?? "",
      status: info?.status ?? null,
      statusCategory: info?.statusCategory ?? null,
      read: Boolean(info),
      done: done.length,
      open: cards.map((c) => c.key).sort(),
      outside,
      findings,
      cardsWithFindings: [...new Set(findings.map((f) => f.issueKey))].sort(),
      forecast,
      due: info?.dueDate ? epicDue(info.dueDate, forecast, cards.length + (outside?.open.length ?? 0), o) : null,
    });
  }
  if (o.epics.size < keys.length) {
    const missing = keys.filter((k) => !o.epics.has(k));
    unknown.push(
      `${missing.length === 1 ? "1 epic" : `${missing.length} epics`} could not be read, so their own due date is unknown: ${keysText(missing.sort())}`,
    );
  }
  out.epics.sort(compareEpics);
  return out;
}

/**
 * The epic's due date against its range, in the card forecast's words: overdue once the due day
 * is over with open cards; likely late when due before the week half the draws finished; at risk
 * when due before the week 85% finished (or before MAX_WEEKS when that is beyond it); no finding
 * when due at or after the 85% week; unknown without a range.
 */
export function epicDue(
  dueDate: string,
  f: EpicForecast,
  openCards: number,
  o: Pick<EpicsInput, "until" | "timeZone" | "untilIsNow">,
): EpicDue {
  const dueAt = endOfDueDay(dueDate, o.timeZone);
  const due = dueWords(dueDate);
  const r = (risk: EpicDueRisk, text: string): EpicDue => ({ dueDate, dueAt, risk, text: `${due}; ${text}` });
  if (dueAt === null) return r("unknown", "not a calendar day: risk unknown");
  if (o.untilIsNow && openCards > 0 && o.until >= dueAt)
    return r("overdue", `over with ${openCards} open ${openCards === 1 ? "card" : "cards"}: overdue`);
  if (openCards === 0 && f.reason === "no open card") return r("none", "no open card: no finding");
  if (f.method === "none") return r("unknown", "no range: risk unknown");
  const horizon = o.until + MAX_WEEKS * WEEK;
  const p85 = f.p85At ?? horizon;
  const day = (t: number): string => dayText(t, o.timeZone, o.until);
  if (f.p50At === null)
    return dueAt < horizon
      ? r("likely_late", `before the range, not within ${MAX_WEEKS}w: likely late`)
      : r("unknown", `beyond ${MAX_WEEKS}w: risk unknown`);
  if (dueAt < f.p50At) return r("likely_late", `before the range (from ${day(f.p50At)}): likely late`);
  if (dueAt < p85)
    return r(
      "at_risk",
      `inside the range (${day(f.p50At)} to ${f.p85At === null ? `beyond ${MAX_WEEKS}w` : day(f.p85At)}): at risk`,
    );
  return r("none", `after the range (to ${day(p85)}): no finding`);
}

// ---------------------------------------------------------------------------------------------
// Words.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const clean = (s: string): string => sanitize(s, true).replace(/\s+/g, " ").trim();

/** "due 6 Dec": the due day as given, not moved by the zone. */
function dueWords(dueDate: string): string {
  const [, mo, d] = dueDate.split("-").map(Number);
  return mo && d && MONTHS[mo - 1] ? `due ${d} ${MONTHS[mo - 1]}` : `due ${clean(dueDate)}`;
}

/** "18 Dec" in the zone; with the year when it is not the year of `ref`. */
export function dayText(t: number, timeZone: string, ref: number): string {
  const p = zonedParts(t, timeZone);
  const y = zonedParts(ref, timeZone).year;
  return `${p.day} ${MONTHS[p.month - 1]}${p.year === y ? "" : ` ${p.year}`}`;
}

/** The method in one line, for every output. */
export const EPIC_METHOD = `the epic's open cards at its own pace: its cards done per week over its whole weeks in the history (from the week its first card started), each week ahead finishing as many as one of those weeks did, any alike (computed exactly, no sampling); the range runs from the week by which half of those futures had finished the open cards to the week by which 85% had; unknown under ${MIN_DONE} done cards or ${MIN_WEEKS} weeks, when a read failed or was cut, or with open cards outside the scope`;

/** The rules, in words, for every output. */
export const EPIC_RULES = {
  membership:
    "a card's epic is its parent (Jira's parent field); sub-tasks are counted apart, not rolled up; the Epic Link field is not read",
  done: "cards of the epic in the scope whose last move into a Done status is in the history period",
  open: "cards of the epic in the scope whose status is not Done now",
  outside: "cards of the epic that the scope's JQL does not match now; their open ones make the range unknown",
  findings:
    "on open cards: slow for its column, stalled and due date at risk as the daily report finds them; blocked: in a status named like blocked, on hold or impediment, or linked as 'is blocked by' an issue not done, now; flagged: the Flagged field set now",
  forecast: EPIC_METHOD,
  due: "the epic's due date: overdue once its day is over with open cards; likely late when before the range; at risk when inside it; no finding when at or after its end; unknown without a range",
  rank: "most serious first: the epic's due-date risk, then more open cards with a finding, then an unknown range, then more open cards",
  epicsShown: EPICS_SHOWN,
  keysShown: KEYS_SHOWN,
};

/** "ABC-1, ABC-2, ABC-3, ABC-4, ABC-5 and 3 more". */
export function keysText(keys: string[], shown = KEYS_SHOWN): string {
  const head = keys.slice(0, shown).join(", ");
  return keys.length > shown ? `${head} and ${keys.length - shown} more` : head;
}

const n = (k: number, one: string, many = `${one}s`): string => `${k} ${k === 1 ? one : many}`;

/** The range in words: "18 Dec to 1 Jan (3w to 5w) at its pace of 8 cards done in 6w", or "unknown: <reason>". */
export function forecastText(f: EpicForecast, timeZone: string, until: number): string {
  if (f.method === "none") return `unknown: ${f.reason}`;
  const day = (t: number): string => dayText(t, timeZone, until);
  const pace = `at its pace of ${n(f.done, "card")} done in ${f.weeks}w`;
  if (f.p50At === null) return `not within ${MAX_WEEKS}w ${pace}`;
  if (f.p85At === null) return `${day(f.p50At)} (${f.p50Weeks}w) or later; 85% not within ${MAX_WEEKS}w ${pace}`;
  if (f.p50Weeks === f.p85Weeks) return `by ${day(f.p50At)} (${f.p50Weeks}w) ${pace}`;
  return `${day(f.p50At)} to ${day(f.p85At)} (${f.p50Weeks}w to ${f.p85Weeks}w) ${pace}`;
}

/** The counts in words: "5 open, 8 done in 12w, 2 outside the scope (1 open)". */
export function countsText(e: EpicLine, historyWeeks: string | null): string {
  const parts = [`${e.open.length} open`, historyWeeks === null ? "done unknown" : `${e.done} done in ${historyWeeks}`];
  if (e.outside === null) parts.push("outside the scope unknown");
  else if (e.outside.open.length || e.outside.done)
    parts.push(
      `${e.outside.open.length + e.outside.done} outside the scope (${e.outside.open.length} open): the epic may have more cards than the scope shows`,
    );
  return parts.join(", ");
}

const KIND_WORD: Record<FindingKind, string> = {
  due: "due",
  blocked: "blocked",
  flagged: "flagged",
  stalled: "stalled",
  slow: "slow",
};

/** The findings by kind: "due ABC-15; blocked ABC-14; slow ABC-11, ABC-12", keys capped per kind; "none" without. */
export function findingsText(e: EpicLine, shown = KEYS_SHOWN): string {
  if (!e.findings.length) return "none";
  return FINDING_KINDS.flatMap((k) => {
    const keys = [...new Set(e.findings.filter((f) => f.kind === k).map((f) => f.issueKey))];
    return keys.length ? [`${KIND_WORD[k]} ${keysText(keys, shown)}`] : [];
  }).join("; ");
}

/** "12w", "10d": the history's length. */
export function historyText(ms: number): string {
  const day = 86_400_000;
  if (ms % WEEK === 0) return `${ms / WEEK}w`;
  if (ms % day === 0) return `${ms / day}d`;
  return `${Math.round(ms / 3_600_000)}h`;
}

/** "and 3 more epics (1 with findings; JSON has all)", or null when every epic is shown. */
export function moreEpics(s: ScopeEpics, shown = EPICS_SHOWN): string | null {
  const rest = s.epics.slice(shown);
  if (!rest.length) return null;
  const withF = rest.filter((e) => e.cardsWithFindings.length || (e.due && DUE_RANK[e.due.risk] <= 2)).length;
  return `and ${n(rest.length, "more epic", "more epics")} (${withF} with a finding; JSON has all)`;
}

/** The no-epic line: counts only. */
export function noEpicText(s: ScopeEpics, historyWeeks: string | null): string {
  const sub = s.subtasks ? `; ${n(s.subtasks, "open sub-task")} not rolled up` : "";
  return `${s.noEpic.open} open, ${historyWeeks === null ? "done unknown" : `${s.noEpic.done} done in ${historyWeeks}`}${sub}`;
}

/** What the outputs say they do not show. */
export function epicNotes(): string[] {
  return [
    "the range assumes the pace holds and no cards are added; it is not a promise",
    "done counts are the history period's; cards done earlier are not counted",
    "an epic is listed when it has open cards in the scope or cards done in the history period",
  ];
}

/** An epic's seriousness in a few words, for headings: "due at risk · 3 cards with findings". */
export function epicHeadline(e: EpicLine): string {
  const parts: string[] = [];
  if (e.due && e.due.risk !== "none")
    parts.push(e.due.risk === "unknown" ? "due risk unknown" : e.due.risk.replace("_", " "));
  if (e.cardsWithFindings.length) parts.push(`${n(e.cardsWithFindings.length, "card")} with findings`);
  if (e.forecast.method === "none" && e.open.length) parts.push("range unknown");
  return parts.join(" · ") || "no finding";
}

// ---------------------------------------------------------------------------------------------
// Text for agents and JSON.

/**
 * The roll-up as compact text for agents, per scope: a fixed order of lines, `key value` pairs and
 * `|` columns, times in UTC, dates in the Jira profile's zone; at most EPICS_SHOWN epics and
 * KEYS_SHOWN keys per kind (JSON has all).
 */
export function epicsText(scopes: ScopeEpics[], timeZone: string): string {
  const L: string[] = [];
  if (!scopes.length) L.push("epics none | no scope was read (see the warnings)");
  for (const s of scopes) {
    const hw = s.historySince === null ? null : historyText(s.until - s.historySince);
    L.push(
      `epics ${cell(s.scopeId)}${s.scopeLabel ? ` ${cell(s.scopeLabel)}` : ""} | asof ${utcMinute(s.until)} | history ${s.historySince === null ? "none" : `${utcMinute(s.historySince)}..${utcMinute(s.until)} (${hw})`} | epics ${s.epics.length} | open cards ${s.openCards ?? "unknown"} | dates in ${timeZone}`,
    );
    L.push(`method ${cell(EPIC_METHOD)}`);
    for (const x of epicNotes()) L.push(`note ${cell(x)}`);
    if (!s.epics.length) L.push("epics: none");
    else
      L.push("epics: key | open | done | outside | cards with findings: by kind | range | epic due | status | summary");
    for (const e of s.epics.slice(0, EPICS_SHOWN)) {
      const total = e.outside ? e.outside.open.length + e.outside.done : 0;
      const outside = e.outside === null ? "unknown" : total ? `${total} (${e.outside.open.length} open)` : "0";
      L.push(
        `  ${cell(e.key)} | ${e.open.length} | ${hw === null ? "unknown" : e.done} | ${outside} | ${e.cardsWithFindings.length}: ${cell(findingsText(e))} | ${cell(forecastText(e.forecast, timeZone, s.until))} | ${e.due ? cell(e.due.text) : "none"} | ${e.read ? cell(e.status) : "not read"} | ${cell(e.summary)}`,
      );
    }
    const more = moreEpics(s);
    if (more) L.push(`  ${more}`);
    for (const e of s.epics.slice(0, EPICS_SHOWN))
      for (const f of e.findings.slice(0, KEYS_SHOWN * 2))
        L.push(`finding ${cell(e.key)} | ${f.kind} | ${cell(f.issueKey)} | ${cell(f.text)}`);
    L.push(`no-epic | ${cell(noEpicText(s, hw))}`);
    if (!s.unknown.length) L.push("unknown none");
    for (const u of s.unknown) L.push(`unknown ${cell(u)}`);
  }
  return `${L.join("\n")}\n`;
}

/** As JSON (`schemaVersion: 1`): every epic, card and finding; times ISO 8601 with the zone's offset. */
export function epicsJson(
  scopes: ScopeEpics[],
  timezone: string,
  dueTimeZone: string,
  warnings: string[] = [],
): string {
  const iso = (t: number | null): string | null => (t === null ? null : formatIsoInZone(t, timezone));
  return JSON.stringify(
    {
      schemaVersion: 1,
      timezone,
      dueTimeZone,
      rules: EPIC_RULES,
      scopes: scopes.map((s) => ({
        scopeId: s.scopeId,
        scopeLabel: s.scopeLabel ?? null,
        until: iso(s.until),
        historySince: iso(s.historySince),
        openCards: s.openCards,
        epics: s.epics.map((e) => ({
          key: e.key,
          summary: e.summary,
          url: e.url,
          status: e.status,
          statusCategory: e.statusCategory,
          read: e.read,
          open: e.open,
          done: e.done,
          outside: e.outside,
          cardsWithFindings: e.cardsWithFindings,
          findings: e.findings,
          forecast: {
            ...e.forecast,
            p50At: iso(e.forecast.p50At),
            p85At: iso(e.forecast.p85At),
            text: forecastText(e.forecast, dueTimeZone, s.until),
          },
          due: e.due ? { ...e.due, dueAt: iso(e.due.dueAt) } : null,
        })),
        noEpic: s.noEpic,
        subtasks: s.subtasks,
        unknown: s.unknown,
        notes: epicNotes(),
      })),
      warnings,
    },
    null,
    2,
  );
}
