// Assemble the full report that every renderer (text, Markdown, JSON) works from.

import { buildLog, diffIssue, stateAtEnd, type DiffContext, type IssueDiff, type LogEvent } from "./diff.ts";
import { stalledFor, stalledMessage, type Attention, type AttentionCode } from "./attention.ts";
import { blockedTime, blockedTop, recordsByKey } from "./blocked.ts";
import type { ScopeHistory, ScopeReads } from "./collect.ts";
import { PSEUDO_FIELDS } from "./fields.ts";
import { usualPhrase } from "./flow.ts";
import { duePhrase, dueRisk, dueWithoutForecast, forecastCard, statusAt } from "./forecast.ts";
import {
  compareDue,
  compareSlow,
  dueAtRisk,
  scopeFlow,
  slowMessage,
  type DueCard,
  type FlowCard,
  type Judged,
  type ScopeFlow,
} from "./flowreport.ts";
import type { Baseline } from "./flow.ts";
import { riskSummary, type RiskLine } from "./risksummary.ts";
import { scopeTitle } from "./scope.ts";
import { scopeRework } from "./rework.ts";
import { scopeUnplanned } from "./unplanned.ts";
import { scopeTrend } from "./trend.ts";
import type { IssueRecord, Scope } from "./types.ts";
import { clockOf, type WorkingJson, workingJson } from "./workingtime.ts";

export type Mode = "net" | "log";

export interface ScopeSummary {
  scopeId: string;
  title: string;
  issues: number;
  newIssues: number;
  movedToDone: number;
  /** Issues that joined or left this scope, wherever they are listed. */
  joinedScope: number;
  leftScope: number;
  comments: number;
  attention: number;
  /** Stalled issues listed in this scope (the `stalled` rule), changed in the window or not. */
  stalled: number;
  /** Issues listed in this scope that are slow for their column (see `flow`), changed in the window or not. */
  slow: number;
  /** Issues listed in this scope with a due_date_at_risk item. Only when due dates were judged (see `flow[].due`). */
  dueAtRisk?: number;
}

export interface AttentionItem extends Attention {
  issueKey: string;
  summary: string;
  url: string;
  assignee: string | null;
  scopeId: string;
}

export interface Report {
  schemaVersion: 1;
  mode: Mode;
  site: string;
  generatedAt: number;
  window: { since: number; until: number; timezone: string };
  /**
   * Only under --working-days / --working-hours: the clock every duration in the report is
   * measured with, and the length of a day "d" in it. Absent: calendar time (a day is 24 hours).
   */
  clock?: WorkingJson;
  scopes: Array<{
    id: string;
    kind: string;
    title: string;
    jql: string;
    boardId?: number;
    filterId?: string;
    /** Board columns, left to right, with the status ids each one holds. */
    columns?: Array<{ name: string; statusIds: string[] }>;
    boardType?: string;
  }>;
  fields: { include: string[] | null; exclude: string[]; ignoreBots: boolean; showReverted: boolean };
  summary: {
    issues: number;
    newIssues: number;
    movedToDone: number;
    joinedScope: number;
    leftScope: number;
    comments: number;
    attention: number;
    stalled: number;
    slow: number;
    /** Issues with a due_date_at_risk item. Only when due dates were judged (see `flow[].due`). */
    dueAtRisk?: number;
    byScope: ScopeSummary[];
    /** The risk summary that opens every output (see risksummary.ts): at risk, slow, changed. */
    risk: RiskLine[];
  };
  /** Days without activity for the stalled rule; null when the rule was not checked (off, not selected, or a window that ends in the past). */
  stalledDays: number | null;
  attention: AttentionItem[];
  issues: IssueDiff[];
  events?: LogEvent[];
  /** Per scope with a history read: the usual time per in-progress column, slow cards and fast passes. Absent with --history 0 or when `slow` is not selected. */
  flow?: ScopeFlow[];
  /**
   * Per scope, the Jira reads that failed or were cut at a limit (each has a warning too); absent
   * when every read came back whole. The risk summary is never clear over them.
   */
  reads?: ScopeReads[];
  warnings: string[];
  /** Set only on a copy trimmed for display (see trimStalled): stalled issues left out, per scope id. Never in JSON. */
  stalledHidden?: Record<string, number>;
  /** Set only on a trimmed copy, as stalledHidden: slow_for_column items left out, per scope id. */
  slowHidden?: Record<string, number>;
  /** Set only on a trimmed copy that left some out, as stalledHidden: due_date_at_risk items left out, per scope id. */
  dueHidden?: Record<string, number>;
}

