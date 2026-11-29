// Blocked time by cause: what cost a scope's cards the most time in the history period, rebuilt
// from the changelogs of the history read (see collectHistory). Pure, with no I/O. Three kinds of
// line:
//
// - blocker: per blocking issue, the time cards spent linked as "is blocked by" it while it was
//   open (its status category not Done);
// - flagged: the time cards spent flagged (the Flagged field, as the attention rule reads it);
// - status: per status whose name looks blocked (blocked, on hold, impediment: `looksBlocked`, the
//   rule the attention list and `jiradiff explain` use), the time cards spent in it.
//
// Only a card's work time counts: from its move into an In Progress status to its next move into
// Done, within the period. Each line counts a card's time once; lines overlap (a card flagged in
// a Blocked status is in both), so they do not add up to the total, which counts each instant of
// each card once. It says what Jira recorded, "while", never "because".
//
// Nothing is guessed:
// - A blocking link is known from the changelog's Link items ("This issue is blocked by ABC-12",
//   added and removed). A link the changelog shows only as removed, or that Jira holds now without
//   a recorded addition, began at a time the changelog does not show: it is listed as "since
//   unknown" and its time is not counted. A link recorded as added that Jira no longer holds was
//   removed at an unknown time: listed as "end unknown", not counted.
// - Whether a blocker was open comes from its own changelog. A blocker that could not be read (not
//   in the history read, and not readable to the API user) is listed, not counted.
//   One linked while in a status of unknown category is listed too, not counted.
// - A gap in a card's changelog (a change leaves a status the previous one did not enter) hides its
//   status: that stretch is not counted, and the card is listed.

import { isBlockedByLink, isFlaggedField, isLinkField, looksBlocked } from "./attention.ts";
import { cell, utcMinute } from "./explain.ts";
import { formatIsoInZone } from "./time.ts";
import { statusSteps } from "./timeinstatus.ts";
import type { ChangeItem, IssueRecord, StatusCategory, StatusInfo } from "./types.ts";
import { CALENDAR, type Clock, type WorkingJson, workingJson, workingSpec } from "./workingtime.ts";

/** Lines the printed outputs show; the rest are folded into "and N more". JSON has all. */
export const LINES_SHOWN = 10;
/** Card keys shown per line in the printed outputs; JSON has all. */
export const KEYS_SHOWN = 5;

export type BlockedKind = "blocker" | "flagged" | "status";
const KIND_ORDER: BlockedKind[] = ["blocker", "flagged", "status"];

/** A time span [from, to) in epoch ms. */
type Iv = [number, number];

export interface BlockedCard {
  issueKey: string;
  /** Whole seconds of the card's work time in the period counted on this line (or in the total). */
  seconds: number;
}

export interface BlockedLine {
  kind: BlockedKind;
  /** The blocking issue's key, "Flagged", or the status's name. */
  cause: string;
  /** Whole seconds over the cards, each card's time counted once. */
  seconds: number;
  /** Most time first. */
  cards: BlockedCard[];
  /** kind blocker: the blocking issue as read. */
  blocker?: { key: string; summary: string; url: string; status: string | null; statusCategory: StatusCategory | null };
}

export interface UnknownLink {
  issueKey: string;
  blocker: string;
}

