// Assemble the full report that every renderer (text, Markdown, JSON) works from.

import { buildLog, diffIssue, type DiffContext, type IssueDiff, type LogEvent } from "./diff.ts";
import type { Attention } from "./attention.ts";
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
    byScope: ScopeSummary[];
  };
  attention: AttentionItem[];
  issues: IssueDiff[];
  events?: LogEvent[];
  warnings: string[];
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

function movedToDone(d: IssueDiff): boolean {
  return d.changes.some((c) => c.fieldId === "status" && !c.reverted && c.toCategory === "done" && c.fromCategory !== "done");
}

export function buildReport(input: ReportInput): Report {
  const { ctx } = input;
  const scopeOrder = ctx.scopes.map((s) => s.id);
  const byIssueId = new Map<string, IssueDiff>();
  for (const issue of input.issues) {
    const d = diffIssue(issue, ctx);
    if (d) byIssueId.set(issue.id, d);
  }
  const diffs = [...byIssueId.values()].sort(
    (a, b) =>
      scopeOrder.indexOf(a.primaryScopeId) - scopeOrder.indexOf(b.primaryScopeId) ||
      b.attention.length - a.attention.length ||
      Number(b.isNew) - Number(a.isNew) ||
      b.lastChangeAt - a.lastChangeAt,
  );

  const byScope: ScopeSummary[] = ctx.scopes.map((s) => {
    const own = diffs.filter((d) => d.primaryScopeId === s.id);
    return {
      scopeId: s.id,
      title: scopeTitle(s),
      issues: own.length,
      newIssues: own.filter((d) => d.isNew).length,
      movedToDone: own.filter(movedToDone).length,
      joinedScope: diffs.filter((d) => d.joinedScopeIds.includes(s.id)).length,
      leftScope: diffs.filter((d) => d.leftScopeIds.includes(s.id)).length,
      comments: own.reduce((n, d) => n + d.comments.length, 0),
      attention: own.filter((d) => d.attention.length).length,
    };
  });

  const attention: AttentionItem[] = diffs.flatMap((d) =>
    d.attention.map((a) => ({ ...a, issueKey: d.key, summary: d.summary, url: d.url, assignee: d.assignee, scopeId: d.primaryScopeId })),
  );

  return {
    schemaVersion: 1,
    mode: input.mode,
    site: input.site,
    generatedAt: input.now,
    window: { since: ctx.since, until: ctx.until, timezone: ctx.timezone },
    scopes: ctx.scopes.map((s) => ({ id: s.id, kind: s.kind, title: scopeTitle(s), jql: s.jql, boardId: s.boardId, filterId: s.filterId, columns: s.columns, boardType: s.boardType })),
    fields: { ...input.fields, ignoreBots: ctx.ignoreBots, showReverted: ctx.showReverted },
    summary: {
      issues: diffs.length,
      newIssues: diffs.filter((d) => d.isNew).length,
      movedToDone: diffs.filter(movedToDone).length,
      joinedScope: diffs.filter((d) => d.joinedScopeIds.length).length,
      leftScope: diffs.filter((d) => d.leftScopeIds.length).length,
      comments: diffs.reduce((n, d) => n + d.comments.length, 0),
      attention: diffs.filter((d) => d.attention.length).length,
      byScope,
    },
    attention,
    issues: diffs,
    events: input.mode === "log" ? buildLog(input.issues, byIssueId, ctx) : undefined,
    warnings: input.warnings,
  };
}
