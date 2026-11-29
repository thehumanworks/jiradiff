// Fetch the issues that may have changed in the window, with their changelog and comments.

import { isBlockedByLink } from "./attention.ts";
import { type EpicInfo, type OpenCard, openBlockers } from "./epics.ts";
import { mapLimit, parseJiraDate, toAuthor, toComment, toStatus, type JiraClient, type RawIssue } from "./jira.ts";
import { STATE_SEARCH_FIELDS, stateFromFields } from "./jql.ts";
import { andJql, jqlValue, quoteJql } from "./scope.ts";
import { formatDuration, formatJqlDate } from "./time.ts";
import type { ChangeHistory, IssueComment, IssueRecord, Scope, StatusCategory } from "./types.ts";

/** What the window read asks for. `duedate` is for the forecast's due-date risk; no report output shows it. */
export const SEARCH_FIELDS = [...new Set(["summary", "created", "comment", "duedate", ...STATE_SEARCH_FIELDS])];

export interface CollectOptions {
  since: number;
  until: number;
  /** Time zone of the API user's Jira profile. JQL dates are read in this zone. */
  jiraTimeZone: string;
  maxIssues: number;
  /** Also read in-progress issues with no update for this many days before `until` (the stalled rule). 0 or absent: skip. */
  stalledDays?: number;
  /** The length of a stalled day: a working day under working time (see stalledJql). */
  stalledDayMs?: number;
}

export interface Collected {
  issues: IssueRecord[];
  warnings: string[];
  /** The scopes whose reads did not all come back whole (see ScopeReads); empty when every read did. */
  reads: ScopeReads[];
}

/** A read that did not come back whole: it failed (and was skipped), or it was cut at a limit. */
export type ReadState = "failed" | "truncated";

/**
 * Per scope, the reads that did not come back whole, each of them with a warning too. A read that
 * fails outright (the window read, the board configuration, a changelog) stops the run instead.
 * The report keeps these (`Report.reads`) so that the risk summary never reads as clear over them.
 */
export interface ScopeReads {
  scopeId: string;
  /** The window read (issues changed in the window), cut at --max-issues. */
  search?: "truncated";
  /** The read for issues that may have left the scope. */
  left?: ReadState;
  /** The stalled read (in-progress issues with no update), cut at --max-issues keeps the oldest. */
  stalled?: ReadState;
  /** The history read: cut at --history-max, or failed (the scope then has no history). */
  history?: ReadState;
}

type ReadKind = Exclude<keyof ScopeReads, "scopeId">;

/** Records reads that did not come back whole, in scope order. */
export class ReadLog {
  private readonly byScope = new Map<string, ScopeReads>();
  mark(scopeId: string, kind: ReadKind, state: ReadState): void {
    const r = this.byScope.get(scopeId) ?? { scopeId };
    // A failure outranks a cut.
    if (r[kind] !== "failed") (r as Record<ReadKind, ReadState>)[kind] = state;
    this.byScope.set(scopeId, r);
  }
  list(order: string[]): ScopeReads[] {
    return order.flatMap((id) => {
      const r = this.byScope.get(id);
      return r ? [r] : [];
    });
  }
}