export interface ReportInput {
  site: string;
  mode: Mode;
  ctx: DiffContext;
  issues: IssueRecord[];
  warnings: string[];
  fields: { include: string[] | null; exclude: string[] };
  now: number;
  /** The history read per scope, for the flow verdicts. */
  history?: ScopeHistory[];
  /** The reads that failed or were cut (see Report.reads). */
  reads?: ScopeReads[];
}

/** The last change or comment by `until`, or the creation. */
function lastActivity(issue: IssueRecord, until: number): number {
  const times = [
    issue.created,
    ...issue.histories.map((h) => h.at),
    ...issue.comments.flatMap((c) => [c.created, c.updated]),
  ].filter((t) => Number.isFinite(t) && t > 0 && t <= until);
  return times.length ? Math.max(...times) : issue.created;
}

/** A diff with no changes, for an issue listed only for an attention rule that needs no change (stalled, slow, due at risk). */
function unchangedDiff(
  issue: IssueRecord,
  ctx: DiffContext,
  primaryScopeId: string,
  scopeIds: string[],
  lastChangeAt: number,
): IssueDiff {
  const end = stateAtEnd(issue, ctx);
  return {
    key: issue.key,
    id: issue.id,
    url: issue.url,
    projectKey: issue.projectKey,
    summary: end.summary,
    issueType: end.issueType,
    priority: end.priority,
    status: end.status,
    statusId: end.statusId,
    statusCategory: end.statusId ? (ctx.statuses.get(end.statusId)?.category ?? issue.status?.category ?? null) : null,
    assignee: end.assignee,
    created: issue.created,
    isNew: false,
    scopeIds,
    joinedScopeIds: [],
    leftScopeIds: [],
    primaryScopeId,
    changes: [],
    comments: [],
    attention: [],
    lastChangeAt,
    unchanged: true,
  };
}

/**
 * The stalled rule. Issues the stalled-work read found get a `stalled` attention item: on their
 * diff when they also changed in the window, else on a diff of their own with no changes.
 */
function addStalled(issues: IssueRecord[], byIssueId: Map<string, IssueDiff>, ctx: DiffContext): void {
  const days = ctx.stalledDays ?? 0;
  if (!days) return;
  const order = ctx.scopes.map((s) => s.id);
  for (const issue of issues) {
    if (!issue.stalledScopeIds?.length) continue;
    const existing = byIssueId.get(issue.id);
    const scopeIds = order.filter((id) => issue.inScopeIds.includes(id) || issue.stalledScopeIds!.includes(id));
    const primaryScopeId = existing?.primaryScopeId ?? scopeIds[0];
    if (!primaryScopeId) continue;
    const columns = ctx.scopes.find((s) => s.id === primaryScopeId)?.columns;
    const s = stalledFor(issue, {
      until: ctx.until,
      days,
      statuses: ctx.statuses,
      columns: columns?.length ? columns : undefined,
      ...(ctx.working ? { clock: clockOf(ctx.working) } : {}),
    });
    if (!s) continue;
    const d = existing ?? unchangedDiff(issue, ctx, primaryScopeId, scopeIds, s.info.lastActivityAt);
    d.stalled = s.info;
    d.attention.push(s.attention);
    byIssueId.set(issue.id, d);
  }
}

const VERDICT_RANK = { slow: 0, fast: 1, usual: 2 } as const;

/**
 * The flow verdicts (see flowreport.ts), per scope that has a history. Each issue is judged by its
 * primary scope (the first one listing it): its diff gets `flow`; a slow card gets a
 * slow_for_column item, or, when stalled, the usual time added to its stalled item, with the
 * stalled time replaced by its total time in the column so that the line agrees with itself. A
 * slow card that did not change gets a diff of its own with no changes.
 */
