#!/usr/bin/env bun
// jiradiff: show what changed in Jira between two points in time.

import { parseArgs } from "node:util";
import { collect, collectBoardExtras, type BoardExtras } from "./collect.ts";
import { credentialsFromEnv, loadConfig, type FileConfig, type ViewConfig } from "./config.ts";
import type { DiffContext } from "./diff.ts";
import {
  DEFAULT_EXCLUDE,
  FIELD_GROUPS,
  FieldCatalog,
  PSEUDO_FIELDS,
  GROUP_NAMES,
  makeSelector,
  parseList,
  resolveField,
  selectableFields,
  unknownFieldTokens,
  type FieldGroup,
} from "./fields.ts";
import { didYouMean, suggest } from "./suggest.ts";
import { JiraClient, JiraError } from "./jira.ts";
import {
  boardsListing,
  fieldCatalogListing,
  filtersListing,
  projectsListing,
  renderListing,
  rulesListing,
  statusesListing,
  usersListing,
  versionsListing,
  viewsListing,
  type Listing,
} from "./discover.ts";
import { renderHtml } from "./render/html.ts";
import { renderJson } from "./render/json.ts";
import { renderMarkdown } from "./render/markdown.ts";
import { detectDepth, detectTheme, Painter, type ColorMode } from "./render/ansi.ts";
import { renderText } from "./render/text.ts";
import { renderBoards } from "./render/board.ts";
import { renderVisual } from "./render/visual.ts";
import { runViewer } from "./tui.ts";
import { buildReport, type Mode, type Report } from "./report.ts";
import { resolveScopes, scopeTitle } from "./scope.ts";
import { assertTimeZone, formatDateTime, parseTime } from "./time.ts";
import type { IssueRecord, Scope, StatusInfo } from "./types.ts";

export const VERSION = "0.1.0";

const LOOKUP_COMMANDS = ["boards", "filters", "projects", "versions", "statuses", "users", "fields", "views", "rules"];

const HELP = `jiradiff ${VERSION}: what changed in Jira between two points in time.

Usage
  jiradiff [diff] [scope] [window] [fields] [output]
  jiradiff ui [scope] [window] [fields]   Interactive viewer: issue list and
                                          side-by-side diff; v switches to the
                                          board view (press ? for keys)

Find names and ids (an optional [name] narrows the list; -o md|json works too)
  jiradiff boards [name] [-p <key>] [--details]   for --board   (--details adds each filter's JQL)
  jiradiff filters [name]                         for --filter
  jiradiff projects [name]                        for --project
  jiradiff views                                  for --view    (saved in your config file)
  jiradiff fields [name]                          for --fields / --exclude: every Jira field
  jiradiff fields [scope] [window]                ... only the fields that changed there
  jiradiff versions -p <key> [name] [--all]       fix versions, for --jql / --where
  jiradiff statuses [-p <key>] [name]             statuses, for --jql / --where
  jiradiff users <name>                           account ids, for --jql / --where
  jiradiff rules                                  the "needs attention" rules

Scope (repeat or comma-separate; combine freely)
  -b, --board <id|name>     Board. Uses the board's filter and its columns
  -F, --filter <id|name>    Saved filter
  -p, --project <key|name>  Project
  -q, --jql <jql>           Any JQL
  -w, --where <jql>         Extra JQL for every scope, e.g. "assignee = currentUser()"
      --view <name>         Saved view from the config file

Window (the diff is from --since to --until)
  -s, --since <time>        Start ("B"). Default: 24h before --until
  -u, --until <time>        End ("A"). Default: now
                            Times: now, 24h, 3d, 2w, yesterday, today, monday,
                            2026-11-25, "2026-11-25 09:00", 2026-11-25T09:00:00Z.
                            Relative --since values count back from --until.
      --tz <zone>           Time zone to read and show times. Default: config,
                            then the API user's Jira profile time zone

Fields (names, ids, cf[123], globs like "Date-In*", or groups)
  -f, --fields <list>       Show only these, e.g. status,assignee,duedate,@people
  -x, --exclude <list>      Hide these
      --all-fields          Also show the noisy fields hidden by default
                            (${DEFAULT_EXCLUDE.join(", ")})
      --ignore-bots         Hide changes made by apps (Automation, integrations)
      --show-reverted       Show fields that changed and went back to the start value
  Groups: ${Object.keys(FIELD_GROUPS).map((g) => `@${g}`).join(" ")}
  Pseudo-fields: created (new issues), comment, scope (joined / left a scope)

Output
  -o, --format <f>          text (default), markdown (md), json, html (one
                            page with the diff and the board; fits phones,
                            tablets and desktops)
  -d, --display <d>         How text output looks:
                              split    before | after, side by side
                              unified  before above after
                              compact  one line per change
                              board    the board's columns and cards, with
                                       new, moved, changed and gone cards
                              auto     split or unified on a terminal (by
                                       width), compact in a pipe (default)
      --all-cards           Board view: also show unchanged cards (dimmed),
                            not only their count per column
      --color <when>        auto (default), always (for less -R), never
      --theme <t>           dark (default) or light terminal background
      --width <n>           Line width (default: the terminal width, else 120)
      --log                 Every change in time order, instead of the net change
      --brief               Summary and "needs attention" only
      --text-lines <n>      Lines shown per long text field (default 4 compact,
                            30 split / unified)
      --max-issues <n>      Issue limit per scope (default 2000)
      --no-color            No ANSI colours (also NO_COLOR=1)
      --config <path>       Config file (default ./jiradiff.json, then
                            ~/.config/jiradiff/config.json)
  -v, --verbose             Log API requests to stderr
  -h, --help, --version

Credentials (environment): ATLASSIAN_BASE_URL, ATLASSIAN_API_USERNAME,
ATLASSIAN_API_TOKEN (or TWG_SITE, TWG_USER, TWG_TOKEN). With Doppler:
  doppler run --project tools --config atlassian -- jiradiff --board 42

Examples
  jiradiff --board "Team Board" --project SUP
  jiradiff --filter AIOUT --filter "API2 Project Filter"
  jiradiff boards -p SQUAD
  jiradiff -b 42 --since monday --fields @workflow,@people,duedate
  jiradiff ui -b 42 --since monday
  jiradiff -b 42 --display board
  jiradiff -b 42 --format html > today.html
  jiradiff -b 42 --display split --color always | less -R
  jiradiff -p APP --since 2026-11-01 --until 2026-11-08 --format md
  jiradiff -b 42 --format json --ignore-bots > diff.json
`;

