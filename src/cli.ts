#!/usr/bin/env bun
// jiradiff: show what changed in Jira between two points in time.

import { parseArgs } from "node:util";
import { VERSION } from "./version.ts";
import { credentialsFromEnv, loadConfig, type FileConfig } from "./config.ts";
import { DEFAULT_EXCLUDE, FIELD_GROUPS } from "./fields.ts";
import { JiraClient, JiraError } from "./jira.ts";
import { fieldCatalogListing, renderListing, viewsListing } from "./discover.ts";
import {
  LOOKUP_COMMANDS,
  UsageError,
  hasScopeArgs,
  loadBlocked,
  loadEpics,
  loadPace,
  loadColumnFlow,
  loadExplanation,
  loadReport,
  loadWeekly,
  parseDisplay,
  positiveInt,
  runChangedFields,
  runLookup,
} from "./service.ts";
import { blockedJson, blockedText } from "./blocked.ts";
import { epicsJson, epicsText } from "./epics.ts";
import { columnFlowJson, columnFlowText } from "./columnflow.ts";
import { explainJson, explainText } from "./explain.ts";
import { renderHtml } from "./render/html.ts";
import { renderJson } from "./render/json.ts";
import { renderMarkdown } from "./render/markdown.ts";
import { detectDepth, detectTheme, Painter, sanitize, type ColorMode } from "./render/ansi.ts";
import { renderText } from "./render/text.ts";
import { renderBoards } from "./render/board.ts";
import { blockedView } from "./render/blockedview.ts";
import { epicsView } from "./render/epicsview.ts";
import { paceView } from "./render/paceview.ts";
import { paceJson, paceText } from "./pace.ts";
import { flowView } from "./render/flowchart.ts";
import { explainView } from "./render/timeline.ts";
import { renderVisual } from "./render/visual.ts";
import { renderWeeklyPage } from "./render/weeklyhtml.ts";
import { weeklyJson, weeklyMarkdown, weeklyText } from "./weekly.ts";
import { runViewer } from "./tui.ts";
import { HistoryCache } from "./collect.ts";
import { McpServer, runMcpStdio } from "./mcp.ts";
import { newToken, queryFromArgs, serve, startLink } from "./server.ts";
import { didYouMean, suggest } from "./suggest.ts";
import { doctorMain } from "./doctor.ts";

export { VERSION };