function addFlow(history: ScopeHistory[], byIssueId: Map<string, IssueDiff>, ctx: DiffContext): ScopeFlow[] {
  const clock = ctx.working ? { clock: clockOf(ctx.working) } : {};
  const day = clockOf(ctx.working).dayMs / 1000;
  const results = ctx.scopes.flatMap((scope) => {
    const h = history.find((x) => x.scopeId === scope.id);
    return h
      ? [{ scope, h, ...scopeFlow(h, scope, { windowSince: ctx.since, statuses: ctx.statuses, ...clock }) }]
      : [];
  });
  const inHistory = (id: string): string[] =>
    results.filter((r) => r.h.issues.some((i) => i.id === id)).map((r) => r.scope.id);
  // Each scope's section lists only the cards it judges: those whose primary scope it is.
  const own = new Map(results.map((r) => [r.scope.id, new Set<string>()]));
  for (const r of results) {
    const judged: Judged[] = [...r.slow, ...r.fast, ...r.usual];
    for (const j of judged) {
      let d = byIssueId.get(j.issue.id);
      const scopeIds = d ? d.scopeIds : inHistory(j.issue.id);
      if ((d?.primaryScopeId ?? scopeIds[0]) !== r.scope.id) continue;
      own.get(r.scope.id)!.add(j.issue.key);
      if (!d) {
        if (j.flow.verdict !== "slow") continue;
        d = unchangedDiff(j.issue, ctx, r.scope.id, scopeIds, lastActivity(j.issue, ctx.until));
        byIssueId.set(j.issue.id, d);
      }
      if (d.flow && VERDICT_RANK[d.flow.verdict] <= VERDICT_RANK[j.flow.verdict]) continue;
      d.flow = j.flow;
    }
  }
  for (const d of byIssueId.values()) {
    if (d.flow?.verdict !== "slow") continue;
    const stalled = d.attention.find((a) => a.code === "stalled");
    if (stalled && d.stalled) {
      const board = Boolean(ctx.scopes.find((s) => s.id === d.primaryScopeId)?.columns?.length);
      const where = `in ${board ? "column " : ""}${d.flow.column}${d.flow.visits > 1 ? ` over ${d.flow.visits} visits` : ""}`;
      stalled.message = `${stalledMessage(d.stalled.seconds, d.flow.seconds, where, day)}; ${usualPhrase(d.flow.usual, day)}`;
    } else {
      d.attention.push({ code: "slow_for_column", message: slowMessage(d.flow, day) });
    }
  }
  const due = dueOn(ctx) ? addDue(results, inHistory, byIssueId, ctx, ctx.jiraTimeZone!) : undefined;
  // The section's cards with their values at the end of the window, as the issues show them.
  const byKey = new Map([...byIssueId.values()].map((d) => [d.key, d]));
  // Compared with before: each card counts in its primary scope only.
  const firstHistory = new Map<string, string>();
  for (const r of results) for (const i of r.h.issues) if (!firstHistory.has(i.id)) firstHistory.set(i.id, r.scope.id);
  const primary = (i: IssueRecord): string | undefined => byIssueId.get(i.id)?.primaryScopeId ?? firstHistory.get(i.id);
  // Unplanned work looks up a card's parent among every card the history read holds.
  const historyByKey = new Map(results.flatMap((r) => r.h.issues.map((i) => [i.key.toUpperCase(), i] as const)));
  return results.map(({ flow, scope, h, unjudged: notJudged }) => {
    const mineH = h.issues.filter((i) => primary(i) === scope.id);
    const columns = scope.columns?.length ? scope.columns : undefined;
    const compare = scopeTrend(mineH, columns, {
      since: ctx.since,
      until: ctx.until,
      historySince: h.since,
      truncated: h.truncated,
      ...(h.completeSince !== undefined ? { completeSince: h.completeSince } : {}),
      statuses: ctx.statuses,
      ...clock,
    });
    const rework = scopeRework(mineH, columns, compare, ctx.statuses);
    const unplanned = scopeUnplanned(mineH, columns, compare, {
      statuses: ctx.statuses,
      priorityOrder: ctx.priorityOrder,
      byKey: historyByKey,
      batchPool: h.issues,
      ...clock,
    });
    const named = (c: FlowCard): FlowCard => {
      const d = byKey.get(c.issueKey);
      return d ? { ...c, summary: d.summary, assignee: d.assignee } : c;
    };
    const mine = (c: FlowCard): boolean => own.get(flow.scopeId)!.has(c.issueKey);
    const dueCards = due?.get(flow.scopeId);
    // A past window: say that due dates were not judged, where an open card of the scope has one.
    const unjudged =
      !ctx.untilIsNow &&
      ctx.selector(PSEUDO_FIELDS.forecast) &&
      h.issues.some((i) => i.dueDate && i.inScopeIds.includes(scope.id) && i.status?.category !== "done");
    return {
      ...flow,
      slow: flow.slow.filter(mine).map(named),
      unjudged: notJudged.filter((u) => primary(u.issue) === scope.id).map((u) => u.card),
      fast: flow.fast.filter(mine).map(named),
      compare,
      rework,
      unplanned,
      ...(dueCards ? { due: dueCards } : {}),
      ...(unjudged ? { dueJudged: false as const } : {}),
    };
  });
}

