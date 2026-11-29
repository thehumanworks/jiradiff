// Unplanned work, after Rework: per window, the share of the cards started in it that were
// started within a day of their creation, judged against the same share in the earlier windows of
// "Compared with before" by Rework's rule. Pure, from the full changelogs the history read holds,
// so it adds no Jira request. It says what the changelog shows, never why.
//
// The rules:
// - Started: a card's cycle start (trend.ts): the first move into an In Progress category status
//   in a cycle (from creation, or after a done that counts and that a reopening followed). The
//   share's "of": the cards with a start in the window, each once.
// - A candidate: a card whose first move ever into an In Progress status (or its creation in
//   one) falls in the window, at most a day after its creation. A day is 24 hours, or one working
//   day under working time. So a candidate was created in the window or in the day before it.
// - A window is unknown when a gap in a card's changelog may hide a start in it (as in Rework).
// - Each candidate is `ambiguous` when the changelog shows a sign of planned work (a sub-task;
//   a child of a card already in progress; created and started by one person within 15 minutes;
//   moved in from another project; created in a batch), else `clear`. Signs of unplanned work
//   (a bug type, priority raised before the start, a top-two priority) are listed as evidence and
//   never decide. The agent that reads them judges; jiradiff never does.

import { formatElapsed } from "./time.ts";
import { hasGap } from "./flow.ts";
import { judgeShare, pct, REWORK_CARDS_SHOWN, type ReworkCount } from "./rework.ts";
import { statusSteps } from "./timeinstatus.ts";
import { cardEvents, MIN_WINDOWS, type ScopeTrend, spanLabel, statusAt, type TrendVerdict } from "./trend.ts";
import type { Author, BoardColumn, IssueRecord, StatusCategory, StatusInfo } from "./types.ts";
import { CALENDAR, type Clock } from "./workingtime.ts";

/** Created and started by one person within this long: may be planned work written down as it began. */
export const SAME_PERSON_MS = 15 * 60_000;
/** Cards created by one reporter within a minute that make a batch (this card included). */
export const BATCH_MIN = 5;
export const BATCH_MS = 60_000;
/** Card keys in the report's line at most. */
export const UNPLANNED_CARDS_SHOWN = REWORK_CARDS_SHOWN;

/** `not_checked`: a planned-work rule could not run (reporter or account id unknown, parent not read). */
export type PlannedSign = "sub_task" | "parent_in_progress" | "same_person" | "moved_in" | "batch" | "not_checked";
export type UnplannedSign = "bug" | "priority_raised" | "top_priority";

/** One piece of evidence, with its words. */
export interface Sign<C extends string> {
  code: C;
  text: string;
}

/** A card started within a day of its creation, with the evidence an agent needs to judge it. */
export interface UnplannedCard {
  issueKey: string;
  url: string;
  /** Title, issue type, priority and labels as Jira holds them now; the reporter at creation. */
  summary: string;
  issueType: string | null;
  priority: string | null;
  labels: string[];
  reporter: string | null;
  created: number;
  startedAt: number;
  /** Who made the move into In Progress; the reporter when the card was created in such a status. */
  startedBy: string | null;
  /** From creation to start, in whole seconds of the report's clock. */
  delaySeconds: number;
  /** The status at the end of the window. */
  status: string | null;
  statusCategory: StatusCategory | null;
  parentKey: string | null;
  /** `ambiguous` when a sign of planned work shows; `clear` otherwise. The agent judges either way. */
  judgement: "clear" | "ambiguous";
  planned: Sign<PlannedSign>[];
  unplanned: Sign<UnplannedSign>[];
  /** The judgement in words. */
  reason: string;
}

/** One earlier window's counts; null when a gap in a changelog may hide a start in it. */
export interface UnplannedWindow {
  since: number;
  until: number;
  count: number | null;
  of: number | null;
}