const HELP = `jiradiff ${VERSION}: what changed in Jira between two points in time.

Usage
  jiradiff [diff] [scope] [window] [fields] [output]
  jiradiff ui [scope] [window] [fields]   Interactive viewer in the terminal:
                                          issue list and side-by-side diff; v
                                          shows the board (? lists the keys)
  jiradiff serve [scope] [window]         Web view in your browser: the diff
                                          and the board, on phones and
                                          desktops. Prints the link to open
                                          (see "Web view" below)
  jiradiff mcp                            MCP server on stdio, for AI agents
  jiradiff doctor [scope] [-o json]       Check jiradiff's assumptions against
                                          your Jira, read-only; prints PASS,
                                          WARN, FAIL per check (exit 1 on FAIL).
                                          --raw-errors shows Jira's error texts
                                          in full (may name your data; read
                                          before sharing)
  jiradiff explain <KEY> [scope] [--until <time>] [-o visual|text|json]
                                          Where one card's time went in its
                                          current cycle: time per column vs
                                          the usual time, moves back, and
                                          while flagged, blocked or
                                          unassigned (see "Explain a card")
  jiradiff flow [scope] [--until <time>] [-o visual|text|json]
                                          Cards per column per day over the
                                          history: where work piles up, with
                                          findings (see "Cards per column")
  jiradiff weekly [scope] [--until <time>] [-o markdown|text|json|html]
                                          One page for a staff meeting: the 7
                                          days to --until (default now): what
                                          finished, what is slow, stalled or
                                          at risk, and the week against the
                                          weeks before. Markdown by default
  jiradiff blocked [scope] [--until <time>] [-o visual|text|json]
                                          Blocked time by cause over the
                                          history: per blocking issue, flags
                                          and waiting statuses, in card-days
                                          (see "Blocked time")
  jiradiff epics [scope] [-o visual|text|json]
                                          Risk per epic: open and done cards,
                                          findings, a range for the open
                                          cards, the epic's due date against
                                          it (see "Risk per epic")
  jiradiff pace [scope] [--by <day>] [--cards <n>] [-o visual|text|json]
                                          The scope's pace: how many cards
                                          finish by a day, when n cards are
                                          done (see "Pace")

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
                            --from and --to are other names for --since, --until
                            Times: now, 24h, 3d, 2w, yesterday, today, monday,
                            2026-11-25, "2026-11-25 09:00", 2026-11-25T09:00:00Z.
                            Relative --since values count back from --until.
      --tz <zone>           Time zone to read and show times. Default: config,
                            then the API user's Jira profile time zone

Working time (default: calendar time, every hour counts)
      --working-days <d>    Count durations on these days only, e.g. mon-fri,
                            sun-thu or mon,tue,thu (off: calendar time)
      --working-hours <h>   ... and within these hours, e.g. 09:00-17:00; a
                            day "d" is then one working day (8h here).
                            Alone, the days are mon-fri
      --working-tz <zone>   The team's zone for the days and hours (default:
                            config workingTimezone, then the Jira profile's;
                            not --tz). Holidays are not known

Fields (names, ids, cf[123], globs like "Date-In*", or groups)
  -f, --fields <list>       Show only these, e.g. status,assignee,duedate,@people
  -x, --exclude <list>      Hide these
      --all-fields          Also show the noisy fields hidden by default
                            (${DEFAULT_EXCLUDE.join(", ")})
      --ignore-bots         Hide changes made by apps (Automation, integrations)
      --show-reverted       Show fields that changed and went back to the start value
  Groups: ${Object.keys(FIELD_GROUPS)
    .map((g) => `@${g}`)
    .join(" ")}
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
      --theme <t>           dark or light terminal background (default:
                            config theme, then JIRADIFF_THEME, then a guess
                            from COLORFGBG, else dark)
      --width <n>           Line width (default: the terminal width, else 120)
      --log                 Every change in time order, instead of the net change
      --brief               Summary and "needs attention" only
      --text-lines <n>      Lines shown per long text field (default 4 compact
                            and markdown, 30 split / unified, 60 html, 400 ui)
      --max-issues <n>      Issue limit per scope (default 2000)
      --stalled-days <n>    Needs attention: in-progress issues with no change or
                            comment for n days (default 5; 0 turns it off;
                            only when the window ends now)
      --history <d>         Done cards over this period give the usual time per
                            column, for "slow for its column" (default 12w;
                            0 turns it off). Read only, never saved to disk
      --history-max <n>     Card limit per scope for the history (default 3000)
      --no-color            No ANSI colours (also NO_COLOR=1)
      --config <path>       Config file (default ./jiradiff.json, then
                            ~/.config/jiradiff/config.json)
  -v, --verbose             Log API requests to stderr
  -h, --help, --version

Explain a card (jiradiff explain)
  jiradiff explain APP-311 -b 42
  Reads the scope's flow history (--history, default 12w) for the usual
  time per column, then prints one card's current cycle as compact text
  for agents and people: fixed line order, "key value" pairs, "|"
  columns, UTC times, durations in d and h, who and when for each claim,
  and what Jira cannot tell. -o json gives the same as JSON. A condition
  is named as the main one only when it covers 40% of the time since the
  card started; conditions overlap, so their shares can exceed 100%.
  On a terminal it draws the card's path instead (-o visual): each visit
  on one time axis, coloured by its column's share of the time, the
  conditions as bands, and each column's total against the usual range.
  -o text forces the text for agents; in a pipe it is the default.

Cards per column (jiradiff flow)
  jiradiff flow -b 42
  Rebuilds from the history's changelogs (--history, default 12w; no other
  Jira request) the cards in each in-progress column at the end of each day
  (midnight in --tz, default your Jira profile zone), and the cards that
  arrived in and left each column. To Do and Done get arrivals and
  departures only. Then: which column grew most, where more cards arrived
  than left day after day, and each column now against its usual range.
  Unknown days (a changelog gap, a history cut at --history-max) are
  marked, never guessed. Only cards in the scope now are counted.
  On a terminal it draws a chart (-o visual); in a pipe, and with -o text,
  it prints compact text for agents with weekly values; -o json has the
  daily series.

Blocked time (jiradiff blocked)
  jiradiff blocked -b 42
  Adds up, over the history (--history, default 12w), the time cards spent
  between their start (a move into In Progress) and done while linked as
  "is blocked by" an issue that was open (per blocking issue), while
  flagged, and in a status named like blocked, on hold or impediment. In
  card-days, or working time with --working-days or --working-hours. Each
  line counts a card's time once; lines overlap, and the total counts each
  instant of a card once. Links whose start or end the changelog does not
  show, and blockers it cannot read, are listed, never counted. Beyond the
  history it reads the links Jira holds now (one search) and the blocking
  issues the history does not hold. -o visual (on a terminal), text (in a
  pipe), json (every line and card).

Risk per epic (jiradiff epics)
  jiradiff epics -b 42
  For each epic with cards in the scope (a card's epic is its parent
  field): its open cards, its cards done in the history, its cards outside
  the scope, the open ones slow, stalled, blocked, flagged or with a due
  date at risk (and what could not be judged), and a range for when its
  open cards are done, at its own pace with its doubt: its cards done over
  its whole weeks in the history, weekly counts taken as Poisson with a
  rate from Gamma(done + 0.5, weeks) (exact, no sampling), from the week
  15% of those futures finished to the week 85% did. Its own due date:
  overdue once over with open cards; with 8 or more done cards, likely late
  before the range, at risk before its middle (50%), else no finding.
  "unknown" with the reason under 3 done cards or 8 weeks, when a read
  failed or was cut, or with open cards outside the scope. Always now: it
  takes no --until. Beyond what the report reads: one search for the open
  cards, one per 100 epics for their cards outside the scope, one bulk
  read per 100 epics for their fields.

Pace (jiradiff pace)
  jiradiff pace -b 42                     cards done in the next 2, 4 and 8
                                          weeks, and when the open cards are
  jiradiff pace -b 42 --by 2026-12-31     how many cards finish by that day
  jiradiff pace -b 42 --cards 20          when 20 cards are done
  From the scope's cards done per whole week in the history (--history,
  default 12w), with the model of the epics' range: weekly counts taken as
  Poisson with a rate from Gamma(done + 0.5, weeks) (exact, no sampling).
  A count runs from its 15% to its 85% value (middle: 50%), a date from
  the week 15% of the futures had done the cards to the week 85% had.
  Weekly counts more uneven than Poisson allows widen the ranges, and a
  line says so.
  --by: a day (to its end in the Jira profile's zone), a time ahead (4w,
  30d) or an ISO time; --cards: 1 to 100000; both may repeat. "unknown"
  with the reason under 3 done cards or 8 weeks, or when a read failed or
  was cut. It assumes the pace holds, cards alike in size and, for a date,
  no cards added; it is not a promise. Always now: it takes no --until.
  Beyond what the report reads: one search for the open cards.

Web view (jiradiff serve)
  1. Start it, with your Jira credentials (see Credentials):
       doppler run --project tools --config atlassian -- jiradiff serve -b 42
  2. Open the link it prints: http://127.0.0.1:8787/?board=42&token=...
     A scope and window given to serve fill in the link; without them, the
     page asks for a board (or filter, project, JQL) and a time window.
  3. Change the board and the window in the form at the top of the page.
  It runs until Ctrl-C. The browser keeps the token for 30 days, but a new
  token is made at every start unless JIRADIFF_TOKEN is set. The same server
  has a JSON API (/api/diff) and MCP over HTTP (/mcp).
      --host <addr>         Address to listen on (default 127.0.0.1; use
                            0.0.0.0 to reach it from a phone on your network)
      --port <n>            Port (default 8787)
      --token <t>           Access token (default: JIRADIFF_TOKEN, else a new
                            random one each start). Printed in the start link
      --cache <seconds>     Reuse a report for the same question (default 60)
      --tls-cert <file>     Serve HTTPS with this certificate (PEM) ...
      --tls-key <file>      ... and this private key

Credentials (environment): ATLASSIAN_BASE_URL, ATLASSIAN_API_USERNAME,
ATLASSIAN_API_TOKEN (or JIRA_BASE_URL, JIRA_EMAIL, JIRA_API_TOKEN, or
TWG_SITE, TWG_USER, TWG_TOKEN). With Doppler:
  doppler run --project tools --config atlassian -- jiradiff --board 42

Examples
  jiradiff --board "Team Board" --project SUP
  jiradiff --filter AIOUT --filter "API2 Project Filter"
  jiradiff boards -p SQUAD
  jiradiff -b 42 --since monday --fields @workflow,@people,duedate
  jiradiff ui -b 42 --since monday
  jiradiff -b 42 --display board
  jiradiff -b 42 --format html > today.html
  jiradiff serve -b 42 --since monday
  jiradiff -b 42 --display split --color always | less -R
  jiradiff -p APP --since 2026-11-01 --until 2026-11-08 --format md
  jiradiff -b 42 --format json --ignore-bots > diff.json
  jiradiff explain APP-311 -b 42 --format json
  jiradiff flow -b 42 --history 8w
  jiradiff weekly -b 42 > week.md
  jiradiff blocked -b 42 --working-hours 09:00-17:00
`;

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
  "working-days": { type: "string" },
  "working-hours": { type: "string" },
  "working-tz": { type: "string" },
  fields: { type: "string", short: "f", multiple: true },
  exclude: { type: "string", short: "x", multiple: true },
  "all-fields": { type: "boolean" },
  by: { type: "string", multiple: true },
  cards: { type: "string", multiple: true },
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
  "stalled-days": { type: "string" },
  history: { type: "string" },
  "history-max": { type: "string" },
  "no-color": { type: "boolean" },
  config: { type: "string" },
  verbose: { type: "boolean", short: "v" },
  host: { type: "string" },
  port: { type: "string" },
  token: { type: "string" },
  cache: { type: "string" },
  "tls-cert": { type: "string" },
  "tls-key": { type: "string" },
  details: { type: "boolean" },
  all: { type: "boolean" },
  "raw-errors": { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
} as const;

