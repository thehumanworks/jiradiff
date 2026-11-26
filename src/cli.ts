#!/usr/bin/env bun
// jiradiff: show what changed in Jira between two points in time.

import { parseArgs } from "node:util";
import { ATTENTION_RULES } from "./attention.ts";
import { collect } from "./collect.ts";
import { credentialsFromEnv, loadConfig, type FileConfig, type ViewConfig } from "./config.ts";
import type { DiffContext } from "./diff.ts";
import {
  DEFAULT_EXCLUDE,
  FIELD_GROUPS,
  FieldCatalog,
  PSEUDO_FIELDS,
  makeSelector,
  parseList,
  resolveField,
  type FieldGroup,
} from "./fields.ts";
import { JiraClient, JiraError } from "./jira.ts";
import { renderJson } from "./render/json.ts";
import { renderMarkdown } from "./render/markdown.ts";
import { truncate } from "./render/common.ts";
import { renderText } from "./render/text.ts";
import { buildReport, type Mode } from "./report.ts";
import { resolveScopes } from "./scope.ts";
import { assertTimeZone, formatDateTime, parseTime } from "./time.ts";
import type { IssueRecord, Scope, StatusInfo } from "./types.ts";

export const VERSION = "0.1.0";

const HELP = `jiradiff ${VERSION}: what changed in Jira between two points in time.

Usage
  jiradiff [diff] [scope] [window] [fields] [output]
  jiradiff fields [scope] [window]     List the fields that changed, to pick from
  jiradiff boards [name] [-p <key>]    List boards (id, type, project, name)
  jiradiff filters [name]              List saved filters (id, name, owner, JQL)
  jiradiff rules                       List the "needs attention" rules

Scope (repeat or comma-separate; combine freely)
  -b, --board <id|name>     Board. Uses the board's filter and its columns
  -F, --filter <id|name>    Saved filter, e.g. AIOUT
  -p, --project <key>       Project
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
  -o, --format <f>          text (default), markdown (md), json
      --log                 Every change in time order, instead of the net change
      --brief               Summary and "needs attention" only
      --text-lines <n>      Changed lines shown per long text field (default 4)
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
  log: { type: "boolean" },
  brief: { type: "boolean" },
  "text-lines": { type: "string" },
  "max-issues": { type: "string" },
  "no-color": { type: "boolean" },
  config: { type: "string" },
  verbose: { type: "boolean", short: "v" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

type Args = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

type Format = "text" | "markdown" | "json";

function parseFormat(v: string | undefined): Format {
  const f = (v ?? "text").toLowerCase();
  if (f === "text" || f === "txt") return "text";
  if (f === "markdown" || f === "md") return "markdown";
  if (f === "json") return "json";
  throw new UsageError(`Unknown --format "${v}". Use text, markdown or json.`);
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
      throw new UsageError(`No view "${viewName}" in the config file.${names.length ? ` Views: ${names.join(", ")}` : ""}`);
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

async function runDiff(args: Args, config: FileConfig, out: (s: string) => void, log: (s: string) => void): Promise<void> {
  const format = parseFormat(args.format);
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
  const textLines = positiveInt(args["text-lines"], "--text-lines", 4);
  if (format === "json") out(renderJson(report));
  else if (format === "markdown") out(renderMarkdown(report, { brief: Boolean(args.brief), textLines }));
  else {
    const color = !args["no-color"] && !process.env.NO_COLOR && Boolean(process.stdout.isTTY);
    out(renderText(report, { color, brief: Boolean(args.brief), textLines, width: process.stdout.columns || 120 }));
  }
}

interface FieldStat {
  key: string;
  field: string;
  fieldId: string | null;
  group: FieldGroup;
  changes: number;
  issues: number;
  shown: boolean;
}

async function runFields(args: Args, config: FileConfig, out: (s: string) => void, log: (s: string) => void): Promise<void> {
  const format = parseFormat(args.format);
  const l = await load(args, config, log);
  const stats = new Map<string, FieldStat & { issueIds: Set<string> }>();
  for (const issue of l.issues) {
    for (const h of issue.histories) {
      if (h.at <= l.ctx.since || h.at > l.ctx.until) continue;
      if (l.ctx.ignoreBots && h.author.isBot) continue;
      for (const item of h.items) {
        const ref = resolveField(item, l.ctx.catalog);
        const s = stats.get(ref.key) ?? {
          key: ref.key,
          field: ref.name,
          fieldId: ref.fieldId ?? null,
          group: ref.group,
          changes: 0,
          issues: 0,
          shown: l.ctx.selector(ref),
          issueIds: new Set<string>(),
        };
        s.changes++;
        s.issueIds.add(issue.id);
        stats.set(ref.key, s);
      }
    }
  }
  const commentCount = l.issues.reduce(
    (n, i) => n + i.comments.filter((c) => c.created > l.ctx.since && c.created <= l.ctx.until && !(l.ctx.ignoreBots && c.author.isBot)).length,
    0,
  );
  const rows: FieldStat[] = [...stats.values()]
    .map(({ issueIds, ...s }) => ({ ...s, issues: issueIds.size }))
    .sort((a, b) => b.changes - a.changes);
  if (commentCount) {
    rows.push({ key: "comment", field: "Comment", fieldId: null, group: "content", changes: commentCount, issues: 0, shown: l.ctx.selector(PSEUDO_FIELDS.comment) });
  }
  if (format === "json") {
    out(JSON.stringify({ window: { since: new Date(l.ctx.since).toISOString(), until: new Date(l.ctx.until).toISOString() }, fields: rows }, null, 2));
    return;
  }
  const head = `Fields changed ${formatDateTime(l.ctx.since, l.tz)} → ${formatDateTime(l.ctx.until, l.tz)} (${l.tz})`;
  const w = Math.min(40, Math.max(5, ...rows.map((r) => r.field.length)));
  const iw = Math.max(2, ...rows.map((r) => (r.fieldId ?? "").length));
  const lines = [head, "", `${"Field".padEnd(w)}  ${"Id".padEnd(iw)}  ${"Group".padEnd(9)}  Changes  Issues  Shown`];
  for (const r of rows) {
    lines.push(
      `${truncate(r.field, w).padEnd(w)}  ${(r.fieldId ?? "").padEnd(iw)}  ${("@" + r.group).padEnd(9)}  ${String(r.changes).padStart(7)}  ${String(r.issues || "").padStart(6)}  ${r.shown ? "yes" : "no"}`,
    );
  }
  if (!rows.length) lines.push("(no changes in this window)");
  lines.push("", 'Pick fields with --fields, hide them with --exclude. Names, ids and groups work, e.g. --exclude "Date-In*".');
  out(lines.join("\n"));
}

async function runBoards(args: Args, positionals: string[], out: (s: string) => void, log: (s: string) => void): Promise<void> {
  const format = parseFormat(args.format);
  const client = new JiraClient(credentialsFromEnv(), { log: args.verbose ? log : undefined });
  const projects = parseList(args.project);
  if (projects.length > 1) throw new UsageError("boards takes one --project.");
  const boards = await client.findBoards(positionals.join(" ") || undefined, projects[0]);
  if (format === "json") {
    out(JSON.stringify(boards, null, 2));
    return;
  }
  const iw = Math.max(2, ...boards.map((b) => String(b.id).length));
  const lines = [`${"Id".padEnd(iw)}  ${"Type".padEnd(6)}  ${"Project".padEnd(8)}  Name`];
  for (const b of boards) lines.push(`${String(b.id).padEnd(iw)}  ${b.type.padEnd(6)}  ${(b.projectKey ?? "").padEnd(8)}  ${b.name}`);
  out(lines.join("\n"));
}

async function runFilters(args: Args, positionals: string[], out: (s: string) => void, log: (s: string) => void): Promise<void> {
  const format = parseFormat(args.format);
  const client = new JiraClient(credentialsFromEnv(), { log: args.verbose ? log : undefined });
  const filters = await client.findFilters(positionals.join(" ") || undefined);
  if (format === "json") {
    out(JSON.stringify(filters, null, 2));
    return;
  }
  const iw = Math.max(2, ...filters.map((f) => f.id.length));
  const nw = Math.min(40, Math.max(4, ...filters.map((f) => f.name.length)));
  const lines = [`${"Id".padEnd(iw)}  ${"Name".padEnd(nw)}  JQL`];
  for (const f of filters) lines.push(`${f.id.padEnd(iw)}  ${truncate(f.name, nw).padEnd(nw)}  ${truncate(f.jql, 100)}`);
  if (!filters.length) lines.push("(no saved filters match)");
  out(lines.join("\n"));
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
    if (command === "rules") {
      out(Object.entries(ATTENTION_RULES).map(([code, text]) => `${code.padEnd(18)} ${text}`).join("\n"));
      return 0;
    }
    if (command === "boards") {
      await runBoards(args, rest, out, log);
      return 0;
    }
    if (command === "filters") {
      await runFilters(args, rest, out, log);
      return 0;
    }
    const { config } = loadConfig(args.config);
    if (command === "diff") await runDiff(args, config, out, log);
    else if (command === "fields") await runFields(args, config, out, log);
    else throw new UsageError(`Unknown command "${command}". Commands: diff, fields, boards, filters, rules.`);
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
