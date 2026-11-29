// jiradiff doctor: test the assumptions jiradiff makes about Jira Cloud against the user's own
// site, read-only, and say per check what passed, what failed, and what that means.
//
// Every check goes through the real client, scope resolution and JQL builders, so it tests the
// code paths a diff uses. Only GET requests and the read-only POST queries the tool already sends
// (JQL search, approximate count, bulk changelog) are allowed; anything else is refused before it
// is sent. The output names issue keys, status, field and link type names, never credentials,
// summaries, comments or other issue contents, so it can be pasted into a bug report.

import {
  DEFAULT_HISTORY_MAX,
  DEFAULT_HISTORY_MS,
  HISTORY_FIELDS,
  SEARCH_FIELDS,
  boardJql,
  historyJql,
  leftScopeJql,
  stalledJql,
  updatedSinceJql,
} from "./collect.ts";
import type { FileConfig } from "./config.ts";
import { credentialsFromEnv } from "./config.ts";
import { UsageError } from "./errors.ts";
import { DEFAULT_EXCLUDE, norm } from "./fields.ts";
import {
  JiraClient,
  JiraError,
  parseJiraDate,
  toStatus,
  RequestRefused,
  type FetchLike,
  type JiraCredentials,
  type Myself,
  type RawIssue,
} from "./jira.ts";
import { evaluate, stateFromFields, tryParseJql } from "./jql.ts";
import { detectDepth, Painter, sanitize, type ColorMode } from "./render/ansi.ts";
import { andJql, quoteJql, resolveScopes, stripOrderBy, type ScopeRequest } from "./scope.ts";
import { settingsFrom, type DiffArgs } from "./service.ts";
import { assertTimeZone, formatJqlDate } from "./time.ts";
import { statusSteps } from "./timeinstatus.ts";
import type { ChangeHistory, ChangeItem, FieldMeta, Scope, StatusInfo } from "./types.ts";
import { VERSION } from "./version.ts";

export type CheckStatus = "PASS" | "WARN" | "FAIL" | "SKIP";

/** One check's result. The field names are stable: agents read them from `--format json`. */
export interface CheckResult {
  id: string;
  title: string;
  status: CheckStatus;
  /** One line of evidence. */
  detail: string;
  /** What depends on this assumption. */
  feature: string;
  /** What to do, on WARN and FAIL; null otherwise. */
  hint: string | null;
  /** Jira requests the check sent, retries included. */
  requests: number;
  ms: number;
}

export interface DoctorReport {
  version: string;
  /** "atlassian.net" for an Atlassian Cloud site, "other" otherwise; the name is never shown. Null without credentials. */
  site: "atlassian.net" | "other" | null;
  /** --raw-errors was on: details may hold names from Jira. */
  rawErrors: boolean;
  /** No check failed. */
  ok: boolean;
  checks: CheckResult[];
  summary: { pass: number; warn: number; fail: number; skip: number };
  /** All Jira requests of the run, retries included, by kind. */
  requests: number;
  gets: number;
  searches: number;
  /** Answers 429 (rate limited) and 5xx that the client retried. */
  rateLimited: number;
  ms: number;
}

export interface DoctorOptions {
  scopeArgs: ScopeRequest;
  now?: number;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  /** Progress notes for people, on stderr (not part of the report). */
  stderr?: (line: string) => void;
  /** Show Jira's error texts in full (--raw-errors): for reading locally, not for sharing. */
  rawErrors?: boolean;
}

/** The POST requests jiradiff sends; all of them only read. */
const READ_POSTS = new Set([
  "/rest/api/3/search/jql",
  "/rest/api/3/search/approximate-count",
  "/rest/api/3/changelog/bulkfetch",
]);
const DAY = 86_400_000;
/** Issues whose changelogs the doctor reads: enough to see the formats, one bulk request. */
const SAMPLE = 20;
const SAMPLE_DAYS = 14;
const STALLED_DAYS = 5;
const ISSUE_KEY = /\b[A-Z][A-Z0-9_]*-\d+\b/g;

interface Sent {
  method: string;
  path: string;
  status: number;
  retryAfter: string | null;
  /** Items on the page: issues of a search, changelog entries of a changelog read. */
  page?: { count: number; next: boolean };
  /** Jira's error messages on a failed answer (shown only redacted). */
  errors?: string[];
}

/**
 * The fetch the doctor's client uses. It refuses, before anything is sent, every request that is
 * not a read: another method, a POST to a path other than the read-only queries, another origin,
 * or a path with dot segments or encoded slashes or dots. Redirects are not followed: a 3xx is
 * refused too, so no request goes anywhere the guard did not check. It notes what came back.
 */