/** Unplanned work of one scope (`flow[].unplanned` in the JSON). */
export interface ScopeUnplanned {
  windowMs: number;
  /** A start this long (of the report's clock) after creation, or sooner, makes a candidate. */
  withinSeconds: number;
  /** Under working time: the day is one working day. */
  workingDay?: true;
  /** Why nothing is compared: the reason of "Compared with before". */
  limit?: string;
  /** The window is unknown: a gap in these cards' changelogs may hide a start in it. */
  gapCards?: string[];
  /** Candidates in the window; with gapCards, the ones found (the count may miss some). */
  count: number;
  /** Cards started in the window. */
  of: number;
  /** count / of, rounded to 4 places; null when no card started (or unknown). */
  share: number | null;
  ambiguous: number;
  usual: { low: number; median: number; high: number; windows: number } | null;
  verdict: TrendVerdict;
  /** More than usual: unplanned work takes a larger part of the starts. */
  attention: boolean;
  reason?: string;
  /** The line as the outputs print it, after the label "Unplanned". */
  text: string;
  /** The candidates, oldest start first. */
  cards: UnplannedCard[];
  /** The earlier windows of "Compared with before", oldest first. */
  earlier: UnplannedWindow[];
}

/** What one card contributes: its starts, its first start, and the spans a gap may hide a start in. */
export interface StartEvents {
  issue: IssueRecord;
  /** Cycle starts by `until` (trend.ts). */
  starts: number[];
  /** The first move ever into In Progress (the creation when created in one); undefined: none; null: a gap may hide it. */
  first: number | null | undefined;
  /** Who made the first start. */
  firstBy: Author | null;
  /** The first move into In Progress the changelog shows, gap or not (the creation when created in one). */
  visible: number | undefined;
  hidden: Array<[number, number]>;
}

export function startEvents(
  issue: IssueRecord,
  columns: BoardColumn[] | undefined,
  until: number,
  statuses: Map<string, StatusInfo>,
): StartEvents {
  const isProgress = (id: string | null): boolean => !!id && statuses.get(id)?.category === "indeterminate";
  const all = statusSteps(issue.histories, issue.created);
  const hidden: Array<[number, number]> = [];
  all.forEach((s, i) => {
    if (i > 0 && s.seconds === null) hidden.push([all[i - 1]!.at, s.at]);
  });
  const known = Number.isFinite(issue.created) && issue.created > 0;
  const initial = all[0]?.fromId ?? issue.status?.id ?? null;
  let first: number | null | undefined;
  let firstBy: Author | null = null;
  if (isProgress(initial)) {
    first = known ? issue.created : null;
    firstBy = reporterAtCreation(issue);
  } else {
    const step = all.find((s) => s.at <= until && isProgress(s.toId));
    first = step?.at;
    if (step) {
      const h = issue.histories.find((x) => x.at === step.at && x.items.some((i) => i.fieldId === "status"));
      firstBy = h?.author ?? null;
    }
  }
  const visible = first ?? undefined;
  if (first !== undefined && (first === null || hasGap(issue, first))) first = null;
  else if (first === undefined && hasGap(issue, until)) first = null;
  return { issue, starts: cardEvents(issue, columns, until, statuses).started, first, firstBy, visible, hidden };
}

/** The reporter when the card was created: the first reporter change's old value, or the reporter now. */
export function reporterAtCreation(issue: IssueRecord): Author | null {
  const sorted = [...issue.histories].sort((a, b) => a.at - b.at);
  for (const h of sorted)
    for (const i of h.items)
      if ((i.fieldId ?? i.field).toLowerCase() === "reporter")
        return i.from || i.fromText
          ? { accountId: i.from ?? undefined, displayName: i.fromText ?? "", isBot: false }
          : null;
  return issue.reporter ?? null;
}

const samePerson = (a: Author | null, b: Author | null): boolean =>
  !!a && !!b && (a.accountId && b.accountId ? a.accountId === b.accountId : a.displayName === b.displayName);

/** The cards of a window: started (each once), candidates, and cards whose gap may hide a start in it. */
function windowStarts(cards: StartEvents[], since: number, until: number, clock: Clock) {
  const inside = (t: number | null | undefined): t is number => typeof t === "number" && t > since && t <= until;
  // A gap that may hide a start in the window; or one before it that hides whether the first move
  // into In Progress the changelog shows in the window, within a day of creation, was the card's
  // first (then it is a candidate).
  const hiddenFirst = (c: StartEvents): boolean =>
    c.first === null && inside(c.visible) && clock.between(c.issue.created, c.visible) <= clock.dayMs;
  const gaps = cards
    .filter((c) => c.hidden.some(([a, b]) => a < until && b > since) || hiddenFirst(c))
    .map((c) => c.issue.key);
  const started = cards.filter((c) => c.starts.some(inside));
  const candidates = started.filter((c) => inside(c.first) && clock.between(c.issue.created, c.first) <= clock.dayMs);
  return { gaps, started: started.length, candidates };
}

