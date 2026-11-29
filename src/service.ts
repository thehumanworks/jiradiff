// What the command line, the web server and the MCP server share: turning options into a
// report (scope, window, fields), and the lookups that list boards, filters, projects and more.

import {
  DEFAULT_HISTORY_MAX,
  DEFAULT_HISTORY_MS,
  collect,
  collectBoardExtras,
  collectByKey,
  collectCard,
  collectCurrentLinks,
  collectEpics,
  collectOpenCards,
  collectOutside,
  collectHistory,
  mergeReads,
  type BoardExtras,
  type HistoryCache,
  type ScopeHistory,
  type ScopeReads,
} from "./collect.ts";
import { NotFoundError, UsageError } from "./errors.ts";
import { credentialsFromEnv, type FileConfig, type ViewConfig } from "./config.ts";
import type { DiffContext } from "./diff.ts";
import {
  DEFAULT_EXCLUDE,
  FieldCatalog,
  PSEUDO_FIELDS,
  GROUP_NAMES,
  makeSelector,
  parseList,
  resolveField,
  selectableFields,
  unknownFieldTokens,
  type FieldGroup,
  type FieldSelector,
} from "./fields.ts";
import { isFlaggedField } from "./attention.ts";
import { blockedTime, blockerKeys, recordsByKey, type ScopeBlocked } from "./blocked.ts";
import {
  type EpicInfo,
  epicRollup,
  keysText,
  type NotJudged,
  type OpenCard,
  reportNotes,
  type ScopeEpics,
} from "./epics.ts";
import { columnFlow, type ColumnFlow } from "./columnflow.ts";
import { checkBy, checkCards, scopePace, type ScopePace } from "./pace.ts";
import { explainCard, type CardExplanation } from "./explain.ts";
import { baseline } from "./flow.ts";
import { forecastCard } from "./forecast.ts";
import { didYouMean, suggest } from "./suggest.ts";
import { JiraClient, JiraError } from "./jira.ts";
import {
  boardsListing,
  filtersListing,
  projectsListing,
  rulesListing,
  statusesListing,
  usersListing,
  versionsListing,
  type Listing,
} from "./discover.ts";
import { buildReport, type Mode, type Report } from "./report.ts";
import { resolveScopes, scopeTitle } from "./scope.ts";
import { assertTimeZone, formatDateTime, parseDuration, parseTime } from "./time.ts";
import { clockOf, parseWorkingDays, parseWorkingHours, type Weekday, type WorkingTime } from "./workingtime.ts";
import type { IssueRecord, Scope, StatusInfo } from "./types.ts";

/** The options a diff or a lookup takes, named as on the command line. */
export interface DiffArgs {
  board?: string[];
  filter?: string[];
  project?: string[];
  jql?: string[];
  where?: string;
  view?: string;
  since?: string;
  from?: string;
  until?: string;
  to?: string;
  tz?: string;
  "working-days"?: string;
  "working-hours"?: string;
  "working-tz"?: string;
  fields?: string[];
  exclude?: string[];
  "all-fields"?: boolean;
  "ignore-bots"?: boolean;
  "show-reverted"?: boolean;
  log?: boolean;
  display?: string;
  "max-issues"?: string;
  "stalled-days"?: string;
  history?: string;
  "history-max"?: string;
  "all-cards"?: boolean;
  details?: boolean;
  all?: boolean;
  verbose?: boolean;
}

export type ClientFactory = () => JiraClient;

/** A Jira client from the credentials in the environment. */
export function envClient(args: { verbose?: boolean }, log: (s: string) => void): ClientFactory {
  return () => new JiraClient(credentialsFromEnv(), { log: args.verbose ? log : undefined });
}

export type Display = "auto" | "split" | "unified" | "compact" | "board";

export const LOOKUP_COMMANDS = [
  "boards",
  "filters",
  "projects",
  "versions",
  "statuses",
  "users",
  "fields",
  "views",
  "rules",
];

export { NotFoundError, UsageError };

export function parseDisplay(v: string | undefined): Display {
  const d = (v ?? "auto").toLowerCase();
  if (d === "auto") return "auto";
  if (["split", "side-by-side", "sbs", "side"].includes(d)) return "split";
  if (["unified", "inline", "stacked"].includes(d)) return "unified";
  if (["compact", "list"].includes(d)) return "compact";
  if (["board", "kanban"].includes(d)) return "board";
  throw new UsageError(`Unknown --display "${v}". Use split, unified, compact, board or auto.`);
}

const optString = (v: unknown): string | undefined => (v === undefined || v === null ? undefined : String(v));

export function positiveInt(v: string | undefined, name: string, dflt: number, min = 0): number {
  if (v === undefined) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min)
    throw new UsageError(`${name} needs a whole number${min ? ` of at least ${min}` : ""}, got "${v}".`);
  return n;
}

export interface Settings {
  view: ViewConfig;
  scopeArgs: {
    boards: Array<string | number>;
    filters: Array<string | number>;
    projects: string[];
    jqls: string[];
    where?: string;
  };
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
  /** The stalled rule's days without activity; 0 turns it off. */
  stalledDays: number;
  /** How far back the history read goes, in milliseconds; 0 turns it off. */
  history: number;
  /** Cards per scope the history read takes at most. */
  historyMax: number;
  /**
   * Working time, when --working-days or --working-hours (or the config's workingDays,
   * workingHours) turn it on: the days and hours, and the zone if one was given. Without a zone
   * the Jira profile's applies (see `load`). Absent: calendar time.
   */
  working?: { days: Weekday[]; hours: { start: string; end: string } | null; timezone?: string };
}