export function readOnlyFetch(
  fetchFn: FetchLike,
  sent: Sent[],
  baseUrl: string,
  /** Told once when the site does not answer and the client backs off (stderr). */
  onUnreachable: () => void = () => {},
): FetchLike {
  const origin = new URL(baseUrl).origin;
  let told = false;
  return async (url, init) => {
    const method = String(init.method ?? "GET").toUpperCase();
    const u = new URL(url);
    const path = u.pathname;
    const raw = url.split(/[?#]/)[0]!;
    if (
      u.origin !== origin ||
      /\/\.\.?(\/|$)|%2e|%2f|%5c|\\/i.test(raw) ||
      !(method === "GET" || (method === "POST" && READ_POSTS.has(path)))
    )
      throw new RequestRefused(`${method} ${path} refused by the read-only guard`);
    const entry: Sent = { method, path, status: 0, retryAfter: null };
    sent.push(entry);
    let res: Response;
    try {
      res = await fetchFn(url, { ...init, redirect: "manual" });
    } catch (err) {
      if (!told) {
        told = true;
        onUnreachable();
      }
      throw err;
    }
    entry.status = res.status;
    entry.retryAfter = res.headers.get("retry-after");
    if ((res.status >= 300 && res.status < 400) || res.type === "opaqueredirect")
      throw new RequestRefused(`Jira answered ${res.status} (a redirect) for ${method} ${path}; not followed`);
    if (!res.ok) {
      try {
        const j: any = await res.clone().json();
        entry.errors = [
          ...(j?.errorMessages ?? []).map(String),
          ...Object.entries(j?.errors ?? {}).map(([k, v]) => `${k}: ${String(v)}`),
        ];
      } catch {
        // Not JSON.
      }
    } else if (path === "/rest/api/3/search/jql" || path.includes("/changelog")) {
      try {
        const j: any = await res.clone().json();
        if (path === "/rest/api/3/search/jql")
          entry.page = { count: (j.issues ?? []).length, next: Boolean(j.nextPageToken) && j.isLast !== true };
        else if (path.endsWith("/bulkfetch"))
          entry.page = {
            count: (j.issueChangeLogs ?? []).reduce((n: number, l: any) => n + (l.changeHistories ?? []).length, 0),
            next: Boolean(j.nextPageToken),
          };
        else entry.page = { count: (j.values ?? []).length, next: j.isLast === false };
      } catch {
        // Not JSON: the client reports it.
      }
    }
    return res;
  };
}

/**
 * The words the doctor may repeat from Jira's error messages: what it writes into its own
 * requests (field names, category names and keys, JQL keywords and functions). Nothing else from
 * a message is shown: any other text may be a value from the user's data.
 */
const OWN_WORDS = [
  ...new Set([
    ...SEARCH_FIELDS,
    ...HISTORY_FIELDS,
    "statusCategory",
    "key",
    "In Progress",
    "Done",
    "indeterminate",
    "issueLinkType",
    "Flagged",
    "CHANGED",
    "AFTER",
    "ORDER BY",
    "openSprints",
    "sprint",
    "jql",
  ]),
];

/** The doctor's own words that occur in Jira's messages, in the doctor's spelling. */
export function ownWords(messages: string[]): string[] {
  const text = messages.join("\n");
  return OWN_WORDS.filter((w) =>
    new RegExp(`(^|[^\\p{L}\\p{N}_])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\p{L}\\p{N}_])`, "iu").test(text),
  );
}

/**
 * The line shown for an error: what kind of failure it was, never names from the user's site.
 * With `raw` (--raw-errors), Jira's full messages are added, for the owner to read locally.
 */
function safeError(err: unknown, sent: Sent[], raw: boolean): string {
  if (err instanceof RequestRefused) return oneLine(err.message);
  if (err instanceof CheckFailure) return oneLine(err.message);
  if (err instanceof JiraError) {
    if (err.status === 0) return raw ? oneLine(err.message) : "Cannot reach the Jira site (no answer)";
    if (err.status === 401) return "Jira rejected the credentials (401)";
    const last = [...sent].reverse().find((r) => r.status === err.status);
    // A project looked up by a name-like token: the name stays out, unless Jira said it does not exist.
    const path =
      last && err.status !== 404 ? last.path.replace(/^(\/rest\/api\/3\/project\/)[^/]+$/, "$1<project>") : last?.path;
    const where = last ? ` for ${last.method} ${raw ? last.path : path}` : "";
    const msgs = last?.errors ?? [];
    if (raw) return oneLine(`Jira answered ${err.status}${where}${msgs.length ? `: ${msgs.join("; ")}` : ""}`, 600);
    const own = ownWords(msgs);
    return oneLine(`Jira answered ${err.status}${where}${own.length ? `; Jira names: ${own.join(", ")}` : ""}`);
  }
  if (err instanceof UsageError) {
    if (raw) return oneLine(err.message, 600);
    const m = err.message;
    const kind = m.match(/^(?:No|More than one) (board|saved filter|project) matches/)?.[1];
    if (m.startsWith("More than one") && kind) {
      const listed = (m.match(/\n {2}\S/g) ?? []).length;
      const more = Number(m.match(/\.\.\. and (\d+) more/)?.[1] ?? 0);
      return `The ${kind} name is ambiguous: ${listed + more} matches (names not shown); use the id`;
    }
    if (kind)
      return `No ${kind} matches the given name (names not shown); run jiradiff ${kind === "saved filter" ? "filters" : `${kind}s`} to list them`;
    return "The scope options were refused (details not shown); run the same scope as a diff to see the message";
  }
  const e = err instanceof Error ? err : new Error(String(err));
  return raw ? oneLine(`${e.name}: ${e.message}`, 600) : `${e.name} (details not shown; --raw-errors shows them)`;
}

/** Inner try/catch blocks tolerate Jira's refusals, never the read-only guard's. */
function guardThrough(err: unknown): void {
  if (err instanceof RequestRefused) throw err;
}

interface Outcome {
  status: CheckStatus;
  detail: string;
  hint?: string;
}

const pass = (detail: string): Outcome => ({ status: "PASS", detail });
const warn = (detail: string, hint: string): Outcome => ({ status: "WARN", detail, hint });
const fail = (detail: string, hint: string): Outcome => ({ status: "FAIL", detail, hint });
const skip = (detail: string): Outcome => ({ status: "SKIP", detail });

/** A failure with its own hint, thrown from inside a check. */
class CheckFailure extends Error {
  readonly hint: string;
  constructor(detail: string, hint: string) {
    super(detail);
    this.hint = hint;
  }
}

interface State {
  client: JiraClient;
  now: number;
  scopeArgs: ScopeRequest;
  sent: Sent[];
  /** --raw-errors: Jira's error texts in full. */
  raw: boolean;
  me?: Myself;
  /** The profile time zone, as the diff uses it for JQL dates. */
  tz: string;
  fields?: FieldMeta[];
  statuses?: Map<string, StatusInfo>;
  scopes?: Scope[];
  /** The first scope: the sampled checks use it. */
  scope?: Scope;
  sample: RawIssue[];
  logs: Map<string, ChangeHistory[]>;
}

interface Check {
  id: string;
  title: string;
  feature: string;
  /** The hint when the check throws. */
  failHint: string;
  /** Checks that must pass (or warn) first. */
  needs?: string[];
  run(s: State): Promise<Outcome>;
}

function oneLine(s: string, max = 220): string {
  const t = sanitize(s, true).trim();
  // A cut never splits a character in two (a lone surrogate).
  return t.length > max ? `${t.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…` : t;
}

const errText = (err: unknown): string => oneLine(err instanceof Error ? err.message : String(err));
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const keyOnly = (s: string): string => s.replace(ISSUE_KEY, "<key>");
const categoryKey = (raw: RawIssue): string | undefined => raw.fields.status?.statusCategory?.key;
const allItems = (logs: Map<string, ChangeHistory[]>): Array<ChangeItem & { at: number; issueId: string }> =>
  [...logs].flatMap(([issueId, hs]) => hs.flatMap((h) => h.items.map((i) => ({ ...i, at: h.at, issueId }))));

/** Changelogs for a few more issues, found by a search; the doctor's sample did not have the item it looks for. */
async function moreLogs(s: State, jql: string): Promise<Map<string, ChangeHistory[]>> {
  const res = await s.client.search(jql, ["status"], 5);
  const ids = res.issues.map((i) => i.id).filter((id) => !s.logs.has(id));
  if (!ids.length) return new Map();
  const logs = await s.client.changelogs(ids);
  for (const [id, h] of logs) s.logs.set(id, h);
  return logs;
}

const CHECKS: Check[] = [
  {
    id: "site",
    title: "Credentials and site",
    feature: "Everything: every command starts by asking Jira who the API user is",
    failHint:
      "Check ATLASSIAN_BASE_URL (https://<site>.atlassian.net), ATLASSIAN_API_USERNAME (the account's email) and ATLASSIAN_API_TOKEN (an API token from id.atlassian.com).",
    async run(s) {
      s.me = await s.client.myself();
      if (!s.me?.accountId)
        return warn(
          "Signed in, but Jira returned no account id",
          "currentUser() in a scope's JQL cannot be evaluated locally; report this.",
        );
      const cloud = /(^|\.)atlassian\.net$/i.test(new URL(s.client.baseUrl).hostname);
      return pass(
        `Signed in to ${cloud ? "an atlassian.net site" : "a site outside atlassian.net"}; Jira returned the API user's account`,
      );
    },
  },
  {
    id: "timezone",
    title: "Profile time zone",
    feature: "JQL dates: the window search, the stalled search and the history search",
    failHint: "Set a time zone in the API user's Jira profile (Profile > Account settings).",
    needs: ["site"],
    async run(s) {
      const tz = s.me?.timeZone;
      if (!tz)
        return warn(
          "The profile returned no time zone; jiradiff writes JQL dates in UTC",
          "If Jira reads JQL dates in another zone, issues at the window's edges are missed or doubled. Set a time zone in the API user's profile.",
        );
      try {
        assertTimeZone(tz);
      } catch {
        return fail(
          `The profile time zone "${oneLine(tz, 60)}" is not a known IANA zone`,
          "jiradiff cannot write JQL dates in it. Set a standard time zone in the API user's Jira profile.",
        );
      }
      s.tz = tz;
      return pass(`Profile time zone ${tz}; JQL dates are written in it`);
    },
  },
  {
    id: "metadata",
    title: "Fields and priorities",
    feature: "Every diff: field names and groups, the priority order (priority raised, new high priority)",
    failHint: "The API user needs the Browse projects permission; run with -v to see the request that failed.",
    needs: ["site"],
    async run(s) {
      const [fields, priorities] = await Promise.all([s.client.fields(), s.client.priorities()]);
      s.fields = fields;
      const order = priorities.map((p) => oneLine(p.name, 30)).join(" > ");
      if (priorities.length < 3)
        return warn(
          `${plural(fields.length, "field")}; only ${plural(priorities.length, "priority", "priorities")} (${order})`,
          'The "new high priority" rule needs at least three priorities and stays off.',
        );
      return pass(
        `${plural(fields.length, "field")}; ${plural(priorities.length, "priority", "priorities")}, highest first: ${order}`,
      );
    },
  },
  {
    id: "status-categories",
    title: "Status categories",
    feature:
      "Reopened, moved back, stalled, time in status: they read each status's category (new, indeterminate, done)",
    failHint: "The API user needs to read statuses (GET /rest/api/3/status); run with -v to see the error.",
    needs: ["site"],
    async run(s) {
      const raw = await s.client.request<any[]>("GET", "/rest/api/3/status");
      const statuses = raw.map((r) => toStatus(r)!).filter(Boolean);
      s.statuses = new Map(statuses.map((st) => [st.id, st]));
      if (!statuses.length)
        return warn(
          "Jira returned no statuses",
          "Every status then counts as category unknown: the reopened, moved back and stalled rules stay quiet. Check the API user's permissions.",
        );
      const count = (k: string): number => statuses.filter((st) => st.category === k).length;
      const odd = raw.filter((r) => toStatus(r)?.category === "unknown");
      const names = new Map<string, Set<string>>();
      for (const r of raw) {
        const key = String(r.statusCategory?.key ?? "");
        if (!names.has(key)) names.set(key, new Set());
        names.get(key)!.add(String(r.statusCategory?.name ?? ""));
      }
      const detail = `${plural(statuses.length, "status", "statuses")}: ${count("new")} new, ${count("indeterminate")} indeterminate, ${count("done")} done`;
      if (odd.length)
        return warn(
          `${detail}; ${odd.length} with another category key: ${odd
            .slice(0, 5)
            .map((r) => `${oneLine(String(r.name), 30)} (${oneLine(String(r.statusCategory?.key ?? "none"), 20)})`)
            .join(", ")}`,
          "Those statuses count as category unknown: the reopened, moved back and stalled rules ignore them. Report the keys.",
        );
      const ip = [...(names.get("indeterminate") ?? [])];
      const done = [...(names.get("done") ?? [])];
      if ((ip.length && !ip.includes("In Progress")) || (done.length && !done.includes("Done")))
        return warn(
          `${detail}; category names: indeterminate "${ip.join('", "')}", done "${done.join('", "')}"`,
          'The stalled and history searches write statusCategory = "In Progress" and != "Done"; see jql-stalled and jql-history for whether Jira accepts those names here.',
        );
      return pass(`${detail}; category names "In Progress" and "Done" as the JQL uses them`);
    },
  },
  {
    id: "scope",
    title: "Scope",
    feature: "Every diff: the board's filter JQL, columns and statuses (or the filter, project, JQL)",
    failHint:
      "Find the right name or id with jiradiff boards / filters / projects; the API user must see the board and its filter.",
    needs: ["site"],
    async run(s) {
      const a = s.scopeArgs;
      if (!a.boards.length && !(a.filters ?? []).length && !a.projects.length && !a.jqls.length)
        return skip("No scope given; add -b <board> (or -F, -p, -q) to check the scope and the searches");
      s.scopes = await resolveScopes(s.client, a);
      s.scope = s.scopes[0];
      const notes: string[] = [];
      const parts = s.scopes.map((sc) => {
        if (sc.kind !== "board") return `${sc.kind} ${sc.id.split(":").slice(1).join(":")}: JQL ready`;
        const cols = sc.columns ?? [];
        const ids = cols.flatMap((c) => c.statusIds);
        const unknown = s.statuses ? ids.filter((id) => !s.statuses!.has(id)) : [];
        if (sc.boardType !== "kanban" && sc.boardType !== "scrum")
          notes.push(`board ${sc.boardId} has type "${oneLine(String(sc.boardType), 20)}", neither kanban nor scrum`);
        if (!sc.baseJql) notes.push(`board ${sc.boardId}'s filter JQL is empty`);
        if (!cols.length) notes.push(`board ${sc.boardId} returned no columns`);
        if (unknown.length)
          notes.push(`board ${sc.boardId}'s columns name unknown status ids ${unknown.slice(0, 5).join(", ")}`);
        return `board ${sc.boardId}: ${sc.boardType}, filter JQL read, ${plural(cols.length, "column")} with ${plural(ids.length, "status", "statuses")}${sc.subQuery ? ", sub-filter" : ""}`;
      });
      const more = s.scopes.length > 1 ? "; the checks below use the first scope" : "";
      const detail = `${parts.join("; ")}${more}`;
      if (notes.length)
        return warn(
          `${detail}. ${notes.join("; ")}`,
          "A board of another type is read like a kanban board without sub-filter; columns or statuses jiradiff cannot read leave cards off the board view and its column moves. Check the board's configuration.",
        );
      return pass(detail);
    },
  },
  {
    id: "board-jql",
    title: "Board JQL (sub-filter, open sprints)",
    feature: "Board view: cards per column and unchanged cards; the stalled search",
    failHint:
      "The board's kanban sub-filter (or sprint in openSprints()) is not accepted with its filter; check the board settings.",
    needs: ["scope"],
    async run(s) {
      const sc = s.scope!;
      if (sc.kind !== "board") return skip("The first scope is not a board");
      const n = await s.client.approximateCount(boardJql(sc));
      const what = sc.subQuery
        ? "filter + kanban sub-filter"
        : sc.boardType === "scrum"
          ? "filter + open sprints"
          : "filter";
      return pass(`Accepted (${what}): ${plural(n, "card")} on the board now`);
    },
  },
  {
    id: "jql-window",
    title: "Window search and fields",
    feature: "Every diff: the search for issues updated in the window, and for issues that left the scope",
    failHint:
      "Jira rejected the scope JQL with an `updated >= \"yyyy/MM/dd HH:mm\"` clause. Try the scope's JQL in Jira's issue search, and run jiradiff with -v.",
    needs: ["scope", "timezone"],
    async run(s) {
      const sc = s.scope!;
      const clause = updatedSinceJql(s.now - SAMPLE_DAYS * DAY, s.tz);
      const fields = [...new Set([...SEARCH_FIELDS, ...HISTORY_FIELDS])];
      const first = s.sent.length;
      let res = await s.client.search(`${andJql(sc.jql, clause)} ORDER BY updated DESC`, fields, 100);
      const page = s.sent.slice(first).find((r) => r.page)?.page;
      let detail = `${plural(res.issues.length, "issue")}${res.truncated ? "+" : ""} updated in ${SAMPLE_DAYS} days`;
      if (!res.issues.length) {
        res = await s.client.search(`${sc.jql} ORDER BY updated DESC`, fields, 100);
        detail += `; ${plural(res.issues.length, "issue")}${res.truncated ? "+" : ""} in the scope at all`;
      }
      s.sample = res.issues.slice(0, SAMPLE);
      const left = leftScopeJql(sc, clause);
      if (left) {
        await s.client.search(left, SEARCH_FIELDS, 1);
        detail += "; left-scope search accepted";
      }
      if (page?.next) detail += `; Jira pages ${page.count} of the 100 asked`;
      const core = ["status", "created", "updated", "project"];
      const missing = core.filter((f) => s.sample.length && s.sample.every((i) => i.fields[f] === undefined));
      if (missing.length)
        return warn(
          `${detail}; Jira returned no ${missing.join(", ")} on any issue`,
          "jiradiff needs these fields for the status, the window and the scope; report this with the output.",
        );
      if (page?.next && page.count < 50)
        return warn(
          detail,
          `Jira pages ${page.count} issues at a time: a read of 2000 issues costs ${Math.ceil(2000 / Math.max(1, page.count))} requests. It works, only slower.`,
        );
      return pass(detail);
    },
  },
  {
    id: "jql-date-zone",
    title: "JQL dates in the profile time zone",
    feature: "The window's edges: issues updated near --since are missed or counted twice when the zone is wrong",
    failHint: "Report this with the output.",
    needs: ["jql-window"],
    async run(s) {
      // An issue not updated in the last 10 minutes: Jira's search index may lag behind a newer update.
      const dated = s.sample.filter((i) => Number.isFinite(parseJiraDate(i.fields.updated)));
      const raw = dated.find((i) => parseJiraDate(i.fields.updated) < s.now - 10 * 60_000) ?? dated[0];
      if (!raw) return skip("No issue with an updated date in the sample");
      const u = parseJiraDate(raw.fields.updated);
      const probe = async (tz: string): Promise<boolean> => {
        const jql = andJql(
          `key = ${quoteJql(raw.key)}`,
          `updated >= ${quoteJql(formatJqlDate(u - 60_000, tz))}`,
          `updated <= ${quoteJql(formatJqlDate(u + 120_000, tz))}`,
        );
        return (await s.client.search(jql, ["status"], 1)).issues.length > 0;
      };
      if (await probe(s.tz)) return pass(`${raw.key} found by its updated time written in ${s.tz}`);
      if (s.tz !== "UTC" && (await probe("UTC")))
        return fail(
          `${raw.key} is found by its updated time written in UTC, not in the profile zone ${s.tz}`,
          "Jira reads JQL dates in UTC here: issues near the window's start are missed or doubled. Report this.",
        );
      return fail(
        `${raw.key} is not found by its own updated time written in ${s.tz}`,
        "Jira reads JQL dates in another zone or format than jiradiff writes; report this with the output.",
      );
    },
  },
  {
    id: "jql-local",
    title: "Scope JQL read locally",
    feature: "Joined and left the scope: the scope's JQL is evaluated on the values at the window's start",
    failHint: "Report this with the output.",
    needs: ["jql-window"],
    async run(s) {
      const sc = s.scope!;
      const ast = tryParseJql(sc.jql);
      if (!ast)
        return warn(
          "jiradiff's JQL reader does not understand the scope's JQL",
          "Joined and left are then decided by a fallback (a field the JQL names changed). Nothing to do; report the JQL's shape if joined/left look wrong.",
        );
      if (!s.sample.length) return skip("Parsed; no issue in the sample to evaluate it on");
      const ctx = { statuses: s.statuses ?? new Map<string, StatusInfo>(), me: s.me?.accountId };
      let agree = 0;
      let unknown = 0;
      const disagree: string[] = [];
      for (const raw of s.sample) {
        const v = evaluate(ast, stateFromFields(raw.id, raw.key, raw.fields), ctx);
        if (v === true) agree++;
        else if (v === null) unknown++;
        else disagree.push(raw.key);
      }
      const detail = `Parsed; matches ${agree} of ${s.sample.length} sample issues as Jira does${unknown ? `, ${unknown} not decidable locally` : ""}`;
      if (disagree.length)
        return warn(
          `${detail}; disagrees on ${disagree.slice(0, 5).join(", ")}`,
          "For these issues joined and left use a fallback. Report the scope's JQL shape (not its values) if the diff marks joins or leaves wrongly.",
        );
      if (!agree)
        return warn(
          detail,
          "The JQL uses fields or functions the local reader cannot evaluate, so joined and left use a fallback.",
        );
      return pass(detail);
    },
  },
  {
    id: "changelog-bulk",
    title: "Bulk changelog",
    feature: "Every diff and the flow history: the changelogs of all issues read",
    failHint:
      "Neither the bulk nor the per-issue changelog could be read: the API user needs Browse projects on these issues.",
    needs: ["jql-window"],
    async run(s) {
      if (!s.sample.length) return skip("No issue in the scope to read a changelog of");
      const ids = s.sample.map((i) => i.id);
      const first = s.sent.length;
      const r0 = s.client.requests;
      s.logs = await s.client.changelogs(ids);
      const sent = s.sent.slice(first);
      const entries = [...s.logs.values()].reduce((n, h) => n + h.length, 0);
      if (s.client.changelogFallback) {
        const refused = sent.find((r) => r.path.endsWith("/bulkfetch"))?.status ?? 0;
        const cost = s.client.requests - r0;
        return warn(
          `Bulk changelog refused (${refused}); the per-issue read worked: ${plural(cost, "request")} for ${plural(ids.length, "issue")}, ${plural(entries, "entry", "entries")}`,
          "Each issue then costs a request of its own: a diff of 300 issues about 300 requests, a 12-week history several hundred. Ask your Jira admin about POST /rest/api/3/changelog/bulkfetch, or use shorter windows and --history 0.",
        );
      }
      const pages = sent.filter((r) => r.path.endsWith("/bulkfetch") && r.page);
      const largest = Math.max(0, ...pages.map((p) => p.page!.count));
      return pass(
        `${plural(ids.length, "issue")}: ${plural(entries, "entry", "entries")} in ${plural(pages.length, "page")} (largest page ${largest} entries)`,
      );
    },
  },
  {
    id: "changelog-complete",
    title: "Changelog completeness",
    feature: "Time in status, column times, the flow history and the values at the window's start",
    failHint: "The per-issue changelog could not be read; run with -v to see the error.",
    needs: ["changelog-bulk"],
    async run(s) {
      const parts: string[] = [];
      let mismatch: string | null = null;
      // The bulk read against the per-issue read, for the issue with the longest changelog.
      const [maxId, maxLog] = [...s.logs].sort((a, b) => b[1].length - a[1].length)[0] ?? ["", []];
      const raw = s.sample.find((i) => i.id === maxId);
      if (raw && maxLog.length && !s.client.changelogFallback) {
        const single = await s.client.issueChangelog(maxId);
        if (single.length === maxLog.length)
          parts.push(`bulk and per-issue reads agree on ${raw.key} (${maxLog.length} entries)`);
        else mismatch = `${raw.key}: the bulk read has ${maxLog.length} entries, the per-issue read ${single.length}`;
      }
      let withSteps = 0;
      let gaps = 0;
      let endOff = 0;
      let oddStart = 0;
      for (const i of s.sample) {
        const steps = statusSteps(s.logs.get(i.id) ?? [], parseJiraDate(i.fields.created));
        if (!steps.length) continue;
        withSteps++;
        if (steps.some((st, k) => k > 0 && steps[k - 1]!.toId !== st.fromId)) gaps++;
        if (i.fields.status?.id && steps[steps.length - 1]!.toId !== String(i.fields.status.id)) endOff++;
        const from = steps[0]!.fromId;
        if (s.statuses && from && s.statuses.get(from)?.category !== "new") oddStart++;
      }
      if (!withSteps && !parts.length && !mismatch) return skip("No status change in the sample's changelogs");
      if (mismatch) parts.push(mismatch);
      parts.push(
        `of ${plural(withSteps, "issue")} with status changes: ${gaps} with gaps, ${endOff} not ending in the current status, ${oddStart} starting outside a To Do category`,
      );
      if (mismatch || gaps || endOff)
        return warn(
          parts.join("; "),
          "Gaps make time in status unknown (shown as such, never guessed); a changelog that misses entries makes the values at the window's start wrong. Report how common it is.",
        );
      return pass(parts.join("; "));
    },
  },
  {
    id: "jql-stalled",
    title: 'Stalled search (statusCategory = "In Progress")',
    feature: 'Needs attention: the "stalled" rule',
    failHint:
      'Jira rejected `statusCategory = "In Progress"` or `updated <=`: the diff then warns "could not look for stalled work" and finds none. Use --stalled-days 0 to turn the rule off, and report the error.',
    needs: ["jql-window"],
    async run(s) {
      const sc = s.scope!;
      const res = await s.client.search(stalledJql(sc, s.now, STALLED_DAYS, s.tz), SEARCH_FIELDS, 100);
      const n = await s.client.approximateCount(andJql(sc.jql, 'statusCategory = "In Progress"'));
      const wrong = res.issues.filter((i) => categoryKey(i) !== "indeterminate");
      const cutoff = s.now - STALLED_DAYS * DAY + 60_000;
      const fresh = res.issues.filter((i) => parseJiraDate(i.fields.updated) > cutoff + 60_000);
      const sampleIp = s.sample.filter((i) => categoryKey(i) === "indeterminate").length;
      // The category key (which Atlassian documents) and id, against the English name the search writes.
      let alt: { form: string; n: number } | null = null;
      for (const form of ["statusCategory = indeterminate", "statusCategory = 4"]) {
        try {
          alt = { form, n: await s.client.approximateCount(andJql(sc.jql, form)) };
          break;
        } catch (err) {
          guardThrough(err);
        }
      }
      const detail = `Accepted: ${plural(n, "issue")} in category In Progress${alt ? ` (${alt.n} by ${alt.form})` : " (neither statusCategory = indeterminate nor = 4 is accepted)"}, ${res.issues.length}${res.truncated ? "+" : ""} of them with no update for ${STALLED_DAYS} days`;
      if (!n && alt?.n)
        return fail(
          detail,
          `statusCategory = "In Progress" matches nothing here, but ${alt.form} does (a renamed or translated category): the stalled rule and the history read find nothing. Report this.`,
        );
      if (sampleIp && !n)
        return fail(
          `${detail}, but ${plural(sampleIp, "sample issue")} ${sampleIp === 1 ? "is" : "are"} in category indeterminate`,
          'The category name "In Progress" matches nothing on this site (a renamed or translated category): the stalled rule never fires. Report this with the category names from status-categories.',
        );
      if (wrong.length || fresh.length)
        return warn(
          `${detail}; ${wrong.length} not in category indeterminate, ${fresh.length} updated after the cutoff`,
          "The search returned issues the rule does not expect; the changelog decides, so no issue is wrongly marked, but report this.",
        );
      return pass(detail);
    },
  },
  {
    id: "jql-history",
    title: "History search (status CHANGED AFTER, 12 weeks)",
    feature: "Flow history (--history): the usual time per column and slow cards",
    failHint: "Use --history 0 to turn the history read off, and report the error.",
    needs: ["jql-window"],
    async run(s) {
      const sc = s.scope!;
      const jql = historyJql(sc, s.now, DEFAULT_HISTORY_MS, s.tz);
      let n: number;
      try {
        n = await s.client.approximateCount(stripOrderBy(jql));
      } catch (err) {
        if (!(err instanceof JiraError) || err.status !== 400) throw err;
        // Name the clause Jira refuses.
        const from = quoteJql(formatJqlDate(s.now - DEFAULT_HISTORY_MS, s.tz));
        const clauses = [`status CHANGED AFTER ${from}`, 'statusCategory = "In Progress"', 'statusCategory != "Done"'];
        const refused: string[] = [];
        for (const c of clauses) {
          try {
            await s.client.approximateCount(andJql(sc.jql, c));
          } catch (e) {
            guardThrough(e);
            refused.push(c);
          }
        }
        throw new CheckFailure(
          `Jira rejected the history JQL${refused.length ? `: ${refused.join("; ")}` : ""} (${safeError(err, s.sent, s.raw)})`,
          "The history read fails with a warning and the flow baselines stay empty. Use --history 0 to skip it, and report this.",
        );
      }
      const t0 = performance.now();
      const res = await s.client.search(jql, HISTORY_FIELDS, 100);
      const pageMs = Math.round(performance.now() - t0);
      const cards = Math.min(n, DEFAULT_HISTORY_MAX);
      const pages = Math.max(1, Math.ceil(cards / Math.max(1, res.issues.length || 100)));
      const total = (pages * pageMs) / 1000;
      const detail = `Accepted: about ${plural(n, "card")}; one page of ${res.issues.length} took ${pageMs} ms, about ${plural(pages, "page")} (${total.toFixed(1)} s) in all`;
      if (n > DEFAULT_HISTORY_MAX)
        return warn(
          `${detail}; above the cap of ${DEFAULT_HISTORY_MAX}`,
          `The history keeps the ${DEFAULT_HISTORY_MAX} cards updated most recently. Use --history-max to raise the cap, or a shorter --history.`,
        );
      if (pageMs > 5000 || total > 60)
        return warn(detail, "The history read is slow here: use a shorter --history, or --history 0.");
      return pass(detail);
    },
  },
  {
    id: "updated-moves",
    title: "updated covers comments and changes",
    feature: 'The window search and the "stalled" rule rely on `updated` moving on every change and comment',
    failHint: "Report this with the output.",
    needs: ["changelog-bulk"],
    async run(s) {
      // Fields hidden by default (Rank, ...) can change without moving updated; they do not count.
      const hidden = new Set(DEFAULT_EXCLUDE.map(norm));
      let withComments = 0;
      let withLog = 0;
      const behind: string[] = [];
      const edits: string[] = [];
      for (const i of s.sample) {
        const u = parseJiraDate(i.fields.updated);
        if (!Number.isFinite(u)) continue;
        const comments = (i.fields.comment?.comments ?? []) as any[];
        const created = Math.max(...comments.map((c) => parseJiraDate(c.created)).filter(Number.isFinite));
        const edited = Math.max(...comments.map((c) => parseJiraDate(c.updated ?? c.created)).filter(Number.isFinite));
        const entries = (s.logs.get(i.id) ?? [])
          .map((h) => ({ at: h.at, fields: h.items.map((it) => it.field).filter((f) => !hidden.has(norm(f))) }))
          .filter((h) => h.fields.length && Number.isFinite(h.at));
        if (comments.length) withComments++;
        if (entries.length) withLog++;
        const newer = [...new Set(entries.filter((h) => h.at > u + 1000).flatMap((h) => h.fields))];
        const why = [...(created > u + 1000 ? ["a comment"] : []), ...newer.map((f) => oneLine(f, 30))];
        if (why.length) behind.push(`${i.key} (${why.slice(0, 4).join(", ")})`);
        else if (edited > u + 1000) edits.push(i.key);
      }
      if (!withComments && !withLog) return skip("No issue in the sample has a comment or a changelog entry");
      const detail = `updated is at or after the newest comment and change on ${s.sample.length - behind.length - edits.length} of ${plural(s.sample.length, "issue")} (${withComments} with comments, ${withLog} with changes; ${DEFAULT_EXCLUDE.join(", ")} ignored)`;
      if (behind.length)
        return fail(
          `updated is older than a newer comment or change on ${behind.slice(0, 4).join(", ")}`,
          "Such changes are missed by the window search, and quiet-looking issues are wrongly stalled. Report this.",
        );
      if (edits.length)
        return warn(
          `${detail}; a comment edit is newer than updated on ${edits.slice(0, 5).join(", ")}`,
          "Editing a comment does not move updated here: an issue whose only activity is a comment edit is not found by the window search.",
        );
      return pass(detail);
    },
  },
  {
    id: "dates",
    title: "Date formats",
    feature: "Due date slipped and removed, the history's due dates, every time shown",
    failHint: "Report this with the output.",
    needs: ["jql-window"],
    async run(s) {
      const bad = s.sample.filter(
        (i) =>
          !Number.isFinite(parseJiraDate(i.fields.created)) ||
          (i.fields.updated !== undefined && !Number.isFinite(parseJiraDate(i.fields.updated))),
      );
      const badLog = allItems(s.logs).filter((i) => !Number.isFinite(i.at));
      let due = s.sample.map((i) => i.fields.duedate).filter((v) => v !== null && v !== undefined);
      if (!due.length) {
        try {
          const res = await s.client.search(andJql(s.scope!.jql, "duedate IS NOT EMPTY"), ["duedate"], 5);
          due = res.issues.map((i) => i.fields.duedate).filter((v) => v !== null && v !== undefined);
        } catch (err) {
          guardThrough(err);
          // No due dates to look at; reported below.
        }
      }
      const isDay = (v: unknown): boolean => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
      const dueItems = allItems(s.logs).filter((i) => i.fieldId === "duedate");
      const dayPrefix = (v: string | null): boolean => v === null || /^\d{4}-\d{2}-\d{2}/.test(v);
      const badDue = due.filter((v) => !isDay(v));
      const badItems = dueItems.filter((i) => !dayPrefix(i.from) || !dayPrefix(i.to));
      const detail = `created/updated readable on ${s.sample.length - bad.length} of ${plural(s.sample.length, "issue")}; ${due.length ? `duedate as YYYY-MM-DD on ${due.length - badDue.length} of ${due.length}` : "no due date found"}; ${plural(dueItems.length, "due date change")} in the changelogs`;
      if (bad.length || badLog.length || badDue.length || badItems.length) {
        const shape = (v: unknown): string => oneLine(String(v), 40).replace(/\d/g, "9");
        const examples = [
          ...bad.map((i) => `${i.key} created ${shape(i.fields.created)}`),
          ...badDue.map((v) => `duedate ${shape(v)}`),
          ...badItems.map((i) => `duedate change ${shape(i.from)} → ${shape(i.to)}`),
        ];
        return fail(
          `${detail}; unexpected: ${examples.slice(0, 3).join(", ")}${badLog.length ? `, ${badLog.length} changelog entries without a readable date` : ""}`,
          "jiradiff cannot read these dates: due date rules and times shown are wrong for them. Report this.",
        );
      }
      return pass(detail);
    },
  },
  {
    id: "flagged",
    title: "Flagged in the changelog",
    feature: 'Needs attention: the "flagged" rule looks for a changelog field named Flagged with a value',
    failHint: "Report this with the output.",
    needs: ["jql-window"],
    async run(s) {
      // The field as attention.ts picks it: a changelog field whose name normalises to "flagged".
      const isFlagged = (name: string): boolean => norm(name) === "flagged";
      const named = (s.fields ?? []).filter((f) => isFlagged(f.name));
      const find = (logs: Map<string, ChangeHistory[]>) => allItems(logs).filter((i) => isFlagged(i.field));
      let items = find(s.logs);
      if (!items.length && named[0]) {
        const cf = named[0].id.match(/^customfield_(\d+)$/)?.[1];
        const clause = cf ? `cf[${cf}] IS NOT EMPTY` : `${quoteJql(named[0].name)} IS NOT EMPTY`;
        try {
          items = find(await moreLogs(s, andJql(s.scope!.jql, clause)));
        } catch (err) {
          guardThrough(err);
          // Treated as none found.
        }
      }
      if (!items.length) {
        if (s.fields && !named.length) {
          // Names only: a look-alike field may hold free text.
          const alike = [...new Set([...s.fields.map((f) => f.name), ...allItems(s.logs).map((i) => i.field)])].filter(
            (n) => /flag|impediment/i.test(n),
          );
          return warn(
            `No field named Flagged on this site${
              alike.length
                ? `; look-alike fields: ${alike
                    .slice(0, 5)
                    .map((n) => `"${oneLine(n, 40)}"`)
                    .join(", ")}`
                : ""
            }`,
            "If your team flags cards, the field has another name (a translated site?): the flagged rule does not see it. Report the field's name.",
          );
        }
        return skip("No Flagged change in the sample or on currently flagged issues");
      }
      const ids = [...new Set(items.map((i) => i.fieldId ?? "no id"))].map((id) => oneLine(id, 30));
      const set = items.filter((i) => i.toText || i.to);
      const values = [...new Set(set.map((i) => i.toText ?? i.to ?? ""))].slice(0, 3);
      const detail = `Field "${oneLine(items[0]!.field, 40)}" (${ids.join(", ")}), ${plural(items.length, "change")}, values set: ${values.map((v) => `"${oneLine(v, 30)}"`).join(", ") || "none"}`;
      if (!set.length)
        return warn(
          detail,
          "The flagged rule needs a value when a card is flagged; only removals were seen. Report this.",
        );
      return pass(detail);
    },
  },
  {
    id: "links",
    title: "Issue links in the changelog",
    feature: "Needs attention: the \"blocked\" rule looks for a Link change whose text says 'is blocked by'",
    failHint: "The API user cannot read the link types (GET /rest/api/3/issueLinkType); run with -v to see the error.",
    needs: ["site"],
    async run(s) {
      const raw = await s.client.request<any>("GET", "/rest/api/3/issueLinkType");
      const types = ((raw?.issueLinkTypes ?? []) as any[]).map((t) => ({
        inward: oneLine(String(t.inward ?? ""), 40),
        outward: oneLine(String(t.outward ?? ""), 40),
      }));
      const names = types.map((t) => `${t.inward}/${t.outward}`);
      const shown = `${names.slice(0, 6).join(", ")}${names.length > 6 ? `, +${names.length - 6} more` : ""}`;
      const blocks = types.find((t) => /is blocked by/i.test(t.inward) || /is blocked by/i.test(t.outward));
      if (!blocks)
        return warn(
          `No link type says "is blocked by"; types: ${shown || "none"}`,
          "The blocked rule only sees blocked statuses here, not blocking links (custom or translated link names). Report the type names.",
        );
      const linkItems = (logs: Map<string, ChangeHistory[]>) =>
        allItems(logs).filter(
          (i) => norm(i.field) === "link" && /block/i.test(`${i.toText ?? ""} ${i.fromText ?? ""}`),
        );
      let items = linkItems(s.logs);
      if (!items.length && s.scope) {
        try {
          items = linkItems(
            await moreLogs(
              s,
              andJql(
                s.scope.jql,
                `issueLinkType = ${quoteJql(/is blocked by/i.test(blocks.inward) ? blocks.inward : blocks.outward)}`,
              ),
            ),
          );
        } catch (err) {
          guardThrough(err);
          // Treated as none found.
        }
      }
      if (!items.length) return skip(`No blocking link change found; link types: ${shown}`);
      const added = items.find((i) => i.toText);
      const text = keyOnly(oneLine(added?.toText ?? items[0]!.fromText ?? "", 80));
      const detail = `Field "${oneLine(items[0]!.field, 20)}", text "${text}"; link types: ${shown}`;
      if (!added || !/is blocked by/i.test(added.toText ?? ""))
        return warn(
          detail,
          "No added link reads 'is blocked by' (only the other side, or a removal, was seen); the rule may still work. Report this if blocked links are not marked.",
        );
      return pass(detail);
    },
  },
];

const RATE: Omit<Check, "run"> = {
  id: "rate-limit",
  title: "Rate limiting",
  feature: "Every read: large boards and the history read send many requests",
  failHint: "",
};

/** Run every check. The credentials, or the error that kept them from being read. */
export async function runDoctor(creds: JiraCredentials | Error, opts: DoctorOptions): Promise<DoctorReport> {
  const start = performance.now();
  const sent: Sent[] = [];
  const results: CheckResult[] = [];
  const done = new Set<string>();
  let host: string | null = null;
  if (!(creds instanceof Error)) {
    try {
      host = new URL(creds.baseUrl).hostname;
    } catch {
      creds = new Error("ATLASSIAN_BASE_URL is not a URL; use https://<site>.atlassian.net");
    }
  }
  const client =
    creds instanceof Error
      ? null
      : new JiraClient(creds, {
          fetch: readOnlyFetch(opts.fetch ?? ((url, init) => fetch(url, init)), sent, creds.baseUrl, () =>
            opts.stderr?.("jiradiff doctor: the Jira site does not answer; retrying..."),
          ),
          log: opts.log,
          sleep: opts.sleep,
        });
  const state: State | null = client
    ? {
        client,
        now: opts.now ?? Date.now(),
        scopeArgs: opts.scopeArgs,
        sent,
        raw: Boolean(opts.rawErrors),
        tz: "UTC",
        sample: [],
        logs: new Map(),
      }
    : null;

  for (const c of CHECKS) {
    const base = { id: c.id, title: c.title, feature: c.feature };
    if (!state) {
      const o = c.id === "site" ? fail(errText(creds), c.failHint) : skip("Needs site");
      results.push({ ...base, ...o, hint: o.hint ?? null, requests: 0, ms: 0 });
      continue;
    }
    const missing = (c.needs ?? []).filter((n) => !done.has(n));
    if (missing.length) {
      results.push({ ...base, ...skip(`Needs ${missing.join(", ")}`), hint: null, requests: 0, ms: 0 });
      continue;
    }
    const r0 = state.client.requests;
    const t0 = performance.now();
    let o: Outcome;
    try {
      o = await c.run(state);
    } catch (err) {
      o = fail(safeError(err, state.sent, state.raw), err instanceof CheckFailure ? err.hint : c.failHint);
    }
    if (o.status === "PASS" || o.status === "WARN") done.add(c.id);
    results.push({
      ...base,
      ...o,
      hint: o.hint ?? null,
      requests: state.client.requests - r0,
      ms: Math.round(performance.now() - t0),
    });
  }

  const limited = sent.filter((r) => r.status === 429);
  const busy = sent.filter((r) => r.status >= 500 || r.status === 0);
  const after = [...new Set(limited.map((r) => r.retryAfter).filter(Boolean))];
  const rate: Outcome = !client
    ? skip("Needs site")
    : limited.length || busy.length
      ? warn(
          `${[
            limited.length &&
              `Jira answered 429 ${plural(limited.length, "time")}${after.length ? ` (Retry-After ${after.slice(0, 3).join(", ")} s)` : ""}`,
            busy.length && `${plural(busy.length, "answer")} 5xx or none`,
          ]
            .filter(Boolean)
            .join(", ")} in ${plural(sent.length, "request")}`,
          "jiradiff waits and retries (up to 5 times, honouring Retry-After). Many retries make reads slow: use smaller scopes or a shorter --history.",
        )
      : pass(`No 429 or 5xx in ${plural(sent.length, "request")}`);
  results.push({ ...RATE, ...rate, hint: rate.hint ?? null, requests: 0, ms: 0 });

  // The site's name never shows: only whether it is an Atlassian Cloud site.
  const site = host === null ? null : /(^|\.)atlassian\.net$/i.test(host) ? "atlassian.net" : "other";
  if (host) {
    const mask = (t: string): string =>
      t.split(host!).join(site === "atlassian.net" ? "<site>.atlassian.net" : "<site>");
    for (const r of results) {
      r.detail = mask(r.detail);
      if (r.hint) r.hint = mask(r.hint);
    }
  }
  const count = (st: CheckStatus): number => results.filter((r) => r.status === st).length;
  return {
    version: VERSION,
    site,
    rawErrors: Boolean(opts.rawErrors),
    ok: count("FAIL") === 0,
    checks: results,
    summary: { pass: count("PASS"), warn: count("WARN"), fail: count("FAIL"), skip: count("SKIP") },
    requests: sent.length,
    gets: sent.filter((r) => r.method === "GET").length,
    searches: sent.filter((r) => r.method === "POST").length,
    rateLimited: limited.length + busy.length,
    ms: Math.round(performance.now() - start),
  };
}

const ROLE = { PASS: "addSign", WARN: "attn", FAIL: "delSign", SKIP: "muted" } as const;

export function renderDoctorText(r: DoctorReport, p: Painter): string {
  const w = Math.max(...r.checks.map((c) => c.id.length));
  const lines = [p.paint(`jiradiff ${r.version} doctor: read-only checks against your Jira`, "bold"), ""];
  for (const c of r.checks) {
    const cost = c.requests || c.ms > 50 ? p.paint(`  ${plural(c.requests, "req")} · ${c.ms} ms`, "muted") : "";
    lines.push(`${p.paint(` ${c.status} `, ROLE[c.status])} ${c.id.padEnd(w)}  ${c.detail}${cost}`);
    if (c.status === "WARN" || c.status === "FAIL") {
      const pad = " ".repeat(w + 8);
      lines.push(`${pad}${p.paint("affects:", "muted")} ${c.feature}`);
      if (c.hint) lines.push(`${pad}${p.paint("do:", "muted")} ${c.hint}`);
    }
  }
  const s = r.summary;
  lines.push(
    "",
    `${plural(r.checks.length, "check")}: ${s.pass} pass, ${s.warn} warn, ${s.fail} fail, ${s.skip} skip · ${plural(r.requests, "request")} (${r.gets} GET, ${r.searches} read-only POST) · ${(r.ms / 1000).toFixed(1)} s · nothing was changed in Jira`,
    r.rawErrors
      ? "--raw-errors: Jira's error texts are shown in full and may contain names from your Jira. Read this output before you share it."
      : "Paste this output when you report a problem: it holds no credentials, summaries or comments.",
  );
  return lines.join("\n");
}

export function renderDoctorJson(r: DoctorReport): string {
  return JSON.stringify(r, null, 2);
}

/** `jiradiff doctor [scope]`: exit code 0 without a failed check, 1 with one. */
export async function doctorMain(
  args: DiffArgs & { format?: string; color?: string; "no-color"?: boolean; "raw-errors"?: boolean },
  config: FileConfig,
  out: (s: string) => void,
  log: (s: string) => void,
  opts: { fetch?: FetchLike; sleep?: (ms: number) => Promise<void>; now?: number; isTTY?: boolean } = {},
): Promise<number> {
  const format = (args.format ?? "text").toLowerCase();
  if (format !== "text" && format !== "txt" && format !== "json")
    throw new UsageError(`doctor prints text or json; got --format ${args.format}.`);
  const color = (args["no-color"] ? "never" : (args.color ?? "auto").toLowerCase()) as ColorMode;
  if (!["auto", "always", "never"].includes(color))
    throw new UsageError(`Unknown --color "${args.color}". Use auto, always or never.`);
  const settings = settingsFrom(args, config, false);
  let creds: JiraCredentials | Error;
  try {
    creds = credentialsFromEnv();
  } catch (err) {
    creds = new Error(String((err as Error).message).split("\n")[0]);
  }
  const report = await runDoctor(creds, {
    scopeArgs: settings.scopeArgs,
    rawErrors: Boolean(args["raw-errors"]),
    stderr: log,
    log: args.verbose ? log : undefined,
    ...opts,
  });
  const isTTY = opts.isTTY ?? Boolean(process.stdout.isTTY);
  out(format === "json" ? renderDoctorJson(report) : renderDoctorText(report, new Painter(detectDepth(color, isTTY))));
  return report.ok ? 0 : 1;
}
