// Read-only Jira Cloud REST client. It only sends GET requests and read-only POST queries
// (JQL search, bulk issue and changelog fetch). It never changes data in Jira.

import { adfToText } from "./adf.ts";
import { sanitize } from "./render/ansi.ts";
import type {
  Author,
  BoardColumn,
  ChangeHistory,
  ChangeItem,
  FieldMeta,
  IssueComment,
  StatusInfo,
  StatusCategory,
} from "./types.ts";

export interface JiraCredentials {
  baseUrl: string;
  email: string;
  token: string;
}

export class JiraError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "JiraError";
    this.status = status;
  }
}

/** A request the fetch function refused to send (the doctor's read-only guard). Never retried. */
export class RequestRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestRefused";
  }
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ClientOptions {
  fetch?: FetchLike;
  /** Called with a short line for each request, for --verbose. */
  log?: (line: string) => void;
  maxRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RawIssue {
  id: string;
  key: string;
  fields: Record<string, any>;
}

export interface Board {
  id: number;
  name: string;
  type: string;
  projectKey?: string;
}

export interface ProjectInfo {
  id: string;
  key: string;
  name: string;
  type?: string;
  /** "classic" (company-managed) or "next-gen" (team-managed). */
  style?: string;
  lead?: string;
}

export interface VersionInfo {
  id: string;
  name: string;
  projectKey: string;
  released: boolean;
  archived: boolean;
  startDate?: string;
  releaseDate?: string;
}

export interface UserInfo {
  accountId: string;
  displayName: string;
  active: boolean;
  isBot: boolean;
  email?: string;
}

export interface SavedFilter {
  id: string;
  name: string;
  jql: string;
  owner?: string;
}

export interface BoardConfig {
  id: number;
  name: string;
  type: string;
  filterId: string;
  columns: BoardColumn[];
  /** Kanban sub-filter (for example "fixVersion in unreleasedVersions() OR fixVersion is EMPTY"). */
  subQuery?: string;
  projectKey?: string;
}

export interface Myself {
  accountId: string;
  displayName: string;
  timeZone: string;
}

const sleepReal = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Jira dates look like 2026-11-26T15:25:39.123+0000; JS wants +00:00. */
export function parseJiraDate(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return Number.NaN;
  return Date.parse(v.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
}

export function toAuthor(raw: any): Author {
  return {
    accountId: raw?.accountId,
    displayName: raw?.displayName ?? raw?.name ?? "Unknown",
    isBot: raw?.accountType === "app",
  };
}

function toCategory(key: unknown): StatusCategory {
  return key === "new" || key === "indeterminate" || key === "done" ? key : "unknown";
}

export function toStatus(raw: any): StatusInfo | null {
  if (!raw) return null;
  return { id: String(raw.id), name: String(raw.name), category: toCategory(raw.statusCategory?.key) };
}

function toItem(raw: any): ChangeItem {
  // Read own keys only: a missing "toString" key must not pick up Object.prototype.toString.
  const s = (key: string): string | null => {
    if (!Object.hasOwn(raw, key)) return null;
    const v = raw[key];
    return v === undefined || v === null ? null : String(v);
  };
  return {
    field: s("field") ?? "",
    fieldId: s("fieldId") ?? undefined,
    fieldType: s("fieldtype") ?? undefined,
    from: s("from"),
    fromText: s("fromString"),
    to: s("to"),
    toText: s("toString"),
  };
}

export function toHistory(raw: any): ChangeHistory {
  return {
    id: String(raw.id),
    at: parseJiraDate(raw.created),
    author: toAuthor(raw.author),
    items: (raw.items ?? []).map(toItem),
  };
}

export function toComment(raw: any): IssueComment {
  return {
    id: String(raw.id),
    author: toAuthor(raw.author),
    created: parseJiraDate(raw.created),
    updated: parseJiraDate(raw.updated ?? raw.created),
    body: adfToText(raw.body),
  };
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

export class JiraClient {
  readonly baseUrl: string;
  private readonly auth: string;
  private readonly fetchFn: FetchLike;
  private readonly log: (line: string) => void;
  private readonly maxRetries: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private bulkChangelogUnsupported = false;
  /** Requests sent so far, retries included: to tell what a read cost. */
  requests = 0;

  constructor(creds: JiraCredentials, opts: ClientOptions = {}) {
    this.baseUrl = creds.baseUrl.replace(/\/+$/, "");
    this.auth = `Basic ${btoa(`${creds.email}:${creds.token}`)}`;
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.log = opts.log ?? (() => {});
    this.maxRetries = opts.maxRetries ?? 5;
    this.sleep = opts.sleep ?? sleepReal;
  }

  issueUrl(key: string): string {
    return `${this.baseUrl}/browse/${key}`;
  }

  async request<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    for (let attempt = 0; ; attempt++) {
      this.log(`${method} ${path.split("?")[0]}${attempt ? ` (retry ${attempt})` : ""}`);
      this.requests++;
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method,
          headers: {
            Authorization: this.auth,
            Accept: "application/json",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (err) {
        if (err instanceof RequestRefused) throw err;
        if (attempt >= this.maxRetries) throw new JiraError(`Cannot reach Jira at ${this.baseUrl}: ${String(err)}`, 0);
        await this.sleep(1000 * 2 ** attempt);
        continue;
      }
      if (res.ok) return (await res.json()) as T;
      const retryable = res.status === 429 || (res.status >= 500 && res.status !== 501);
      if (retryable && attempt < this.maxRetries) {
        const after = Number(res.headers.get("retry-after"));
        await this.sleep(Number.isFinite(after) && after > 0 ? after * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      throw await this.toError(res, method, path);
    }
  }

  private async toError(res: Response, method: string, path: string): Promise<JiraError> {
    let detail = "";
    try {
      const j: any = await res.json();
      const msgs = [...(j?.errorMessages ?? []), ...Object.values(j?.errors ?? {})].map(String);
      // One line: the detail reaches stderr and MCP error texts.
      detail = sanitize(msgs.join("; "), true);
    } catch {
      // The body was not JSON.
    }
    const where = `${method} ${path.split("?")[0]}`;
    if (res.status === 401) {
      return new JiraError(
        `Jira rejected the credentials (401). Check ATLASSIAN_API_USERNAME and ATLASSIAN_API_TOKEN for ${this.baseUrl}.`,
        401,
      );
    }
    if (res.status === 403) return new JiraError(`No permission for ${where} (403). ${detail}`.trim(), 403);
    if (res.status === 404) return new JiraError(`Not found: ${where} (404). ${detail}`.trim(), 404);
    return new JiraError(`Jira returned ${res.status} for ${where}. ${detail}`.trim(), res.status);
  }

  myself(): Promise<Myself> {
    return this.request<Myself>("GET", "/rest/api/3/myself");
  }

  async fields(): Promise<FieldMeta[]> {
    const raw = await this.request<any[]>("GET", "/rest/api/3/field");
    return raw.map((f) => ({
      id: String(f.id),
      name: String(f.name),
      custom: Boolean(f.custom),
      schemaType: f.schema?.type,
      schemaCustom: f.schema?.custom,
      itemsType: f.schema?.items,
    }));
  }

  async statuses(): Promise<StatusInfo[]> {
    const raw = await this.request<any[]>("GET", "/rest/api/3/status");
    return raw.map((s) => toStatus(s)!).filter(Boolean);
  }

  /** Priorities in Jira's order, highest first. */
  async priorities(): Promise<Array<{ id: string; name: string }>> {
    const raw = await this.request<any[]>("GET", "/rest/api/3/priority");
    return raw.map((p) => ({ id: String(p.id), name: String(p.name) }));
  }

  async project(key: string): Promise<{ key: string; name: string }> {
    const p = await this.request<any>("GET", `/rest/api/3/project/${encodeURIComponent(key)}`);
    return { key: String(p.key), name: String(p.name) };
  }

  async findBoards(name?: string, project?: string): Promise<Board[]> {
    const out: Board[] = [];
    for (let startAt = 0; ; ) {
      const q = new URLSearchParams({ startAt: String(startAt), maxResults: "50" });
      if (name) q.set("name", name);
      if (project) q.set("projectKeyOrId", project);
      const page = await this.request<any>("GET", `/rest/agile/1.0/board?${q}`);
      for (const b of page.values ?? []) {
        out.push({ id: b.id, name: b.name, type: b.type, projectKey: b.location?.projectKey });
      }
      startAt += (page.values ?? []).length;
      if (page.isLast !== false || !(page.values ?? []).length) break;
    }
    return out;
  }

  async boardConfig(id: number): Promise<BoardConfig> {
    const c = await this.request<any>("GET", `/rest/agile/1.0/board/${id}/configuration`);
    return {
      id: c.id,
      name: c.name,
      type: c.type,
      filterId: String(c.filter?.id),
      projectKey: c.location?.key ?? c.location?.projectKey,
      columns: (c.columnConfig?.columns ?? []).map((col: any) => ({
        name: String(col.name),
        statusIds: (col.statuses ?? []).map((s: any) => String(s.id)),
      })),
      subQuery: c.subQuery?.query ? String(c.subQuery.query) : undefined,
    };
  }

  /** Number of issues that match the JQL (Jira's approximate count, exact for small numbers). */
  async approximateCount(jql: string): Promise<number> {
    const r = await this.request<any>("POST", "/rest/api/3/search/approximate-count", { jql });
    return Number(r.count ?? 0);
  }

  async boardProjects(id: number): Promise<string[]> {
    try {
      const r = await this.request<any>("GET", `/rest/agile/1.0/board/${id}/project?maxResults=50`);
      return (r.values ?? []).map((p: any) => String(p.key));
    } catch {
      return [];
    }
  }

  async filterJql(id: string): Promise<{ name: string; jql: string }> {
    const f = await this.request<any>("GET", `/rest/api/3/filter/${encodeURIComponent(id)}`);
    return { name: String(f.name ?? ""), jql: String(f.jql ?? "") };
  }

  /** Projects the API user can see, optionally matching a name or key. */
  async findProjects(query?: string): Promise<ProjectInfo[]> {
    const out: ProjectInfo[] = [];
    for (let startAt = 0; ; ) {
      const q = new URLSearchParams({ startAt: String(startAt), maxResults: "100", expand: "lead" });
      if (query) q.set("query", query);
      const page = await this.request<any>("GET", `/rest/api/3/project/search?${q}`);
      const values = page.values ?? [];
      for (const p of values) {
        out.push({
          id: String(p.id),
          key: String(p.key),
          name: String(p.name),
          type: p.projectTypeKey,
          style: p.style,
          lead: p.lead?.displayName,
        });
      }
      startAt += values.length;
      if (page.isLast !== false || !values.length) break;
    }
    return out;
  }

  async versions(projectKey: string): Promise<VersionInfo[]> {
    const raw = await this.request<any[]>("GET", `/rest/api/3/project/${encodeURIComponent(projectKey)}/versions`);
    return raw.map((v) => ({
      id: String(v.id),
      name: String(v.name),
      projectKey,
      released: Boolean(v.released),
      archived: Boolean(v.archived),
      startDate: v.startDate ?? undefined,
      releaseDate: v.releaseDate ?? undefined,
    }));
  }

  /** Statuses used by a project's workflows, with the issue types that use each. */
  async projectStatuses(projectKey: string): Promise<Array<StatusInfo & { issueTypes: string[] }>> {
    const raw = await this.request<any[]>("GET", `/rest/api/3/project/${encodeURIComponent(projectKey)}/statuses`);
    const byId = new Map<string, StatusInfo & { issueTypes: string[] }>();
    for (const type of raw) {
      for (const st of type.statuses ?? []) {
        const s = byId.get(String(st.id)) ?? { ...toStatus(st)!, issueTypes: [] };
        s.issueTypes.push(String(type.name));
        byId.set(s.id, s);
      }
    }
    return [...byId.values()];
  }

  async findUsers(query: string): Promise<UserInfo[]> {
    const q = new URLSearchParams({ query, maxResults: "50" });
    const raw = await this.request<any[]>("GET", `/rest/api/3/user/search?${q}`);
    return raw.map((u) => ({
      accountId: String(u.accountId),
      displayName: String(u.displayName ?? ""),
      active: u.active !== false,
      isBot: u.accountType === "app",
      email: u.emailAddress || undefined,
    }));
  }

  /** Saved filters the API user can see, optionally by (partial) name. */
  async findFilters(name?: string, max = 500): Promise<SavedFilter[]> {
    const out: SavedFilter[] = [];
    for (let startAt = 0; out.length < max; ) {
      const q = new URLSearchParams({ startAt: String(startAt), maxResults: "100", expand: "jql,owner" });
      if (name) q.set("filterName", name);
      const page = await this.request<any>("GET", `/rest/api/3/filter/search?${q}`);
      const values = page.values ?? [];
      for (const f of values)
        out.push({ id: String(f.id), name: String(f.name), jql: String(f.jql ?? ""), owner: f.owner?.displayName });
      startAt += values.length;
      if (page.isLast !== false || !values.length) break;
    }
    return out;
  }

  /** All issues matching the JQL, following nextPageToken. Stops at `max` issues. */
  async search(jql: string, fields: string[], max: number): Promise<{ issues: RawIssue[]; truncated: boolean }> {
    const issues: RawIssue[] = [];
    let nextPageToken: string | undefined;
    do {
      const page = await this.request<any>("POST", "/rest/api/3/search/jql", {
        jql,
        fields,
        maxResults: 100,
        ...(nextPageToken ? { nextPageToken } : {}),
      });
      for (const i of page.issues ?? []) issues.push({ id: String(i.id), key: String(i.key), fields: i.fields ?? {} });
      nextPageToken = page.isLast === false || page.nextPageToken ? page.nextPageToken : undefined;
      if (issues.length >= max)
        return { issues: issues.slice(0, max), truncated: Boolean(nextPageToken) || issues.length > max };
    } while (nextPageToken);
    return { issues, truncated: false };
  }

  /** True once the bulk changelog endpoint was refused: changelogs then cost one request (or more) per issue. */
  get changelogFallback(): boolean {
    return this.bulkChangelogUnsupported;
  }

  /**
   * Issues by key or id (POST /rest/api/3/issue/bulkfetch, 100 per request), with the given
   * fields. Keys Jira does not return (no such issue, or not visible to the API user) are left out.
   */
  async bulkIssues(keys: string[], fields: string[]): Promise<RawIssue[]> {
    const out: RawIssue[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      const page = await this.request<any>("POST", "/rest/api/3/issue/bulkfetch", {
        issueIdsOrKeys: keys.slice(i, i + 100),
        fields,
      });
      for (const r of page.issues ?? []) out.push({ id: String(r.id), key: String(r.key), fields: r.fields ?? {} });
    }
    return out;
  }

  /** Full changelog per issue id. Uses the bulk endpoint, and falls back to one request per issue. */
  async changelogs(issueIds: string[]): Promise<Map<string, ChangeHistory[]>> {
    const out = new Map<string, ChangeHistory[]>();
    for (const id of issueIds) out.set(id, []);
    if (!this.bulkChangelogUnsupported) {
      try {
        for (let i = 0; i < issueIds.length; i += 1000) {
          await this.bulkChangelogChunk(issueIds.slice(i, i + 1000), out);
        }
        return out;
      } catch (err) {
        if (!(err instanceof JiraError) || ![403, 404, 405].includes(err.status)) throw err;
        this.bulkChangelogUnsupported = true;
        for (const id of issueIds) out.set(id, []);
      }
    }
    await mapLimit(issueIds, 8, async (id) => out.set(id, await this.issueChangelog(id)));
    return out;
  }

  private async bulkChangelogChunk(ids: string[], out: Map<string, ChangeHistory[]>): Promise<void> {
    let nextPageToken: string | undefined;
    do {
      const page = await this.request<any>("POST", "/rest/api/3/changelog/bulkfetch", {
        issueIdsOrKeys: ids,
        maxResults: 10000,
        ...(nextPageToken ? { nextPageToken } : {}),
      });
      for (const log of page.issueChangeLogs ?? []) {
        const list = out.get(String(log.issueId)) ?? [];
        for (const h of log.changeHistories ?? []) list.push(toHistory(h));
        out.set(String(log.issueId), list);
      }
      nextPageToken = page.nextPageToken;
    } while (nextPageToken);
  }

  async issueChangelog(idOrKey: string): Promise<ChangeHistory[]> {
    const out: ChangeHistory[] = [];
    for (let startAt = 0; ; ) {
      const page = await this.request<any>(
        "GET",
        `/rest/api/3/issue/${encodeURIComponent(idOrKey)}/changelog?startAt=${startAt}&maxResults=100`,
      );
      const values = page.values ?? [];
      for (const h of values) out.push(toHistory(h));
      startAt += values.length;
      if (page.isLast !== false || !values.length) break;
    }
    return out;
  }

  /** The newest comments of an issue (up to `limit`), oldest first. */
  async latestComments(idOrKey: string, total: number, limit = 200): Promise<IssueComment[]> {
    const out: IssueComment[] = [];
    for (let startAt = Math.max(0, total - limit); startAt < total; ) {
      const page = await this.request<any>(
        "GET",
        `/rest/api/3/issue/${encodeURIComponent(idOrKey)}/comment?startAt=${startAt}&maxResults=100`,
      );
      const comments = page.comments ?? [];
      for (const c of comments) out.push(toComment(c));
      if (!comments.length) break;
      startAt += comments.length;
    }
    return out;
  }
}