export const DEFAULT_STALLED_DAYS = 5;

/**
 * Whether the diff reads the history (see `collectHistory`) for its flow verdicts (slow_for_column,
 * passed quickly). It is skipped with --history 0, or when the pseudo-field `slow` is not selected;
 * `load` callers can also ask for it, or not, with `needsHistory`.
 */
export const HISTORY_IN_DIFF = true;

const HISTORY_MIN_MS = 3_600_000;
const HISTORY_MAX_MS = 10 * 365 * 86_400_000;

/** `--history`: a duration such as 12w or 84d, from 1 hour to 10 years, or 0 for off. */
export function historyMs(v: string | undefined): number {
  if (v === undefined) return DEFAULT_HISTORY_MS;
  let ms: number;
  try {
    ms = parseDuration(v);
  } catch (err) {
    throw new UsageError(`--history: ${(err as Error).message}`);
  }
  if (ms !== 0 && !(Number.isFinite(ms) && ms >= HISTORY_MIN_MS && ms <= HISTORY_MAX_MS))
    throw new UsageError(`--history needs a duration from 1h to 10 years (520w), or 0 for off; got "${v}".`);
  return ms;
}

/**
 * The days the stalled rule checks, or 0 when it is not checked: turned off (0), not selected by
 * the fields (the pseudo-field `stalled`), or a window that ends in the past, since Jira's
 * `updated` tells the last activity now, not at --until (a warning says so).
 */
export function stalledDaysToCheck(
  days: number,
  selector: FieldSelector,
  untilIsNow: boolean,
  warnings: string[],
  working = false,
): number {
  if (!days || !selector(PSEUDO_FIELDS.stalled)) return 0;
  if (!untilIsNow) {
    warnings.push(
      `Stalled work (no activity for ${days} ${working ? "working " : ""}days) is checked only when the window ends now: Jira tells when an issue was last updated, not whether it was updated before --until.`,
    );
    return 0;
  }
  return days;
}

/**
 * The working week from the options: --working-days (default mon-fri when only hours are given;
 * "off" for calendar time), --working-hours, --working-tz; each falls back to the view, then the
 * top level of the config file. Undefined: calendar time. Working hours given on the command line
 * win over working days "off" from the config (the days are then mon-fri).
 */
export function workingFrom(args: DiffArgs, view: ViewConfig, config: FileConfig): Settings["working"] {
  const off = (v: string | undefined): boolean => v !== undefined && /^(off|none|calendar)$/i.test(v.trim());
  const cliHours = args["working-hours"];
  let days = args["working-days"] ?? optString(view.workingDays ?? config.workingDays);
  if (args["working-days"] === undefined && off(days) && cliHours !== undefined && !off(cliHours)) days = undefined;
  const hours = cliHours ?? optString(view.workingHours ?? config.workingHours);
  const zone = args["working-tz"] ?? view.workingTimezone ?? config.workingTimezone;
  if (off(days) || (days === undefined && (hours === undefined || off(hours)))) return undefined;
  return {
    days: parseWorkingDays(days ?? "mon-fri"),
    hours: hours === undefined || off(hours) ? null : parseWorkingHours(hours),
    ...(zone ? { timezone: assertTimeZone(zone) } : {}),
  };
}

export function settingsFrom(args: DiffArgs, config: FileConfig, needScope: boolean): Settings {
  const cliScope = {
    boards: parseList(args.board),
    filters: parseList(args.filter),
    projects: parseList(args.project),
    jqls: args.jql ?? [],
  };
  const hasCliScope =
    cliScope.boards.length + cliScope.filters.length + cliScope.projects.length + cliScope.jqls.length > 0;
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
  if (
    needScope &&
    !scopeArgs.boards.length &&
    !scopeArgs.filters.length &&
    !scopeArgs.projects.length &&
    !scopeArgs.jqls.length
  ) {
    throw new UsageError(
      "Choose what to diff: --board, --filter, --project or --jql (or set defaultView in the config file). See jiradiff --help.",
    );
  }
  const include = args.fields ? parseList(args.fields) : (view.fields ?? null);
  return {
    view,
    scopeArgs,
    include: include?.length ? include : null,
    exclude: [...(config.exclude ?? []), ...(view.exclude ?? []), ...parseList(args.exclude)],
    defaultExclude: args["all-fields"] ? [] : DEFAULT_EXCLUDE,
    sinceSpec: args.since ?? args.from ?? view.since,
    untilSpec: args.until ?? args.to ?? view.until,
    tz: args.tz ?? config.timezone,
    ignoreBots: Boolean(args["ignore-bots"] ?? view.ignoreBots ?? config.ignoreBots ?? false),
    showReverted: Boolean(args["show-reverted"]),
    mode: args.log ? "log" : (view.mode ?? "net"),
    display: parseDisplay(args.display ?? view.display ?? config.display),
    stalledDays: positiveInt(
      args["stalled-days"] ?? optString(view.stalledDays ?? config.stalledDays),
      "--stalled-days",
      DEFAULT_STALLED_DAYS,
    ),
    history: historyMs(args.history ?? optString(view.history ?? config.history)),
    historyMax: positiveInt(args["history-max"], "--history-max", DEFAULT_HISTORY_MAX, 1),
    ...withWorking(workingFrom(args, view, config)),
  };
}

const withWorking = (w: Settings["working"]): { working?: NonNullable<Settings["working"]> } =>
  w ? { working: w } : {};