export function countUnplanned(cards: StartEvents[], since: number, until: number, clock: Clock): UnplannedWindow {
  const w = windowStarts(cards, since, until, clock);
  if (w.gaps.length) return { since, until, count: null, of: null };
  return { since, until, count: w.candidates.length, of: w.started };
}

export interface UnplannedContext {
  statuses: Map<string, StatusInfo>;
  /** Priority ids, highest first. */
  priorityOrder: string[];
  clock?: Clock;
  /** Every card the report's history holds, for the parent of a card. */
  byKey?: Map<string, IssueRecord>;
  /** The cards a batch is counted among: the scope's whole history. Default: the scope's cards. */
  batchPool?: IssueRecord[];
}

/**
 * Unplanned work for one scope, over the same cards and windows as its "Compared with before"
 * (`trend`). Pass the scope's board columns, or undefined without a board.
 */
export function scopeUnplanned(
  issues: IssueRecord[],
  columns: BoardColumn[] | undefined,
  trend: ScopeTrend,
  o: UnplannedContext,
): ScopeUnplanned {
  const clock = o.clock ?? CALENDAR;
  const { since, until } = trend.current;
  const cards = issues.map((i) => startEvents(i, columns, until, o.statuses));
  const earlier = trend.earlier.map((w) => countUnplanned(cards, w.since, w.until, clock));
  const now = windowStarts(cards, since, until, clock);
  const evidence = now.candidates
    .map((c) => candidate(c, until, clock, o, o.batchPool ?? issues))
    .sort((a, b) => a.startedAt - b.startedAt || a.issueKey.localeCompare(b.issueKey));
  const len = spanLabel(trend.windowMs);
  const within = Math.floor(clock.dayMs / 1000);
  const base = {
    windowMs: trend.windowMs,
    withinSeconds: within,
    ...(clock.working ? { workingDay: true as const } : {}),
    count: evidence.length,
    ambiguous: evidence.filter((c) => c.judgement === "ambiguous").length,
    cards: evidence,
    earlier,
  };
  if (now.gaps.length) {
    const r: ScopeUnplanned = {
      ...base,
      limit: "a gap in a card's changelog may hide a start in the window",
      gapCards: now.gaps,
      of: now.started,
      share: null,
      usual: null,
      verdict: "not_enough_history",
      attention: false,
      text: "",
    };
    return { ...r, text: unplannedText(r) };
  }
  const j = judgeShare(
    { count: evidence.length, of: now.started },
    earlier.map((w): ReworkCount | null => (w.count === null ? null : { count: w.count, of: w.of! })),
  );
  const verdict = trend.limit ? "not_enough_history" : j.verdict;
  let reason: string | undefined;
  if (verdict === "not_enough_history")
    reason =
      trend.limit ??
      (now.started === 0
        ? `no card started in the ${len}`
        : `${j.usual?.windows ?? 0} earlier ${j.usual?.windows === 1 ? "window" : "windows"} with a card started; ${MIN_WINDOWS} needed`);
  const r: ScopeUnplanned = {
    ...base,
    ...(trend.limit ? { limit: trend.limit } : {}),
    of: now.started,
    share: now.started ? Math.round((evidence.length / now.started) * 10_000) / 10_000 : null,
    usual: j.usual,
    verdict,
    attention: verdict === "higher",
    ...(reason ? { reason } : {}),
    text: "",
  };
  return { ...r, text: unplannedText(r) };
}

/**
 * The line after the label "Unplanned": "2 of 9 started within a day of creation (22%): ABC-1,
 * ABC-4; usual 0% to 20%: no notable change".
 */
export function unplannedText(u: ScopeUnplanned): string {
  const [now, keys, verdict] = unplannedParts(u);
  return `${now}${keys ? `: ${keys}` : ""}${verdict}`;
}