export interface ScopeBlocked {
  scopeId: string;
  scopeLabel?: string;
  /** The period: the history's start, and --until. */
  since: number;
  until: number;
  /** Cards of the scope looked at (its primary cards in the history). */
  cards: number;
  /** The history read was cut at --history-max: older cards are missing. */
  truncated: boolean;
  /** The clock durations are measured with; absent for calendar time. */
  clock?: WorkingJson;
  /** Whole seconds of work time of all cards in the period. */
  workSeconds: number;
  /** Per card, each instant counted once across all lines. */
  total: { seconds: number; cards: BlockedCard[] };
  /** Most time first. */
  lines: BlockedLine[];
  unknown: {
    /** Linked at a time the changelog does not show: not counted. */
    sinceUnknown: UnknownLink[];
    /** Recorded as added, no longer linked now, removal not recorded: not counted. */
    endUnknown: UnknownLink[];
    /** Blocking issues that could not be read, so whether they were open is unknown: not counted. */
    unread: Array<{ blocker: string; cards: string[] }>;
    /** Blocking issues read, linked while in a status of unknown category, so whether open is unknown: not counted. */
    unknownCategory: Array<{ blocker: string; cards: string[] }>;
    /** Cards with a changelog gap in the period: their time while it hides their status is not counted. */
    gaps: string[];
  };
  /** Whether Jira's current links were read (the blocked view reads them; the daily report does not). */
  currentLinksRead: boolean;
}

export interface BlockedOptions {
  scopeId: string;
  scopeLabel?: string;
  since: number;
  until: number;
  statuses: Map<string, StatusInfo>;
  clock?: Clock;
  truncated?: boolean;
  /** Issues whose changelog tells whether a blocker was open, by key (upper case). */
  records: Map<string, IssueRecord>;
  /**
   * Jira's current "is blocked by" links, by card key: the blocker keys. Undefined when not read:
   * then a link's presence now is not checked.
   */
  currentLinks?: Map<string, string[]>;
}

const NEG = Number.NEGATIVE_INFINITY;
const POS = Number.POSITIVE_INFINITY;
const KEY = /\b[A-Z][A-Z0-9_]*-\d+\b/;
const blank = (v: string | null | undefined): string | null =>
  v === undefined || v === null || v.trim() === "" ? null : v;
const known = (t: number | null | undefined): t is number => typeof t === "number" && Number.isFinite(t) && t > 0;