type Args = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>["values"];

type Format = "text" | "markdown" | "json" | "html";

function parseColor(args: Args): ColorMode {
  if (args["no-color"]) return "never";
  const c = (args.color ?? "auto").toLowerCase();
  if (c === "auto" || c === "always" || c === "never") return c;
  throw new UsageError(`Unknown --color "${args.color}". Use auto, always or never.`);
}

function themeArg(args: Args, config: FileConfig): "dark" | "light" {
  const t = args.theme ?? config.theme;
  if (t !== undefined && t !== "dark" && t !== "light")
    throw new UsageError(`Unknown --theme "${t}". Use dark or light.`);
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

async function runDiff(
  args: Args,
  config: FileConfig,
  out: (s: string) => void,
  log: (s: string) => void,
): Promise<void> {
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
    return out(
      renderHtml(report, {
        context: 2,
        maxRows: Math.max(1, positiveInt(args["text-lines"], "--text-lines", 60)),
        brief,
        extras,
      }),
    );
  }
  if (format === "markdown")
    return out(renderMarkdown(report, { brief, textLines: positiveInt(args["text-lines"], "--text-lines", 4) }));

  const isTTY = Boolean(process.stdout.isTTY);
  const w = width ?? (process.stdout.columns || 120);
  const display =
    settings.display === "auto" ? (isTTY ? (w >= 110 ? "split" : "unified") : "compact") : settings.display;
  const painter = new Painter(detectDepth(colorMode, isTTY), theme);
  if (display === "compact" || (display === "board" && report.mode === "log")) {
    out(
      renderText(report, {
        color: painter.on,
        brief,
        textLines: positiveInt(args["text-lines"], "--text-lines", 4),
        width: w,
      }),
    );
  } else if (display === "board") {
    const extras = brief ? undefined : await boardExtras();
    out(renderBoards(report, painter, { width: w, brief, extras }));
  } else {
    const maxRows = positiveInt(args["text-lines"], "--text-lines", 30);
    out(
      renderVisual(report, painter, {
        width: w,
        split: display === "split",
        brief,
        context: 2,
        maxRows: Math.max(1, maxRows),
      }),
    );
  }
}