/** The line's parts: the count, the keys (capped) and the verdict. */
export function unplannedParts(u: ScopeUnplanned): [now: string, keys: string, verdict: string] {
  const len = spanLabel(u.windowMs);
  const shown = u.cards.slice(0, UNPLANNED_CARDS_SHOWN).map((c) => c.issueKey);
  const more = u.cards.length > UNPLANNED_CARDS_SHOWN ? `, and ${u.cards.length - UNPLANNED_CARDS_SHOWN} more` : "";
  const keys = shown.join(", ") + more;
  if (u.gapCards) {
    const g = u.gapCards.slice(0, UNPLANNED_CARDS_SHOWN).join(", ");
    const gm =
      u.gapCards.length > UNPLANNED_CARDS_SHOWN ? `, and ${u.gapCards.length - UNPLANNED_CARDS_SHOWN} more` : "";
    return [`unknown in the last ${len}: a gap in the changelog of ${g}${gm} may hide a start`, "", ""];
  }
  if (u.of === 0) return [`no card started in the last ${len}`, "", ""];
  const now = `${u.count} of ${u.of} started within ${u.workingDay ? "a working day" : "a day"} of creation${u.share === null ? "" : ` (${pct(u.share)})`}`;
  if (u.verdict === "not_enough_history") return [now, keys, `; not enough history (${u.reason})`];
  const x = u.usual!;
  const range = x.low === x.high ? `usual ${pct(x.low)}` : `usual ${pct(x.low)} to ${pct(x.high)}`;
  const words =
    u.verdict === "higher" ? "more than usual" : u.verdict === "lower" ? "fewer than usual" : "no notable change";
  return [now, keys, `; ${range}: ${words}`];
}

/**
 * Whether the report's outputs print the line: not when no card started in the window (and no gap
 * hides a start), since Compared with before already says "started 0". JSON and jira_unplanned
 * always have it.
 */
export const unplannedShown = (u: ScopeUnplanned): boolean => u.of > 0 || Boolean(u.gapCards);

const BUG = /\b(bug|defect|incident)\b/i;
const EPIC = /\bepic\b/i;

/**
 * Whether a parent is an epic (or higher), whose children are not taken as planned work split up:
 * by its hierarchy level when Jira gives one (an epic is 1), else by its type name. Null: unknown.
 */
export function parentIsEpic(child: IssueRecord, parent: IssueRecord | undefined): boolean | null {
  const level = child.parentType?.level;
  if (typeof level === "number") return level >= 1;
  const name = child.parentType?.name ?? parent?.issueType ?? null;
  return name === null ? null : EPIC.test(name);
}

/** The value of a field at `t`, replayed from the changelog: the last change by `t`, else the first change's old value, else now. */
function priorityAt(issue: IssueRecord, t: number): string | null {
  const changes = [...issue.histories]
    .sort((a, b) => a.at - b.at)
    .flatMap((h) =>
      h.items.filter((i) => (i.fieldId ?? i.field).toLowerCase() === "priority").map((i) => ({ at: h.at, i })),
    );
  const before = changes.filter((c) => c.at <= t).pop();
  if (before) return before.i.to;
  if (changes.length) return changes[0]!.i.from;
  return issue.priority?.id ?? null;
}

