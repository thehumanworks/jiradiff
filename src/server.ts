// `jiradiff serve`: the web view for phones and desktops (the HTML report with a form to
// choose board and window), a JSON API, and the MCP server over HTTP. Read-only: it only reads
// Jira. Every request except /healthz needs the access token; the Jira credentials stay on the
// server.
//
//   GET  /                    the report (query: board, filter, project, jql, since, until, ...)
//   GET  /api/diff            the same report as JSON (the --format json shape); format=markdown|html,
//                             download=1 for a file (the page's Download links)
//   GET  /api/briefing        the top risks as text for agents (see briefing.ts); format=json, limit=N
//   GET  /api/unplanned       unplanned-work candidates with their evidence (see unplannedtool.ts); format=json, limit=N
//   GET  /explain?key=KEY     where one card's time went, as a heat map (scope: board, filter, ...)
//   GET  /api/explain?key=KEY the same as JSON; format=text gives the text for agents
//   GET  /flow                cards per column per day over the history (scope: board, filter, ...)
//   GET  /api/flow            the same as JSON; format=text gives the text for agents
//   GET  /weekly              the weekly summary: the 7 days to `until` (scope: board, filter, ...)
//   GET  /api/weekly          the same as text for agents; format=json|markdown
//   GET  /blocked             blocked time by cause over the history (scope: board, filter, ...)
//   GET  /api/blocked         the same as JSON; format=text gives the text for agents
//   GET  /epics               risk per epic: counts, findings, a range, the epic's due date (scope: board, ...)
//   GET  /api/epics           the same as JSON; format=text gives the text for agents
//   GET  /pace                the scope's pace: cards done by a day, when N cards are done (by, cards)
//   GET  /api/pace            the same as text for agents; format=json
//   GET  /api/<lookup>        boards, filters, projects, versions, statuses, users, fields, views, rules
//   POST /mcp                 MCP (Streamable HTTP), with "Authorization: Bearer <token>"
//   GET  /healthz             "ok", no token needed

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttp, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttps } from "node:https";
import { HistoryCache, type BoardExtras } from "./collect.ts";
import type { FileConfig } from "./config.ts";
import { fieldCatalogListing, viewsListing } from "./discover.ts";
import { DEFAULT_EXCLUDE } from "./fields.ts";
import { JiraError } from "./jira.ts";
import { briefingJson, briefingLimit, briefingText } from "./briefing.ts";
import { UNPLANNED_LIMIT, unplannedJson, unplannedToolText } from "./unplannedtool.ts";
import { blockedJson, blockedText, type ScopeBlocked } from "./blocked.ts";
import { epicsJson, epicsText, type ScopeEpics } from "./epics.ts";
import { columnFlowJson, columnFlowText, type ColumnFlow } from "./columnflow.ts";
import { explainJson, explainText, type CardExplanation } from "./explain.ts";
import { McpServer } from "./mcp.ts";
import { sanitize } from "./render/ansi.ts";
import { renderBlockedPage } from "./render/blockedhtml.ts";
import { renderEpicsPage } from "./render/epicshtml.ts";
import { renderPacePage } from "./render/pacehtml.ts";
import { paceJson, paceText, type ScopePace } from "./pace.ts";
import { renderExplainPage } from "./render/explainhtml.ts";
import { renderFlowPage } from "./render/flowhtml.ts";
import { CSP, esc, renderHtml, renderPage } from "./render/html.ts";
import { renderJson } from "./render/json.ts";
import { renderMarkdown } from "./render/markdown.ts";
import { renderWeeklyPage } from "./render/weeklyhtml.ts";
import type { Report } from "./report.ts";
import {
  NotFoundError,
  UsageError,
  envClient,
  isLastVisit,
  loadBlocked,
  loadEpics,
  loadPace,
  loadColumnFlow,
  loadExplanation,
  loadReport,
  runLookup,
  type PaceAsk,
  settingsFrom,
  weeklyArgs,
  type ClientFactory,
  type DiffArgs,
} from "./service.ts";
import { formatDateTime, formatIsoDay } from "./time.ts";
import { weeklyJson, weeklyMarkdown, weeklyText } from "./weekly.ts";

export interface Pickers {
  boards: Array<{ id: number; name: string; projectKey?: string }>;
  filters: Array<{ id: string; name: string }>;
  projects: Array<{ key: string; name: string }>;
}

/** Where reports and lists come from. The default reads Jira; tests replace it. */
export interface Backend {
  report(args: DiffArgs): Promise<{ report: Report; extras?: BoardExtras }>;
  lookup(command: string, args: DiffArgs, rest: string[]): Promise<unknown>;
  pickers(): Promise<Pickers>;
  /** One card's explanation (`jiradiff explain`). Without it, the server reads Jira for it. */
  explain?(key: string, args: DiffArgs): Promise<Explained>;
  /** Cards per column per day (`jiradiff flow`). Without it, the server reads Jira for it. */
  flow?(args: DiffArgs): Promise<Charted>;
  /** The report of a weekly summary (`jiradiff weekly`; args already for 7 days). Without it, the server reads Jira for it. */
  weekly?(args: DiffArgs): Promise<Report>;
  /** Blocked time by cause (`jiradiff blocked`). Without it, the server reads Jira for it. */
  blocked?(args: DiffArgs): Promise<Blocked>;
  /** Risk per epic (`jiradiff epics`). Without it, the server reads Jira for it. */
  epics?(args: DiffArgs): Promise<Epics>;
  /** The scope's pace (`jiradiff pace`). Without it, the server reads Jira for it. */
  pace?(args: DiffArgs, ask: PaceAsk): Promise<Paced>;
}

export interface Paced {
  scopes: ScopePace[];
  tz: string;
  dueTz: string;
  warnings: string[];
}

export interface Epics {
  scopes: ScopeEpics[];
  tz: string;
  dueTz: string;
  warnings: string[];
}

export interface Blocked {
  scopes: ScopeBlocked[];
  tz: string;
  warnings: string[];
}

export interface Charted {
  flows: ColumnFlow[];
  tz: string;
  warnings: string[];
}

export interface Explained {
  explanation: CardExplanation;
  tz: string;
  warnings: string[];
}

export interface ServeOptions {
  host: string;
  port: number;
  token: string;
  config: FileConfig;
  configPath: string | null;
  makeClient?: ClientFactory;
  log?: (s: string) => void;
  /** Seconds a report is reused for the same question. Default 60. */
  cacheSeconds?: number;
  /** The flow history per scope, kept in memory (6 hours, then refreshed). Default: a new one. */
  historyCache?: HistoryCache;
  tls?: { cert: string; key: string };
  backend?: Backend;
}

const COOKIE = "jiradiff_token";
const LOOKUPS = ["boards", "filters", "projects", "versions", "statuses", "users", "fields", "views", "rules"];
const MAX_BODY = 1_000_000;
/** Reports and explanations kept in memory at most. */
export const MAX_CACHED = 100;