async function runExplain(
  args: Args,
  config: FileConfig,
  rest: string[],
  out: (s: string) => void,
  log: (s: string) => void,
): Promise<void> {
  // On a terminal, the picture for people; in a pipe (or with -o text), the text for agents.
  const isTTY = Boolean(process.stdout.isTTY);
  const format = (args.format ?? (isTTY ? "visual" : "text")).toLowerCase();
  if (!["text", "txt", "json", "visual"].includes(format))
    throw new UsageError(`explain prints text, visual or json; --format ${args.format} is for the diff.`);
  if (rest.length !== 1) throw new UsageError("explain takes one issue key: jiradiff explain APP-311 -b 42.");
  const colorMode = parseColor(args);
  const theme = themeArg(args, config);
  const width = args.width === undefined ? undefined : Math.max(40, positiveInt(args.width, "--width", 120));
  const { explanation, tz, warnings } = await loadExplanation(rest[0]!, args, config, log);
  if (format === "json") return out(explainJson(explanation, tz, warnings));
  for (const w of warnings) log(`Warning: ${w}`);
  if (format === "visual") {
    const painter = new Painter(detectDepth(colorMode, isTTY), theme);
    const asNow = !(args.until ?? args.to ?? "").trim() || (args.until ?? args.to)!.trim().toLowerCase() === "now";
    return out(
      `${explainView(explanation, painter, { width: width ?? (process.stdout.columns || 100), tz, asNow }).join("\n")}\n`,
    );
  }
  out(explainText(explanation));
}