/**
 * Blocked time by cause per scope (see blocked.ts), from what the report read: the history and
 * the window, no other Jira request; a card counts in the first scope whose history holds it, as
 * in `jiradiff blocked`. Each scope's flow gets the costliest cause.
 */
function addBlocked(flow: ScopeFlow[], history: ScopeHistory[], issues: IssueRecord[], ctx: DiffContext): void {
  const records = recordsByKey(issues, history);
  const seen = new Set<string>();
  for (const f of flow) {
    const h = history.find((x) => x.scopeId === f.scopeId);
    if (!h) continue;
    const own = h.issues.filter((i) => !seen.has(i.id));
    for (const i of own) seen.add(i.id);
    const top = blockedTop(
      blockedTime(own, {
        scopeId: f.scopeId,
        since: h.since,
        until: ctx.until,
        statuses: ctx.statuses,
        records,
        ...(ctx.working ? { clock: clockOf(ctx.working) } : {}),
      }),
    );
    if (top) f.blocked = top;
  }
}

/** The attention items that count an open card for the flow section's Epics line. */
const EPIC_CODES = new Set<AttentionCode>(["stalled", "slow_for_column", "due_date_at_risk", "blocked", "flagged"]);

/**
 * The flow section's Epics line, from what the report read (no other Jira request): per epic (a
 * card's parent, sub-tasks left out), its open cards listed with a stalled, slow, due date at
 * risk, blocked or flagged item, most first. Absent when none.
 */
function addEpics(flow: ScopeFlow[], byIssueId: Map<string, IssueDiff>, records: IssueRecord[]): void {
  const parent = new Map<string, string>();
  for (const r of records)
    if (r.parentKey && (r.hierarchyLevel ?? 0) === 0 && !parent.has(r.id)) parent.set(r.id, r.parentKey);
  for (const f of flow) {
    const by = new Map<string, number>();
    for (const d of byIssueId.values()) {
      const key = parent.get(d.id);
      if (!key || d.primaryScopeId !== f.scopeId || d.statusCategory === "done") continue;
      if (d.attention.some((a) => EPIC_CODES.has(a.code))) by.set(key, (by.get(key) ?? 0) + 1);
    }
    if (by.size)
      f.epics = [...by]
        .map(([key, cards]) => ({ key, cards }))
        .sort((a, b) => b.cards - a.cards || a.key.localeCompare(b.key));
  }
}

/** Due dates are judged when the window ends now (the due dates read are today's), in the Jira profile's zone, with `forecast` selected. */
const dueOn = (ctx: DiffContext): boolean =>
  ctx.untilIsNow && Boolean(ctx.jiraTimeZone) && ctx.selector(PSEUDO_FIELDS.forecast);

/**
 * The due-date risk (see forecast.ts), per scope that has a history: every open card of the
 * history with a due date, judged by its primary scope as in addFlow, is forecast from that
 * scope's baseline at the end of the window. Its diff gets `due`; an overdue, likely late or at
 * risk card gets a due_date_at_risk item, on a diff of its own with no changes when it did not
 * change. Returns each scope's cards, most at risk first.
 */