/** Two lists of ScopeReads as one, in scope order. */
export function mergeReads(order: string[], ...lists: ScopeReads[][]): ScopeReads[] {
  const log = new ReadLog();
  for (const list of lists)
    for (const r of list)
      for (const [k, v] of Object.entries(r))
        if (k !== "scopeId" && v) log.mark(r.scopeId, k as ReadKind, v as ReadState);
  return log.list(order);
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
 * Under working time `dayMs` is a working day (24 hours, or the working hours): working time never
 * exceeds calendar time, so `days` of it before `until` are at least `days * dayMs` of calendar
 * time, and this cutoff finds every candidate (and some that the changelog then rules out).
 */
export function stalledJql(
  scope: Scope,
  until: number,
  days: number,
  jiraTimeZone: string,
  dayMs = 86_400_000,
): string {
  const cutoff = until - days * dayMs + 60_000;
  return `${andJql(boardJql(scope), 'statusCategory = "In Progress"', `updated <= ${quoteJql(formatJqlDate(cutoff, jiraTimeZone))}`)} ORDER BY updated ASC`;
}

/** The window read's clause: "updated" holds the last change, so every issue changed after `since` matches. One minute of margin. */
export function updatedSinceJql(since: number, jiraTimeZone: string): string {
  return `updated >= ${quoteJql(formatJqlDate(since - 60_000, jiraTimeZone))}`;
}

/**
 * The read for issues that may have left the scope: the scope's projects, changed in the window,
 * no longer matching. Null when the scope cannot be left that way (a plain project scope can only
 * be left by moving the issue, so it needs this only with --where) or names no project.
 */
export function leftScopeJql(scope: Scope, updatedClause: string): string | null {
  if (!scope.projectKeys.length || (scope.kind === "project" && !scope.where)) return null;
  return andJql(`project in (${scope.projectKeys.map(jqlValue).join(", ")})`, updatedClause, `NOT (${scope.jql})`);
}

export async function collect(client: JiraClient, scopes: Scope[], opts: CollectOptions): Promise<Collected> {
  const warnings: string[] = [];
  const reads = new ReadLog();
  const updatedClause = updatedSinceJql(opts.since, opts.jiraTimeZone);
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
      reads.mark(scope.id, "search", "truncated");
      warnings.push(
        `${scope.label}: more than ${opts.maxIssues} issues changed; only the first ${opts.maxIssues} are included. Use --max-issues to raise the limit.`,
      );
    }
    for (const raw of res.issues) add(raw, scope.id, false);

    // Issues that no longer match the scope but changed in the window may have left it (closed, moved, ...).
    const outJql = leftScopeJql(scope, updatedClause);
    if (outJql) {
      try {
        const out = await client.search(outJql, SEARCH_FIELDS, opts.maxIssues);
        if (out.truncated) {
          reads.mark(scope.id, "left", "truncated");
          warnings.push(
            `${scope.label}: more than ${opts.maxIssues} issues outside the scope changed since the start of the window; only the first ${opts.maxIssues} were checked for having left it. Use a more recent window or raise --max-issues.`,
          );
        }
        for (const raw of out.issues) add(raw, scope.id, true);
      } catch (err) {
        reads.mark(scope.id, "left", "failed");
        warnings.push(`${scope.label}: could not look for issues that left the board (${(err as Error).message}).`);
      }
    }

    // Stalled work did not change, so the search above misses it: one more read per scope.
    if (opts.stalledDays) {
      try {
        const st = await client.search(
          stalledJql(scope, opts.until, opts.stalledDays, opts.jiraTimeZone, opts.stalledDayMs),
          SEARCH_FIELDS,
          opts.maxIssues,
        );
        if (st.truncated) {
          reads.mark(scope.id, "stalled", "truncated");
          warnings.push(
            `${scope.label}: more than ${opts.maxIssues} in-progress issues had no update for ${opts.stalledDays} days; only the ${opts.maxIssues} with the oldest update were checked for stalled work. Use --max-issues to raise the limit.`,
          );
        }
        for (const raw of st.issues) add(raw, scope.id, false).stalled.add(scope.id);
      } catch (err) {
        reads.mark(scope.id, "stalled", "failed");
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
      ...toRecord(client, c.raw, changelogs.get(c.raw.id) ?? [], comments),
      inScopeIds: [...c.inScope],
      leftScopeCandidateIds: [...c.left].filter((id) => !c.inScope.has(id)),
      ...(c.stalled.size ? { stalledScopeIds: [...c.stalled] } : {}),
    });
  });

  return { issues, warnings, reads: reads.list(scopes.map((s) => s.id)) };
}

// ---------------------------------------------------------------------------------------------
// The history read: the cards behind the flow baselines (the usual time per column and so on).

/** What the history read asks for: no comments, since the baselines need changelogs only, but the due date. */
export const HISTORY_FIELDS = [...new Set(["summary", "created", "updated", "duedate", ...STATE_SEARCH_FIELDS])];
export const DEFAULT_HISTORY_MS = 12 * 7 * 86_400_000;
export const DEFAULT_HISTORY_MAX = 3000;

/**
 * The history read's JQL: cards in the scope whose status changed after `until − historyMs`, the
 * cards in progress now and the open cards with a due date. It uses `scope.jql`, not the board's
 * JQL, since a kanban board's sub-filter hides old done cards. Newest update first, so a cap keeps
 * the newest changes. `updatedSince` narrows it to the cards updated since then (serve's refresh),
 * with ten minutes of margin: JQL dates have minute precision, and Jira's search index can lag.
 */
