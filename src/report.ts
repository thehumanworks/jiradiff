// Assemble the full report that every renderer (text, Markdown, JSON) works from.

import { buildLog, diffIssue, type DiffContext, type IssueDiff, type LogEvent } from "./diff.ts";
import { stalledFor, type Attention } from "./attention.ts";
import { scopeTitle } from "./scope.ts";
import type { IssueRecord } from "./types.ts";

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
    byScope: ScopeSummary[];
  };
  /** Days without activity for the stalled rule; null when the rule was not checked (off, not selected, or a window that ends in the past). */
  stalledDays: number | null;
  attention: AttentionItem[];
  issues: IssueDiff[];
  events?: LogEvent[];
  warnings: string[];
  /** Set only on a copy trimmed for display (see trimStalled): stalled issues left out, per scope id. Never in JSON. */
  stalledHidden?: Record<string, number>;
}

export interface ReportInput {
  site: string;
  mode: Mode;
  ctx: DiffContext;
  issues: IssueRecord[];
  warnings: string[];
  fields: { include: string[] | null; exclude: string[] };
  now: number;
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
    });
    if (!s) continue;
    const statusId = issue.status?.id ?? null;
    const d: IssueDiff = existing ?? {
      key: issue.key,
      id: issue.id,
      url: issue.url,
      projectKey: issue.projectKey,
      summary: issue.summary,
      issueType: issue.issueType,
      priority: issue.priority?.name ?? null,
      status: issue.status?.name ?? null,
      statusId,
      statusCategory: statusId ? (ctx.statuses.get(statusId)?.category ?? issue.status?.category ?? null) : null,
      assignee: issue.assignee,
      created: issue.created,
      isNew: false,
      scopeIds,
      joinedScopeIds: [],
      leftScopeIds: [],
      primaryScopeId,
      changes: [],
      comments: [],
      attention: [],
      lastChangeAt: s.info.lastActivityAt,
      unchanged: true,
    };
    d.stalled = s.info;
    d.attention.push(s.attention);
    byIssueId.set(issue.id, d);
  }
}

/** Stalled issues shown per scope in printed outputs (text, Markdown, split, unified, compact, board) and HTML. JSON and the viewer have all. */
export const STALLED_SHOWN = 20;

/**
 * A copy of the report for display: per scope, only the `max` longest stalled issues keep their
 * stalled item; the issues listed only for being stalled beyond those are left out.
 * `stalledHidden` counts what was left out. Trimming a trimmed report changes nothing.
 */
export function trimStalled(r: Report, max = STALLED_SHOWN): Report {
  if (r.stalledHidden) return r;
  const hidden = new Set<IssueDiff>();
  const counts: Record<string, number> = {};
  for (const s of r.scopes) {
    const over = r.issues
      .filter((d) => d.stalled && d.primaryScopeId === s.id)
      .sort((a, b) => b.stalled!.seconds - a.stalled!.seconds)
      .slice(max);
    for (const d of over) hidden.add(d);
    if (over.length) counts[s.id] = over.length;
  }
  if (!hidden.size) return { ...r, stalledHidden: counts };
  const keys = new Set([...hidden].map((d) => d.key));
  return {
    ...r,
    issues: r.issues
      .filter((d) => !(d.unchanged && hidden.has(d)))
      .map((d) => (hidden.has(d) ? { ...d, attention: d.attention.filter((a) => a.code !== "stalled") } : d)),
    attention: r.attention.filter((a) => !(a.code === "stalled" && keys.has(a.issueKey))),
    stalledHidden: counts,
  };
}

function movedToDone(d: IssueDiff): boolean {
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
  const stalledSeconds = (d: IssueDiff): number => d.stalled?.seconds ?? 0;
  const diffs = [...byIssueId.values()].sort(
    (a, b) =>
      scopeOrder.indexOf(a.primaryScopeId) - scopeOrder.indexOf(b.primaryScopeId) ||
      Number(Boolean(a.unchanged)) - Number(Boolean(b.unchanged)) ||
      (a.unchanged ? stalledSeconds(b) - stalledSeconds(a) : 0) ||
      b.attention.length - a.attention.length ||
      Number(b.isNew) - Number(a.isNew) ||
      b.lastChangeAt - a.lastChangeAt,
  );
  // Issues listed only because they are stalled did not change: they are not counted as changed.
  const changed = diffs.filter((d) => !d.unchanged);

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
    };
  });

  // Change-based items first, in issue order; then stalled work, longest without activity first.
  const item = (d: IssueDiff, a: Attention): AttentionItem => ({
    ...a,
    issueKey: d.key,
    summary: d.summary,
    url: d.url,
    assignee: d.assignee,
    scopeId: d.primaryScopeId,
  });
  const attention: AttentionItem[] = [
    ...diffs.flatMap((d) => d.attention.filter((a) => a.code !== "stalled").map((a) => item(d, a))),
    ...diffs
      .filter((d) => d.stalled)
      .sort((a, b) => stalledSeconds(b) - stalledSeconds(a))
      .flatMap((d) => d.attention.filter((a) => a.code === "stalled").map((a) => item(d, a))),
  ];

  return {
    schemaVersion: 1,
    mode: input.mode,
    site: input.site,
    generatedAt: input.now,
    window: { since: ctx.since, until: ctx.until, timezone: ctx.timezone },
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
      byScope,
    },
    stalledDays: ctx.stalledDays ? ctx.stalledDays : null,
    attention,
    issues: diffs,
    events: input.mode === "log" ? buildLog(input.issues, byIssueId, ctx) : undefined,
    warnings: input.warnings,
  };
}