function addDue(
  results: Array<{ scope: Scope; h: ScopeHistory; baseline: Baseline }>,
  inHistory: (id: string) => string[],
  byIssueId: Map<string, IssueDiff>,
  ctx: DiffContext,
  timeZone: string,
): Map<string, DueCard[]> {
  const out = new Map<string, DueCard[]>();
  for (const r of results) {
    const cards: DueCard[] = [];
    for (const issue of r.h.issues) {
      if (!issue.dueDate || !issue.inScopeIds.includes(r.scope.id)) continue;
      let d = byIssueId.get(issue.id);
      const scopeIds = d ? d.scopeIds : inHistory(issue.id);
      if ((d?.primaryScopeId ?? scopeIds[0]) !== r.scope.id) continue;
      if (d?.statusCategory === "done") continue;
      const f = forecastCard(issue, r.baseline, r.scope.columns, ctx.until, ctx.statuses);
      // No forecast for an open card (its status is on no board column): overdue once the due day
      // is over, else unknown. A done card has none and is left out.
      const status = statusAt(issue, ctx.until);
      if (!f && status && ctx.statuses.get(status)?.category === "done") continue;
      const bare = f ? null : dueWithoutForecast(issue.dueDate, ctx.until, timeZone);
      const risk = bare?.risk ?? dueRisk(f, issue.dueDate, timeZone);
      if (!risk) continue;
      const message = bare?.message ?? duePhrase(risk, f!, timeZone);
      if (dueAtRisk(risk.risk)) {
        d ??= unchangedDiff(issue, ctx, r.scope.id, scopeIds, lastActivity(issue, ctx.until));
        byIssueId.set(issue.id, d);
        d.attention.push({ code: "due_date_at_risk", message, risk: risk.risk });
      }
      if (d) d.due = risk;
      cards.push({
        issueKey: issue.key,
        summary: d?.summary ?? issue.summary,
        url: issue.url,
        assignee: d ? d.assignee : issue.assignee,
        dueDate: risk.dueDate,
        dueAt: risk.dueAt,
        risk: risk.risk,
        reason: risk.reason,
        message,
        method: f?.method ?? "none",
        column: f?.column ?? (status ? (ctx.statuses.get(status)?.name ?? status) : ""),
        lookAlikes: f?.lookAlikes ?? 0,
        stillOpen: f?.stillOpen ?? 0,
        p50At: f?.p50At ?? null,
        p85At: f?.p85At ?? null,
        p50LowAt: f?.p50LowAt ?? null,
        p85LowAt: f?.p85LowAt ?? null,
      });
    }
    out.set(r.scope.id, cards.sort(compareDue));
  }
  return out;
}

/** Stalled issues, slow ones and due dates at risk, shown per scope in printed outputs (text, Markdown, split, unified, compact, board) and HTML. JSON and the viewer have all. */
export const STALLED_SHOWN = 20;

const slowItem = (d: IssueDiff): boolean => d.attention.some((a) => a.code === "slow_for_column");
const dueItem = (d: IssueDiff): Attention | undefined => d.attention.find((a) => a.code === "due_date_at_risk");
/** Most at risk first (see compareDue); only for issues with a due_date_at_risk item. */
const byDueRisk = (a: IssueDiff, b: IssueDiff): number =>
  compareDue(
    { risk: a.due!.risk, dueAt: a.due!.dueAt, issueKey: a.key },
    { risk: b.due!.risk, dueAt: b.due!.dueAt, issueKey: b.key },
  );

/**
 * A copy of the report for display: per scope, only the `max` longest stalled issues keep their
 * stalled item, only the `max` slowest keep their slow_for_column item, and only the `max` most
 * at risk keep their due_date_at_risk item; the issues listed only for those beyond them are
 * left out. `stalledHidden`, `slowHidden` and `dueHidden` count what was left out. Trimming a
 * trimmed report changes nothing.
 */
