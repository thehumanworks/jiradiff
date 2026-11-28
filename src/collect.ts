// Fetch the issues that may have changed in the window, with their changelog and comments.

import { mapLimit, parseJiraDate, toComment, toStatus, type JiraClient, type RawIssue } from "./jira.ts";
import { STATE_SEARCH_FIELDS, stateFromFields } from "./jql.ts";
import { andJql, jqlValue, quoteJql } from "./scope.ts";
import { formatJqlDate } from "./time.ts";
import type { IssueRecord, Scope, StatusCategory } from "./types.ts";

export const SEARCH_FIELDS = [...new Set(["summary", "created", "comment", ...STATE_SEARCH_FIELDS])];

export interface CollectOptions {
  since: number;
  until: number;
  /** Time zone of the API user's Jira profile. JQL dates are read in this zone. */
  jiraTimeZone: string;
  maxIssues: number;
  /** Also read in-progress issues with no update for this many days before `until` (the stalled rule). 0 or absent: skip. */
  stalledDays?: number;
}

export interface Collected {
  issues: IssueRecord[];
  warnings: string[];
}

interface Candidate {
  raw: RawIssue;
  inScope: Set<string>;
  left: Set<string>;
  stalled: Set<string>;
}

/** The scope's JQL as the board shows it: a kanban board's sub-filter applies, a scrum board shows its open sprints. */
export function boardJql(scope: Scope): string {
  if (scope.subQuery) return andJql(scope.jql, `(${scope.subQuery})`);
  if (scope.boardType === "scrum") return andJql(scope.jql, "sprint in openSprints()");
  return scope.jql;
}

/**
 * The read for the stalled rule: issues in the scope, in an In Progress status, whose `updated`
 * is at least `days` days before `until`. Jira moves `updated` on every change, comment and
 * edit, so this finds the candidates; the changelog and comments then decide exactly. One
 * minute of margin, since JQL dates have minute precision. Oldest first, so a cap keeps the longest stalled.
 */
export function stalledJql(scope: Scope, until: number, days: number, jiraTimeZone: string): string {
  const cutoff = until - days * 86_400_000 + 60_000;
  return `${andJql(boardJql(scope), 'statusCategory = "In Progress"', `updated <= ${quoteJql(formatJqlDate(cutoff, jiraTimeZone))}`)} ORDER BY updated ASC`;
}

export async function collect(client: JiraClient, scopes: Scope[], opts: CollectOptions): Promise<Collected> {
  const warnings: string[] = [];
  // "updated" holds the last change, so every issue changed after `since` matches. One minute of margin.
  const updatedClause = `updated >= ${quoteJql(formatJqlDate(opts.since - 60_000, opts.jiraTimeZone))}`;
  const byId = new Map<string, Candidate>();
  const add = (raw: RawIssue, scopeId: string, left: boolean): Candidate => {
    let c = byId.get(raw.id);
    if (!c) {
      c = { raw, inScope: new Set(), left: new Set(), stalled: new Set() };
      byId.set(raw.id, c);
    }
    (left ? c.left : c.inScope).add(scopeId);
    return c;
  };

  for (const scope of scopes) {
    const res = await client.search(andJql(scope.jql, updatedClause), SEARCH_FIELDS, opts.maxIssues);
    if (res.truncated) {
      warnings.push(
        `${scope.label}: more than ${opts.maxIssues} issues changed; only the first ${opts.maxIssues} are included. Use --max-issues to raise the limit.`,
      );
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

    // Stalled work did not change, so the search above misses it: one more read per scope.
    if (opts.stalledDays) {
      try {
        const st = await client.search(
          stalledJql(scope, opts.until, opts.stalledDays, opts.jiraTimeZone),
          SEARCH_FIELDS,
          opts.maxIssues,
        );
        if (st.truncated) {
          warnings.push(
            `${scope.label}: more than ${opts.maxIssues} in-progress issues had no update for ${opts.stalledDays} days; only the ${opts.maxIssues} with the oldest update were checked for stalled work. Use --max-issues to raise the limit.`,
          );
        }
        for (const raw of st.issues) add(raw, scope.id, false).stalled.add(scope.id);
      } catch (err) {
        warnings.push(`${scope.label}: could not look for stalled work (${(err as Error).message}).`);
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
      ...(c.stalled.size ? { stalledScopeIds: [...c.stalled] } : {}),
    });
  });

  return { issues, warnings };
}

/** A card on the board that did not change in the window (only fetched with --all-cards). */
export interface PlainCard {
  key: string;
  summary: string;
  url: string;
  statusId: string | null;
  status: string | null;
  statusCategory: StatusCategory | null;
  assignee: string | null;
}

/** What the board view needs beyond the diff: cards per column, or all cards. */
export interface BoardExtras {
  /** Cards in each board column now, by scope id; null where the count failed. */
  counts: Map<string, Array<number | null>>;
  /** Every card in the scope now, by scope id (with --all-cards). */
  cards: Map<string, PlainCard[]>;
  warnings: string[];
}

export interface BoardExtrasOptions {
  allCards: boolean;
  maxIssues: number;
  /** Counts describe the board now, so they are only fetched when the window ends now. */
  untilIsNow: boolean;
}

export async function collectBoardExtras(
  client: JiraClient,
  scopes: Scope[],
  opts: BoardExtrasOptions,
): Promise<BoardExtras> {
  const extras: BoardExtras = { counts: new Map(), cards: new Map(), warnings: [] };
  for (const scope of scopes) {
    // A kanban board hides old done cards with its sub-filter, and a scrum board shows only the
    // open sprints. Counts and unchanged cards follow the board.
    const jql = boardJql(scope);
    if (opts.allCards) {
      try {
        const res = await client.search(jql, ["summary", "status", "assignee"], opts.maxIssues);
        if (res.truncated)
          extras.warnings.push(
            `${scope.label}: the board has more than ${opts.maxIssues} cards; only the first ${opts.maxIssues} are shown. Use --max-issues to raise the limit.`,
          );
        extras.cards.set(
          scope.id,
          res.issues.map((raw) => {
            const st = raw.fields.status ? toStatus(raw.fields.status) : null;
            return {
              key: raw.key,
              summary: String(raw.fields.summary ?? ""),
              url: client.issueUrl(raw.key),
              statusId: st?.id ?? null,
              status: st?.name ?? null,
              statusCategory: st?.category ?? null,
              assignee: raw.fields.assignee?.displayName ?? null,
            };
          }),
        );
      } catch (err) {
        extras.warnings.push(`${scope.label}: could not read the board's cards (${(err as Error).message}).`);
      }
      continue;
    }
    if (!opts.untilIsNow || !scope.columns?.length) continue;
    const counts = await mapLimit(scope.columns, 6, async (col) => {
      if (!col.statusIds.length) return 0;
      try {
        return await client.approximateCount(andJql(jql, `status in (${col.statusIds.map(jqlValue).join(", ")})`));
      } catch {
        return null;
      }
    });
    extras.counts.set(scope.id, counts);
  }
  return extras;
}