async function runFlow(
  args: Args,
  config: FileConfig,
  rest: string[],
  out: (s: string) => void,
  log: (s: string) => void,
): Promise<void> {
  // As explain: the chart on a terminal, the text for agents in a pipe (or with -o text).
  const isTTY = Boolean(process.stdout.isTTY);
  const format = (args.format ?? (isTTY ? "visual" : "text")).toLowerCase();
  if (!["text", "txt", "json", "visual"].includes(format))
    throw new UsageError(`flow prints text, visual or json; --format ${args.format} is for the diff.`);
  if (rest.length)
    throw new UsageError(`flow takes no other words; give the scope with -b, -F, -p or -q, got "${rest.join(" ")}".`);
  const colorMode = parseColor(args);
  const theme = themeArg(args, config);
  const width = args.width === undefined ? undefined : Math.max(40, positiveInt(args.width, "--width", 120));
  const { flows, tz, warnings } = await loadColumnFlow(args, config, log);
  if (format === "json") return out(columnFlowJson(flows, tz, warnings));
  for (const w of warnings) log(`Warning: ${w}`);
  if (format === "visual") {
    const painter = new Painter(detectDepth(colorMode, isTTY), theme);
    const asNow = !(args.until ?? args.to ?? "").trim() || (args.until ?? args.to)!.trim().toLowerCase() === "now";
    return out(`${flowView(flows, painter, { width: width ?? (process.stdout.columns || 100), asNow }).join("\n")}\n`);
  }
  out(columnFlowText(flows));
}

async function runWeekly(
  args: Args,
  config: FileConfig,
  rest: string[],
  out: (s: string) => void,
  log: (s: string) => void,
): Promise<void> {
  // Markdown by default: made to paste into a document or a chat.
  const format = parseFormat(args.format ?? "markdown");
  if (rest.length)
    throw new UsageError(`weekly takes no other words; give the scope with -b, -F, -p or -q, got "${rest.join(" ")}".`);
  const report = await loadWeekly(args, config, log);
  if (format === "json") return out(weeklyJson(report));
  if (format === "html") return out(renderWeeklyPage(report));
  if (format === "text") return out(weeklyText(report));
  out(weeklyMarkdown(report));
}

