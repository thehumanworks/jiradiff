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
/** Done cards the range needs, and whole weeks of the epic's work in the history. */
export const MIN_DONE = 3;
export const MIN_WEEKS = 8;
/** Done cards the epic's due date needs for a verdict (likely late, at risk, no finding) from the range. */
export const MIN_VERDICT_DONE = 8;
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

/**
 * What the report's rules could not judge on the scope's open cards: never an all-clear over it.
 * `kinds`: a kind not judged on any card, with the reason in words. `cards`: per open card key, the
 * kinds not judged on that card, each in a few words ("slow in QA", "card due").
 */
export interface NotJudged {
  kinds: Partial<Record<FindingKind, string>>;
  cards: Map<string, string[]>;
}

export interface EpicsInput {
  scopeId: string;
  scopeLabel?: string;
  /** Now: the view reads the open cards as they are now, so it refuses a past --until. */
  until: number;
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
  /** The same per kind and per card, for each epic's own "not judged". */
  notJudged: NotJudged;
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
  /** Weeks from `until` by which 15%, half and 85% of the futures had finished the open cards; null beyond MAX_WEEKS. */
  p15Weeks: number | null;
  p50Weeks: number | null;
  p85Weeks: number | null;
  p15At: number | null;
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
  /** What was not judged on its open cards, in a few words ("stalled", "slow in QA"); empty when all was. */
  notJudged: string[];
  forecast: EpicForecast;
  due: EpicDue | null;
}