/** A random access token, for when none is given. */
export function newToken(): string {
  return randomBytes(24).toString("base64url");
}

/** Query string to diff options. Lists may repeat or be comma-separated; JQL is never split. */
export function argsFromQuery(q: URLSearchParams): DiffArgs {
  const many = (k: string): string[] =>
    q
      .getAll(k)
      .flatMap((v) => v.split(","))
      .map((v) => v.trim())
      .filter(Boolean);
  const one = (k: string): string | undefined => q.get(k)?.trim() || undefined;
  const on = (k: string): boolean | undefined =>
    ["1", "true", "on", "yes"].includes((q.get(k) ?? "").toLowerCase()) ? true : undefined;
  return {
    board: many("board"),
    filter: many("filter"),
    project: many("project"),
    jql: q
      .getAll("jql")
      .map((v) => v.trim())
      .filter(Boolean),
    where: one("where"),
    view: one("view"),
    since: one("since"),
    until: one("until"),
    tz: one("tz"),
    "working-days": one("workingDays"),
    "working-hours": one("workingHours"),
    "working-tz": one("workingTz"),
    fields: many("fields"),
    exclude: many("exclude"),
    "ignore-bots": on("ignoreBots"),
    "all-cards": on("allCards"),
    "show-reverted": on("showReverted"),
    "all-fields": on("allFields"),
    log: q.get("mode") === "log" ? true : undefined,
    "max-issues": one("maxIssues"),
    "stalled-days": one("stalledDays"),
    history: one("history"),
    "history-max": one("historyMax"),
  };
}

/** The query that `argsFromQuery` reads back as the same options: for the link `jiradiff serve` prints. */
export function queryFromArgs(a: DiffArgs): URLSearchParams {
  const q = new URLSearchParams();
  const list = (k: string, v: string[] | undefined): void => {
    if (v?.length) q.set(k, v.join(","));
  };
  const one = (k: string, v: string | undefined): void => {
    if (v) q.set(k, v);
  };
  const on = (k: string, v: boolean | undefined): void => {
    if (v) q.set(k, "1");
  };
  list("board", a.board);
  list("filter", a.filter);
  list("project", a.project);
  for (const j of a.jql ?? []) q.append("jql", j);
  one("where", a.where);
  one("view", a.view);
  one("since", a.since ?? a.from);
  one("until", a.until ?? a.to);
  one("tz", a.tz);
  one("workingDays", a["working-days"]);
  one("workingHours", a["working-hours"]);
  one("workingTz", a["working-tz"]);
  list("fields", a.fields);
  list("exclude", a.exclude);
  on("ignoreBots", a["ignore-bots"]);
  on("allCards", a["all-cards"]);
  on("showReverted", a["show-reverted"]);
  on("allFields", a["all-fields"]);
  if (a.log) q.set("mode", "log");
  one("maxIssues", a["max-issues"]);
  one("stalledDays", a["stalled-days"]);
  one("history", a.history);
  one("historyMax", a["history-max"]);
  return q;
}

/**
 * The options an explanation uses: the scope, --until, the zone and the history. The window's
 * start does not matter to it (and since=last-visit works only for the report).
 */
export function explainArgs(a: DiffArgs): DiffArgs {
  return {
    board: a.board,
    filter: a.filter,
    project: a.project,
    jql: a.jql,
    where: a.where,
    view: a.view,
    until: a.until ?? a.to,
    tz: a.tz,
    "working-days": a["working-days"],
    "working-hours": a["working-hours"],
    "working-tz": a["working-tz"],
    history: a.history,
    "history-max": a["history-max"],
  };
}

/** The query of an explanation's page or API address: the key, then the options it uses. */
export function explainQuery(key: string, a: DiffArgs): string {
  const q = queryFromArgs(explainArgs(a));
  return `key=${encodeURIComponent(key)}${q.toString() ? `&${q}` : ""}`;
}

/** The link `jiradiff serve` prints: the options as a query, then the token, encoded so any token survives. */
export function startLink(base: string, a: DiffArgs, token: string): string {
  const query = queryFromArgs(a).toString();
  return `${base}/?${query ? `${query}&` : ""}token=${encodeURIComponent(token)}`;
}

// `since=last-visit`: the web view remembers, per browser and per scope, the window of the last
// report viewed that way, in an HttpOnly cookie. The value holds no Jira data: per scope a hash of
// the scope and up to three times in base 36 milliseconds, "<key>:<from>:<to>[:<prev>]", newest
// first, joined by ".". from → to is the last window shown; prev → from is the one before it,
// which the page links to.
const SEEN = "jiradiff_seen";
const SEEN_MAX = 20; // remembered scopes; the one used longest ago is dropped
const SEEN_DAYS = 30;
const DAY_MS = 86_400_000;
/**
 * A visit this soon after the last one counts as a reload and shows that visit's window again:
 * long enough to read a report over coffee and come back to it. A reload does not move the
 * stored time, so reloading cannot stretch it.
 */
export const LAST_VISIT_GRACE = 30 * 60_000;

interface Seen {
  key: string;
  from: number;
  to: number;
  prev?: number;
}

/** The scope a last visit belongs to: board, filter, project, JQL, where clause and view. */
export function scopeKey(a: DiffArgs): string {
  const id = JSON.stringify([a.board ?? [], a.filter ?? [], a.project ?? [], a.jql ?? [], a.where ?? "", a.view ?? ""]);
  return createHash("sha256").update(id).digest("base64url").slice(0, 11);
}