async function runBlocked(
  args: Args,
  config: FileConfig,
  rest: string[],
  out: (s: string) => void,
  log: (s: string) => void,
): Promise<void> {
  // As flow: the table on a terminal, the text for agents in a pipe (or with -o text).
  const isTTY = Boolean(process.stdout.isTTY);
  const format = (args.format ?? (isTTY ? "visual" : "text")).toLowerCase();
  if (!["text", "txt", "json", "visual"].includes(format))
    throw new UsageError(`blocked prints text, visual or json; --format ${args.format} is for the diff.`);
  if (rest.length)
    throw new UsageError(
      `blocked takes no other words; give the scope with -b, -F, -p or -q, got "${rest.join(" ")}".`,
    );
  const colorMode = parseColor(args);
  const theme = themeArg(args, config);
  const width = args.width === undefined ? undefined : Math.max(60, positiveInt(args.width, "--width", 120));
  const { scopes, tz, warnings } = await loadBlocked(args, config, log);
  if (format === "json") return out(blockedJson(scopes, tz, warnings));
  for (const w of warnings) log(`Warning: ${w}`);
  if (format === "visual") {
    const painter = new Painter(detectDepth(colorMode, isTTY), theme);
    const asNow = !(args.until ?? args.to ?? "").trim() || (args.until ?? args.to)!.trim().toLowerCase() === "now";
    return out(
      `${blockedView(scopes, painter, { width: width ?? (process.stdout.columns || 100), asNow, tz }).join("\n")}\n`,
    );
  }
  out(blockedText(scopes));
}

async function runEpics(
  args: Args,
  config: FileConfig,
  rest: string[],
  out: (s: string) => void,
  log: (s: string) => void,
): Promise<void> {
  // As blocked: the roll-up on a terminal, the text for agents in a pipe (or with -o text).
  const isTTY = Boolean(process.stdout.isTTY);
  const format = (args.format ?? (isTTY ? "visual" : "text")).toLowerCase();
  if (!["text", "txt", "json", "visual"].includes(format))
    throw new UsageError(`epics prints text, visual or json; --format ${args.format} is for the diff.`);
  if (rest.length)
    throw new UsageError(`epics takes no other words; give the scope with -b, -F, -p or -q, got "${rest.join(" ")}".`);
  const colorMode = parseColor(args);
  const theme = themeArg(args, config);
  const width = args.width === undefined ? undefined : Math.max(60, positiveInt(args.width, "--width", 120));
  const { scopes, tz, dueTz, warnings } = await loadEpics(args, config, log);
  if (format === "json") return out(epicsJson(scopes, tz, dueTz, warnings));
  for (const w of warnings) log(`Warning: ${w}`);
  if (format === "visual") {
    const painter = new Painter(detectDepth(colorMode, isTTY), theme);
    return out(
      `${epicsView(scopes, painter, { width: width ?? (process.stdout.columns || 100), dueTz }).join("\n")}\n`,
    );
  }
  out(epicsText(scopes, dueTz));
}

async function runPace(
  args: Args,
  config: FileConfig,
  rest: string[],
  out: (s: string) => void,
  log: (s: string) => void,
): Promise<void> {
  // As epics: the chart on a terminal, the text for agents in a pipe (or with -o text).
  const isTTY = Boolean(process.stdout.isTTY);
  const format = (args.format ?? (isTTY ? "visual" : "text")).toLowerCase();
  if (!["text", "txt", "json", "visual"].includes(format))
    throw new UsageError(`pace prints text, visual or json; --format ${args.format} is for the diff.`);
  if (rest.length)
    throw new UsageError(
      `pace takes no other words; give the scope with -b, -F, -p or -q and the questions with --by or --cards, got "${rest.join(" ")}".`,
    );
  const colorMode = parseColor(args);
  const theme = themeArg(args, config);
  const width = args.width === undefined ? undefined : Math.max(60, positiveInt(args.width, "--width", 120));
  const { scopes, tz, dueTz, warnings } = await loadPace(args, { by: args.by, cards: args.cards }, config, log);
  if (format === "json") return out(paceJson(scopes, tz, dueTz, warnings));
  for (const w of warnings) log(`Warning: ${w}`);
  if (format === "visual") {
    const painter = new Painter(detectDepth(colorMode, isTTY), theme);
    return out(`${paceView(scopes, painter, { width: width ?? (process.stdout.columns || 100), dueTz }).join("\n")}\n`);
  }
  out(paceText(scopes, dueTz));
}