export interface ScopeEpics {
  scopeId: string;
  scopeLabel?: string;
  until: number;
  /** The history's start; null without a history. */
  historySince: number | null;
  /** Most serious first (see `compareEpics`). Empty, and not known, when the open cards could not be read (`openCards` null). */
  epics: EpicLine[];
  /** Cards with no epic: counts only; null when the open cards could not be read. */
  noEpic: { open: number; done: number } | null;
  /** The history read was cut: done counts are at least these. */
  doneAtLeast: boolean;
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
 * When an epic's `open` cards are done, at its own pace. The pace is its cards done over the whole
 * weeks of its work in the history: 7-day weeks counted back from `until`, from the first whole
 * week after its first card started (or from the history's start, if later); a partial first week
 * is left out with its cards. A few weeks give the pace only roughly, so the range carries that:
 * the weekly done counts are taken as Poisson with a rate drawn from Gamma(done + 0.5, weeks), so
 * the cards done in the next k weeks follow a negative binomial NB(done + 0.5, weeks / (weeks + k)),
 * computed exactly (no sampling). The range runs from the first week by which 15% of those futures
 * had finished the open cards to the first week by which 85% had; the middle is the 50% week.
 * Unknown with fewer than MIN_WEEKS weeks or MIN_DONE done cards; beyond MAX_WEEKS a bound is
 * null. It does not foresee cards added later or a change of pace.
 */
export function paceForecast(
  doneAt: number[],
  workSince: number | null,
  historySince: number,
  until: number,
  open: number,
): EpicForecast {
  const historyWeeks = Math.floor((until - historySince) / WEEK);
  const epicWeeks = workSince === null ? 0 : Math.floor((until - Math.max(workSince, historySince)) / WEEK);
  const weeks = Math.max(0, Math.min(historyWeeks, epicWeeks));
  const done = doneAt.filter((t) => t <= until && t > until - weeks * WEEK).length;
  const base = {
    weeks,
    done,
    open,
    p15Weeks: null,
    p50Weeks: null,
    p85Weeks: null,
    p15At: null,
    p50At: null,
    p85At: null,
  };
  const none = (reason: string): EpicForecast => ({ method: "none", reason, ...base });
  if (historyWeeks < MIN_WEEKS)
    return none(
      `history too short: ${historyWeeks} whole ${historyWeeks === 1 ? "week" : "weeks"} (needs ${MIN_WEEKS})`,
    );
  if (workSince === null) return none("none of its cards started in the history");
  if (weeks < MIN_WEEKS) return none(`its first card started under ${MIN_WEEKS} whole weeks ago`);
  if (done < MIN_DONE)
    return none(`only ${done} of its cards done in its ${weeks}w in the history (needs ${MIN_DONE})`);
  const [p15, p50, p85] = weeksToFinish(done, weeks, open, [0.15, 0.5, 0.85]);
  const at = (k: number | null | undefined): number | null => (k === null || k === undefined ? null : until + k * WEEK);
  return {
    method: "pace",
    reason: null,
    ...base,
    p15Weeks: p15 ?? null,
    p50Weeks: p50 ?? null,
    p85Weeks: p85 ?? null,
    p15At: at(p15),
    p50At: at(p50),
    p85At: at(p85),
  };
}

/**
 * For each probability q: the fewest weeks k (at most MAX_WEEKS, else null) with P(S_k >= n) >= q,
 * where S_k, the cards done in the next k weeks, is NB(done + 0.5, weeks / (weeks + k)): Poisson
 * weeks whose rate is Gamma(done + 0.5, weeks), the pace `done` cards in `weeks` weeks gives with
 * Jeffreys' prior. Exact, in logs (no underflow on long histories). 0 weeks when n is 0.
 */
export function weeksToFinish(done: number, weeks: number, n: number, qs: number[]): Array<number | null> {
  if (n <= 0) return qs.map(() => 0);
  const r = done + 0.5;
  const out: Array<number | null> = qs.map(() => null);
  const EPS = 1e-9;
  for (let k = 1; k <= MAX_WEEKS && out.some((x) => x === null); k++) {
    const p = weeks / (weeks + k);
    // P(S_k < n), term by term in logs: P(0) = p^r underflows to 0 on a long, fast history,
    // and the ratio P(s+1)/P(s) = (s + r) / (s + 1) * (1 - p) would then keep every term at 0.
    let below = 0;
    let l = r * Math.log(p);
    for (let s = 0; s < n; s++) {
      below += Math.exp(l);
      l += Math.log((s + r) / (s + 1)) + Math.log(1 - p);
    }
    const reached = 1 - below;
    qs.forEach((q, i) => {
      if (out[i] === null && reached >= q - EPS) out[i] = k;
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

/** A status's category: from the site's list, else from the card's own status when it is that one. */
const categoryOf = (i: IssueRecord, id: string | null | undefined, statuses: Map<string, StatusInfo>) =>
  id ? (statuses.get(id)?.category ?? (i.status?.id === id ? i.status.category : undefined)) : undefined;

/** The card's last move into a Done status by `until`, when it is done then; else null. */
export function doneTime(i: IssueRecord, until: number, statuses: Map<string, StatusInfo>): number | null {
  if (categoryOf(i, statusAt(i, until), statuses) !== "done") return null;
  const steps = statusSteps(i.histories, i.created).filter((s) => s.at <= until);
  for (let k = steps.length - 1; k >= 0; k--) {
    const s = steps[k]!;
    if (categoryOf(i, s.toId, statuses) === "done" && categoryOf(i, s.fromId, statuses) !== "done") return s.at;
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
    noEpic: null,
    doneAtLeast: o.history?.truncated ?? false,
    subtasks: 0,
    openCards: o.open?.length ?? null,
    unknown,
  };
  if (!o.history) unknown.push("no history was read: done counts, ranges, slow and card due dates not judged");
  else if (o.history.truncated)
    unknown.push("history read cut at --history-max: done counts are at least those shown, and no range");
  if (!o.open) {
    unknown.push("the open cards could not be read: epics and their open cards unknown");
    return out;
  }
  const noEpic = { open: 0, done: 0 };
  out.noEpic = noEpic;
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
    else if (!c.parentKey) noEpic.open++;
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
      if (inPeriod) noEpic.done++;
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
      p15Weeks: null,
      p50Weeks: null,
      p85Weeks: null,
      p15At: null,
      p50At: null,
      p85At: null,
    };
    const noRange = (reason: string): EpicForecast => ({ method: "none", reason, ...unknownBase });
    if (!cards.length && !(outside?.open.length ?? 0))
      forecast = noRange(outside ? "no open card" : "no open card in the scope; cards outside it not known");
    else if (!o.history) forecast = noRange("no history read");
    else if (o.history.truncated) forecast = noRange("history read cut");
    else if (o.openTruncated) forecast = noRange("open-card read cut");
    else if (!outside) forecast = noRange(`cards outside the scope not known (read ${o.outsideRead ?? "failed"})`);
    else if (outside.open.length)
      forecast = noRange(
        `${outside.open.length} open ${outside.open.length === 1 ? "card" : "cards"} outside the scope, not read`,
      );
    else forecast = paceForecast(done, startBy.get(key) ?? null, o.history.since, o.until, cards.length);
    // Not judged on its open cards: a kind not judged on the scope, then per card.
    const notJudged = cards.length
      ? [
          ...new Set([
            ...FINDING_KINDS.filter((k) => o.notJudged.kinds[k]).map((k) => NOT_JUDGED_WORD[k]),
            ...cards.flatMap((c) =>
              (o.notJudged.cards.get(c.key) ?? []).filter(
                (w) => !FINDING_KINDS.some((k) => o.notJudged.kinds[k] && w.startsWith(NOT_JUDGED_WORD[k])),
              ),
            ),
          ]),
        ]
      : [];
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
      notJudged,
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

/** A kind not judged, in the words of an epic's "not judged" list. */
const NOT_JUDGED_WORD: Record<FindingKind, string> = {
  due: "card due",
  blocked: "blocked",
  flagged: "flagged",
  stalled: "stalled",
  slow: "slow",
};

/**
 * The epic's due date against its range: overdue once the due day is over with open cards. From
 * the range, only with MIN_VERDICT_DONE done cards or more (fewer: no verdict): likely late when
 * due before the range (its 15% week); at risk when due before its middle (the 50% week); no
 * finding when due at or after the middle. Unknown without a range.
 */
export function epicDue(
  dueDate: string,
  f: EpicForecast,
  openCards: number,
  o: Pick<EpicsInput, "until" | "timeZone">,
): EpicDue {
  const dueAt = endOfDueDay(dueDate, o.timeZone);
  const due = dueWords(dueDate);
  const r = (risk: EpicDueRisk, text: string): EpicDue => ({ dueDate, dueAt, risk, text: `${due}; ${text}` });
  if (dueAt === null) return r("unknown", "not a calendar day: risk unknown");
  if (openCards > 0 && o.until >= dueAt)
    return r("overdue", `over with ${openCards} open ${openCards === 1 ? "card" : "cards"}: overdue`);
  if (openCards === 0 && f.reason === "no open card") return r("none", "no open card: no finding");
  if (f.method === "none") return r("unknown", "no range: risk unknown");
  if (f.done < MIN_VERDICT_DONE)
    return r("unknown", `too few done cards for a verdict (${f.done}; needs ${MIN_VERDICT_DONE})`);
  const horizon = o.until + MAX_WEEKS * WEEK;
  const day = (t: number): string => dayText(t, o.timeZone, o.until);
  if (f.p15At === null)
    return dueAt < horizon
      ? r("likely_late", `before the range, not within ${MAX_WEEKS}w: likely late`)
      : r("unknown", `beyond ${MAX_WEEKS}w: risk unknown`);
  if (dueAt < f.p15At) return r("likely_late", `before the range (from ${day(f.p15At)}): likely late`);
  const p50 = f.p50At ?? horizon;
  if (dueAt < p50)
    return r(
      "at_risk",
      `before the middle of the range (${f.p50At === null ? `beyond ${MAX_WEEKS}w` : day(f.p50At)}): at risk`,
    );
  return r("none", `at or after the middle of the range (${day(p50)}): no finding`);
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
export const EPIC_METHOD = `the epic's open cards at its own pace: its cards done over its whole weeks in the history (from the first whole week after its first card started), with the doubt so few weeks leave about that pace (cards done per week taken as Poisson, its rate as Gamma(done + 0.5, weeks); computed exactly, no sampling); the range runs from the week by which 15% of those futures had finished the open cards to the week by which 85% had, its middle the 50% week; unknown under ${MIN_DONE} done cards or ${MIN_WEEKS} weeks, when a read failed or was cut, or with open cards outside the scope`;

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
  due: `the epic's due date: overdue once its day is over with open cards; else, with ${MIN_VERDICT_DONE} or more done cards behind the range: likely late when before the range (its 15% week), at risk when before its middle (the 50% week), no finding when at or after its middle; with fewer, no verdict; unknown without a range`,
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
  if (f.p15At === null) return `not within ${MAX_WEEKS}w ${pace}`;
  if (f.p85At === null) return `${day(f.p15At)} (${f.p15Weeks}w) or later; 85% not within ${MAX_WEEKS}w ${pace}`;
  if (f.p15Weeks === f.p85Weeks) return `by ${day(f.p15At)} (${f.p15Weeks}w) ${pace}`;
  return `${day(f.p15At)} to ${day(f.p85At)} (${f.p15Weeks}w to ${f.p85Weeks}w) ${pace}`;
}

/** "8 done in 12w", "at least 8 done in 12w" (history cut), "done unknown" (no history). */
function doneText(done: number, s: Pick<ScopeEpics, "doneAtLeast">, historyWeeks: string | null): string {
  return historyWeeks === null ? "done unknown" : `${s.doneAtLeast ? "at least " : ""}${done} done in ${historyWeeks}`;
}

/** The counts in words: "5 open, 8 done in 12w, 2 outside the scope (1 open)". */
export function countsText(e: EpicLine, s: Pick<ScopeEpics, "doneAtLeast">, historyWeeks: string | null): string {
  const parts = [`${e.open.length} open`, doneText(e.done, s, historyWeeks)];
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

/** "not judged: stalled, slow in QA", or null when all was judged. */
export function notJudgedText(e: EpicLine): string | null {
  return e.notJudged.length ? `not judged: ${keysText(e.notJudged)}` : null;
}

/**
 * The findings by kind: "due ABC-15; blocked ABC-14; slow ABC-11, ABC-12", keys capped per kind,
 * then what was not judged; "none" without either; "none found; not judged: ..." when nothing was
 * found but not all was judged (never an all-clear over it).
 */
export function findingsText(e: EpicLine, shown = KEYS_SHOWN): string {
  const nj = notJudgedText(e);
  if (!e.findings.length) return nj ? `none found; ${nj}` : "none";
  const found = FINDING_KINDS.flatMap((k) => {
    const keys = [...new Set(e.findings.filter((f) => f.kind === k).map((f) => f.issueKey))];
    return keys.length ? [`${KIND_WORD[k]} ${keysText(keys, shown)}`] : [];
  });
  return [...found, ...(nj ? [nj] : [])].join("; ");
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

/** The no-epic line: counts only; unknown when the open cards could not be read. */
export function noEpicText(s: ScopeEpics, historyWeeks: string | null): string {
  if (!s.noEpic) return "unknown: the open cards could not be read";
  const sub = s.subtasks ? `; ${n(s.subtasks, "open sub-task")} not rolled up` : "";
  return `${s.noEpic.open} open, ${doneText(s.noEpic.done, s, historyWeeks)}${sub}`;
}

/** The empty list in words: none, or unknown when the open cards could not be read. */
export function noEpicsText(s: ScopeEpics): string {
  return s.openCards === null
    ? "Epics unknown: the open cards could not be read."
    : "No epic has open cards in the scope or cards done in the history.";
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
  if (parts.length) return parts.join(" · ");
  return e.notJudged.length ? `none found; ${notJudgedText(e)}` : "no finding";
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
    if (s.openCards === null) L.push("epics: unknown | the open cards could not be read");
    else if (!s.epics.length) L.push("epics: none");
    else
      L.push("epics: key | open | done | outside | cards with findings: by kind | range | epic due | status | summary");
    for (const e of s.epics.slice(0, EPICS_SHOWN)) {
      const total = e.outside ? e.outside.open.length + e.outside.done : 0;
      const outside = e.outside === null ? "unknown" : total ? `${total} (${e.outside.open.length} open)` : "0";
      L.push(
        `  ${cell(e.key)} | ${e.open.length} | ${hw === null ? "unknown" : `${s.doneAtLeast ? "at least " : ""}${e.done}`} | ${outside} | ${e.findings.length || !e.notJudged.length ? `${e.cardsWithFindings.length}: ` : ""}${cell(findingsText(e))} | ${cell(forecastText(e.forecast, timeZone, s.until))} | ${e.due ? cell(e.due.text) : e.read ? "none" : "unknown"} | ${e.read ? cell(e.status) : "not read"} | ${cell(e.summary)}`,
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
        doneAtLeast: s.doneAtLeast,
        epics:
          s.openCards === null
            ? null
            : s.epics.map((e) => ({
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
                notJudged: e.notJudged,
                forecast: {
                  ...e.forecast,
                  p15At: iso(e.forecast.p15At),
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