/** `--since last-visit`: only the web view knows the last visit (a browser cookie), so it resolves it first. */
export function isLastVisit(spec: string | undefined): boolean {
  return spec?.trim().toLowerCase() === "last-visit";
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

export interface Loaded {
  client: JiraClient;
  tz: string;
  /** The time zone of the API user's Jira profile: JQL dates and due dates are read in it. */
  jiraTimeZone: string;
  scopes: Scope[];
  issues: IssueRecord[];
  warnings: string[];
  ctx: DiffContext;
  now: number;
  settings: Settings;
  /** The history read per scope; absent when it did not run (off, or nothing needs it). */
  history?: ScopeHistory[];
  /** The scopes whose reads did not all come back whole (see ScopeReads). */
  reads: ScopeReads[];
}

export interface LoadOptions {
  /** Read the history (when --history is not 0). Default: `HISTORY_IN_DIFF`, when the fields select `slow`. */
  needsHistory?: boolean;
  /** serve keeps the history in memory between reports. */
  historyCache?: HistoryCache;
}

export async function load(
  args: DiffArgs,
  config: FileConfig,
  log: (s: string) => void,
  makeClient: ClientFactory = envClient(args, log),
  opts: LoadOptions = {},
): Promise<Loaded> {
  const settings = settingsFrom(args, config, true);
  if (!settings.working && args["working-tz"] !== undefined)
    log("--working-tz has no effect without --working-days or --working-hours: durations are calendar time.");
  positiveInt(args["max-issues"], "--max-issues", 2000, 1); // Refuse 0 before asking Jira anything.
  if (isLastVisit(settings.sinceSpec)) {
    throw new UsageError(
      'since "last-visit" works only in the web view of jiradiff serve (the page at /), which remembers each browser\'s last visit. Give a time instead, e.g. 24h or monday.',
    );
  }
  const client = makeClient();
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
  const selector = makeSelector({
    include: settings.include,
    exclude: settings.exclude,
    defaultExclude: settings.defaultExclude,
  });
  const untilIsNow = until >= now;
  const stalledDays = stalledDaysToCheck(settings.stalledDays, selector, untilIsNow, warnings, !!settings.working);
  // Working time is the team's: in the zone given for it, else the Jira profile's (not --tz, which is only for display).
  const working: WorkingTime | undefined = settings.working
    ? { ...settings.working, timezone: settings.working.timezone ?? assertTimeZone(me.timeZone || "UTC") }
    : undefined;
  const collected = await collect(client, scopes, {
    since,
    until,
    jiraTimeZone: me.timeZone || "UTC",
    maxIssues: positiveInt(args["max-issues"], "--max-issues", 2000, 1),
    stalledDays,
    ...(working ? { stalledDayMs: clockOf(working).dayMs } : {}),
  });
  warnings.push(...collected.warnings);

  let history: ScopeHistory[] | undefined;
  let reads = collected.reads;
  if ((opts.needsHistory ?? (HISTORY_IN_DIFF && selector(PSEUDO_FIELDS.slow))) && settings.history > 0) {
    const h = await collectHistory(
      client,
      scopes,
      {
        until,
        historyMs: settings.history,
        jiraTimeZone: me.timeZone || "UTC",
        historyMax: settings.historyMax,
        cache: opts.historyCache,
        untilIsNow,
        accountId: me.accountId,
      },
      collected.issues,
    );
    history = h.histories;
    warnings.push(...h.warnings);
    reads = mergeReads(
      scopes.map((s) => s.id),
      reads,
      h.reads,
    );
    if (args.verbose)
      for (const s of history)
        log(
          `History ${s.scopeId}: ${s.issues.length} cards, ${s.requests} requests${s.cached ? ` (${s.cached} from cache)` : ""}`,
        );
  }

  const fieldsKnown = selectableFields(fieldList);
  for (const [flag, tokens] of [
    ["--fields", settings.include ?? []],
    ["--exclude", settings.exclude],
  ] as const) {
    for (const u of unknownFieldTokens([...tokens], fieldsKnown)) {
      const what = u.token.startsWith("@")
        ? `is not a field group (groups: ${GROUP_NAMES.map((g) => `@${g}`).join(" ")}).`
        : "matches no field.";
      warnings.push(
        `${flag} "${u.token}" ${what}${didYouMean(u.suggestions)} Search with: jiradiff fields ${u.token.replace(/^@|\*/g, "")}`,
      );
    }
  }

  const ctx: DiffContext = {
    since,
    until,
    timezone: tz,
    catalog: new FieldCatalog(fieldList),
    selector,
    statuses: new Map<string, StatusInfo>(statusList.map((s) => [s.id, s])),
    priorityOrder: priorities.map((p) => p.id),
    scopes,
    ignoreBots: settings.ignoreBots,
    showReverted: settings.showReverted,
    untilIsNow,
    me: me.accountId,
    stalledDays,
    jiraTimeZone: me.timeZone || "UTC",
    ...(working ? { working } : {}),
  };
  return {
    client,
    tz,
    jiraTimeZone: me.timeZone || "UTC",
    scopes,
    issues: collected.issues,
    warnings,
    ctx,
    now,
    settings,
    ...(history ? { history } : {}),
    reads,
  };
}

export interface LoadedReport {
  report: Report;
  settings: Settings;
  /** Fetches what the board view needs: counts per column, or every card with --all-cards. */
  boardExtras: () => Promise<BoardExtras>;
  /** The history read per scope, when it ran (see `Loaded.history`); the report's `flow` is built from it. */
  history?: ScopeHistory[];
}

export async function loadReport(
  args: DiffArgs,
  config: FileConfig,
  log: (s: string) => void,
  makeClient?: ClientFactory,
  opts: LoadOptions = {},
): Promise<LoadedReport> {
  const l = await load(args, config, log, makeClient, opts);
  const report = buildReport({
    site: l.client.baseUrl,
    mode: l.settings.mode,
    ctx: l.ctx,
    issues: l.issues,
    warnings: l.warnings,
    fields: { include: l.settings.include, exclude: l.settings.exclude },
    now: l.now,
    history: l.history,
    reads: l.reads,
  });
  const boardExtras = async (): Promise<BoardExtras> => {
    const extras = await collectBoardExtras(l.client, l.scopes, {
      allCards: Boolean(args["all-cards"]),
      maxIssues: positiveInt(args["max-issues"], "--max-issues", 2000, 1),
      untilIsNow: l.ctx.untilIsNow,
    });
    report.warnings.push(...extras.warnings);
    return extras;
  };
  return { report, settings: l.settings, boardExtras, ...(l.history ? { history: l.history } : {}) };
}

/**
 * `jiradiff weekly`: the options of its report, the 7 days up to --until (default now). The start
 * is fixed, so --since and --from are refused; the mode is always the net change.
 */
export function weeklyArgs(args: DiffArgs): DiffArgs {
  if (args.since !== undefined || args.from !== undefined)
    throw new UsageError(
      "weekly covers the 7 days up to --until (default now); give the end with --until, not --since.",
    );
  return { ...args, since: "7d", until: args.until ?? args.to, to: undefined, log: undefined };
}

/** The report a weekly summary is made from (see weekly.ts): the normal report of its 7 days, with the history; no board extras. */
export async function loadWeekly(
  args: DiffArgs,
  config: FileConfig,
  log: (s: string) => void,
  makeClient?: ClientFactory,
  opts: LoadOptions = {},
): Promise<Report> {
  return (await loadReport(weeklyArgs(args), config, log, makeClient, opts)).report;
}

/**
 * `jiradiff explain KEY`: the scope with its history, the scope's baseline, and the card's
 * explanation at --until. The card comes from the window read (with comments), else from the
 * history read (one search for its comments, which also checks the scope), else from one search
 * and its changelog. The first scope that holds the card is used.
 */
export async function loadExplanation(
  key: string,
  args: DiffArgs,
  config: FileConfig,
  log: (s: string) => void,
  makeClient?: ClientFactory,
  opts: LoadOptions = {},
): Promise<{ explanation: CardExplanation; tz: string; warnings: string[] }> {
  const k = key.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(k))
    throw new UsageError(`explain needs an issue key such as APP-311, got "${key}".`);
  // The stalled read adds nothing the explanation uses.
  const l = await load({ ...args, "stalled-days": "0" }, config, log, makeClient, { ...opts, needsHistory: true });
  for (const scope of l.scopes) {
    const h = l.history?.find((x) => x.scopeId === scope.id);
    const fromHistory = h?.issues.find((i) => i.key === k);
    const fromWindow = l.issues.find((i) => i.key === k && i.inScopeIds.includes(scope.id));
    const card = fromWindow
      ? { ...fromWindow, dueDate: fromHistory?.dueDate ?? fromWindow.dueDate ?? null }
      : await collectCard(l.client, scope, k, fromHistory?.histories);
    if (!card) continue;
    const b = baseline(h?.issues ?? [], scope, l.ctx.until, {
      statuses: l.ctx.statuses,
      since: h?.since ?? l.ctx.until,
      truncated: h?.truncated,
      ...(l.ctx.working ? { clock: clockOf(l.ctx.working) } : {}),
    });
    const forecast = forecastCard(card, b, scope.columns, l.ctx.until, l.ctx.statuses);
    const explanation = explainCard(card, b, scope.columns, l.ctx.until, l.ctx.statuses, {
      scopeLabel: scope.label,
      forecast,
      jiraTimeZone: l.jiraTimeZone,
    });
    return { explanation, tz: l.tz, warnings: l.warnings };
  }
  try {
    await l.client.request("GET", `/rest/api/3/issue/${encodeURIComponent(k)}?fields=summary`);
  } catch (err) {
    if (err instanceof JiraError && err.status === 404)
      throw new NotFoundError(`${k} does not exist, or the API user cannot see it.`);
    throw err;
  }
  throw new UsageError(
    `${k} is not in ${l.scopes.map((s) => scopeTitle(s)).join(", ")}. Give the board, filter or project that holds it, e.g. -p ${k.split("-")[0]}.`,
  );
}