export function historyJql(
  scope: Scope,
  until: number,
  historyMs: number,
  jiraTimeZone: string,
  updatedSince?: number,
): string {
  const from = quoteJql(formatJqlDate(until - historyMs, jiraTimeZone));
  const which = `status CHANGED AFTER ${from} OR statusCategory = "In Progress" OR (duedate IS NOT EMPTY AND statusCategory != "Done")`;
  const updated =
    updatedSince === undefined
      ? undefined
      : `updated >= ${quoteJql(formatJqlDate(updatedSince - 10 * 60_000, jiraTimeZone))}`;
  return `${andJql(scope.jql, which, updated)} ORDER BY updated DESC`;
}

/** One scope's history: the input for its flow baselines. */
export interface ScopeHistory {
  scopeId: string;
  /** `until − history`: the start of the baseline period. */
  since: number;
  until: number;
  /**
   * The cards with their full changelogs and `dueDate`. No comments, except on cards reused from
   * the window read. Shared with serve's cache: read them, never change them.
   */
  issues: IssueRecord[];
  /** The cap (--history-max) cut the read: only the cards updated most recently are in. Newest update first. */
  truncated: boolean;
  /**
   * Only when truncated: the oldest Jira `updated` among the cards kept. Every card left out was
   * last updated at or before it, so the history is complete for changes after it.
   */
  completeSince?: number;
  /** Cards Jira returned for this read; 0 when the history came from serve's cache unchanged. */
  issuesRead: number;
  /** Jira requests this read made: search pages and changelogs. */
  requests: number;
  /** From serve's cache: "fresh" without asking Jira, "refreshed" merged with the cards updated since. */
  cached?: "fresh" | "refreshed";
}

export interface HistoryOptions {
  until: number;
  /** How far back the history goes, in milliseconds (more than 0). */
  historyMs: number;
  jiraTimeZone: string;
  /** Cards per scope at most (--history-max). */
  historyMax: number;
  /** serve's memory cache. Used only when the window ends now. */
  cache?: HistoryCache;
  untilIsNow?: boolean;
  /** The API user, for the cache key: two users may see different cards. */
  accountId?: string;
}

interface HistoryEntry {
  /** When the read that made this entry started. The next refresh reads the cards updated since. */
  readAt: number;
  issues: Map<string, IssueRecord>;
  /** Jira's `updated` per card id: the order of the read, and of the cap after a refresh. */
  updated: Map<string, number>;
  truncated: boolean;
}

interface HistorySlot {
  at: number;
  fullAt: number;
  value: Promise<HistoryEntry>;
}

/**
 * The history per scope, kept in memory by `jiradiff serve` (never on disk). An entry is used as it
 * is for `ttlMs` (6 hours); after that only the cards updated since the last read are read and
 * merged in, and after `fullMs` (24 hours) the scope is read again in full, which drops cards that
 * left it. An entry with a negative age (the clock went back) is stale and read again in full. At
 * most `maxScopes` scopes are kept; the one used longest ago is dropped.
 */
export class HistoryCache {
  readonly ttlMs: number;
  readonly fullMs: number;
  readonly maxScopes: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, HistorySlot>();

