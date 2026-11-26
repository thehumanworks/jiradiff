// Fetch the issues that may have changed in the window, with their changelog and comments.

import { mapLimit, parseJiraDate, toComment, toStatus, type JiraClient, type RawIssue } from "./jira.ts";
import { STATE_SEARCH_FIELDS, stateFromFields } from "./jql.ts";
import { andJql, jqlValue, quoteJql } from "./scope.ts";
import { formatJqlDate } from "./time.ts";
import type { IssueRecord, Scope } from "./types.ts";

export const SEARCH_FIELDS = [...new Set(["summary", "created", "comment", ...STATE_SEARCH_FIELDS])];

export interface CollectOptions {
  since: number;
  until: number;
  /** Time zone of the API user's Jira profile. JQL dates are read in this zone. */
  jiraTimeZone: string;
  maxIssues: number;
}

export interface Collected {
  issues: IssueRecord[];
  warnings: string[];
}

interface Candidate {
  raw: RawIssue;
  inScope: Set<string>;
  left: Set<string>;
}

export async function collect(client: JiraClient, scopes: Scope[], opts: CollectOptions): Promise<Collected> {
  const warnings: string[] = [];
  // "updated" holds the last change, so every issue changed after `since` matches. One minute of margin.
  const updatedClause = `updated >= ${quoteJql(formatJqlDate(opts.since - 60_000, opts.jiraTimeZone))}`;
  const byId = new Map<string, Candidate>();
  const add = (raw: RawIssue, scopeId: string, left: boolean): void => {
    let c = byId.get(raw.id);
    if (!c) {
      c = { raw, inScope: new Set(), left: new Set() };
      byId.set(raw.id, c);
    }
    (left ? c.left : c.inScope).add(scopeId);
  };

  for (const scope of scopes) {
    const res = await client.search(andJql(scope.jql, updatedClause), SEARCH_FIELDS, opts.maxIssues);
    if (res.truncated) {
      warnings.push(`${scope.label}: more than ${opts.maxIssues} issues changed; only the first ${opts.maxIssues} are included. Use --max-issues to raise the limit.`);
    }
    for (const raw of res.issues) add(raw, scope.id, false);

    // Issues that no longer match the scope but changed in the window may have left it (closed, moved, ...).
    // A plain project scope can only be left by moving the issue, so it needs this only with --where.
    if (scope.projectKeys.length && (scope.kind !== "project" || scope.where)) {
      const outJql = andJql(
        `project in (${scope.projectKeys.map(jqlValue).join(", ")})`,
        updatedClause,
        `NOT (${scope.jql})`,
      );
      try {
        const out = await client.search(outJql, SEARCH_FIELDS, opts.maxIssues);
        if (out.truncated) {
          warnings.push(
            `${scope.label}: more than ${opts.maxIssues} issues outside the scope changed since the start of the window; only the first ${opts.maxIssues} were checked for having left it. Use a more recent window or raise --max-issues.`,
          );
        }
        for (const raw of out.issues) add(raw, scope.id, true);
      } catch (err) {
        warnings.push(`${scope.label}: could not look for issues that left the board (${(err as Error).message}).`);
      }
    }
  }

  const ids = [...byId.keys()];
  const changelogs = ids.length ? await client.changelogs(ids) : new Map();

  const issues: IssueRecord[] = [];
  await mapLimit([...byId.values()], 8, async (c) => {
    const f = c.raw.fields;
    const created = parseJiraDate(f.created);
    if (created > opts.until) return; // Did not exist at the end of the window.
    const commentField = f.comment ?? {};
    let comments = (commentField.comments ?? []).map(toComment);
    const total = Number(commentField.total ?? comments.length);
    if (total > comments.length) comments = await client.latestComments(c.raw.id, total);
    issues.push({
      id: c.raw.id,
      key: c.raw.key,
      url: client.issueUrl(c.raw.key),
      projectKey: String(f.project?.key ?? c.raw.key.split("-")[0]),
      summary: String(f.summary ?? ""),
      issueType: f.issuetype?.name ?? null,
      priority: f.priority ? { id: String(f.priority.id), name: String(f.priority.name) } : null,
      status: toStatus(f.status),
      assignee: f.assignee?.displayName ?? null,
      created,
      histories: changelogs.get(c.raw.id) ?? [],
      comments,
      stateNow: stateFromFields(c.raw.id, c.raw.key, f),
      inScopeIds: [...c.inScope],
      leftScopeCandidateIds: [...c.left].filter((id) => !c.inScope.has(id)),
    });
  });

  return { issues, warnings };
}