/** The remembered visits; anything malformed, too large, in the future or too old is left out. */
export function readSeen(cookieHeader: string | undefined, now: number): Seen[] {
  const raw = (cookieHeader ?? "")
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${SEEN}=`))
    ?.slice(SEEN.length + 1);
  if (!raw || raw.length > 1200) return [];
  const out: Seen[] = [];
  for (const part of raw.split(".")) {
    const m = /^([\w-]{11}):([0-9a-z]{1,10}):([0-9a-z]{1,10})(?::([0-9a-z]{1,10}))?$/.exec(part);
    if (!m) continue;
    const to = parseInt(m[3]!, 36);
    const from = Math.max(parseInt(m[2]!, 36), to - SEEN_DAYS * DAY_MS);
    const prev = m[4] === undefined ? undefined : Math.max(parseInt(m[4], 36), from - SEEN_DAYS * DAY_MS);
    if (from < to && to <= now && now - to < SEEN_DAYS * DAY_MS && !out.some((s) => s.key === m[1])) {
      out.push({ key: m[1]!, from, to, ...(prev !== undefined && prev < from ? { prev } : {}) });
    }
  }
  return out.slice(0, SEEN_MAX);
}

function seenCookie(list: Seen[], secure: boolean): string {
  const value = list
    .slice(0, SEEN_MAX)
    .map(
      (s) =>
        `${s.key}:${s.from.toString(36)}:${s.to.toString(36)}${s.prev === undefined ? "" : `:${s.prev.toString(36)}`}`,
    )
    .join(".");
  return `${SEEN}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SEEN_DAYS * 86_400}${secure ? "; Secure" : ""}`;
}

function hasScope(a: DiffArgs): boolean {
  return Boolean(a.board?.length || a.filter?.length || a.project?.length || a.jql?.length || a.view);
}

function defaultBackend(o: ServeOptions, log: (s: string) => void, historyCache: HistoryCache): Backend {
  const makeClient = o.makeClient ?? envClient({}, log);
  let pickers: { at: number; value: Promise<Pickers> } | null = null;
  return {
    async report(args) {
      const { report, boardExtras } = await loadReport(args, o.config, log, makeClient, { historyCache });
      const extras = report.mode === "net" ? await boardExtras() : undefined;
      return { report, extras };
    },
    explain(key, args) {
      return loadExplanation(key, args, o.config, log, makeClient, { historyCache });
    },
    flow(args) {
      return loadColumnFlow(args, o.config, log, makeClient, { historyCache });
    },
    blocked(args) {
      return loadBlocked(args, o.config, log, makeClient, { historyCache });
    },
    epics(args) {
      return loadEpics(args, o.config, log, makeClient, { historyCache });
    },
    pace(args, ask) {
      return loadPace(args, ask, o.config, log, makeClient, { historyCache });
    },
    async lookup(command, args, rest) {
      if (command === "views") return viewsListing(o.config, o.configPath).data;
      if (command === "fields")
        return (
          await fieldCatalogListing(makeClient(), {
            name: rest[0],
            defaultExclude: args["all-fields"] ? [] : DEFAULT_EXCLUDE,
          })
        ).data;
      return (await runLookup(command, args, rest, log, makeClient))!.data;
    },
    pickers() {
      // Names for the form's suggestions; refreshed every 10 minutes.
      if (!pickers || Date.now() - pickers.at > 600_000) {
        const client = makeClient();
        const settle = async <T>(p: Promise<T>, empty: T): Promise<T> => p.catch(() => empty);
        pickers = {
          at: Date.now(),
          value: Promise.all([
            settle(client.findBoards(), []),
            settle(client.findFilters(undefined, 300), []),
            settle(client.findProjects(), []),
          ]).then(([b, f, p]) => ({
            boards: b.map((x) => ({ id: x.id, name: x.name, projectKey: x.projectKey })),
            filters: f.map((x) => ({ id: x.id, name: x.name })),
            projects: p.map((x) => ({ key: x.key, name: x.name })),
          })),
        };
      }
      return pickers.value;
    },
  };
}

/** The form at the top of every page: scope, window and options, as GET parameters (bookmarkable). */
export function controlsHtml(a: DiffArgs, p: Pickers | null, views: string[], open: boolean): string {
  const val = (v: string | string[] | undefined): string => esc(Array.isArray(v) ? v.join(", ") : (v ?? ""), true);
  const input = (label: string, name: string, value: string, attrs = ""): string =>
    `<label>${label}<input name="${name}" value="${value}" autocomplete="off" autocapitalize="none" spellcheck="false"${attrs}></label>`;
  const check = (label: string, name: string, on: boolean | undefined): string =>
    `<label class="check"><input type="checkbox" name="${name}" value="1"${on ? " checked" : ""}>${label}</label>`;
  const list = (id: string, options: Array<[string, string]>): string =>
    options.length
      ? `<datalist id="${id}">${options.map(([v, l]) => `<option value="${esc(v, true)}">${esc(l, true)}</option>`).join("")}</datalist>`
      : "";
  const parts = [
    `<details class="controls"${open ? " open" : ""}><summary>Board and time window</summary>`,
    `<form class="ctl" method="get" action="/">`,
    input("Board", "board", val(a.board), ` list="dl-boards" placeholder="name or id"`),
    input("Saved filter", "filter", val(a.filter), ` list="dl-filters" placeholder="name or id"`),
    input("Project", "project", val(a.project), ` list="dl-projects" placeholder="key or name"`),
    input("JQL", "jql", val(a.jql?.[0]), ` placeholder="any JQL"`),
    input("From", "since", val(a.since), ` list="dl-since" placeholder="24h, monday, 2026-11-01"`),
    input("To", "until", val(a.until), ` list="dl-until" placeholder="now"`),
    input("Only fields", "fields", val(a.fields), ` placeholder="all, or e.g. @workflow, duedate"`),
    input("Working days", "workingDays", val(a["working-days"]), ` placeholder="calendar, or e.g. mon-fri"`),
    input("Working hours", "workingHours", val(a["working-hours"]), ` placeholder="all day, or e.g. 09:00-17:00"`),
    views.length
      ? `<label>Saved view<select name="view"><option value="">—</option>${views.map((v) => `<option${a.view === v ? " selected" : ""}>${esc(v, true)}</option>`).join("")}</select></label>`
      : "",
    check("Hide changes made by bots", "ignoreBots", a["ignore-bots"]),
    check("Show unchanged cards on the board", "allCards", a["all-cards"]),
    `<div class="actions"><button type="submit">Show changes</button><button type="submit" class="alt" name="lastVisit" value="1">Since my last visit</button><a href="/">Clear</a><span class="hint">Lists take several values, separated by commas.</span></div>`,
    `</form>`,
    list(
      "dl-boards",
      (p?.boards ?? []).map((b) => [b.name, `board ${b.id}${b.projectKey ? ` · ${b.projectKey}` : ""}`]),
    ),
    list(
      "dl-filters",
      (p?.filters ?? []).map((f) => [f.name, `filter ${f.id}`]),
    ),
    list(
      "dl-projects",
      (p?.projects ?? []).map((x) => [x.key, x.name]),
    ),
    list("dl-since", [
      ["last-visit", "since my last visit"],
      ...["24h", "yesterday", "today", "monday", "7d", "14d", "30d"].map((v): [string, string] => [v, v]),
    ]),
    list(
      "dl-until",
      ["now", "today", "yesterday"].map((v) => [v, v]),
    ),
    `</details>`,
  ];
  return parts.join("");
}

/** What `/api/diff?format=` gives: the type, the file extension and the renderer. */
const REPORT_FORMATS: Record<string, { type: string; ext: string }> = {
  json: { type: "application/json; charset=utf-8", ext: "json" },
  markdown: { type: "text/markdown; charset=utf-8", ext: "md" },
  html: { type: "text/html; charset=utf-8", ext: "html" },
};

/** `textLines` from the query: a positive whole number, or undefined (each format's default). */
function textLinesOf(q: URLSearchParams): number | undefined {
  const n = Number(q.get("textLines") ?? Number.NaN);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** A report in one of REPORT_FORMATS, as `jiradiff --format …` writes it (the HTML without the server's links). */
function renderReport(format: string, r: Report, extras: BoardExtras | undefined, textLines?: number): string {
  if (format === "markdown") return renderMarkdown(r, { brief: false, textLines: textLines ?? 4 });
  if (format === "html") return renderHtml(r, { context: 2, maxRows: textLines ?? 60, brief: false, extras });
  return renderJson(r);
}

/**
 * The file name of a downloaded report: "jiradiff-<scopes>-<first day>[-to-<last day>].<ext>", the
 * days in the report's zone. Only [A-Za-z0-9._-]: the scope titles are Jira text, so accents are
 * dropped and anything else becomes "-".
 */
export function downloadName(r: Report, ext: string): string {
  const scope =
    r.scopes
      .map((s) => s.title)
      .join("_")
      .normalize("NFKD")
      .replace(/[^A-Za-z0-9._]+/g, (m) => (/^[̀-ͯ]+$/.test(m) ? "" : "-"))
      .replace(/^[-._]+|[-._]+$/g, "")
      .slice(0, 60)
      .replace(/[-._]+$/, "") || "report";
  const from = formatIsoDay(r.window.since, r.window.timezone);
  const to = formatIsoDay(r.window.until, r.window.timezone);
  const name = `jiradiff-${scope}-${from}${to === from ? "" : `-to-${to}`}.${ext}`;
  return /^[A-Za-z0-9._-]+$/.test(name) ? name : `jiradiff-report.${ext}`;
}

/**
 * The served report's Download control: plain links to /api/diff with the report's own options
 * (the same cache entry, so no second Jira read within the cache time), as files.
 */
export function downloadControl(a: DiffArgs, textLines?: number): string {
  const q = queryFromArgs(a);
  if (textLines !== undefined) q.set("textLines", String(textLines));
  // The server's Content-Disposition names the file; download="…" is the name if that is missing.
  const link = (format: string, label: string): string => {
    const f = new URLSearchParams(q);
    f.set("format", format);
    f.set("download", "1");
    return `<a href="${esc(`/api/diff?${f}`, true)}" download="jiradiff-report.${REPORT_FORMATS[format]!.ext}">${label}</a>`;
  };
  return [
    `<details class="controls"><summary>Download this report</summary><div class="ctl"><div class="actions">`,
    link("html", "HTML file"),
    link("markdown", "Markdown"),
    link("json", "JSON"),
    `<span class="hint">The HTML file is the whole report in one page: it opens without this server.</span>`,
    `</div></div></details>`,
  ].join("");
}

interface Cached {
  at: number;
  value: Promise<unknown>;
}

/** A tiny limiter: at most `n` reports are computed at the same time, to spare Jira. */
function limiter(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: Array<() => void> = [];
  return async (fn) => {
    if (active >= n) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

/** The request handler, without the network part (for tests). */
export function createHandler(o: ServeOptions): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const log = o.log ?? ((s: string) => process.stderr.write(`${s}\n`));
  // One history cache for the page, the API and MCP: they ask about the same boards.
  const historyCache = o.historyCache ?? new HistoryCache();
  const backend = o.backend ?? defaultBackend(o, log, historyCache);
  const mcp = new McpServer({
    config: o.config,
    configPath: o.configPath,
    makeClient: o.makeClient,
    log,
    historyCache,
  });
  const ttl = (o.cacheSeconds ?? 60) * 1000;
  const cache = new Map<string, Cached>();
  const limit = limiter(2);
  const expected = Buffer.from(o.token);
  const secure = Boolean(o.tls);
  const views = Object.keys(o.config.views ?? {});

  const tokenOk = (given: string | undefined | null): boolean => {
    if (!given) return false;
    const b = Buffer.from(given);
    return b.length === expected.length && timingSafeEqual(b, expected);
  };
  const cookieToken = (req: IncomingMessage): string | undefined => {
    // The value is URI-encoded (see Set-Cookie below) and may itself contain "=".
    const pair = (req.headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${COOKIE}=`));
    if (pair === undefined) return undefined;
    try {
      return decodeURIComponent(pair.slice(COOKIE.length + 1));
    } catch {
      return undefined;
    }
  };
  const bearer = (req: IncomingMessage): string | undefined =>
    /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim();

  const heads = new WeakSet<ServerResponse>();
  const send = (
    res: ServerResponse,
    status: number,
    type: string,
    body: string,
    headers: Record<string, string> = {},
  ): void => {
    res.writeHead(status, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...(type.startsWith("text/html") ? { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY" } : {}),
      ...headers,
    });
    res.end(heads.has(res) ? undefined : body);
  };
  const html = (res: ServerResponse, status: number, body: string): void =>
    send(res, status, "text/html; charset=utf-8", body);
  const json = (res: ServerResponse, status: number, body: unknown): void =>
    send(
      res,
      status,
      "application/json; charset=utf-8",
      typeof body === "string" ? body : JSON.stringify(body, null, 2),
    );

  /** The same question within the cache time is answered from memory; at most two run at a time. */
  const memo = <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    const age = hit ? Date.now() - hit.at : -1;
    // A negative age means the clock went back: the entry's age is unknown, so it is not reused.
    if (hit && age >= 0 && age < ttl) return hit.value as Promise<T>;
    const value = limit(run);
    cache.set(key, { at: Date.now(), value });
    value.catch(() => cache.delete(key));
    if (cache.size > MAX_CACHED) {
      for (const [k, v] of cache) {
        const a = Date.now() - v.at;
        if (a < 0 || a >= ttl) cache.delete(k);
      }
      // Callers choose the keys (any issue key): within the cache time too, the oldest go first.
      for (const k of cache.keys()) {
        if (cache.size <= MAX_CACHED) break;
        cache.delete(k);
      }
    }
    return value;
  };
  const report = (args: DiffArgs): Promise<{ report: Report; extras?: BoardExtras }> =>
    memo(JSON.stringify(args), () => backend.report(args));
  const explain = (key: string, args: DiffArgs): Promise<Explained> => {
    const a = explainArgs(args);
    const k = key.trim().toUpperCase();
    return memo(JSON.stringify(["explain", k, a]), () =>
      backend.explain ? backend.explain(k, a) : loadExplanation(k, a, o.config, log, o.makeClient, { historyCache }),
    );
  };
  /** The flow chart uses an explanation's options but no working time: the scope, until, the zone and the history. */
  const flow = (args: DiffArgs): Promise<Charted> => {
    const a = flowArgs(args);
    return memo(JSON.stringify(["flow", a]), () =>
      backend.flow ? backend.flow(a) : loadColumnFlow(a, o.config, log, o.makeClient, { historyCache }),
    );
  };
  /** The weekly summary's report: the normal report of its 7 days, without the board's extra reads. */
  const weekly = (args: DiffArgs): Promise<Report> => {
    const a = weeklyArgs(args);
    return memo(JSON.stringify(["weekly", a]), () =>
      backend.weekly
        ? backend.weekly(a)
        : loadReport(a, o.config, log, o.makeClient, { historyCache }).then((x) => x.report),
    );
  };
  /** Blocked time uses an explanation's options: the scope, until, the zone, the history and working time. */
  const blocked = (args: DiffArgs): Promise<Blocked> => {
    const a = explainArgs(args);
    return memo(JSON.stringify(["blocked", a]), () =>
      backend.blocked ? backend.blocked(a) : loadBlocked(a, o.config, log, o.makeClient, { historyCache }),
    );
  };
  const epics = (args: DiffArgs): Promise<Epics> => {
    const a = epicsArgs(args);
    return memo(JSON.stringify(["epics", a]), () =>
      backend.epics ? backend.epics(a) : loadEpics(a, o.config, log, o.makeClient, { historyCache }),
    );
  };
  /** The pace uses the flow chart's options (no working time) and its questions. */
  const pace = (args: DiffArgs, ask: PaceAsk): Promise<Paced> => {
    const a = flowArgs(args);
    return memo(JSON.stringify(["pace", a, ask]), () =>
      backend.pace ? backend.pace(a, ask) : loadPace(a, ask, o.config, log, o.makeClient, { historyCache }),
    );
  };
  const pickers = async (): Promise<Pickers | null> => {
    // Suggestions help but must not hold up the page.
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500));
    return Promise.race([backend.pickers().catch(() => null), timeout]);
  };
  const failure = (err: unknown): { status: number; message: string } => {
    if (err instanceof UsageError) return { status: 400, message: err.message };
    if (err instanceof NotFoundError) return { status: 404, message: err.message };
    if (err instanceof JiraError) return { status: 502, message: `Jira: ${err.message}` };
    log(`serve: ${(err as Error).stack ?? String(err)}`);
    return { status: 500, message: `Something went wrong: ${(err as Error).message ?? String(err)}` };
  };

  return async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const method = req.method ?? "GET";
    if (method === "HEAD") heads.add(res);
    try {
      if (url.pathname === "/healthz") return send(res, 200, "text/plain; charset=utf-8", "ok\n");

      if (url.pathname === "/mcp") {
        // Agents send the token in the Authorization header; a browser cookie is not enough here.
        if (!tokenOk(bearer(req))) return json(res, 401, { error: 'Send "Authorization: Bearer <token>".' });
        // Browsers send Origin; a page on another site must not drive this server (DNS rebinding).
        const origin = req.headers.origin;
        if (origin && hostOf(origin) !== req.headers.host)
          return json(res, 403, { error: "Cross-origin requests are not allowed." });
        if (method !== "POST")
          return send(res, 405, "application/json", JSON.stringify({ error: "Use POST." }), { Allow: "POST" });
        const body = await readBody(req);
        let msg: unknown;
        try {
          msg = JSON.parse(body);
        } catch {
          return json(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error: not valid JSON." },
          });
        }
        const batch = Array.isArray(msg) ? msg : [msg];
        const out = (await Promise.all(batch.map((m) => mcp.handle(m)))).filter((r) => r !== null);
        if (!out.length) return send(res, 202, "text/plain", "");
        return json(res, 200, Array.isArray(msg) ? out : out[0]);
      }

      if (method !== "GET" && method !== "HEAD")
        return send(res, 405, "text/plain; charset=utf-8", "Method not allowed\n", { Allow: "GET, HEAD" });

      // Opening the printed link once stores the token in a cookie and removes it from the address.
      const queryToken = url.searchParams.get("token");
      if (queryToken !== null) {
        if (!tokenOk(queryToken)) return html(res, 401, signInPage("That access token is not right."));
        url.searchParams.delete("token");
        const cookie = `${COOKIE}=${encodeURIComponent(o.token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure ? "; Secure" : ""}`;
        return send(res, 303, "text/plain; charset=utf-8", "", {
          Location: url.pathname + (url.search || ""),
          "Set-Cookie": cookie,
        });
      }
      const authed = tokenOk(cookieToken(req)) || tokenOk(bearer(req));
      const api = url.pathname.startsWith("/api/");
      if (!authed)
        return api
          ? json(res, 401, { error: "Needs the access token: ?token=..., the cookie, or Authorization: Bearer." })
          : html(res, 401, signInPage());

      if (url.pathname === "/api/diff") {
        const q = url.searchParams;
        // The names --format takes: md and htm too.
        const given = (q.get("format") ?? "json").toLowerCase();
        const format = given === "md" ? "markdown" : given === "htm" ? "html" : given;
        try {
          const kind = Object.hasOwn(REPORT_FORMATS, format) ? REPORT_FORMATS[format]! : null;
          if (!kind) throw new UsageError(`Unknown format "${q.get("format")}". Use json, markdown or html.`);
          const { report: r, extras } = await report(argsFromQuery(q));
          // download=1: a file, named only from the scope titles (reduced to safe characters) and the days.
          const file = ["1", "true", "on", "yes"].includes((q.get("download") ?? "").toLowerCase())
            ? { "Content-Disposition": `attachment; filename="${downloadName(r, kind.ext)}"` }
            : undefined;
          return send(res, 200, kind.type, renderReport(format, r, extras, textLinesOf(q)), file);
        } catch (err) {
          const f = failure(err);
          return json(res, f.status, { error: f.message });
        }
      }
      if (url.pathname === "/api/briefing") {
        const q = url.searchParams;
        const format = (q.get("format") ?? "text").toLowerCase();
        try {
          if (!["json", "text"].includes(format))
            throw new UsageError(`Unknown format "${q.get("format")}". Use text or json.`);
          const limit = briefingLimit(q.get("limit"));
          // The same report as /api/diff, from the same cache.
          const { report: r } = await report(argsFromQuery(q));
          if (format === "json") return json(res, 200, briefingJson(r, limit));
          return send(res, 200, "text/plain; charset=utf-8", briefingText(r, limit));
        } catch (err) {
          const f = failure(err);
          return json(res, f.status, { error: f.message });
        }
      }
      if (url.pathname === "/api/unplanned") {
        const q = url.searchParams;
        const format = (q.get("format") ?? "text").toLowerCase();
        try {
          if (!["json", "text"].includes(format))
            throw new UsageError(`Unknown format "${q.get("format")}". Use text or json.`);
          const limit = q.has("limit") ? briefingLimit(q.get("limit")) : UNPLANNED_LIMIT;
          // The same report as /api/diff, from the same cache.
          const { report: r } = await report(argsFromQuery(q));
          if (format === "json") return json(res, 200, unplannedJson(r));
          return send(res, 200, "text/plain; charset=utf-8", unplannedToolText(r, limit));
        } catch (err) {
          const f = failure(err);
          return json(res, f.status, { error: f.message });
        }
      }
      if (url.pathname === "/api/explain") {
        const q = url.searchParams;
        const format = (q.get("format") ?? "json").toLowerCase();
        try {
          if (!["json", "text"].includes(format))
            throw new UsageError(`Unknown format "${q.get("format")}". Use json or text.`);
          const key = q.get("key")?.trim();
          if (!key) throw new UsageError("Give the issue key: /api/explain?key=APP-311&board=42.");
          const x = await explain(key, argsFromQuery(q));
          // The text for agents, then any warnings as "warning ..." lines (as jira_explain's second block).
          if (format === "text")
            return send(
              res,
              200,
              "text/plain; charset=utf-8",
              explainText(x.explanation) + x.warnings.map((w) => `warning ${sanitize(w, true)}\n`).join(""),
            );
          return json(res, 200, explainJson(x.explanation, x.tz, x.warnings));
        } catch (err) {
          const f = failure(err);
          return json(res, f.status, { error: f.message });
        }
      }
      if (url.pathname === "/api/flow") {
        const q = url.searchParams;
        const format = (q.get("format") ?? "json").toLowerCase();
        try {
          if (!["json", "text"].includes(format))
            throw new UsageError(`Unknown format "${q.get("format")}". Use json or text.`);
          const x = await flow(argsFromQuery(q));
          if (format === "text")
            return send(
              res,
              200,
              "text/plain; charset=utf-8",
              columnFlowText(x.flows) + x.warnings.map((w) => `warning ${sanitize(w, true)}\n`).join(""),
            );
          return json(res, 200, columnFlowJson(x.flows, x.tz, x.warnings));
        } catch (err) {
          const f = failure(err);
          return json(res, f.status, { error: f.message });
        }
      }
      if (url.pathname === "/api/weekly") {
        const q = url.searchParams;
        const given = (q.get("format") ?? "text").toLowerCase();
        const format = given === "md" ? "markdown" : given;
        try {
          if (!["text", "json", "markdown"].includes(format))
            throw new UsageError(`Unknown format "${q.get("format")}". Use text, json or markdown.`);
          const r = await weekly(argsFromQuery(q));
          if (format === "json") return json(res, 200, weeklyJson(r));
          if (format === "markdown") return send(res, 200, "text/markdown; charset=utf-8", weeklyMarkdown(r));
          return send(res, 200, "text/plain; charset=utf-8", weeklyText(r));
        } catch (err) {
          const f = failure(err);
          return json(res, f.status, { error: f.message });
        }
      }
      if (url.pathname === "/api/blocked") {
        const q = url.searchParams;
        const format = (q.get("format") ?? "json").toLowerCase();
        try {
          if (!["json", "text"].includes(format))
            throw new UsageError(`Unknown format "${q.get("format")}". Use json or text.`);
          const x = await blocked(argsFromQuery(q));
          if (format === "text")
            return send(
              res,
              200,
              "text/plain; charset=utf-8",
              blockedText(x.scopes) + x.warnings.map((w) => `warning ${sanitize(w, true)}\n`).join(""),
            );
          return json(res, 200, blockedJson(x.scopes, x.tz, x.warnings));
        } catch (err) {
          const f = failure(err);
          return json(res, f.status, { error: f.message });
        }
      }
      if (url.pathname === "/api/epics") {
        const q = url.searchParams;
        const format = (q.get("format") ?? "json").toLowerCase();
        try {
          if (!["json", "text"].includes(format))
            throw new UsageError(`Unknown format "${q.get("format")}". Use json or text.`);
          const x = await epics(argsFromQuery(q));
          if (format === "text")
            return send(
              res,
              200,
              "text/plain; charset=utf-8",
              epicsText(x.scopes, x.dueTz) + x.warnings.map((w) => `warning ${sanitize(w, true)}\n`).join(""),
            );
          return json(res, 200, epicsJson(x.scopes, x.tz, x.dueTz, x.warnings));
        } catch (err) {
          const f = failure(err);
          return json(res, f.status, { error: f.message });
        }
      }
      if (url.pathname === "/api/pace") {
        const q = url.searchParams;
        const format = (q.get("format") ?? "text").toLowerCase();
        try {
          if (!["json", "text"].includes(format))
            throw new UsageError(`Unknown format "${q.get("format")}". Use text or json.`);
          const x = await pace(argsFromQuery(q), paceAsk(q));
          if (format === "text")
            return send(
              res,
              200,
              "text/plain; charset=utf-8",
              paceText(x.scopes, x.dueTz) + x.warnings.map((w) => `warning ${sanitize(w, true)}\n`).join(""),
            );
          return json(res, 200, paceJson(x.scopes, x.tz, x.dueTz, x.warnings));
        } catch (err) {
          const f = failure(err);
          return json(res, f.status, { error: f.message });
        }
      }
      if (api) {
        const name = url.pathname.slice(5);
        if (!LOOKUPS.includes(name)) return json(res, 404, { error: `Unknown list. Lists: ${LOOKUPS.join(", ")}.` });
        try {
          const q = url.searchParams;
          const args: DiffArgs = {
            project: q.getAll("project"),
            details: q.get("details") === "1" || undefined,
            all: q.get("all") === "1" || undefined,
          };
          return json(res, 200, await backend.lookup(name, args, q.get("name") ? [q.get("name")!] : []));
        } catch (err) {
          const f = failure(err);
          return json(res, f.status, { error: f.message });
        }
      }

      if (url.pathname === "/explain") {
        const q = url.searchParams;
        const args = argsFromQuery(q);
        const key = q.get("key")?.trim() ?? "";
        const form = explainForm(key, q);
        try {
          if (!key) throw new UsageError("Give the issue key of the card to explain, e.g. APP-311.");
          const x = await explain(key, args);
          const scope = queryFromArgs(explainArgs(args)).toString();
          return html(
            res,
            200,
            renderExplainPage(x.explanation, {
              tz: x.tz,
              asNow: !(args.until ?? "").trim() || args.until!.trim().toLowerCase() === "now",
              warnings: x.warnings,
              reportHref: scope ? `/?${scope}` : "/",
              apiHref: `/api/explain?${explainQuery(x.explanation.key, args)}`,
              controls: form,
            }),
          );
        } catch (err) {
          const f = failure(err);
          return html(
            res,
            f.status,
            renderPage({
              title: "Jira diff: where the time went",
              controls: form,
              body: `<p class="error" role="alert">${esc(f.message, true)}</p>`,
            }),
          );
        }
      }

      if (url.pathname === "/flow") {
        const args = argsFromQuery(url.searchParams);
        const scope = queryFromArgs(explainArgs(args)).toString();
        try {
          const x = await flow(args);
          return html(
            res,
            200,
            renderFlowPage(x.flows, {
              asNow: !(args.until ?? "").trim() || args.until!.trim().toLowerCase() === "now",
              warnings: x.warnings,
              reportHref: scope ? `/?${scope}` : "/",
              apiHref: `/api/flow${scope ? `?${scope}` : ""}`,
            }),
          );
        } catch (err) {
          const f = failure(err);
          return html(
            res,
            f.status,
            renderPage({
              title: "Jira diff: cards per column",
              body: `<p class="error" role="alert">${esc(f.message, true)}</p><p><a href="${esc(scope ? `/?${scope}` : "/", true)}">Back to the report</a></p>`,
            }),
          );
        }
      }

      if (url.pathname === "/weekly") {
        const args = argsFromQuery(url.searchParams);
        const scope = queryFromArgs({ ...args, since: undefined }).toString();
        try {
          const r = await weekly(args);
          return html(
            res,
            200,
            renderWeeklyPage(r, {
              reportHref: `/?${queryFromArgs(weeklyArgs(args))}`,
              apiHref: `/api/weekly${scope ? `?${scope}` : ""}`,
            }),
          );
        } catch (err) {
          const f = failure(err);
          return html(
            res,
            f.status,
            renderPage({
              title: "Jira diff: weekly summary",
              body: `<p class="error" role="alert">${esc(f.message, true)}</p><p><a href="/">Start page</a></p>`,
            }),
          );
        }
      }

      if (url.pathname === "/blocked") {
        const args = argsFromQuery(url.searchParams);
        const scope = queryFromArgs(explainArgs(args)).toString();
        try {
          const x = await blocked(args);
          return html(
            res,
            200,
            renderBlockedPage(x.scopes, {
              asNow: !(args.until ?? "").trim() || args.until!.trim().toLowerCase() === "now",
              tz: x.tz,
              warnings: x.warnings,
              reportHref: scope ? `/?${scope}` : "/",
              apiHref: `/api/blocked${scope ? `?${scope}` : ""}`,
              explainHref: (key) => `/explain?${explainQuery(key, args)}`,
            }),
          );
        } catch (err) {
          const f = failure(err);
          return html(
            res,
            f.status,
            renderPage({
              title: "Jira diff: blocked time",
              body: `<p class="error" role="alert">${esc(f.message, true)}</p><p><a href="${esc(scope ? `/?${scope}` : "/", true)}">Back to the report</a></p>`,
            }),
          );
        }
      }

      if (url.pathname === "/pace") {
        const args = argsFromQuery(url.searchParams);
        const ask = paceAsk(url.searchParams);
        const scope = queryFromArgs(flowArgs(args));
        const asked = new URLSearchParams(scope);
        for (const b of ask.by ?? []) asked.append("by", b);
        for (const c of ask.cards ?? []) asked.append("cards", c);
        try {
          const x = await pace(args, ask);
          return html(
            res,
            200,
            renderPacePage(x.scopes, {
              tz: x.tz,
              dueTz: x.dueTz,
              warnings: x.warnings,
              reportHref: scope.toString() ? `/?${scope}` : "/",
              apiHref: `/api/pace${asked.toString() ? `?${asked}` : ""}`,
              query: scope,
              ...(ask.by ? { by: ask.by.join(",") } : {}),
              ...(ask.cards ? { cards: ask.cards.join(",") } : {}),
            }),
          );
        } catch (err) {
          const f = failure(err);
          return html(
            res,
            f.status,
            renderPage({
              title: "Jira diff: pace",
              body: `<p class="error" role="alert">${esc(f.message, true)}</p><p><a href="${esc(scope.toString() ? `/pace?${scope}` : "/pace", true)}">Ask again</a> · <a href="${esc(scope.toString() ? `/?${scope}` : "/", true)}">Back to the report</a></p>`,
            }),
          );
        }
      }

      if (url.pathname === "/epics") {
        const args = argsFromQuery(url.searchParams);
        const scope = queryFromArgs(epicsArgs(args)).toString();
        try {
          const x = await epics(args);
          return html(
            res,
            200,
            renderEpicsPage(x.scopes, {
              tz: x.tz,
              dueTz: x.dueTz,
              warnings: x.warnings,
              reportHref: scope ? `/?${scope}` : "/",
              apiHref: `/api/epics${scope ? `?${scope}` : ""}`,
              explainHref: (key) => `/explain?${explainQuery(key, args)}`,
            }),
          );
        } catch (err) {
          const f = failure(err);
          return html(
            res,
            f.status,
            renderPage({
              title: "Jira diff: risk per epic",
              body: `<p class="error" role="alert">${esc(f.message, true)}</p><p><a href="${esc(scope ? `/?${scope}` : "/", true)}">Back to the report</a></p>`,
            }),
          );
        }
      }

      if (url.pathname !== "/")
        return html(
          res,
          404,
          renderPage({ title: "Not found", body: `<p>Nothing here. <a href="/">Start page</a></p>` }),
        );

      // The form's "Since my last visit" button: the same report address as typing since=last-visit.
      if (url.searchParams.has("lastVisit")) {
        const q = new URLSearchParams(
          [...url.searchParams].filter(([k, v]) => v && k !== "lastVisit" && k !== "since"),
        );
        q.set("since", "last-visit");
        return send(res, 303, "text/plain; charset=utf-8", "", { Location: `/?${q}` });
      }
      const args = argsFromQuery(url.searchParams);
      const p = await pickers();
      if (!hasScope(args) && !o.config.defaultView) {
        const viewLinks = views.length
          ? `<h2>Saved views</h2><ul>${views.map((v) => `<li><a href="/?view=${encodeURIComponent(v)}">${esc(v, true)}</a></li>`).join("")}</ul>`
          : "";
        return html(
          res,
          200,
          renderPage({
            title: "Jira diff",
            lead: "Choose a board, saved filter or project, and a time window.",
            controls: controlsHtml(args, p, views, true),
            body: viewLinks,
          }),
        );
      }
      try {
        // since=last-visit (in the query or the view): the window starts where this browser's last
        // such report of this scope ended. A reload within the grace time shows the same window again.
        let sinceSpec: string | undefined;
        let untilSpec: string | undefined;
        try {
          ({ sinceSpec, untilSpec } = settingsFrom(args, o.config, false));
        } catch {
          sinceSpec = args.since; // An unknown view: the report below says so.
        }
        const lastVisit = isLastVisit(sinceSpec);
        const now = Date.now();
        const key = scopeKey(args);
        const seen = lastVisit ? readSeen(req.headers.cookie, now) : [];
        const last = seen.find((s) => s.key === key);
        const reload = last !== undefined && now - last.to < LAST_VISIT_GRACE;
        if (lastVisit && !["", "now"].includes((untilSpec ?? "").trim().toLowerCase())) {
          throw new UsageError('since "last-visit" counts to now: leave "To" empty.');
        }
        const reportArgs = lastVisit
          ? {
              ...args,
              since: last ? new Date(reload ? last.from : last.to).toISOString() : "24h",
              until: "now",
              to: undefined,
            }
          : args;
        const { report: r, extras } = await report(reportArgs);
        const headers: Record<string, string> = {};
        let note = "";
        if (lastVisit) {
          const tz = r.window.timezone;
          // The window before the one shown, so a visit after the grace time does not lose it.
          const before = !last
            ? null
            : reload
              ? last.prev === undefined
                ? null
                : [last.prev, last.from]
              : [last.from, last.to];
          let link = "";
          if (before) {
            const q = new URLSearchParams(url.searchParams);
            q.set("since", new Date(before[0]!).toISOString());
            q.set("until", new Date(before[1]!).toISOString());
            link = `<p class="win"><a class="prev" href="/?${esc(q.toString(), true)}">Previous: ${esc(`${formatDateTime(before[0]!, tz, false)} → ${formatDateTime(before[1]!, tz, false)}`, true)}</a></p>`;
          }
          note = last
            ? `<p class="win">Since your last visit (${esc(formatDateTime(r.window.since, tz, false), true)}).</p>${link}`
            : `<p class="win">No recent visit remembered for this scope in this browser, so this shows the last 24 hours.</p>`;
          // A HEAD request or a prefetch is not a visit: the user has not seen the report.
          const prefetch = /prefetch|prerender/i.test(
            `${req.headers["sec-purpose"] ?? ""} ${req.headers.purpose ?? ""}`,
          );
          if (!reload && method === "GET" && !prefetch) {
            headers["Set-Cookie"] = seenCookie(
              [
                { key, from: r.window.since, to: r.window.until, prev: last?.from },
                ...seen.filter((s) => s.key !== key),
              ],
              secure,
            );
          }
        }
        const textLines = textLinesOf(url.searchParams);
        const page = renderHtml(r, {
          context: 2,
          maxRows: textLines ?? 60,
          brief: false,
          extras,
          // The download links ask for this report's own options (last-visit resolved to its start).
          controls: note + controlsHtml(args, p, views, false) + downloadControl(reportArgs, textLines),
          explainHref: (key) => `/explain?${explainQuery(key, args)}`,
          flowHref: flowHref(args),
          blockedHref: blockedHref(args),
          ...(epicsHref(args) ? { epicsHref: epicsHref(args)! } : {}),
        });
        return send(res, 200, "text/html; charset=utf-8", page, headers);
      } catch (err) {
        const f = failure(err);
        return html(
          res,
          f.status,
          renderPage({
            title: "Jira diff",
            controls: controlsHtml(args, p, views, true),
            body: `<p class="error" role="alert">${esc(f.message, true)}</p>`,
          }),
        );
      }
    } catch (err) {
      const f = failure(err);
      if (!res.headersSent) send(res, f.status, "text/plain; charset=utf-8", `${f.message}\n`);
    }
  };
}