class UsageError extends Error {}

const OPTIONS = {
  board: { type: "string", short: "b", multiple: true },
  filter: { type: "string", short: "F", multiple: true },
  project: { type: "string", short: "p", multiple: true },
  jql: { type: "string", short: "q", multiple: true },
  where: { type: "string", short: "w" },
  view: { type: "string" },
  since: { type: "string", short: "s" },
  from: { type: "string" },
  until: { type: "string", short: "u" },
  to: { type: "string" },
  tz: { type: "string" },
  fields: { type: "string", short: "f", multiple: true },
  exclude: { type: "string", short: "x", multiple: true },
  "all-fields": { type: "boolean" },
  "ignore-bots": { type: "boolean" },
  "show-reverted": { type: "boolean" },
  format: { type: "string", short: "o" },
  display: { type: "string", short: "d" },
  "all-cards": { type: "boolean" },
  color: { type: "string" },
  theme: { type: "string" },
  width: { type: "string" },
  log: { type: "boolean" },
  brief: { type: "boolean" },
  "text-lines": { type: "string" },
  "max-issues": { type: "string" },
  "no-color": { type: "boolean" },
  config: { type: "string" },
  verbose: { type: "boolean", short: "v" },
  details: { type: "boolean" },
  all: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

type Args = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

type Format = "text" | "markdown" | "json" | "html";
type Display = "auto" | "split" | "unified" | "compact" | "board";

function parseDisplay(v: string | undefined): Display {
  const d = (v ?? "auto").toLowerCase();
  if (d === "auto") return "auto";
  if (["split", "side-by-side", "sbs", "side"].includes(d)) return "split";
  if (["unified", "inline", "stacked"].includes(d)) return "unified";
  if (["compact", "list"].includes(d)) return "compact";
  if (["board", "kanban"].includes(d)) return "board";
  throw new UsageError(`Unknown --display "${v}". Use split, unified, compact, board or auto.`);
}

function parseColor(args: Args): ColorMode {
  if (args["no-color"]) return "never";
  const c = (args.color ?? "auto").toLowerCase();
  if (c === "auto" || c === "always" || c === "never") return c;
  throw new UsageError(`Unknown --color "${args.color}". Use auto, always or never.`);
}

function themeArg(args: Args, config: FileConfig): "dark" | "light" {
  const t = args.theme ?? config.theme;
  if (t !== undefined && t !== "dark" && t !== "light") throw new UsageError(`Unknown --theme "${t}". Use dark or light.`);
  return detectTheme(t);
}

function parseFormat(v: string | undefined): Format {
  const f = (v ?? "text").toLowerCase();
  if (f === "text" || f === "txt") return "text";
  if (f === "markdown" || f === "md") return "markdown";
  if (f === "json") return "json";
  if (f === "html" || f === "htm") return "html";
  throw new UsageError(`Unknown --format "${v}". Use text, markdown, json or html.`);
}

function positiveInt(v: string | undefined, name: string, dflt: number): number {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${name} needs a whole number, got "${v}".`);
  return n;
}

interface Settings {
  view: ViewConfig;
  scopeArgs: { boards: Array<string | number>; filters: Array<string | number>; projects: string[]; jqls: string[]; where?: string };
  include: string[] | null;
  exclude: string[];
  defaultExclude: string[];
  sinceSpec?: string;
  untilSpec?: string;
  tz?: string;
  ignoreBots: boolean;
  showReverted: boolean;
  mode: Mode;
  display: Display;
}

function settingsFrom(args: Args, config: FileConfig, needScope: boolean): Settings {
  const cliScope = {
    boards: parseList(args.board),
    filters: parseList(args.filter),
    projects: parseList(args.project),
    jqls: args.jql ?? [],
  };
  const hasCliScope = cliScope.boards.length + cliScope.filters.length + cliScope.projects.length + cliScope.jqls.length > 0;
  const viewName = args.view ?? (hasCliScope ? undefined : config.defaultView);
  let view: ViewConfig = {};
  if (viewName) {
    const v = config.views?.[viewName];
    if (!v) {
      const names = Object.keys(config.views ?? {});
      const close = suggest(viewName, names, (n) => [n]);
      throw new UsageError(
        `No view "${viewName}" in the config file.${close.length ? didYouMean(close) : names.length ? ` Views: ${names.join(", ")}.` : " The file has no views."} Run "jiradiff views" to list them.`,
      );
    }
    view = v;
  }
  const scopeArgs = hasCliScope
    ? { ...cliScope, where: args.where ?? view.where }
    : {
        boards: view.boards ?? [],
        filters: view.filters ?? [],
        projects: view.projects ?? [],
        jqls: view.jql === undefined ? [] : Array.isArray(view.jql) ? view.jql : [view.jql],
        where: args.where ?? view.where,
      };
  if (needScope && !scopeArgs.boards.length && !scopeArgs.filters.length && !scopeArgs.projects.length && !scopeArgs.jqls.length) {
    throw new UsageError("Choose what to diff: --board, --filter, --project or --jql (or set defaultView in the config file). See jiradiff --help.");
  }
  const include = args.fields ? parseList(args.fields) : view.fields ?? null;
  return {
    view,
    scopeArgs,
    include: include && include.length ? include : null,
    exclude: [...(config.exclude ?? []), ...(view.exclude ?? []), ...parseList(args.exclude)],
    defaultExclude: args["all-fields"] ? [] : DEFAULT_EXCLUDE,
    sinceSpec: args.since ?? args.from ?? view.since,
    untilSpec: args.until ?? args.to ?? view.until,
    tz: args.tz ?? config.timezone,
    ignoreBots: Boolean(args["ignore-bots"] ?? view.ignoreBots ?? config.ignoreBots ?? false),
    showReverted: Boolean(args["show-reverted"]),
    mode: args.log ? "log" : view.mode ?? "net",
    display: parseDisplay(args.display ?? view.display ?? config.display),
  };
}

function timeArg(spec: string, base: number, tz: string): number {
  try {
    return parseTime(spec, base, tz);
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

function resolveWindow(s: Settings, tz: string, now: number, warnings: string[]): { since: number; until: number } {
  const until = timeArg(s.untilSpec ?? "now", now, tz);
  // Durations and calendar words in --since count back from --until; "now" is always the current time.
  const sinceSpec = s.sinceSpec?.trim().toLowerCase() === "now" ? undefined : s.sinceSpec;
  let since = s.sinceSpec ? (sinceSpec ? timeArg(sinceSpec, until, tz) : now) : until - 24 * 3_600_000;
  let end = until;
  if (since > end) {
    [since, end] = [end, since];
    warnings.push("--since was later than --until; the two were swapped.");
  }
  if (end > now) end = now;
  if (since === end) throw new UsageError("The window is empty: --since and --until are the same time.");
  return { since, until: end };
}

interface Loaded {
  client: JiraClient;
  tz: string;
  scopes: Scope[];
  issues: IssueRecord[];
  warnings: string[];
  ctx: DiffContext;
  now: number;
  settings: Settings;
}

async function load(args: Args, config: FileConfig, log: (s: string) => void): Promise<Loaded> {
  const settings = settingsFrom(args, config, true);
  const client = new JiraClient(credentialsFromEnv(), { log: args.verbose ? log : undefined });
  const now = Date.now();
  const me = await client.myself();
  const tz = assertTimeZone(settings.tz ?? me.timeZone ?? "UTC");
  const warnings: string[] = [];
  const { since, until } = resolveWindow(settings, tz, now, warnings);

  const [fieldList, statusList, priorities, scopes] = await Promise.all([
    client.fields(),
    client.statuses(),
    client.priorities(),
    resolveScopes(client, settings.scopeArgs),
  ]);
  if (args.verbose) {
    log(`Window ${formatDateTime(since, tz)} → ${formatDateTime(until, tz)} (${tz}); Jira profile zone ${me.timeZone}`);
    for (const s of scopes) log(`Scope ${s.id}: ${s.jql}`);
  }
  const collected = await collect(client, scopes, { since, until, jiraTimeZone: me.timeZone || "UTC", maxIssues: positiveInt(args["max-issues"], "--max-issues", 2000) });
  warnings.push(...collected.warnings);

  const fieldsKnown = selectableFields(fieldList);
  for (const [flag, tokens] of [["--fields", settings.include ?? []], ["--exclude", settings.exclude]] as const) {
    for (const u of unknownFieldTokens([...tokens], fieldsKnown)) {
      const what = u.token.startsWith("@") ? `is not a field group (groups: ${GROUP_NAMES.map((g) => `@${g}`).join(" ")}).` : "matches no field.";
      warnings.push(`${flag} "${u.token}" ${what}${didYouMean(u.suggestions)} Search with: jiradiff fields ${u.token.replace(/^@|\*/g, "")}`);
    }
  }

  const ctx: DiffContext = {
    since,
    until,
    timezone: tz,
    catalog: new FieldCatalog(fieldList),
    selector: makeSelector({ include: settings.include, exclude: settings.exclude, defaultExclude: settings.defaultExclude }),
    statuses: new Map<string, StatusInfo>(statusList.map((s) => [s.id, s])),
    priorityOrder: priorities.map((p) => p.id),
    scopes,
    ignoreBots: settings.ignoreBots,
    showReverted: settings.showReverted,
    untilIsNow: until >= now,
    me: me.accountId,
  };
  return { client, tz, scopes, issues: collected.issues, warnings, ctx, now, settings };
}

interface LoadedReport {
  report: Report;
  settings: Settings;
  /** Fetches what the board view needs: counts per column, or every card with --all-cards. */
  boardExtras: () => Promise<BoardExtras>;
}

async function loadReport(args: Args, config: FileConfig, log: (s: string) => void): Promise<LoadedReport> {
  const l = await load(args, config, log);
  const report = buildReport({
    site: l.client.baseUrl,
    mode: l.settings.mode,
    ctx: l.ctx,
    issues: l.issues,
    warnings: l.warnings,
    fields: { include: l.settings.include, exclude: l.settings.exclude },
    now: l.now,
  });
  const boardExtras = async (): Promise<BoardExtras> => {
    const extras = await collectBoardExtras(l.client, l.scopes, {
      allCards: Boolean(args["all-cards"]),
      maxIssues: positiveInt(args["max-issues"], "--max-issues", 2000),
      untilIsNow: l.ctx.untilIsNow,
    });
    report.warnings.push(...extras.warnings);
    return extras;
  };
  return { report, settings: l.settings, boardExtras };
}

async function runDiff(args: Args, config: FileConfig, out: (s: string) => void, log: (s: string) => void): Promise<void> {
  const format = parseFormat(args.format);
  parseDisplay(args.display);
  const colorMode = parseColor(args);
  const theme = themeArg(args, config);
  const width = args.width === undefined ? undefined : Math.max(40, positiveInt(args.width, "--width", 120));
  const { report, settings, boardExtras } = await loadReport(args, config, log);
  const brief = Boolean(args.brief);
  if (format === "json") return out(renderJson(report));
  if (format === "html") {
    const extras = brief || report.mode === "log" ? undefined : await boardExtras();
    return out(renderHtml(report, { context: 2, maxRows: Math.max(1, positiveInt(args["text-lines"], "--text-lines", 60)), brief, extras }));
  }
  if (format === "markdown") return out(renderMarkdown(report, { brief, textLines: positiveInt(args["text-lines"], "--text-lines", 4) }));

  const isTTY = Boolean(process.stdout.isTTY);
  const w = width ?? (process.stdout.columns || 120);
  const display = settings.display === "auto" ? (isTTY ? (w >= 110 ? "split" : "unified") : "compact") : settings.display;
  const painter = new Painter(detectDepth(colorMode, isTTY), theme);
  if (display === "compact" || (display === "board" && report.mode === "log")) {
    out(renderText(report, { color: painter.on, brief, textLines: positiveInt(args["text-lines"], "--text-lines", 4), width: w }));
  } else if (display === "board") {
    const extras = brief ? undefined : await boardExtras();
    out(renderBoards(report, painter, { width: w, brief, extras }));
  } else {
    const maxRows = positiveInt(args["text-lines"], "--text-lines", 30);
    out(renderVisual(report, painter, { width: w, split: display === "split", brief, context: 2, maxRows: Math.max(1, maxRows) }));
  }
}

async function runUi(args: Args, config: FileConfig, log: (s: string) => void): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new UsageError("jiradiff ui needs an interactive terminal. To print the visual diff instead, use --display split (or unified).");
  }
  if (args.log) throw new UsageError("jiradiff ui shows the net change per field; --log is not available there.");
  parseDisplay(args.display);
  const colorMode = parseColor(args);
  const theme = themeArg(args, config);
  log("Reading changes from Jira…");
  const { report, settings, boardExtras } = await loadReport(args, config, log);
  const extras = await boardExtras();
  const split = settings.display === "split" ? true : settings.display === "unified" ? false : null;
  const maxRows = positiveInt(args["text-lines"], "--text-lines", 400);
  await runViewer(report, new Painter(detectDepth(colorMode, true), theme), {
    split,
    context: 3,
    maxRows: Math.max(1, maxRows),
    mode: settings.display === "board" ? "board" : "diff",
    extras,
  });
  for (const w of report.warnings) log(`Warning: ${w}`);
}

async function runChangedFields(args: Args, config: FileConfig, nameFilter: string | undefined, log: (s: string) => void): Promise<Listing> {
  const l = await load(args, config, log);
  type Stat = { field: string; fieldId: string | null; group: FieldGroup; changes: number; issues: number; shown: boolean };
  const stats = new Map<string, Stat & { issueIds: Set<string> }>();
  for (const issue of l.issues) {
    for (const h of issue.histories) {
      if (h.at <= l.ctx.since || h.at > l.ctx.until) continue;
      if (l.ctx.ignoreBots && h.author.isBot) continue;
      for (const item of h.items) {
        const ref = resolveField(item, l.ctx.catalog);
        const s = stats.get(ref.key) ?? { field: ref.name, fieldId: ref.fieldId ?? null, group: ref.group, changes: 0, issues: 0, shown: l.ctx.selector(ref), issueIds: new Set<string>() };
        s.changes++;
        s.issueIds.add(issue.id);
        stats.set(ref.key, s);
      }
    }
  }
  const comments = l.issues.flatMap((i) => i.comments.filter((c) => c.created > l.ctx.since && c.created <= l.ctx.until && !(l.ctx.ignoreBots && c.author.isBot)).map(() => i.id));
  const rows: Stat[] = [...stats.values()].map(({ issueIds, ...s }) => ({ ...s, issues: issueIds.size }));
  if (comments.length) rows.push({ field: "Comment", fieldId: null, group: "content", changes: comments.length, issues: new Set(comments).size, shown: l.ctx.selector(PSEUDO_FIELDS.comment) });
  const list = rows
    .filter((r) => !nameFilter || r.field.toLowerCase().includes(nameFilter.toLowerCase()) || (r.fieldId ?? "").toLowerCase().includes(nameFilter.toLowerCase()))
    .sort((a, b) => b.changes - a.changes);
  return {
    title: `Fields changed ${formatDateTime(l.ctx.since, l.tz)} → ${formatDateTime(l.ctx.until, l.tz)} (${l.tz}) in ${l.scopes.map((s) => scopeTitle(s)).join(", ")}`,
    columns: ["Field", "Id", "Group", "Changes", "Issues", "Shown"],
    rows: list.map((r) => [r.field, r.fieldId ?? "", `@${r.group}`, String(r.changes), String(r.issues), r.shown ? "yes" : "no"]),
    widths: [44],
    data: { window: { since: new Date(l.ctx.since).toISOString(), until: new Date(l.ctx.until).toISOString() }, fields: list },
    empty: "No fields changed in this window.",
    hint: 'Pick fields with --fields, hide them with --exclude. Names, ids and groups work, e.g. --exclude "Date-In*".\nAll Jira fields: jiradiff fields (without a board, filter, project or view).',
  };
}

function hasScopeArgs(args: Args): boolean {
  return Boolean(args.board?.length || args.filter?.length || args.project?.length || args.jql?.length || args.view);
}

/** Lookup commands. Returns null when `command` is not one of them. */
async function runLookup(command: string, args: Args, rest: string[], log: (s: string) => void): Promise<Listing | null> {
  const name = rest.join(" ").trim() || undefined;
  const projects = parseList(args.project);
  const client = (): JiraClient => new JiraClient(credentialsFromEnv(), { log: args.verbose ? log : undefined });
  switch (command) {
    case "boards":
      if (projects.length > 1) throw new UsageError("boards takes one --project.");
      return boardsListing(client(), { name, project: projects[0], details: Boolean(args.details) });
    case "filters":
      return filtersListing(client(), { name });
    case "projects":
      return projectsListing(client(), { name });
    case "versions":
      if (!projects.length) throw new UsageError("versions needs a project: jiradiff versions -p <key>. Run jiradiff projects to find keys.");
      return versionsListing(client(), { projects, name, all: Boolean(args.all) });
    case "statuses":
      return statusesListing(client(), { projects, name });
    case "users":
      if (!name) throw new UsageError('users needs part of a name: jiradiff users <name>, e.g. jiradiff users "sam".');
      return usersListing(client(), { query: name });
    case "rules":
      return rulesListing();
    default:
      return null;
  }
}

export async function main(argv: string[]): Promise<number> {
  const out = (s: string): void => {
    process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);
  };
  const log = (s: string): void => {
    process.stderr.write(`${s}\n`);
  };
  try {
    const { values: args, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    if (args.help) {
      out(HELP);
      return 0;
    }
    if (args.version) {
      out(VERSION);
      return 0;
    }
    const [command = "diff", ...rest] = positionals;
    const format = parseFormat(args.format);
    if (format === "html" && LOOKUP_COMMANDS.includes(command)) {
      throw new UsageError(`${command} prints text, markdown or json; --format html is for the diff.`);
    }
    const listFormat = (): "text" | "markdown" | "json" => (format === "html" ? "text" : format);
    const lookup = command === "diff" || command === "ui" ? null : await runLookup(command, args, rest, log);
    if (lookup) {
      out(renderListing(lookup, listFormat()));
      return 0;
    }
    const { config, path } = loadConfig(args.config);
    if (command === "diff") await runDiff(args, config, out, log);
    else if (command === "ui") await runUi(args, config, log);
    else if (command === "views") out(renderListing(viewsListing(config, path, args.config), listFormat()));
    else if (command === "fields") {
      const name = rest.join(" ").trim() || undefined;
      const listing = hasScopeArgs(args)
        ? await runChangedFields(args, config, name, log)
        : await fieldCatalogListing(new JiraClient(credentialsFromEnv(), { log: args.verbose ? log : undefined }), { name, defaultExclude: args["all-fields"] ? [] : DEFAULT_EXCLUDE });
      out(renderListing(listing, listFormat()));
    } else {
      throw new UsageError(`Unknown command "${command}". Commands: diff, ui, ${LOOKUP_COMMANDS.join(", ")}. See jiradiff --help.`);
    }
    return 0;
  } catch (err) {
    if (err instanceof UsageError || (err as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) {
      log(`jiradiff: ${(err as Error).message}`);
      log("Run jiradiff --help for usage.");
      return 2;
    }
    if (err instanceof JiraError) {
      log(`jiradiff: ${err.message}`);
      return 1;
    }
    log(`jiradiff: ${(err as Error).message ?? String(err)}`);
    return 1;
  }
}

if (import.meta.main ?? process.argv[1] === new URL(import.meta.url).pathname) {
  // Set the exit code instead of calling process.exit(), so piped output is fully flushed.
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