/** Sorted, merged, non-empty spans. */
export function union(xs: Iv[]): Iv[] {
  const s = xs.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  const out: Iv[] = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The spans in both (each merged first). */
export function intersect(xs: Iv[], ys: Iv[]): Iv[] {
  const a = union(xs);
  const b = union(ys);
  const out: Iv[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const lo = Math.max(a[i]![0], b[j]![0]);
    const hi = Math.min(a[i]![1], b[j]![1]);
    if (hi > lo) out.push([lo, hi]);
    if (a[i]![1] < b[j]![1]) i++;
    else j++;
  }
  return out;
}

const measure = (xs: Iv[], clock: Clock): number => union(xs).reduce((s, [a, b]) => s + clock.between(a, b), 0);

/** A status's category: from the site's statuses, else the card's own status now. */
function categoryOf(id: string | null, statuses: Map<string, StatusInfo>, issue: IssueRecord): StatusCategory {
  if (!id) return "unknown";
  return statuses.get(id)?.category ?? (issue.status?.id === id ? issue.status.category : "unknown");
}

/**
 * The status of an issue over time from its changelog: spans with the status id and name, and the
 * spans a changelog gap hides (or before the first change, when the creation time is unknown).
 */
interface Span {
  iv: Iv;
  id: string | null;
  name: string | null;
  /** A changelog gap (of any length, even none) ends where this span starts. */
  afterGap: boolean;
}

function statusSpans(issue: IssueRecord, statuses: Map<string, StatusInfo>): { spans: Span[]; gaps: Iv[] } {
  const steps = statusSteps(issue.histories, issue.created);
  const spans: Span[] = [];
  const gaps: Iv[] = [];
  let cur = steps.length ? steps[0]!.fromId : (issue.status?.id ?? null);
  let curText = steps.length ? steps[0]!.from : (issue.status?.name ?? null);
  let t: number | null = known(issue.created) ? issue.created : null;
  const name = (id: string | null, text: string | null): string | null =>
    (id ? statuses.get(id)?.name : undefined) ?? text ?? id;
  // The next span follows a gap (even one of no length): what came before it is unknown.
  let afterGap = false;
  for (const s of steps) {
    if (t === null || s.fromId !== cur) {
      gaps.push([t ?? NEG, s.at]);
      afterGap = true;
    } else {
      spans.push({ iv: [t, s.at], id: cur, name: name(cur, curText), afterGap });
      afterGap = false;
    }
    cur = s.toId;
    curText = s.to;
    t = s.at;
  }
  if (t !== null) spans.push({ iv: [t, POS], id: cur, name: name(cur, curText), afterGap });
  else gaps.push([NEG, POS]);
  return { spans, gaps };
}

/**
 * A card's work time: from its move into an In Progress status to its next move into Done. A card
 * that is in progress before its first recorded change (created there) counts from its creation.
 * After a changelog gap it counts again from its next move into an In Progress status.
 */
export function workSpans(
  issue: IssueRecord,
  statuses: Map<string, StatusInfo>,
): { work: Array<{ iv: Iv; name: string | null }>; gaps: Iv[] } {
  const { spans, gaps } = statusSpans(issue, statuses);
  const work: Array<{ iv: Iv; name: string | null }> = [];
  let started = false;
  for (const s of spans) {
    // After a gap, whether the card had started is unknown, so only In Progress counts.
    if (s.afterGap) started = false;
    const c = categoryOf(s.id, statuses, issue);
    if (c === "indeterminate") started = true;
    else if (c === "done" || c === "unknown") started = false;
    if (started) work.push({ iv: s.iv, name: s.name });
  }
  return { work, gaps };
}

/** When the Flagged field was set, from its changelog items; set before the first item means since creation. */
export function flaggedSpans(issue: IssueRecord): Iv[] {
  const items = items_(issue).filter((x) => isFlaggedField(x.it.field));
  if (!items.length) return [];
  const on = (v: string | null, text: string | null): boolean => blank(v) !== null || blank(text) !== null;
  const out: Iv[] = [];
  let openAt: number | null = on(items[0]!.it.from, items[0]!.it.fromText)
    ? known(issue.created)
      ? issue.created
      : NEG
    : null;
  for (const { at, it } of items) {
    const set = on(it.to, it.toText);
    if (set && openAt === null) openAt = at;
    else if (!set && openAt !== null) {
      out.push([openAt, at]);
      openAt = null;
    }
  }
  if (openAt !== null) out.push([openAt, POS]);
  return out;
}

function items_(issue: IssueRecord): Array<{ at: number; it: ChangeItem }> {
  return [...issue.histories]
    .sort((a, b) => a.at - b.at || Number(a.id) - Number(b.id))
    .flatMap((h) => h.items.map((it) => ({ at: h.at, it })));
}

/** The issue key a link item names: its raw value, else the key in its text. */
const linkKey = (v: string | null, text: string | null): string | null =>
  (blank(v) ?? text?.match(KEY)?.[0] ?? null)?.trim().toUpperCase() ?? null;

export interface LinkHistory {
  /** Known spans while linked: from a recorded addition to a recorded removal (or on). */
  spans: Iv[];
  /** Linked before the changelog shows (its first record is a removal, or Jira holds it now with none recorded). */
  sinceUnknown: boolean;
  /** Recorded as added and not removed, but Jira no longer holds it: removed at an unknown time. */
  endUnknown: boolean;
}

/**
 * A card's "is blocked by" links per blocker, from the changelog's Link items, checked against
 * `now` (the blocker keys Jira holds now) when given.
 */
export function linkHistories(issue: IssueRecord, now?: string[]): Map<string, LinkHistory> {
  const toggles = new Map<string, Array<{ at: number; on: boolean }>>();
  for (const { at, it } of items_(issue)) {
    if (!isLinkField(it.field)) continue;
    const add = (key: string | null, on: boolean): void => {
      if (!key) return;
      toggles.set(key, [...(toggles.get(key) ?? []), { at, on }]);
    };
    if (isBlockedByLink(it.fromText)) add(linkKey(it.from, it.fromText), false);
    if (isBlockedByLink(it.toText)) add(linkKey(it.to, it.toText), true);
  }
  const out = new Map<string, LinkHistory>();
  for (const [key, ts] of toggles) {
    const h: LinkHistory = { spans: [], sinceUnknown: !ts[0]!.on, endUnknown: false };
    let openAt: number | null = null;
    for (const t of ts) {
      if (t.on && openAt === null) openAt = t.at;
      else if (!t.on && openAt !== null) {
        h.spans.push([openAt, t.at]);
        openAt = null;
      }
    }
    const linkedNow = openAt !== null;
    const held = now?.includes(key);
    if (linkedNow && held === false) h.endUnknown = true;
    else if (openAt !== null) h.spans.push([openAt, POS]);
    if (!linkedNow && held === true) h.sinceUnknown = true;
    out.set(key, h);
  }
  for (const key of now ?? []) if (!out.has(key)) out.set(key, { spans: [], sinceUnknown: true, endUnknown: false });
  return out;
}

/** When an issue was open (status category not Done), from its changelog; a gap hides it. */
export function openSpans(issue: IssueRecord, statuses: Map<string, StatusInfo>): Iv[] {
  return statusSpans(issue, statuses)
    .spans.filter((s) => {
      const c = categoryOf(s.id, statuses, issue);
      return c !== "done" && c !== "unknown";
    })
    .map((s) => s.iv);
}

/**
 * Blocked time by cause for one scope's cards (its primary cards in the history) over the period
 * (since, until]. See the file comment for the rules.
 */
export function blockedTime(cards: IssueRecord[], o: BlockedOptions): ScopeBlocked {
  const clock = o.clock ?? CALENDAR;
  const period: Iv = [o.since, o.until];
  const secs = (ms: number): number => Math.floor(ms / 1000);
  const lines = new Map<string, BlockedLine>();
  const line = (kind: BlockedKind, cause: string): BlockedLine => {
    const k = `${kind}\u0000${cause}`;
    let l = lines.get(k);
    if (!l) {
      l = { kind, cause, seconds: 0, cards: [] };
      lines.set(k, l);
    }
    return l;
  };
  const add = (kind: BlockedKind, cause: string, key: string, ivs: Iv[]): void => {
    const s = secs(measure(ivs, clock));
    if (s <= 0) return;
    const l = line(kind, cause);
    l.seconds += s;
    l.cards.push({ issueKey: key, seconds: s });
  };
  const opens = new Map<string, Iv[] | null>();
  const openOf = (key: string): Iv[] | null => {
    if (!opens.has(key)) {
      const r = o.records.get(key);
      opens.set(key, r ? openSpans(r, o.statuses) : null);
    }
    return opens.get(key)!;
  };
  /** When a read blocker was in a status of unknown category. */
  const oddOf = (r: IssueRecord): Iv[] =>
    statusSpans(r, o.statuses)
      .spans.filter((s) => categoryOf(s.id, o.statuses, r) === "unknown")
      .map((s) => s.iv);
  const total: BlockedCard[] = [];
  const sinceUnknown: UnknownLink[] = [];
  const endUnknown: UnknownLink[] = [];
  const unread = new Map<string, string[]>();
  const oddCategory = new Map<string, string[]>();
  const gaps: string[] = [];
  let workSeconds = 0;

  for (const card of cards) {
    const w = workSpans(card, o.statuses);
    const work = intersect(
      w.work.map((x) => x.iv),
      [period],
    );
    // A gap touches the period, even one of no length (it still hides whether the card had started).
    if (w.gaps.some(([a, z]) => a <= o.until && z >= o.since)) gaps.push(card.key);
    if (!work.length) continue;
    workSeconds += secs(measure(work, clock));
    const counted: Iv[] = [];
    const take = (kind: BlockedKind, cause: string, ivs: Iv[]): void => {
      const x = intersect(ivs, work);
      counted.push(...x);
      add(kind, cause, card.key, x);
    };
    // Waiting statuses: per status name.
    const byStatus = new Map<string, Iv[]>();
    for (const s of w.work)
      if (s.name && looksBlocked(s.name)) byStatus.set(s.name, [...(byStatus.get(s.name) ?? []), s.iv]);
    for (const [name, ivs] of byStatus) take("status", name, ivs);
    take("flagged", "Flagged", flaggedSpans(card));
    const now = o.currentLinks ? (o.currentLinks.get(card.key) ?? []) : undefined;
    for (const [key, h] of linkHistories(card, now)) {
      if (key === card.key) continue;
      const open = openOf(key);
      // A link of unknown start or end matters only if the blocker may have been open during the card's work.
      const mayMatter = open === null || intersect(open, work).length > 0;
      if (h.sinceUnknown && mayMatter) sinceUnknown.push({ issueKey: card.key, blocker: key });
      if (h.endUnknown && mayMatter) endUnknown.push({ issueKey: card.key, blocker: key });
      if (!intersect(h.spans, work).length) continue;
      if (open === null) {
        unread.set(key, [...(unread.get(key) ?? []), card.key]);
        continue;
      }
      take("blocker", key, intersect(h.spans, open));
      if (intersect(intersect(h.spans, work), oddOf(o.records.get(key)!)).length)
        oddCategory.set(key, [...(oddCategory.get(key) ?? []), card.key]);
    }
    const s = secs(measure(counted, clock));
    if (s > 0) total.push({ issueKey: card.key, seconds: s });
  }

  const byTime = (a: BlockedCard, b: BlockedCard): number =>
    b.seconds - a.seconds || a.issueKey.localeCompare(b.issueKey);
  const sorted = [...lines.values()]
    .map((l) => {
      l.cards.sort(byTime);
      if (l.kind !== "blocker") return l;
      const r = o.records.get(l.cause);
      return {
        ...l,
        blocker: {
          key: r?.key ?? l.cause,
          summary: r?.summary ?? "",
          url: r?.url ?? "",
          status: r?.status?.name ?? null,
          statusCategory: r?.status?.category ?? null,
        },
      };
    })
    .sort(
      (a, b) =>
        b.seconds - a.seconds ||
        KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
        a.cause.localeCompare(b.cause),
    );
  const byLink = (a: UnknownLink, b: UnknownLink): number =>
    a.issueKey.localeCompare(b.issueKey) || a.blocker.localeCompare(b.blocker);
  return {
    scopeId: o.scopeId,
    ...(o.scopeLabel ? { scopeLabel: o.scopeLabel } : {}),
    since: o.since,
    until: o.until,
    cards: cards.length,
    truncated: Boolean(o.truncated),
    ...(clock.working ? { clock: workingJson(clock.working) } : {}),
    workSeconds,
    total: { seconds: total.reduce((s, c) => s + c.seconds, 0), cards: total.sort(byTime) },
    lines: sorted,
    unknown: {
      sinceUnknown: sinceUnknown.sort(byLink),
      endUnknown: endUnknown.sort(byLink),
      unread: [...unread]
        .map(([blocker, keys]) => ({ blocker, cards: keys.sort() }))
        .sort((a, b) => a.blocker.localeCompare(b.blocker)),
      unknownCategory: [...oddCategory]
        .map(([blocker, keys]) => ({ blocker, cards: keys.sort() }))
        .sort((a, b) => a.blocker.localeCompare(b.blocker)),
      gaps: gaps.sort(),
    },
    currentLinksRead: o.currentLinks !== undefined,
  };
}

/** The blockers a scope's cards name in their changelogs or links now, upper case. */
export function blockerKeys(cards: IssueRecord[], currentLinks?: Map<string, string[]>): string[] {
  const keys = new Set<string>();
  for (const c of cards) for (const k of linkHistories(c, currentLinks?.get(c.key) ?? []).keys()) keys.add(k);
  return [...keys].sort();
}

/** Issues by key (upper case): the window's first, then each scope's history. */
export function recordsByKey(
  window: IssueRecord[],
  history: Array<{ issues: IssueRecord[] }> = [],
): Map<string, IssueRecord> {
  const out = new Map<string, IssueRecord>();
  for (const i of [...window, ...history.flatMap((h) => h.issues)])
    if (!out.has(i.key.toUpperCase())) out.set(i.key.toUpperCase(), i);
  return out;
}

/** The daily report's line about blocked time (ScopeFlow.blocked): the costliest cause, from the history alone. */
export interface BlockedTop {
  top: { kind: BlockedKind; cause: string; text: string; seconds: number; cards: number } | null;
  /** Blocking issues the history and the window do not hold, so not counted here. */
  unreadBlockers: number;
}

/**
 * The report's summary of a scope's blocked time; null when nothing was blocked and no blocker was
 * unread. A costliest cause under 0.1 card-days is left out: too little for a line in the report
 * (the blocked view still lists it).
 */
export function blockedTop(b: ScopeBlocked): BlockedTop | null {
  const first = b.lines[0];
  const l = first && cardDays(first.seconds, daySecondsOf(b)) !== "<0.1" ? first : undefined;
  if (!l && !b.unknown.unread.length) return null;
  return {
    top: l ? { kind: l.kind, cause: l.cause, text: lineText(l, b), seconds: l.seconds, cards: l.cards.length } : null,
    unreadBlockers: b.unknown.unread.length,
  };
}

// ---------------------------------------------------------------------------------------------
// Words.

const DAY = 86_400;
/** The length of a day "d": one working day under working time, else 24 hours. */
export const daySecondsOf = (b: Pick<ScopeBlocked, "clock">): number => b.clock?.daySeconds ?? DAY;

/** Card-days: one decimal under 10, whole above ("14", "9.5", "0.3"); "<0.1" for a sliver. */
export function cardDays(seconds: number, daySeconds = DAY): string {
  const x = seconds / daySeconds;
  const r = Math.round(x * 10) / 10;
  if (r >= 10) return String(Math.round(x));
  if (r === 0 && seconds > 0) return "<0.1";
  return r.toFixed(1);
}

const cards = (n: number): string => `${n} ${n === 1 ? "card" : "cards"}`;
const were = (n: number): string => `${cards(n)} ${n === 1 ? "was" : "were"}`;

/** The unit's name: "card-days" or "working card-days". */
export const unitName = (b: Pick<ScopeBlocked, "clock">): string => (b.clock ? "working card-days" : "card-days");

/** The cause as a label: "ABC-12 open", "Flagged", "Status Blocked". */
export function causeLabel(l: Pick<BlockedLine, "kind" | "cause">): string {
  if (l.kind === "blocker") return `${l.cause} open`;
  if (l.kind === "status") return `Status ${l.cause}`;
  return l.cause;
}

/** "while 3 cards were linked as blocked by it". */
export function whilePhrase(l: BlockedLine): string {
  const n = l.cards.length;
  if (l.kind === "blocker") return `while ${were(n)} linked as blocked by it`;
  if (l.kind === "flagged") return `while ${were(n)} flagged`;
  return `while ${were(n)} in it`;
}

/** "ABC-12 open: 14 card-days while 3 cards were linked as blocked by it". */
export function lineText(l: BlockedLine, b: Pick<ScopeBlocked, "clock">): string {
  return `${causeLabel(l)}: ${cardDays(l.seconds, daySecondsOf(b))} ${unitName(b)} ${whilePhrase(l)}`;
}

/** "25 card-days while 9 cards were blocked, flagged or in a waiting status, of 410 card-days of work". */
export function totalText(b: ScopeBlocked): string {
  const d = daySecondsOf(b);
  return `${cardDays(b.total.seconds, d)} ${unitName(b)} while ${were(b.total.cards.length)} linked as blocked by an open issue, flagged or in a waiting status (each card's time counted once), of ${cardDays(b.workSeconds, d)} ${unitName(b)} of work in the period`;
}

/** "ABC-1, ABC-2, ABC-3, ABC-4, ABC-5 and 3 more". */
export function keysText(keys: string[], shown = KEYS_SHOWN): string {
  const head = keys.slice(0, shown).join(", ");
  return keys.length > shown ? `${head} and ${keys.length - shown} more` : head;
}

/** "and 3 more causes (2.1 card-days, JSON has all)", or null when every line is shown. */
export function moreLines(b: ScopeBlocked, shown = LINES_SHOWN): string | null {
  const rest = b.lines.slice(shown);
  if (!rest.length) return null;
  const s = rest.reduce((x, l) => x + l.seconds, 0);
  return `and ${rest.length} more ${rest.length === 1 ? "cause" : "causes"} (${cardDays(s, daySecondsOf(b))} ${unitName(b)}; JSON has all)`;
}

/** The rules, in words, for every output. */
export const BLOCKED_RULES = {
  workTime: "a card's time from its move into an In Progress status to its next move into Done, within the period",
  blocker:
    "per blocking issue: time while the card was linked as 'is blocked by' it (Link changes in the changelog) and it was open (status category not Done, from its own changelog)",
  flagged: "time while the Flagged field was set",
  status: "per status whose name says blocked, on hold or impediment: time in it",
  overlap:
    "each line counts a card's time once; lines overlap, so they do not add up to the total, which counts each instant of each card once",
  linesShown: LINES_SHOWN,
  keysShown: KEYS_SHOWN,
};

/** What the outputs say they cannot show. */
export function blockedNotes(b: ScopeBlocked): string[] {
  const notes = [
    `counted: ${BLOCKED_RULES.workTime}`,
    "lines overlap (a card flagged in a Blocked status is in both); the total counts each card's time once",
    "cards in the scope now: cards that left it, and cards that sat all period in a To Do status, are not read",
  ];
  if (!b.currentLinksRead)
    notes.push("links Jira holds now were not read: links without a recorded addition are not seen");
  else
    notes.push(
      "the daily report's Blocked time line can differ: it counts from the history and the window alone, without the links Jira holds now or the blockers outside them",
    );
  if (b.truncated) notes.push("history cut at --history-max: older cards are missing");
  return notes;
}

/** The unknown parts in words, one per kind; empty when all is known. */
export function unknownLines(b: ScopeBlocked): string[] {
  const out: string[] = [];
  const pairs = (xs: UnknownLink[]): string => keysText(xs.map((x) => `${x.issueKey} by ${x.blocker}`));
  if (b.unknown.sinceUnknown.length)
    out.push(
      `${b.unknown.sinceUnknown.length === 1 ? "1 link" : `${b.unknown.sinceUnknown.length} links`} since a time the changelog does not show, not counted: ${pairs(b.unknown.sinceUnknown)}`,
    );
  if (b.unknown.endUnknown.length)
    out.push(
      `${b.unknown.endUnknown.length === 1 ? "1 link" : `${b.unknown.endUnknown.length} links`} removed at a time the changelog does not show, not counted: ${pairs(b.unknown.endUnknown)}`,
    );
  if (b.unknown.unread.length)
    out.push(
      `${b.unknown.unread.length === 1 ? "1 blocking issue" : `${b.unknown.unread.length} blocking issues`} not read, so whether open is unknown, not counted: ${keysText(b.unknown.unread.map((u) => `${u.blocker} (${cards(u.cards.length)})`))}`,
    );
  const odd = b.unknown.unknownCategory;
  if (odd.length)
    out.push(
      `${odd.length === 1 ? "1 blocking issue" : `${odd.length} blocking issues`} in a status of unknown category, so whether open is unknown, not counted: ${keysText(odd.map((u) => `${u.blocker} (${cards(u.cards.length)})`))}`,
    );
  if (b.unknown.gaps.length) out.push(`changelog gap, status unknown there, not counted: ${keysText(b.unknown.gaps)}`);
  return out;
}

/** "12w", "10d", "36h": the period's length. */
export function periodLength(ms: number): string {
  const day = 86_400_000;
  if (ms % (7 * day) === 0) return `${ms / (7 * day)}w`;
  if (ms % day === 0) return `${ms / day}d`;
  return `${Math.round(ms / 3_600_000)}h`;
}

// ---------------------------------------------------------------------------------------------
// Text for agents and JSON.

/**
 * The table as compact text for agents, per scope: a fixed order of lines, `key value` pairs and
 * `|` columns, times in UTC; at most LINES_SHOWN lines and KEYS_SHOWN keys per line (JSON has all).
 */
export function blockedText(scopes: ScopeBlocked[]): string {
  const L: string[] = [];
  if (!scopes.length) L.push("blocked none | no history was read (see the warnings)");
  for (const b of scopes) {
    const d = daySecondsOf(b);
    L.push(
      `blocked ${cell(b.scopeId)}${b.scopeLabel ? ` ${cell(b.scopeLabel)}` : ""} | asof ${utcMinute(b.until)} | period ${utcMinute(b.since)}..${utcMinute(b.until)} (${periodLength(b.until - b.since)}) | cards ${b.cards}${b.truncated ? ", capped" : ""} | unit ${unitName(b)}, 1d = ${d / 3600}h`,
    );
    if (b.clock) L.push(`clock ${workingSpec(b.clock)} (holidays not known)`);
    for (const n of blockedNotes(b)) L.push(`note ${cell(n)}`);
    L.push(`total ${cell(totalText(b))}`);
    if (!b.lines.length) L.push("lines none");
    else L.push(`lines: kind | cause | ${unitName(b)} | cards | in words`);
    for (const l of b.lines.slice(0, LINES_SHOWN)) {
      const keys = keysText(l.cards.map((c) => `${c.issueKey} ${cardDays(c.seconds, d)}`));
      L.push(
        `  ${l.kind} | ${cell(l.cause)} | ${cardDays(l.seconds, d)} | ${l.cards.length}: ${cell(keys)} | ${cell(lineText(l, b))}${l.blocker ? ` | now ${cell(l.blocker.status)}: ${cell(l.blocker.summary)}` : ""}`,
      );
    }
    const more = moreLines(b);
    if (more) L.push(`  ${more}`);
    const unknown = unknownLines(b);
    if (!unknown.length) L.push("unknown none");
    for (const u of unknown) L.push(`unknown ${cell(u)}`);
  }
  return `${L.join("\n")}\n`;
}

/** As JSON (`schemaVersion: 1`): every line and every card, times ISO 8601 with the zone's offset. */
export function blockedJson(scopes: ScopeBlocked[], timezone: string, warnings: string[] = []): string {
  const iso = (t: number): string => formatIsoInZone(t, timezone);
  return JSON.stringify(
    {
      schemaVersion: 1,
      timezone,
      rules: BLOCKED_RULES,
      scopes: scopes.map((b) => {
        const d = daySecondsOf(b);
        const days = (s: number): number => Math.round((s / d) * 100) / 100;
        return {
          scopeId: b.scopeId,
          scopeLabel: b.scopeLabel ?? null,
          since: iso(b.since),
          until: iso(b.until),
          cards: b.cards,
          truncated: b.truncated,
          clock: b.clock ?? null,
          daySeconds: d,
          currentLinksRead: b.currentLinksRead,
          workSeconds: b.workSeconds,
          total: {
            seconds: b.total.seconds,
            cardDays: days(b.total.seconds),
            text: totalText(b),
            cards: b.total.cards,
          },
          lines: b.lines.map((l) => ({
            kind: l.kind,
            cause: l.cause,
            text: lineText(l, b),
            seconds: l.seconds,
            cardDays: days(l.seconds),
            ...(l.blocker ? { blocker: l.blocker } : {}),
            cards: l.cards,
          })),
          unknown: b.unknown,
          notes: blockedNotes(b),
        };
      }),
      warnings,
    },
    null,
    2,
  );
}