/** The evidence on one candidate. */
function candidate(
  c: StartEvents,
  until: number,
  clock: Clock,
  o: UnplannedContext,
  pool: IssueRecord[],
): UnplannedCard {
  const i = c.issue;
  const start = c.first as number;
  const reporter = reporterAtCreation(i);
  const delay = Math.floor(clock.between(i.created, start) / 1000);
  const day = clock.dayMs / 1000;
  const planned: Sign<PlannedSign>[] = [];
  const unplanned: Sign<UnplannedSign>[] = [];
  const statusName = (id: string | null): StatusInfo | undefined => (id ? o.statuses.get(id) : undefined);

  // A sub-task, or the child of a card (not an epic) that was in progress when this one was created.
  const parent = i.parentKey ? o.byKey?.get(i.parentKey.toUpperCase()) : undefined;
  const parentAt = parent ? statusAt(parent, statusSteps(parent.histories, parent.created), i.created) : undefined;
  const parentStatus = parentAt ? statusName(parentAt.id) : undefined;
  const parentBusy = parentStatus?.category === "indeterminate";
  if (i.subtask) {
    const of = i.parentKey ? ` of ${i.parentKey}` : "";
    const state = !i.parentKey
      ? ""
      : parent
        ? parentStatus
          ? `, which was in ${parentStatus.name} when this was created`
          : ""
        : " (the parent is not in the history read)";
    planned.push({ code: "sub_task", text: `a sub-task${of}${state}: may be planned work split up` });
  } else if (parent && parentBusy && parentIsEpic(i, parent) !== true) {
    planned.push({
      code: "parent_in_progress",
      text: `a child of ${parent.key}, which was in ${parentStatus!.name} when this was created: may be planned work split up`,
    });
  } else if (i.parentKey && !parent && parentIsEpic(i, undefined) !== true) {
    planned.push({ code: "not_checked", text: `parent not checked: ${i.parentKey} is not in the history read` });
  }
  const quick = start - i.created <= SAME_PERSON_MS;
  if (!reporter) {
    planned.push({ code: "not_checked", text: "same person and batch not checked: reporter unknown" });
  } else if (quick && (!reporter.accountId || !c.firstBy?.accountId)) {
    planned.push({ code: "not_checked", text: "same person not checked: no account id" });
  } else if (quick && reporter.accountId === c.firstBy?.accountId) {
    planned.push({
      code: "same_person",
      text: `created and started by ${reporter.displayName || "the same person"} within ${formatElapsed(Math.floor((start - i.created) / 1000))}: may be planned work written down as it began`,
    });
  }
  const moved = [...i.histories]
    .filter((h) => h.at <= until)
    .sort((a, b) => a.at - b.at)
    .flatMap((h) =>
      h.items.filter((x) => ["key", "project"].includes((x.fieldId ?? x.field).toLowerCase())).map((x) => ({ h, x })),
    )[0];
  if (moved)
    planned.push({
      code: "moved_in",
      text: `moved from ${moved.x.fromText ?? moved.x.from ?? "another project"} on ${new Date(moved.h.at).toISOString().slice(0, 10)}: its creation may be in another project's backlog`,
    });
  if (reporter) {
    const batch = pool.filter(
      (p) => p.id !== i.id && Math.abs(p.created - i.created) < BATCH_MS && samePerson(reporterAtCreation(p), reporter),
    ).length;
    if (batch + 1 >= BATCH_MIN)
      planned.push({
        code: "batch",
        text: `created within a minute of ${batch} other cards by the same reporter: may be a bulk create or an import`,
      });
  }

  if (BUG.test(i.issueType ?? "")) unplanned.push({ code: "bug", text: `issue type ${i.issueType}` });
  const rank = (id: string | null): number => (id === null ? -1 : o.priorityOrder.indexOf(id));
  const raised = i.histories.some(
    (h) =>
      h.at > i.created &&
      h.at <= start &&
      h.items.some(
        (x) =>
          (x.fieldId ?? x.field).toLowerCase() === "priority" &&
          rank(x.to) >= 0 &&
          rank(x.from) >= 0 &&
          rank(x.to) < rank(x.from),
      ),
  );
  const atStart = priorityAt(i, start);
  const priorityName = (id: string | null): string =>
    (id === i.priority?.id ? i.priority?.name : undefined) ??
    i.histories.flatMap((h) => h.items).find((x) => (x.fieldId ?? x.field).toLowerCase() === "priority" && x.to === id)
      ?.toText ??
    id ??
    "?";
  if (raised)
    unplanned.push({ code: "priority_raised", text: `priority raised to ${priorityName(atStart)} before the start` });
  else if (o.priorityOrder.length >= 3 && rank(atStart) >= 0 && rank(atStart) < 2)
    unplanned.push({
      code: "top_priority",
      text: `priority ${priorityName(atStart)} at the start, one of the two highest`,
    });

  const after = formatElapsed(delay, day);
  const also = unplanned.length ? `; for unplanned: ${unplanned.map((s) => s.text).join(", ")}` : "";
  const reason = planned.length
    ? `started ${after} after creation; for planned: ${planned.map((s) => s.text).join("; ")}${also}`
    : `started ${after} after creation; no sign of planned work in the changelog${also}`;
  const end = statusAt(i, statusSteps(i.histories, i.created), until);
  const st = end ? statusName(end.id) : undefined;
  return {
    issueKey: i.key,
    url: i.url,
    summary: i.summary,
    issueType: i.issueType,
    priority: i.priority?.name ?? null,
    labels: i.labels ?? [],
    reporter: reporter?.displayName || null,
    created: i.created,
    startedAt: start,
    startedBy: c.firstBy?.displayName ?? null,
    delaySeconds: delay,
    status: st?.name ?? (end ? null : (i.status?.name ?? null)),
    statusCategory: st?.category ?? (end ? null : (i.status?.category ?? null)),
    parentKey: i.parentKey ?? null,
    judgement: planned.length ? "ambiguous" : "clear",
    planned,
    unplanned,
    reason,
  };
}