/**
 * The JQL uses status, statusCategory or resolution as a field: the name followed by an operator
 * (=, !=, ~, <, >, in, not in, is, was, changed), quoted or not. A value such as `labels = status-page` or a project
 * key STATUS does not count.
 */
export function filtersOnStatus(jql: string): boolean {
  return /(?<![\w.-])(["']?)(?:status|statusCategory|resolution)\1\s*(?:!?=|!?~|[<>]=?|(?:not\s+)?in\b|is\b|was\b|changed\b)/i.test(
    jql,
  );
}

/**
 * `jiradiff flow`: cards per column per day over the history, per scope (see columnflow.ts), at
 * --until, with days in the report's time zone (default: the API user's Jira profile zone). It reads
 * the history and the window (as `explain` does), nothing more. A card in two scopes is counted in
 * the first one whose history holds it; a scope whose history read failed has no chart (a warning
 * says so).
 */
export async function loadColumnFlow(
  args: DiffArgs,
  config: FileConfig,
  log: (s: string) => void,
  makeClient?: ClientFactory,
  opts: LoadOptions = {},
): Promise<{ flows: ColumnFlow[]; tz: string; warnings: string[] }> {
  const settings = settingsFrom(args, config, true);
  if (settings.history === 0)
    throw new UsageError("flow draws the history, and --history is 0. Give a length such as 12w or 84d.");
  const l = await load({ ...args, "stalled-days": "0" }, config, log, makeClient, { ...opts, needsHistory: true });
  const seen = new Set<string>();
  const flows: ColumnFlow[] = [];
  const warnings = [...l.warnings];
  for (const scope of l.scopes) {
    // The history matches the scope's JQL as it is now: a scope that picks cards by their status drops those that moved on.
    if (filtersOnStatus(scope.jql))
      warnings.push(
        `${scope.label}: the scope's JQL filters on status, statusCategory or resolution, so cards that no longer match it are missing from the past: past counts in the flow chart may be too low.`,
      );
    const h = l.history?.find((x) => x.scopeId === scope.id);
    if (!h) continue;
    const own = h.issues.filter((i) => !seen.has(i.id));
    for (const i of own) seen.add(i.id);
    const mine = new Set(own);
    flows.push(
      columnFlow(own, {
        scopeId: scope.id,
        scopeLabel: scope.label,
        columns: scope.columns?.length ? scope.columns : undefined,
        statuses: l.ctx.statuses,
        historySince: h.since,
        until: l.ctx.until,
        timezone: l.tz,
        truncated: h.truncated,
        ...(h.completeSince !== undefined ? { completeSince: h.completeSince } : {}),
        elsewhere: h.issues.filter((i) => !mine.has(i)),
      }),
    );
  }
  return { flows, tz: l.tz, warnings };
}

/**
 * `jiradiff blocked`: blocked time by cause over the history, per scope (see blocked.ts), at
 * --until, with the working clock when it is on. It reads the history and the window (as `flow`
 * does), and then, beyond them: per scope one search for the cards Jira holds an "is blocked by"
 * link on now (paged), and the blockers neither read holds (a bulk issue read per 100 keys, and
 * their changelogs). A card in two scopes counts in the first one whose history holds it.
 */
export async function loadBlocked(
  args: DiffArgs,
  config: FileConfig,
  log: (s: string) => void,
  makeClient?: ClientFactory,
  opts: LoadOptions = {},
): Promise<{ scopes: ScopeBlocked[]; tz: string; warnings: string[] }> {
  const settings = settingsFrom(args, config, true);
  if (settings.history === 0)
    throw new UsageError("blocked adds up the history, and --history is 0. Give a length such as 12w or 84d.");
  const l = await load({ ...args, "stalled-days": "0" }, config, log, makeClient, { ...opts, needsHistory: true });
  const warnings = [...l.warnings];
  const records = recordsByKey(l.issues, l.history);
  const seen = new Set<string>();
  const parts: Array<{ scope: Scope; h: ScopeHistory; own: IssueRecord[]; links?: Map<string, string[]> }> = [];
  for (const scope of l.scopes) {
    const h = l.history?.find((x) => x.scopeId === scope.id);
    if (!h) continue;
    const own = h.issues.filter((i) => !seen.has(i.id));
    for (const i of own) seen.add(i.id);
    let links: Map<string, string[]> | undefined;
    try {
      links = (await collectCurrentLinks(l.client, scope, settings.historyMax)) ?? undefined;
      if (!links)
        warnings.push(
          `${scope.label}: more than ${settings.historyMax} cards have an "is blocked by" link now, so the links Jira holds now were not used; links without a recorded addition are not seen. Use --history-max to raise the limit.`,
        );
    } catch (err) {
      warnings.push(
        `${scope.label}: could not read the links Jira holds now (${(err as Error).message}); links without a recorded addition are not seen.`,
      );
    }
    parts.push({ scope, h, own, ...(links ? { links } : {}) });
  }
  const need = [...new Set(parts.flatMap((p) => blockerKeys(p.own, p.links)))].filter((k) => !records.has(k));
  try {
    for (const r of await collectByKey(l.client, need))
      if (!records.has(r.key.toUpperCase())) records.set(r.key.toUpperCase(), r);
  } catch (err) {
    warnings.push(`Could not read the blocking issues (${(err as Error).message}); their time is not counted.`);
  }
  const clock = l.ctx.working ? clockOf(l.ctx.working) : undefined;
  const scopes = parts.map(({ scope, h, own, links }) =>
    blockedTime(own, {
      scopeId: scope.id,
      scopeLabel: scope.label,
      since: h.since,
      until: l.ctx.until,
      statuses: l.ctx.statuses,
      truncated: h.truncated,
      records,
      ...(clock ? { clock } : {}),
      ...(links ? { currentLinks: links } : {}),
    }),
  );
  return { scopes, tz: l.tz, warnings };
}

/**
 * `jiradiff epics`: risk per epic, per scope (see epics.ts), now (it refuses --until). It reads what the daily
 * report reads, with the history, and builds the report for its findings (slow, stalled, due
 * date at risk); then, beyond it: per scope one search for the open cards (paged, at most
 * --history-max), one search per 100 epics for their cards outside the scope (paged), and one
 * bulk read per 100 epics for the epics' own fields, for the epics no other read holds.
 */
export async function loadEpics(
  args: DiffArgs,
  config: FileConfig,
  log: (s: string) => void,
  makeClient?: ClientFactory,
  opts: LoadOptions = {},
): Promise<{ scopes: ScopeEpics[]; tz: string; dueTz: string; warnings: string[] }> {
  const end = (args.until ?? args.to ?? "").trim();
  if (end && end.toLowerCase() !== "now")
    throw new UsageError(
      `epics reads the open cards, their blocked links and the Flagged field as they are now, so the period ends now; it takes no --until (got "${end}").`,
    );
  const settings = settingsFrom(args, config, true);
  if (settings.history === 0)
    throw new UsageError("epics forecasts from the history, and --history is 0. Give a length such as 12w or 84d.");
  const l = await load(args, config, log, makeClient, { ...opts, needsHistory: true });
  const report = buildReport({
    site: l.client.baseUrl,
    mode: "net",
    ctx: l.ctx,
    issues: l.issues,
    warnings: l.warnings,
    fields: { include: l.settings.include, exclude: l.settings.exclude },
    now: l.now,
    history: l.history,
    reads: l.reads,
  });
  const warnings = [...report.warnings];
  const day = clockOf(l.ctx.working).dayMs / 1000;
  const notes = reportNotes(report.issues, day);
  const flaggedIds = [...l.ctx.catalog.byId.values()].filter((f) => isFlaggedField(f.name)).map((f) => f.id);
  const records = recordsByKey(l.issues, l.history);
  const epics = new Map<string, EpicInfo>();
  for (const r of records.values())
    if ((r.hierarchyLevel ?? 0) >= 1)
      epics.set(r.key.toUpperCase(), {
        key: r.key.toUpperCase(),
        summary: r.summary,
        url: r.url,
        status: r.status?.name ?? null,
        statusCategory: r.status?.category ?? null,
        dueDate: r.dueDate ?? null,
      });
  const seenOpen = new Set<string>();
  const seenHistory = new Set<string>();
  const parts: Array<{
    scope: Scope;
    h: ScopeHistory | undefined;
    own: IssueRecord[];
    open: OpenCard[] | null;
    openTruncated: boolean;
  }> = [];
  for (const scope of l.scopes) {
    const h = l.history?.find((x) => x.scopeId === scope.id);
    const own = (h?.issues ?? []).filter((i) => !seenHistory.has(i.id));
    for (const i of own) seenHistory.add(i.id);
    let open: OpenCard[] | null = null;
    let openTruncated = false;
    try {
      const res = await collectOpenCards(l.client, scope, settings.historyMax, flaggedIds);
      open = res.cards.filter((c) => !seenOpen.has(c.key));
      for (const c of open) seenOpen.add(c.key);
      openTruncated = res.truncated;
      if (res.truncated)
        warnings.push(
          `${scope.label}: more than ${settings.historyMax} open cards; only the first ${settings.historyMax} were read for the epics. Use --history-max to raise the limit.`,
        );
    } catch (err) {
      warnings.push(`${scope.label}: could not read the open cards (${(err as Error).message}).`);
    }
    parts.push({ scope, h, own, open, openTruncated });
  }
  // The epics: the parents of the open cards and of the history's cards, as epicRollup finds them.
  const keysOf = (p: (typeof parts)[number]): string[] => [
    ...new Set([
      ...(p.open ?? []).filter((c) => c.level === 0 && c.parentKey).map((c) => c.parentKey!),
      ...p.own.filter((i) => (i.hierarchyLevel ?? 0) === 0 && i.parentKey).map((i) => i.parentKey!),
    ]),
  ];
  for (const p of parts)
    for (const c of p.open ?? [])
      if (c.level >= 1 && !epics.has(c.key))
        epics.set(c.key, {
          key: c.key,
          summary: c.summary,
          url: c.url,
          status: c.status?.name ?? null,
          statusCategory: c.status?.category ?? null,
          dueDate: null,
        });
  // An epic found only by the open-card read has no due date there: it is read with the others.
  const openOnly = new Set(
    parts.flatMap((p) => (p.open ?? []).filter((c) => c.level >= 1 && !records.has(c.key)).map((c) => c.key)),
  );
  const need = [...new Set(parts.flatMap(keysOf))].filter((k) => !epics.has(k) || openOnly.has(k)).sort();
  try {
    const got = await collectEpics(l.client, need);
    for (const e of got) epics.set(e.key, e);
    // One Jira did not return (gone, or not visible): not read, so its due date is unknown, not none.
    for (const k of need) if (!got.some((e) => e.key === k)) epics.delete(k);
  } catch (err) {
    for (const k of need) epics.delete(k);
    warnings.push(`Could not read the epics (${(err as Error).message}); their own due dates are unknown.`);
  }
  // What the report's rules could not judge, per scope: in words for the scope, and per kind and card for each epic.
  const judged = (
    scope: Scope,
    open: OpenCard[] | null,
    hasHistory: boolean,
  ): { lines: string[]; notJudged: NotJudged } => {
    const lines: string[] = [];
    const kinds: NotJudged["kinds"] = {};
    const cards = new Map<string, string[]>();
    const add = (key: string, words: string): void => {
      cards.set(key, [...(cards.get(key) ?? []), words]);
    };
    if (report.stalledDays === null) {
      kinds.stalled = "not checked";
      lines.push("stalled not checked (turned off or not selected)");
    }
    const r = report.reads?.find((x) => x.scopeId === scope.id);
    if (r?.stalled) {
      kinds.stalled = `read ${r.stalled}`;
      lines.push(
        `stalled read ${r.stalled === "failed" ? "failed" : "cut at --max-issues"}: stalled not judged, stalled cards may be missing`,
      );
    }
    if (!flaggedIds.length) {
      kinds.flagged = "no Flagged field";
      lines.push("the site has no Flagged field: flagged not checked");
    }
    const f = report.flow?.find((x) => x.scopeId === scope.id);
    if (!f) {
      // No history (its read failed) or no flow: slow and the cards' due dates were not judged.
      kinds.slow = "no history";
      kinds.due = "no history";
      if (hasHistory) lines.push("no flow for this scope: slow and card due dates not judged");
      return { lines, notJudged: { kinds, cards } };
    }
    const thin = f.columns.filter((c) => !c.enough).map((c) => c.column);
    if (thin.length) lines.push(`slow not judged in ${thin.join(", ")}: fewer than ${f.minCards} done cards`);
    const columnOf = (c: OpenCard): string | null => {
      const st = c.status;
      if (st?.category !== "indeterminate") return null;
      const col = scope.columns?.find((x) => x.statusIds.includes(st.id));
      return col ? col.name : scope.columns?.length ? null : st.name;
    };
    for (const c of open ?? []) {
      const col = columnOf(c);
      if (col && thin.includes(col)) add(c.key, `slow in ${col}`);
    }
    const gaps = f.unjudged ?? [];
    for (const u of gaps) add(u.issueKey.toUpperCase(), `slow on ${u.issueKey}`);
    if (gaps.length)
      lines.push(
        `slow not judged on ${keysText(gaps.map((u) => u.issueKey))}: a gap in the changelog, or a status on no board column`,
      );
    if (!f.due) {
      kinds.due = "not selected";
      lines.push("card due dates not judged (the forecast field is not selected)");
    } else {
      // The epics' own due dates are this view's to judge: only their cards count here.
      const cardKeys = open ? new Set(open.filter((c) => c.level === 0).map((c) => c.key)) : null;
      const unknownDue = f.due.filter(
        (d) =>
          d.risk === "unknown" &&
          (cardKeys ? cardKeys.has(d.issueKey.toUpperCase()) : !epics.has(d.issueKey.toUpperCase())),
      );
      for (const d of unknownDue) add(d.issueKey.toUpperCase(), `card due on ${d.issueKey}`);
      if (unknownDue.length)
        lines.push(
          `due date risk unknown on the open ${unknownDue.length === 1 ? "card" : "cards"} ${keysText(unknownDue.map((d) => d.issueKey))}: no forecast`,
        );
    }
    return { lines, notJudged: { kinds, cards } };
  };
  const scopes: ScopeEpics[] = [];
  for (const p of parts) {
    let outside: Map<string, { open: string[]; done: number }> | null = null;
    let outsideRead: "failed" | "truncated" | undefined;
    const keys = keysOf(p);
    try {
      outside = keys.length ? await collectOutside(l.client, p.scope, keys, settings.historyMax) : new Map();
      if (!outside) {
        outsideRead = "truncated";
        warnings.push(
          `${p.scope.label}: more than ${settings.historyMax} cards of its epics are outside the scope; they were not counted. Use --history-max to raise the limit.`,
        );
      }
    } catch (err) {
      outsideRead = "failed";
      warnings.push(`${p.scope.label}: could not read the epics' cards outside the scope (${(err as Error).message}).`);
    }
    const j = judged(p.scope, p.open, Boolean(p.h));
    scopes.push(
      epicRollup({
        scopeId: p.scope.id,
        scopeLabel: p.scope.label,
        until: l.ctx.until,
        timeZone: l.jiraTimeZone,
        statuses: l.ctx.statuses,
        history: p.h ? { since: p.h.since, issues: p.own, truncated: p.h.truncated } : null,
        open: p.open,
        openTruncated: p.openTruncated,
        epics,
        outside,
        ...(outsideRead ? { outsideRead } : {}),
        notes,
        unchecked: j.lines,
        notJudged: j.notJudged,
      }),
    );
  }
  return { scopes, tz: l.tz, dueTz: l.jiraTimeZone, warnings };
}

/** The questions `jiradiff pace` takes, as given: --by and --cards (each may repeat). */
export interface PaceAsk {
  by?: string[];
  cards?: string[];
}

/**
 * `jiradiff pace`: per scope, how many cards finish by a date and when N cards are done, at the
 * scope's pace (see pace.ts), now (it refuses --until). It reads what the daily report reads with
 * its history, without the stalled search, and then per scope one search for the open cards (the
 * epics view's, paged, at most --history-max). A card in two scopes counts in the first.
 */
export async function loadPace(
  args: DiffArgs,
  ask: PaceAsk,
  config: FileConfig,
  log: (s: string) => void,
  makeClient?: ClientFactory,
  opts: LoadOptions = {},
): Promise<{ scopes: ScopePace[]; tz: string; dueTz: string; warnings: string[] }> {
  const end = (args.until ?? args.to ?? "").trim();
  if (end && end.toLowerCase() !== "now")
    throw new UsageError(
      `pace reads the open cards as they are now and looks ahead from now; it takes no --until (got "${end}"). Ask for a day ahead with --by.`,
    );
  const cards = (ask.cards ?? []).map(checkCards);
  // A --by is checked before Jira is asked, in the zone whose days end last; again in the Jira profile's below.
  for (const b of ask.by ?? []) checkBy(b, Date.now(), "Etc/GMT+12");
  const settings = settingsFrom(args, config, true);
  if (settings.history === 0)
    throw new UsageError("pace is taken from the history, and --history is 0. Give a length such as 12w or 84d.");
  const l = await load({ ...args, "stalled-days": "0" }, config, log, makeClient, { ...opts, needsHistory: true });
  const until = l.ctx.until;
  const by = (ask.by ?? []).map((b) => checkBy(b, until, l.jiraTimeZone));
  const warnings = [...l.warnings];
  const seenHistory = new Set<string>();
  const seenOpen = new Set<string>();
  const scopes: ScopePace[] = [];
  for (const scope of l.scopes) {
    if (filtersOnStatus(scope.jql))
      warnings.push(
        `${scope.label}: the scope's JQL filters on status, statusCategory or resolution, so done cards that no longer match it are missing from the history: the pace may be too low.`,
      );
    const h = l.history?.find((x) => x.scopeId === scope.id);
    const own = (h?.issues ?? []).filter((i) => !seenHistory.has(i.id));
    for (const i of own) seenHistory.add(i.id);
    let open: number | null = null;
    let openRead: "failed" | "truncated" | undefined;
    try {
      const res = await collectOpenCards(l.client, scope, settings.historyMax, []);
      const mine = res.cards.filter((c) => !seenOpen.has(c.key));
      for (const c of mine) seenOpen.add(c.key);
      if (res.truncated) {
        openRead = "truncated";
        warnings.push(
          `${scope.label}: more than ${settings.historyMax} open cards, so the open count is not known. Use --history-max to raise the limit.`,
        );
      } else open = mine.filter((c) => c.level === 0).length;
    } catch (err) {
      openRead = "failed";
      warnings.push(`${scope.label}: could not read the open cards (${(err as Error).message}).`);
    }
    scopes.push(
      scopePace({
        scopeId: scope.id,
        scopeLabel: scope.label,
        until,
        timeZone: l.jiraTimeZone,
        statuses: l.ctx.statuses,
        history: h ? { since: h.since, issues: own, truncated: h.truncated } : null,
        open,
        ...(openRead ? { openRead } : {}),
        ...(by.length ? { by } : {}),
        ...(cards.length ? { cards } : {}),
      }),
    );
  }
  return { scopes, tz: l.tz, dueTz: l.jiraTimeZone, warnings };
}

export async function runChangedFields(
  args: DiffArgs,
  config: FileConfig,
  nameFilter: string | undefined,
  log: (s: string) => void,
  makeClient?: ClientFactory,
): Promise<Listing> {
  const l = await load(args, config, log, makeClient, { needsHistory: false });
  type Stat = {
    field: string;
    fieldId: string | null;
    group: FieldGroup;
    changes: number;
    issues: number;
    shown: boolean;
  };
  const stats = new Map<string, Stat & { issueIds: Set<string> }>();
  for (const issue of l.issues) {
    for (const h of issue.histories) {
      if (h.at <= l.ctx.since || h.at > l.ctx.until) continue;
      if (l.ctx.ignoreBots && h.author.isBot) continue;
      for (const item of h.items) {
        const ref = resolveField(item, l.ctx.catalog);
        const s = stats.get(ref.key) ?? {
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
  const comments = l.issues.flatMap((i) =>
    i.comments
      .filter((c) => c.created > l.ctx.since && c.created <= l.ctx.until && !(l.ctx.ignoreBots && c.author.isBot))
      .map(() => i.id),
  );
  const rows: Stat[] = [...stats.values()].map(({ issueIds, ...s }) => ({ ...s, issues: issueIds.size }));
  if (comments.length)
    rows.push({
      field: "Comment",
      fieldId: null,
      group: "content",
      changes: comments.length,
      issues: new Set(comments).size,
      shown: l.ctx.selector(PSEUDO_FIELDS.comment),
    });
  const list = rows
    .filter(
      (r) =>
        !nameFilter ||
        r.field.toLowerCase().includes(nameFilter.toLowerCase()) ||
        (r.fieldId ?? "").toLowerCase().includes(nameFilter.toLowerCase()),
    )
    .sort((a, b) => b.changes - a.changes);
  return {
    title: `Fields changed ${formatDateTime(l.ctx.since, l.tz)} → ${formatDateTime(l.ctx.until, l.tz)} (${l.tz}) in ${l.scopes.map((s) => scopeTitle(s)).join(", ")}`,
    columns: ["Field", "Id", "Group", "Changes", "Issues", "Shown"],
    rows: list.map((r) => [
      r.field,
      r.fieldId ?? "",
      `@${r.group}`,
      String(r.changes),
      String(r.issues),
      r.shown ? "yes" : "no",
    ]),
    widths: [44],
    data: {
      window: { since: new Date(l.ctx.since).toISOString(), until: new Date(l.ctx.until).toISOString() },
      fields: list,
    },
    empty: "No fields changed in this window.",
    hint: 'Pick fields with --fields, hide them with --exclude. Names, ids and groups work, e.g. --exclude "Date-In*".\nAll Jira fields: jiradiff fields (without a board, filter, project or view).',
  };
}

export function hasScopeArgs(args: DiffArgs): boolean {
  return Boolean(args.board?.length || args.filter?.length || args.project?.length || args.jql?.length || args.view);
}

/** Lookup commands. Returns null when `command` is not one of them. */
export async function runLookup(
  command: string,
  args: DiffArgs,
  rest: string[],
  log: (s: string) => void,
  client: ClientFactory = envClient(args, log),
): Promise<Listing | null> {
  const name = rest.join(" ").trim() || undefined;
  const projects = parseList(args.project);
  switch (command) {
    case "boards":
      if (projects.length > 1) throw new UsageError("boards takes one --project.");
      return boardsListing(client(), { name, project: projects[0], details: Boolean(args.details) });
    case "filters":
      return filtersListing(client(), { name });
    case "projects":
      return projectsListing(client(), { name });
    case "versions":
      if (!projects.length)
        throw new UsageError(
          "versions needs a project: jiradiff versions -p <key>. Run jiradiff projects to find keys.",
        );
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