export function trimStalled(r: Report, max = STALLED_SHOWN): Report {
  if (r.stalledHidden) return r;
  const hidden = new Map<IssueDiff, Set<AttentionCode>>();
  const hide = (list: IssueDiff[], code: AttentionCode): void => {
    for (const d of list) hidden.set(d, new Set([...(hidden.get(d) ?? []), code]));
  };
  const stalledHidden: Record<string, number> = {};
  const slowHidden: Record<string, number> = {};
  const dueHidden: Record<string, number> = {};
  for (const s of r.scopes) {
    const own = r.issues.filter((d) => d.primaryScopeId === s.id);
    const stalled = own
      .filter((d) => d.stalled)
      .sort((a, b) => b.stalled!.seconds - a.stalled!.seconds)
      .slice(max);
    const slow = own
      .filter(slowItem)
      .sort((a, b) => compareSlow(a.flow!, b.flow!))
      .slice(max);
    const due = own.filter(dueItem).sort(byDueRisk).slice(max);
    hide(stalled, "stalled");
    hide(slow, "slow_for_column");
    hide(due, "due_date_at_risk");
    if (stalled.length) stalledHidden[s.id] = stalled.length;
    if (slow.length) slowHidden[s.id] = slow.length;
    if (due.length) dueHidden[s.id] = due.length;
  }
  const counts = { stalledHidden, slowHidden, ...(Object.keys(dueHidden).length ? { dueHidden } : {}) };
  if (!hidden.size) return { ...r, ...counts };
  const gone = (d: IssueDiff, code: AttentionCode): boolean => hidden.get(d)?.has(code) ?? false;
  const byKey = new Map([...hidden.keys()].map((d) => [d.key, d]));
  return {
    ...r,
    // An unchanged issue goes when every item it was listed for went; it stays for any other.
    issues: r.issues
      .filter((d) => !(d.unchanged && hidden.has(d) && d.attention.every((a) => gone(d, a.code))))
      .map((d) => (hidden.has(d) ? { ...d, attention: d.attention.filter((a) => !gone(d, a.code)) } : d)),
    attention: r.attention.filter((a) => {
      const d = byKey.get(a.issueKey);
      return !(d && gone(d, a.code));
    }),
    ...counts,
  };
}

/** The issue moved into a done status in the window (net, not reverted): the summary's `movedToDone`. */
export function movedToDone(d: IssueDiff): boolean {
  return d.changes.some(
    (c) => c.fieldId === "status" && !c.reverted && c.toCategory === "done" && c.fromCategory !== "done",
  );
}