/** The flow chart's options: an explanation's without working time, as the chart counts calendar days. */
export function flowArgs(a: DiffArgs): DiffArgs {
  const { "working-days": _d, "working-hours": _h, "working-tz": _z, ...rest } = explainArgs(a);
  return rest;
}

/** The flow chart's address for a report's options: the scope, until, the zone and the history; no bare "?" without them. */
export function flowHref(a: DiffArgs): string {
  const q = queryFromArgs(flowArgs(a)).toString();
  return q ? `/flow?${q}` : "/flow";
}

/** The blocked view's address for a report's options: the scope, until, the zone, the history and working time. */
export function blockedHref(a: DiffArgs): string {
  const q = queryFromArgs(explainArgs(a)).toString();
  return q ? `/blocked?${q}` : "/blocked";
}

/** The epics view's options: an explanation's, and the stalled rule's days. */
export function epicsArgs(a: DiffArgs): DiffArgs {
  return { ...explainArgs(a), "stalled-days": a["stalled-days"] };
}

/** The epics view's address for a report's options; none for a report that ends before now (the view reads now). */
export function epicsHref(a: DiffArgs): string | undefined {
  const end = (a.until ?? a.to ?? "").trim().toLowerCase();
  if (end && end !== "now") return undefined;
  const q = queryFromArgs(epicsArgs(a)).toString();
  return q ? `/epics?${q}` : "/epics";
}