  constructor(o: { ttlMs?: number; fullMs?: number; maxScopes?: number; now?: () => number } = {}) {
    this.ttlMs = o.ttlMs ?? 6 * 3_600_000;
    this.fullMs = o.fullMs ?? 24 * 3_600_000;
    this.maxScopes = o.maxScopes ?? 8;
    this.now = o.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  /** The entry for `key`: cached, refreshed with `read(prev, at)`, or read in full with `read(null, at)`. */
  async use(
    key: string,
    read: (prev: HistoryEntry | null, at: number) => Promise<HistoryEntry>,
  ): Promise<{ entry: HistoryEntry; state: "fresh" | "refreshed" | "read" }> {
    const now = this.now();
    const hit = this.entries.get(key);
    if (hit) this.entries.delete(key); // Set again below: the newest use goes last.
    const age = hit ? now - hit.at : -1;
    if (hit && age >= 0 && age < this.ttlMs) {
      this.entries.set(key, hit);
      return { entry: await hit.value, state: "fresh" };
    }
    const fullAge = hit ? now - hit.fullAt : -1;
    const refresh = hit !== undefined && age >= 0 && fullAge >= 0 && fullAge < this.fullMs;
    const value = refresh ? hit.value.then((prev) => read(prev, now)) : read(null, now);
    const slot: HistorySlot = { at: now, fullAt: refresh ? hit.fullAt : now, value };
    this.entries.set(key, slot);
    value.catch(() => {
      if (this.entries.get(key) === slot) this.entries.delete(key);
    });
    while (this.entries.size > this.maxScopes) this.entries.delete(this.entries.keys().next().value!);
    return { entry: await value, state: refresh ? "refreshed" : "read" };
  }
}

/** The oldest known update time, or the end of time when none is known (so nothing counts as complete). */
function oldestUpdate(updated: Map<string, number>): number {
  let min = Number.POSITIVE_INFINITY;
  for (const t of updated.values()) if (t > 0 && t < min) min = t;
  return min;
}

/**
 * The history read, per scope (see `historyJql`). Cards in `known` (the window read's, which have
 * full changelogs) are not read again; a card in two scopes is read once. Changelogs come through
 * the bulk endpoint; when Jira only offers the per-issue one, a warning says what it cost. A scope
 * whose read fails gets a warning and no history.
 */
export async function collectHistory(
  client: JiraClient,
  scopes: Scope[],
  opts: HistoryOptions,
  known: IssueRecord[] = [],
): Promise<{ histories: ScopeHistory[]; warnings: string[]; reads: ScopeReads[] }> {
  const warnings: string[] = [];
  const reads = new ReadLog();
  const histories: ScopeHistory[] = [];
  const window = new Map(known.map((i) => [i.id, i]));
  // Changelogs already read in this run: the window's, then each scope's. A card is read once.
  const logsRead = new Map(known.map((i) => [i.id, i.histories]));
  /** The history copy of a card: only this scope's id, whichever read it came from. */
  const forScope = (base: IssueRecord, scopeId: string, dueDate: string | null | undefined): IssueRecord => ({
    ...base,
    inScopeIds: [scopeId],
    leftScopeCandidateIds: [],
    dueDate: dueDate ?? null,
  });

  for (const scope of scopes) {
    const startRequests = client.requests;
    let issuesRead = 0;
    const read = async (prev: HistoryEntry | null, at: number): Promise<HistoryEntry> => {
      const res = await client.search(
        historyJql(scope, opts.until, opts.historyMs, opts.jiraTimeZone, prev?.readAt),
        HISTORY_FIELDS,
        opts.historyMax,
      );
      issuesRead += res.issues.length;
      const raws = res.issues.filter((raw) => parseJiraDate(raw.fields.created) <= opts.until);
      const need = raws.filter((raw) => !logsRead.has(raw.id)).map((raw) => raw.id);
      const before = client.requests;
      const logs = need.length ? await client.changelogs(need) : new Map<string, ChangeHistory[]>();
      if (need.length && client.changelogFallback) {
        warnings.push(
          `${scope.label}: Jira did not allow the bulk changelog read, so the history read asked for each card's changelog separately: ${client.requests - before} requests for ${need.length} cards. Use a shorter --history or a lower --history-max to make it faster, or --history 0 to skip it.`,
        );
      }
      for (const [id, h] of logs) logsRead.set(id, h);
      const issues = new Map(prev?.issues ?? []);
      const updated = new Map(prev?.updated ?? []);
      for (const raw of raws) {
        const dueDate = typeof raw.fields.duedate === "string" ? raw.fields.duedate : null;
        const w = window.get(raw.id);
        const base = w ?? {
          ...toRecord(client, raw, logsRead.get(raw.id) ?? [], []),
          inScopeIds: [],
          leftScopeCandidateIds: [],
        };
        issues.set(raw.id, forScope(base, scope.id, dueDate));
        updated.set(raw.id, raw.fields.updated ? parseJiraDate(raw.fields.updated) : 0);
      }
      // Newest update first, as Jira sorted the read; after a refresh the cap cuts by the same measure.
      const order = [...issues.keys()].sort((a, b) => (updated.get(b) ?? 0) - (updated.get(a) ?? 0));
      const truncated = res.truncated || Boolean(prev?.truncated) || order.length > opts.historyMax;
      const keep = order.slice(0, opts.historyMax);
      return {
        readAt: at,
        issues: new Map(keep.map((id) => [id, issues.get(id)!])),
        updated: new Map(keep.map((id) => [id, updated.get(id) ?? 0])),
        truncated,
      };
    };

    try {
      let entry: HistoryEntry;
      let cached: ScopeHistory["cached"];
      if (opts.cache && opts.untilIsNow) {
        const key = JSON.stringify([
          client.baseUrl,
          opts.accountId ?? "",
          scope.id,
          scope.jql,
          opts.historyMs,
          opts.historyMax,
          opts.jiraTimeZone,
        ]);
        const used = await opts.cache.use(key, read);
        entry = used.entry;
        cached = used.state === "read" ? undefined : used.state;
      } else {
        entry = await read(null, Date.now());
      }
      if (entry.truncated) {
        reads.mark(scope.id, "history", "truncated");
        warnings.push(
          `${scope.label}: more than ${opts.historyMax} cards changed status in the last ${formatDuration(opts.historyMs)} or are open; the history uses the ${opts.historyMax} updated most recently. Use --history-max to raise the limit, or a shorter --history.`,
        );
      }
      // The window read's cards are newer than a cached copy: use them in its place.
      const issues = [...entry.issues.values()].map((i) => {
        const w = window.get(i.id);
        return w && w.histories !== i.histories && w.histories.length >= i.histories.length
          ? forScope(w, scope.id, i.dueDate)
          : i;
      });
      histories.push({
        scopeId: scope.id,
        since: opts.until - opts.historyMs,
        until: opts.until,
        issues,
        truncated: entry.truncated,
        ...(entry.truncated ? { completeSince: oldestUpdate(entry.updated) } : {}),
        issuesRead,
        requests: client.requests - startRequests,
        ...(cached ? { cached } : {}),
      });
    } catch (err) {
      reads.mark(scope.id, "history", "failed");
      warnings.push(`${scope.label}: could not read the history (${(err as Error).message}).`);
    }
  }
  return { histories, warnings, reads: reads.list(scopes.map((s) => s.id)) };
}

/**
 * One card of a scope, for `jiradiff explain`: its fields, full changelog and comments. Pass
 * `histories` when the history read already has the changelog, so only the search is sent
 * (it also tells whether the card is in the scope now). Null when the scope's JQL does not match
 * the card, or no such issue exists (Jira answers a search for an unknown key with a 400 saying it does not exist).
 */
export async function collectCard(
  client: JiraClient,
  scope: Scope,
  key: string,
  histories?: ChangeHistory[],
): Promise<IssueRecord | null> {
  let raw: RawIssue | undefined;
  try {
    raw = (await client.search(andJql(scope.jql, `key = ${quoteJql(key)}`), SEARCH_FIELDS, 1)).issues[0];
  } catch (err) {
    // Jira answers a search for a key that does not exist with this 400; any other error stands.
    if (
      (err as { status?: number }).status === 400 &&
      /\bkey\b.*does not exist|does not exist.*\bkey\b/i.test((err as Error).message)
    )
      return null;
    throw err;
  }
  if (!raw) return null;
  const logs = histories ?? (await client.changelogs([raw.id])).get(raw.id) ?? [];
  const commentField = raw.fields.comment ?? {};
  let comments = (commentField.comments ?? []).map(toComment);
  const total = Number(commentField.total ?? comments.length);
  if (total > comments.length) comments = await client.latestComments(raw.id, total);
  return {
    ...toRecord(client, raw, logs, comments),
    inScopeIds: [scope.id],
    leftScopeCandidateIds: [],
  };
}

// ---------------------------------------------------------------------------------------------
// The blocked view's own reads (`jiradiff blocked`): the daily report does not send them.

/** The link type the blocked view searches for: Jira's default "Blocks" type, inward side. */
export const BLOCKED_BY = "is blocked by";

/** The scope's cards that Jira holds an "is blocked by" link on now. */
export const blockedLinksJql = (scope: Scope): string => andJql(scope.jql, `issueLinkType = ${quoteJql(BLOCKED_BY)}`);

/**
 * The blocker keys of an issue's `issuelinks` that read "this issue is blocked by": an inward
 * issue on a type whose inward text says so (Jira's "Blocks"), or an outward one whose outward text does.
 */
export function blockedByKeys(issuelinks: unknown): string[] {
  const keys = new Set<string>();
  for (const l of Array.isArray(issuelinks) ? issuelinks : []) {
    if (l?.inwardIssue?.key && isBlockedByLink(l.type?.inward)) keys.add(String(l.inwardIssue.key).toUpperCase());
    if (l?.outwardIssue?.key && isBlockedByLink(l.type?.outward)) keys.add(String(l.outwardIssue.key).toUpperCase());
  }
  return [...keys].sort();
}

/**
 * Jira's current "is blocked by" links of a scope's cards, by card key: one search (paged), at most
 * `max` cards. Null when the search was cut at `max`, since a card left out would look unlinked.
 */
export async function collectCurrentLinks(
  client: JiraClient,
  scope: Scope,
  max: number,
): Promise<Map<string, string[]> | null> {
  const res = await client.search(blockedLinksJql(scope), ["issuelinks"], max);
  if (res.truncated) return null;
  return new Map(res.issues.map((raw) => [raw.key.toUpperCase(), blockedByKeys(raw.fields.issuelinks)]));
}

/**
 * Issues by key with their full changelogs (bulk issue fetch, 100 keys a request, then the bulk
 * changelog read). Keys Jira does not return are left out: no such issue, not visible to the API
 * user, or a key the issue no longer has (moved to another project).
 */
export async function collectByKey(client: JiraClient, keys: string[]): Promise<IssueRecord[]> {
  if (!keys.length) return [];
  const raws = await client.bulkIssues(keys, HISTORY_FIELDS);
  const logs = raws.length ? await client.changelogs(raws.map((r) => r.id)) : new Map<string, ChangeHistory[]>();
  return raws.map((raw) => ({
    ...toRecord(client, raw, logs.get(raw.id) ?? [], []),
    inScopeIds: [],
    leftScopeCandidateIds: [],
  }));
}

// ---------------------------------------------------------------------------------------------
// The epics view's own reads (`jiradiff epics`): the daily report does not send them.

/** What the open-card read asks for, beyond the Flagged field when the site has one. */
export const OPEN_CARD_FIELDS = ["summary", "status", "issuetype", "parent", "issuelinks"];
/** What the epics' own read asks for. */
export const EPIC_FIELDS = ["summary", "status", "issuetype", "duedate"];

/** The scope's open cards now (status category not Done). */
export const openCardsJql = (scope: Scope): string => andJql(scope.jql, `statusCategory != "Done"`);

/** The children of `epics` that the scope's JQL does not match now. */
export const outsideJql = (scope: Scope, epics: string[]): string =>
  andJql(`parent in (${epics.map(jqlValue).join(", ")})`, `NOT (${scope.jql})`);

/**
 * The scope's open cards now: one search (paged), at most `max` cards, with the Flagged fields
 * when given (`flagged` is then whether one is set, else null).
 */
export async function collectOpenCards(
  client: JiraClient,
  scope: Scope,
  max: number,
  flaggedIds: string[],
): Promise<{ cards: OpenCard[]; truncated: boolean }> {
  const res = await client.search(openCardsJql(scope), [...OPEN_CARD_FIELDS, ...flaggedIds], max);
  const set = (v: unknown): boolean => (Array.isArray(v) ? v.length > 0 : v !== null && v !== undefined && v !== "");
  return {
    truncated: res.truncated,
    cards: res.issues.map((raw) => {
      const f = raw.fields;
      return {
        key: raw.key.toUpperCase(),
        summary: String(f.summary ?? ""),
        url: client.issueUrl(raw.key),
        status: toStatus(f.status),
        parentKey: typeof f.parent?.key === "string" ? f.parent.key.toUpperCase() : null,
        level: hierarchyLevel(f.issuetype) ?? 0,
        flagged: flaggedIds.length ? flaggedIds.some((id) => set(f[id])) : null,
        blockers: openBlockers(f.issuelinks),
      };
    }),
  };
}

/**
 * The epics' children outside the scope, by epic key: one search (paged) per 100 epics, at most
 * `max` cards in all. Null when cut at `max`, since an epic left out would look complete.
 */
export async function collectOutside(
  client: JiraClient,
  scope: Scope,
  epics: string[],
  max: number,
): Promise<Map<string, { open: string[]; done: number }> | null> {
  const out = new Map<string, { open: string[]; done: number }>();
  let read = 0;
  for (let i = 0; i < epics.length; i += 100) {
    if (read >= max) return null;
    const res = await client.search(outsideJql(scope, epics.slice(i, i + 100)), ["parent", "status"], max - read);
    if (res.truncated) return null;
    read += res.issues.length;
    for (const raw of res.issues) {
      const key = typeof raw.fields.parent?.key === "string" ? raw.fields.parent.key.toUpperCase() : null;
      if (!key) continue;
      const e = out.get(key) ?? { open: [], done: 0 };
      if (toStatus(raw.fields.status)?.category === "done") e.done++;
      else e.open.push(raw.key.toUpperCase());
      out.set(key, e);
    }
  }
  return out;
}

/** The epics' own fields: one bulk read per 100 keys. Keys Jira does not return are left out. */
export async function collectEpics(client: JiraClient, keys: string[]): Promise<EpicInfo[]> {
  if (!keys.length) return [];
  return (await client.bulkIssues(keys, EPIC_FIELDS)).map((raw) => epicInfo(client, raw));
}

/** An epic's own fields from a read of it. */
export function epicInfo(client: JiraClient, raw: RawIssue): EpicInfo {
  const st = toStatus(raw.fields.status);
  return {
    key: raw.key.toUpperCase(),
    summary: String(raw.fields.summary ?? ""),
    url: client.issueUrl(raw.key),
    status: st?.name ?? null,
    statusCategory: st?.category ?? null,
    dueDate: typeof raw.fields.duedate === "string" ? raw.fields.duedate : null,
  };
}

function toRecord(
  client: JiraClient,
  raw: RawIssue,
  histories: ChangeHistory[],
  comments: IssueComment[],
): Omit<IssueRecord, "inScopeIds" | "leftScopeCandidateIds"> {
  const f = raw.fields;
  return {
    id: raw.id,
    key: raw.key,
    url: client.issueUrl(raw.key),
    projectKey: String(f.project?.key ?? raw.key.split("-")[0]),
    summary: String(f.summary ?? ""),
    issueType: f.issuetype?.name ?? null,
    priority: f.priority ? { id: String(f.priority.id), name: String(f.priority.name) } : null,
    status: toStatus(f.status),
    assignee: f.assignee?.displayName ?? null,
    created: parseJiraDate(f.created),
    histories,
    comments,
    stateNow: stateFromFields(raw.id, raw.key, f),
    dueDate: typeof f.duedate === "string" ? f.duedate : null,
    // Unplanned work's evidence, from fields the reads already ask for (STATE_SEARCH_FIELDS).
    reporter: f.reporter ? toAuthor(f.reporter) : null,
    labels: Array.isArray(f.labels) ? f.labels.map(String) : [],
    // The parent's key, upper case (an epic for a standard card; risk per epic and unplanned work read it).
    parentKey: typeof f.parent?.key === "string" ? f.parent.key.toUpperCase() : null,
    parentType: f.parent?.fields?.issuetype
      ? {
          name: typeof f.parent.fields.issuetype.name === "string" ? f.parent.fields.issuetype.name : null,
          level:
            typeof f.parent.fields.issuetype.hierarchyLevel === "number"
              ? f.parent.fields.issuetype.hierarchyLevel
              : null,
        }
      : null,
    subtask: f.issuetype?.subtask === true,
    ...withLevel(f.issuetype),
  };
}

/**
 * An issue type's hierarchy level, as Jira Cloud gives it (`hierarchyLevel`): -1 for a sub-task, 0
 * for a standard type, 1 for an epic. Without it: a sub-task type is -1, a type named Epic is 1.
 */
export function hierarchyLevel(issuetype: any): number | undefined {
  if (!issuetype) return undefined;
  if (typeof issuetype.hierarchyLevel === "number") return issuetype.hierarchyLevel;
  if (issuetype.subtask === true) return -1;
  if (typeof issuetype.name === "string") return /^epic$/i.test(issuetype.name.trim()) ? 1 : 0;
  return undefined;
}

const withLevel = (issuetype: any): { hierarchyLevel?: number } => {
  const l = hierarchyLevel(issuetype);
  return l === undefined ? {} : { hierarchyLevel: l };
};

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