async function runServe(
  args: Args,
  config: FileConfig,
  configPath: string | null,
  log: (s: string) => void,
): Promise<void> {
  credentialsFromEnv(); // Fail now, not on the first request, when credentials are missing.
  if (Boolean(args["tls-cert"]) !== Boolean(args["tls-key"]))
    throw new UsageError("HTTPS needs both --tls-cert and --tls-key.");
  const given = args.token ?? process.env.JIRADIFF_TOKEN;
  if (given !== undefined && given.length < 16) throw new UsageError("The access token needs at least 16 characters.");
  const token = given ?? newToken();
  const host = args.host ?? "127.0.0.1";
  const running = await serve({
    host,
    port: positiveInt(args.port, "--port", 8787),
    token,
    config,
    configPath,
    cacheSeconds: positiveInt(args.cache, "--cache", 60),
    tls: args["tls-cert"] ? { cert: args["tls-cert"], key: args["tls-key"]! } : undefined,
    log: args.verbose ? log : (s) => (s.startsWith("serve:") ? log(s) : undefined),
  });
  const exposed = !["127.0.0.1", "localhost", "::1"].includes(host);
  log(`jiradiff ${VERSION}: web view of Jira (read-only) at ${running.url}. Ctrl-C stops it.`);
  log(
    `Open this link in your browser (once per browser; it then keeps the token in a cookie):\n  ${startLink(running.url, args, token)}`,
  );
  if (!queryFromArgs(args).toString())
    log(
      "The page asks for a board (or filter, project, JQL) and a time window. To open one directly, start with them: jiradiff serve -b <board> --since monday",
    );
  if (exposed) log(`From a phone on the same network, use this computer's address instead of ${host}.`);
  if (exposed && !args["tls-cert"])
    log(
      "Note: plain HTTP. Off a trusted network, put it behind HTTPS (--tls-cert/--tls-key, a reverse proxy or a VPN).",
    );
  log(`MCP over HTTP: POST ${running.url}/mcp with "Authorization: Bearer <token>"`);
  if (given === undefined)
    log("The token changes at every start; set JIRADIFF_TOKEN (16+ characters) to keep links working.");
}

async function runUi(args: Args, config: FileConfig, log: (s: string) => void): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new UsageError(
      "jiradiff ui needs an interactive terminal. To print the visual diff instead, use --display split (or unified).",
    );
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
  // The e key: one card's explanation at the window's end, with the history kept between cards.
  // Nothing is logged while the viewer owns the screen.
  const historyCache = new HistoryCache();
  await runViewer(report, new Painter(detectDepth(colorMode, true), theme), {
    split,
    context: 3,
    maxRows: Math.max(1, maxRows),
    mode: settings.display === "board" ? "board" : "diff",
    extras,
    explain: async (key) => ({
      ...(await loadExplanation(
        key,
        { ...args, until: args.until ?? new Date(report.window.until).toISOString() },
        config,
        () => {},
        undefined,
        { historyCache },
      )),
      asNow: !(args.until ?? args.to ?? "").trim() || (args.until ?? args.to)!.trim().toLowerCase() === "now",
    }),
  });
  for (const w of report.warnings) log(`Warning: ${w}`);
}