/** The pace's questions in a query: by and cards, each repeated or comma-separated; empty values left out. */
export function paceAsk(q: URLSearchParams): PaceAsk {
  const many = (k: string): string[] | undefined => {
    const v = q
      .getAll(k)
      .flatMap((x) => x.split(","))
      .map((x) => x.trim())
      .filter(Boolean);
    return v.length ? v : undefined;
  };
  const by = many("by");
  const cards = many("cards");
  return { ...(by ? { by } : {}), ...(cards ? { cards } : {}) };
}

/** The small form on the explain page: another key, with the same scope and options. */
export function explainForm(key: string, q: URLSearchParams): string {
  const keep = [...q]
    .filter(([k, v]) => k !== "key" && v && /^[A-Za-z]+$/.test(k))
    .map(([k, v]) => `<input type="hidden" name="${esc(k, true)}" value="${esc(v, true)}">`)
    .join("");
  return `<form class="xp-key" method="get" action="/explain">${keep}<label>Issue key<input name="key" value="${esc(key, true)}" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="APP-311"></label><button type="submit">Explain</button></form>`;
}

function hostOf(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

function signInPage(problem?: string): string {
  return renderPage({
    title: "Jira diff: sign in",
    body: [
      problem ? `<p class="error" role="alert">${esc(problem, true)}</p>` : "",
      "<p>This page needs the access token. Open the link that <code>jiradiff serve</code> printed when it started (it ends in <code>?token=…</code>). ",
      "The browser then keeps the token in a cookie for 30 days.</p>",
    ].join(""),
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new UsageError("Request body too large."));
        req.destroy();
      } else {
        chunks.push(c);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export interface Running {
  url: string;
  server: Server;
  close(): Promise<void>;
}

/** Start listening. Resolves once the server accepts connections. */
export async function serve(o: ServeOptions): Promise<Running> {
  const handler = createHandler(o);
  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    void handler(req, res);
  };
  const server: Server = o.tls
    ? createHttps({ cert: readFileSync(o.tls.cert), key: readFileSync(o.tls.key) }, listener)
    : createHttp(listener);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.port, o.host, () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : o.port;
  const host = o.host.includes(":") ? `[${o.host}]` : o.host;
  const url = `${o.tls ? "https" : "http"}://${host}:${port}`;
  return { url, server, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