export function buildReport(input: ReportInput): Report {
  const { ctx } = input;
  const scopeOrder = ctx.scopes.map((s) => s.id);
  const byIssueId = new Map<string, IssueDiff>();
  for (const issue of input.issues) {
    const d = diffIssue(issue, ctx);
    if (d) byIssueId.set(issue.id, d);
  }
  addStalled(input.issues, byIssueId, ctx);
  const flow = input.history && ctx.selector(PSEUDO_FIELDS.slow) ? addFlow(input.history, byIssueId, ctx) : undefined;
  if (flow && input.history) addBlocked(flow, input.history, input.issues, ctx);
  if (flow) addEpics(flow, byIssueId, [...input.issues, ...(input.history ?? []).flatMap((h) => h.issues)]);
  const stalledSeconds = (d: IssueDiff): number => d.stalled?.seconds ?? 0;
  const byDue = (a: IssueDiff, b: IssueDiff): number =>
    Number(Boolean(dueItem(b))) - Number(Boolean(dueItem(a))) || (dueItem(a) && dueItem(b) ? byDueRisk(a, b) : 0);
  const bySlow = (a: IssueDiff, b: IssueDiff): number =>
    Number(slowItem(b)) - Number(slowItem(a)) || (slowItem(a) && slowItem(b) ? compareSlow(a.flow!, b.flow!) : 0);
  const diffs = [...byIssueId.values()].sort(
    (a, b) =>
      scopeOrder.indexOf(a.primaryScopeId) - scopeOrder.indexOf(b.primaryScopeId) ||
      Number(Boolean(a.unchanged)) - Number(Boolean(b.unchanged)) ||
      (a.unchanged ? byDue(a, b) || bySlow(a, b) || stalledSeconds(b) - stalledSeconds(a) : 0) ||
      b.attention.length - a.attention.length ||
      Number(b.isNew) - Number(a.isNew) ||
      b.lastChangeAt - a.lastChangeAt,
  );
  // Issues listed only because they are stalled did not change: they are not counted as changed.
  const changed = diffs.filter((d) => !d.unchanged);

  const dueJudged = Boolean(flow?.some((f) => f.due));
  const byScope: ScopeSummary[] = ctx.scopes.map((s) => {
    const own = diffs.filter((d) => d.primaryScopeId === s.id);
    return {
      scopeId: s.id,
      title: scopeTitle(s),
      issues: own.filter((d) => !d.unchanged).length,
      newIssues: own.filter((d) => d.isNew).length,
      movedToDone: own.filter(movedToDone).length,
      joinedScope: diffs.filter((d) => d.joinedScopeIds.includes(s.id)).length,
      leftScope: diffs.filter((d) => d.leftScopeIds.includes(s.id)).length,
      comments: own.reduce((n, d) => n + d.comments.length, 0),
      attention: own.filter((d) => d.attention.length).length,
      stalled: own.filter((d) => d.stalled).length,
      slow: own.filter((d) => d.flow?.verdict === "slow").length,
      ...(dueJudged ? { dueAtRisk: own.filter(dueItem).length } : {}),
    };
  });

  // Due dates at risk first, most at risk first; then change-based items, in issue order; then
  // slow cards, slowest first; then stalled work, longest without activity first.
  const item = (d: IssueDiff, a: Attention): AttentionItem => ({
    ...a,
    issueKey: d.key,
    summary: d.summary,
    url: d.url,
    assignee: d.assignee,
    scopeId: d.primaryScopeId,
  });
  const late = new Set<AttentionCode>(["stalled", "slow_for_column", "due_date_at_risk"]);
  const attention: AttentionItem[] = [
    ...diffs
      .filter(dueItem)
      .sort(byDueRisk)
      .map((d) => item(d, dueItem(d)!)),
    ...diffs.flatMap((d) => d.attention.filter((a) => !late.has(a.code)).map((a) => item(d, a))),
    ...diffs
      .filter(slowItem)
      .sort((a, b) => compareSlow(a.flow!, b.flow!))
      .flatMap((d) => d.attention.filter((a) => a.code === "slow_for_column").map((a) => item(d, a))),
    ...diffs
      .filter((d) => d.stalled)
      .sort((a, b) => stalledSeconds(b) - stalledSeconds(a))
      .flatMap((d) => d.attention.filter((a) => a.code === "stalled").map((a) => item(d, a))),
  ];

  const report: Report = {
    schemaVersion: 1,
    mode: input.mode,
    site: input.site,
    generatedAt: input.now,
    window: { since: ctx.since, until: ctx.until, timezone: ctx.timezone },
    ...(ctx.working ? { clock: workingJson(ctx.working) } : {}),
    scopes: ctx.scopes.map((s) => ({
      id: s.id,
      kind: s.kind,
      title: scopeTitle(s),
      jql: s.jql,
      boardId: s.boardId,
      filterId: s.filterId,
      columns: s.columns,
      boardType: s.boardType,
    })),
    fields: { ...input.fields, ignoreBots: ctx.ignoreBots, showReverted: ctx.showReverted },
    summary: {
      issues: changed.length,
      newIssues: diffs.filter((d) => d.isNew).length,
      movedToDone: diffs.filter(movedToDone).length,
      joinedScope: diffs.filter((d) => d.joinedScopeIds.length).length,
      leftScope: diffs.filter((d) => d.leftScopeIds.length).length,
      comments: diffs.reduce((n, d) => n + d.comments.length, 0),
      attention: diffs.filter((d) => d.attention.length).length,
      stalled: diffs.filter((d) => d.stalled).length,
      slow: diffs.filter((d) => d.flow?.verdict === "slow").length,
      ...(dueJudged ? { dueAtRisk: diffs.filter(dueItem).length } : {}),
      byScope,
      risk: [],
    },
    stalledDays: ctx.stalledDays ? ctx.stalledDays : null,
    attention,
    issues: diffs,
    events: input.mode === "log" ? buildLog(input.issues, byIssueId, ctx) : undefined,
    ...(flow ? { flow } : {}),
    ...(input.reads?.length ? { reads: input.reads } : {}),
    warnings: input.warnings,
  };
  // From the finished report, so that it says what the rest of the report says.
  report.summary.risk = riskSummary(report);
  return report;
}