const COMMANDS = [
  "diff",
  "ui",
  "serve",
  "mcp",
  "doctor",
  "explain",
  "flow",
  "weekly",
  "blocked",
  "epics",
  "pace",
  ...LOOKUP_COMMANDS,
];
/** Words people try for the web view and for the terminal viewer. */
const COMMAND_WORDS: Record<string, string> = {
  web: "serve",
  webview: "serve",
  browser: "serve",
  server: "serve",
  html: "serve",
  http: "serve",
  app: "serve",
  www: "serve",
  site: "serve",
  tui: "ui",
  viewer: "ui",
  interactive: "ui",
  terminal: "ui",
};

function commandHint(command: string): string {
  const word = COMMAND_WORDS[command.toLowerCase().replace(/[^a-z]/g, "")];
  if (word === "serve")
    return " For the web view in your browser, run: jiradiff serve (see Web view in jiradiff --help).";
  if (word === "ui") return " For the interactive viewer in the terminal, run: jiradiff ui.";
  return didYouMean(suggest(command, COMMANDS, (c) => [c], 3));
}

export async function main(argv: string[]): Promise<number> {
  const out = (s: string): void => {
    process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);
  };
  // Warnings, errors and progress quote Jira text (names, JQL, error messages): clean them for the terminal.
  const log = (s: string): void => {
    process.stderr.write(`${sanitize(s)}\n`);
  };
  try {
    const { values: args, positionals } = parseArgs({
      args: argv,
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    });
    if (args.help) {
      out(HELP);
      return 0;
    }
    if (args.version) {
      out(VERSION);
      return 0;
    }
    const [command = "diff", ...rest] = positionals;
    if (command !== "pace" && (args.by || args.cards))
      throw new UsageError(`--by and --cards are for jiradiff pace, not ${command}.`);
    // explain, flow, blocked, epics and pace check their own formats (text, visual, json).
    const format = ["explain", "flow", "blocked", "epics", "pace"].includes(command)
      ? "text"
      : parseFormat(args.format);
    if (format === "html" && LOOKUP_COMMANDS.includes(command)) {
      throw new UsageError(`${command} prints text, markdown or json; --format html is for the diff.`);
    }
    const listFormat = (): "text" | "markdown" | "json" => (format === "html" ? "text" : format);
    const lookup = ["diff", "ui", "serve", "mcp", "explain", "flow", "weekly", "blocked", "epics", "pace"].includes(
      command,
    )
      ? null
      : await runLookup(command, args, rest, log);
    if (lookup) {
      out(renderListing(lookup, listFormat()));
      return 0;
    }
    const { config, path } = loadConfig(args.config);
    if (command === "doctor") return await doctorMain(args, config, out, log);
    if (command === "diff") await runDiff(args, config, out, log);
    else if (command === "ui") await runUi(args, config, log);
    else if (command === "serve") await runServe(args, config, path, log);
    else if (command === "explain") await runExplain(args, config, rest, out, log);
    else if (command === "flow") await runFlow(args, config, rest, out, log);
    else if (command === "weekly") await runWeekly(args, config, rest, out, log);
    else if (command === "blocked") await runBlocked(args, config, rest, out, log);
    else if (command === "epics") await runEpics(args, config, rest, out, log);
    else if (command === "pace") await runPace(args, config, rest, out, log);
    else if (command === "mcp") {
      credentialsFromEnv();
      if (args.verbose) log(`jiradiff ${VERSION} MCP server on stdio${path ? ` (config ${path})` : ""}`);
      await runMcpStdio(new McpServer({ config, configPath: path, log: args.verbose ? log : () => {} }));
    } else if (command === "views") out(renderListing(viewsListing(config, path, args.config), listFormat()));
    else if (command === "fields") {
      const name = rest.join(" ").trim() || undefined;
      const listing = hasScopeArgs(args)
        ? await runChangedFields(args, config, name, log)
        : await fieldCatalogListing(new JiraClient(credentialsFromEnv(), { log: args.verbose ? log : undefined }), {
            name,
            defaultExclude: args["all-fields"] ? [] : DEFAULT_EXCLUDE,
          });
      out(renderListing(listing, listFormat()));
    } else {
      throw new UsageError(
        `Unknown command "${command}".${commandHint(command)} Commands: ${COMMANDS.join(", ")}. See jiradiff --help.`,
      );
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
