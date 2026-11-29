// MCP server: the diff and the lookups as read-only tools for AI agents (Model Context Protocol).
// One JSON-RPC handler, two transports: stdio (`jiradiff mcp`) for local agents, and Streamable
// HTTP (POST /mcp on `jiradiff serve`) for agents that reach a shared server. No dependencies.

import { createInterface } from "node:readline";
import type { FileConfig } from "./config.ts";
import { HistoryCache } from "./collect.ts";
import { fieldCatalogListing, viewsListing, type Listing } from "./discover.ts";
import { DEFAULT_EXCLUDE } from "./fields.ts";
import { JiraError } from "./jira.ts";
import { Painter, sanitize } from "./render/ansi.ts";
import { renderBoards } from "./render/board.ts";
import { renderJson } from "./render/json.ts";
import { renderMarkdown } from "./render/markdown.ts";
import { renderText } from "./render/text.ts";
import { BRIEFING_LIMIT, briefingJson, briefingLimit, briefingText } from "./briefing.ts";
import { UNPLANNED_LIMIT, unplannedJson, unplannedToolText } from "./unplannedtool.ts";
import { blockedJson, blockedText, KEYS_SHOWN, LINES_SHOWN } from "./blocked.ts";
import {
  EPICS_SHOWN,
  epicsJson,
  epicsText,
  KEYS_SHOWN as EPIC_KEYS_SHOWN,
  MIN_DONE,
  MIN_VERDICT_DONE,
  MIN_WEEKS,
} from "./epics.ts";
import { DEFAULT_HORIZONS, MAX_CARDS, paceJson, paceText } from "./pace.ts";
import { columnFlowJson, columnFlowText, MIN_ABOVE, MIN_INFLOW_DAYS, USUAL_HIGH_P, USUAL_LOW_P } from "./columnflow.ts";
import { explainJson, explainText } from "./explain.ts";
import {
  NotFoundError,
  UsageError,
  envClient,
  hasScopeArgs,
  loadBlocked,
  loadEpics,
  loadPace,
  loadColumnFlow,
  loadExplanation,
  loadReport,
  loadWeekly,
  runChangedFields,
  runLookup,
  type ClientFactory,
  type DiffArgs,
} from "./service.ts";
import { VERSION } from "./version.ts";
import { weeklyJson, weeklyMarkdown, weeklyText } from "./weekly.ts";

/** Protocol versions this server speaks, newest first. */
export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type Id = string | number | null;
type Json = Record<string, unknown>;

export interface McpOptions {
  config: FileConfig;
  configPath: string | null;
  makeClient?: ClientFactory;
  log?: (s: string) => void;
  /** The flow history per scope, kept between calls. Default: a new one per server. */
  historyCache?: HistoryCache;
}

/** jira_explain's text: the text for agents, then its warnings, sanitised, in a second text block. */
export function explainToolText(body: string, warnings: string[]): string | string[] {
  return warnings.length ? [body, warnings.map((w) => `warning ${sanitize(w, true)}`).join("\n")] : body;
}

// ---------------------------------------------------------------------------------------------
// Tools

const str = (description: string): Json => ({ type: "string", description });
const strs = (description: string): Json => ({ type: "array", items: { type: "string" }, description });
const bool = (description: string): Json => ({ type: "boolean", description });

const SCOPE: Json = {
  boards: strs("Boards, by id or name (see list_boards). The board's saved filter and columns are used."),
  filters: strs("Saved filters, by id or name (see list_filters)."),
  projects: strs("Projects, by key or name (see list_projects)."),
  jql: strs("Any JQL, one scope per entry."),
  where: str('Extra JQL added to every scope, e.g. "assignee = currentUser()".'),
  view: str("A saved view from the config file (see list_views). Used when no scope is given."),
};

const WINDOW: Json = {
  since: str(
    'Start of the window ("B"). Examples: "24h", "7d", "yesterday", "monday", "2026-11-01", "2026-11-01 09:00", ISO 8601. Default: 24 hours before `until`.',
  ),
  until: str('End of the window ("A"). Same formats. Default: now.'),
  timezone: str("IANA time zone for reading and showing times. Default: the config file's, else the Jira user's."),
};

const WORKING: Json = {
  working_days: str(
    'Count durations in working time on these days only, e.g. "mon-fri", "sun-thu" or "mon,tue,thu" ("off": calendar time). Default: calendar time (every hour counts). The output then says which clock it uses (`clock` in JSON).',
  ),
  working_hours: str(
    'With working_days (alone: mon-fri), only these hours count, e.g. "09:00-17:00"; a day "d" in durations is then one working day (8h here).',
  ),
  working_tz: str(
    "The team's IANA zone for the working days and hours. Default: the config file's workingTimezone, else the Jira user's profile zone (not `timezone`).",
  ),
};

const FIELDS: Json = {
  fields: strs(
    'Only these fields: names, ids, globs ("Date-In*") or groups (@workflow, @people, @dates, @content, @planning, @links, @time, @other). See list_fields.',
  ),
  exclude: strs("Hide these fields (same forms as `fields`)."),
  all_fields: bool("Also show fields hidden by default (Rank and similar noise)."),
  ignore_bots: bool("Hide fields that only apps (Automation, integrations) changed."),
  show_reverted: bool("Also show fields that changed and went back to their start value."),
};

/** Brief JSON: each flow[].due entry slimmed to issueKey, risk, dueDate and message; the full JSON keeps everything. */
function briefFlow(flow: unknown): unknown {
  if (!Array.isArray(flow)) return flow;
  return flow.map((f: Json) =>
    Array.isArray(f.due)
      ? {
          ...f,
          due: f.due.map((c: Json) => ({ issueKey: c.issueKey, risk: c.risk, dueDate: c.dueDate, message: c.message })),
        }
      : f,
  );
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  annotations: Json;
}

export const TOOLS: Tool[] = [
  {
    name: "jira_diff",
    title: "What changed in Jira",
    description:
      "What changed in Jira between two times for boards, saved filters, projects or JQL: per issue, the net change of each field " +
      "(status and board column, assignee, due dates, description, ...), issues that are new, joined or left the scope, comments, " +
      "`summary.risk` (one line each: what is at risk of delay, what is slow and where, what changed against earlier windows; with level and issueKeys), " +
      "and 'needs attention' flags (due date slipped, reopened, moved back, blocked, stalled in progress, slow for its column, due date at risk, ...). " +
      "With a history (default 12 weeks), `flow` per scope gives the usual time per in-progress column (median and percentiles of done cards), the slow cards and the ones that passed a column quickly, and `flow[].compare` this window against earlier windows of the same length " +
      "(done, cycle time, reopened, moved back, started, in progress; each with verdict higher, lower, usual or not_enough_history); " +
      "`flow[].rework` per board column the share of cards that left it and went back to an earlier column, and the share of done cards reopened, each against the same earlier windows (count of, cards, verdict); " +
      "`flow[].unplanned` the share of the cards started in the window that began within a day of their creation, against the same earlier windows, with the candidates (jira_unplanned explains them); " +
      "issues[].flow judges one card. When the window ends now, `flow[].due` lists the open cards with a due date, most at risk first " +
      "(risk overdue, likely_late, at_risk, unknown or on_track, from cards done in the history); cards that are overdue, likely_late or at_risk get a due_date_at_risk attention item. Read-only. Default window: the last 24 hours. " +
      "format=json (default) is the full report; markdown or text read well; board draws the board's columns with the cards that changed. " +
      "Use brief=true on large scopes to get only the summary and the attention list " +
      "(text and markdown fold due dates at risk to one line per risk; JSON keeps issueKey, risk, dueDate and message in flow[].due).",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE,
        ...WINDOW,
        ...WORKING,
        ...FIELDS,
        mode: {
          type: "string",
          enum: ["net", "log"],
          description: "net (default): the net change per field. log: every change in time order.",
        },
        format: {
          type: "string",
          enum: ["json", "markdown", "text", "board"],
          description: "Output format. Default json.",
        },
        brief: bool("Only the summary, the 'needs attention' list and the flow section."),
        all_cards: bool("format=board: also list unchanged cards, not only their count per column."),
        max_issues: { type: "integer", minimum: 1, description: "Issue limit per scope (default 2000)." },
        stalled_days: {
          type: "integer",
          minimum: 0,
          description:
            "Needs attention 'stalled': in-progress issues with no change or comment for this many days (default 5, 0 turns it off). Checked only when the window ends now.",
        },
        history: str("How far back the flow history goes, e.g. 12w (default) or 84d; 0 turns it off."),
        history_max: {
          type: "integer",
          minimum: 1,
          description: "Card limit per scope for the history (default 3000).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "jira_briefing",
    title: "Top risks of a board",
    description:
      "The top risks of a board or scope in one call, as compact text for an agent's context: first the risk summary (At risk, Slow, Changed, each with its level attention, change, ok or unknown), " +
      "then one line per card with a risk, most serious first: due date overdue, likely late or at risk (the due date against the forecast from the cards done in the history), " +
      "became blocked or flagged in the window (since when), stalled (no activity, since when), slow for its column (time in the column against the usual range), reopened in the window. " +
      `At most \`limit\` cards (default ${BRIEFING_LIMIT}), then a line that counts the rest. What could not be judged, and Jira reads that failed or were cut, are said in words; it never reads as all clear over them. ` +
      "Evidence, not causes. The same reads as jira_diff, nothing more. Read-only. format=json gives the same as JSON (schemaVersion 1).",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE,
        ...WINDOW,
        ...WORKING,
        format: { type: "string", enum: ["text", "json"], description: "Output format. Default text." },
        limit: { type: "integer", minimum: 1, description: `Cards listed at most (default ${BRIEFING_LIMIT}).` },
        max_issues: { type: "integer", minimum: 1, description: "Issue limit per scope (default 2000)." },
        stalled_days: {
          type: "integer",
          minimum: 0,
          description: "Days without activity for 'stalled' (default 5, 0 turns it off).",
        },
        history: str("How far back the flow history goes, e.g. 12w (default) or 84d; 0 turns it off."),
        history_max: {
          type: "integer",
          minimum: 1,
          description: "Card limit per scope for the history (default 3000).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "jira_unplanned",
    title: "Unplanned work candidates",
    description:
      "Unplanned work on a board or scope, from the changelog: the cards started in the window (first move into an In Progress status) at most a day after their creation (a working day under working time), " +
      "the share they make of the cards started in the window against the same share in earlier windows of the same length (usual range, verdict more than usual, fewer than usual, no notable change, or not enough history), " +
      "and per candidate its evidence: key, title, issue type, priority, reporter, labels, created, started and by whom, the delay between, status at the end of the window, parent. " +
      "Each candidate is marked clear or ambiguous by fixed rules, with the reason in words. ambiguous means the changelog also shows a sign of planned work: " +
      "a sub-task, or the child of a card that was in progress when it was created (planned work split up); created and started by the same person within 15 minutes (a planned card written down late); " +
      "moved in from another project; created within a minute of 4 or more other cards by the same reporter (a bulk create or import); or a rule could not run (sign not_checked, with the reason: reporter or account id unknown, parent not in the history read). clear means every rule ran and showed no such sign, not proof. " +
      "Signs of unplanned work (a bug or incident type, priority raised before the start, one of the two highest priorities) are listed as evidence and never decide. " +
      "jiradiff makes no judgement beyond these marks: deciding which candidates are really unplanned, ambiguous ones above all, is left to you. " +
      "What could not be read (a changelog gap that may hide a start, too short a history, a failed or cut history read) is said in words. " +
      `Text: at most \`limit\` candidates per scope (default ${UNPLANNED_LIMIT}), then "and N more"; format=json has all (schemaVersion 1). The same reads as jira_diff, nothing more. Read-only.`,
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE,
        ...WINDOW,
        ...WORKING,
        format: { type: "string", enum: ["text", "json"], description: "Output format. Default text." },
        limit: {
          type: "integer",
          minimum: 1,
          description: `Candidates listed per scope in the text at most (default ${UNPLANNED_LIMIT}).`,
        },
        max_issues: { type: "integer", minimum: 1, description: "Issue limit per scope (default 2000)." },
        history: str("How far back the flow history goes, e.g. 12w (default) or 84d; 0 turns it off."),
        history_max: {
          type: "integer",
          minimum: 1,
          description: "Card limit per scope for the history (default 3000).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "jira_explain",
    title: "Where one card's time went",
    description:
      "Explains one card's current cycle from its full changelog, against the usual time per column on its scope (the done cards of the history, default 12 weeks): " +
      "the time in each column over all visits with the usual range and a verdict (slow, fast, usual, unknown), the visits in time order (columns[].spans), moves back, " +
      "and the time while flagged, in a blocked status, blocked by a link or unassigned, with who and when. A condition is named as the main one only when it covers 40% of the elapsed time; " +
      "it says 'while', never 'because'. Read-only. " +
      "format=text (default) is compact text for agents: a fixed line order, 'key value' pairs and '|' columns, UTC times, durations in d and h. " +
      "format=json gives the same with ISO times in the time zone and timeline spans for drawing. " +
      "Give the scope that holds the card (boards, filters, projects, jql or view).",
    inputSchema: {
      type: "object",
      properties: {
        key: str("The issue key, e.g. APP-311."),
        ...SCOPE,
        until: str("Explain the card as it was at this time. Same formats as jira_diff's until. Default: now."),
        timezone: WINDOW.timezone,
        ...WORKING,
        format: { type: "string", enum: ["text", "json"], description: "Output format. Default text." },
        history: str("How far back the usual times go, e.g. 12w (default) or 84d; 0 turns it off."),
        history_max: {
          type: "integer",
          minimum: 1,
          description: "Card limit per scope for the history (default 3000).",
        },
      },
      required: ["key"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "jira_flow",
    title: "Cards per column per day",
    description:
      "How work flows through the board's columns over the history (default 12 weeks), rebuilt from the changelogs with no other Jira request: per scope and day " +
      "(midnight in the time zone, default the Jira profile's), the cards in each in-progress column at the day's end, and the cards that arrived in and left each column. " +
      "To Do and Done columns get arrivals and departures only. Findings: which column grew most (mean of the last week against the first; flagged when also above every earlier day), " +
      `where more cards arrived than left on ${MIN_INFLOW_DAYS} or more days with moves in a row up to now, and each column's count now against its usual range (${USUAL_LOW_P}th to ${USUAL_HIGH_P}th percentile of the earlier days; flagged ${MIN_ABOVE} or more cards above). ` +
      "Unknown days (changelog gaps, a history cut at history_max) are marked, never guessed; only cards in the scope now are counted. It says what happened, never why. Read-only. " +
      "format=text (default) is compact text for agents: a fixed line order, one line per column with weekly values ('?' unknown, '-' not kept), the findings with their evidence. " +
      "format=json gives the daily series.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE,
        until: str("Draw the days up to this time. Same formats as jira_diff's until. Default: now."),
        timezone: WINDOW.timezone,
        format: { type: "string", enum: ["text", "json"], description: "Output format. Default text." },
        history: str("How far back the chart goes, e.g. 12w (default) or 84d."),
        history_max: {
          type: "integer",
          minimum: 1,
          description: "Card limit per scope for the history (default 3000).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "jira_weekly",
    title: "Weekly summary",
    description:
      "One page on the last 7 days (up to `until`, default now) for a manager's staff meeting, from the same reads as jira_diff with since=7d: " +
      "the period and its time zone; the risk lines (at risk, slow, changed; `unknown` with the reason where something could not be judged); " +
      "the cards that moved to done; the cards with a due date at risk, slow for their column or stalled, each with its evidence in numbers; " +
      "and the week against the weeks before (done, started, moved back, reopened, cycle time, in progress, each with its usual range; rework shares per column), " +
      "then the Jira reads that failed or were cut. It says what the data shows, never why, and gives no advice. Read-only. " +
      "format=text (default) is compact text for agents: a fixed line order, 'key value' pairs and '|' columns, lists capped with 'and N more'; " +
      "json has every card; markdown is the page to paste into a document or chat.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE,
        until: str("The end of the 7 days. Same formats as jira_diff's until. Default: now."),
        timezone: WINDOW.timezone,
        ...WORKING,
        format: { type: "string", enum: ["text", "json", "markdown"], description: "Output format. Default text." },
        stalled_days: {
          type: "integer",
          minimum: 0,
          description:
            "Stalled: in-progress cards with no change or comment for this many days (default 5, 0 turns it off).",
        },
        history: str("How far back the usual times and earlier weeks go, e.g. 12w (default) or 84d; 0 turns it off."),
        history_max: {
          type: "integer",
          minimum: 1,
          description: "Card limit per scope for the history (default 3000).",
        },
        max_issues: { type: "integer", minimum: 1, description: "Issue limit per scope (default 2000)." },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "jira_blocked",
    title: "Blocked time by cause",
    description:
      "What cost the board the most time over the history (default 12 weeks), rebuilt from the changelogs: per blocking issue, the time cards spent linked as 'is blocked by' it while it was open; " +
      "the time cards spent flagged; and per status named like blocked, on hold or impediment, the time cards spent in it. Only a card's work time counts (from its move into In Progress to its next move into Done). " +
      "In card-days, or working time with working_days or working_hours. Each line counts a card's time once; lines overlap, so they do not add up to the total, which counts each instant of each card once. " +
      "Links whose start or end the changelog does not show, blockers that cannot be read or are in a status of unknown category, and changelog gaps are listed as unknown, never counted. It says 'while', never 'because'. Read-only. " +
      `Beyond the history it reads the links Jira holds now (one search per scope) and the blocking issues the history does not hold. format=text (default) is compact text for agents: a fixed line order, the ${LINES_SHOWN} costliest lines with ${KEYS_SHOWN} card keys each. ` +
      "format=json has every line and every card.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE,
        until: str("Add up the history up to this time. Same formats as jira_diff's until. Default: now."),
        timezone: WINDOW.timezone,
        ...WORKING,
        format: { type: "string", enum: ["text", "json"], description: "Output format. Default text." },
        history: str("How far back it adds up, e.g. 12w (default) or 84d."),
        history_max: {
          type: "integer",
          minimum: 1,
          description: "Card limit per scope for the history (default 3000).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "jira_epics",
    title: "Risk per epic",
    description:
      "For each epic with cards in the scope (a card's epic is its parent field; sub-tasks are counted apart): its open cards now and cards done in the history (default 12 weeks), its cards outside the scope, " +
      "the open cards with a finding (slow for their column, stalled, blocked or flagged now, due date at risk) and what could not be judged on them ('none found; not judged: ...'), a range for when its open cards are done, and its own due date against that range. " +
      "The range is the epic's own pace with its doubt: its cards done over its whole weeks in the history, weekly counts taken as Poisson with a rate from Gamma(done + 0.5, weeks) (exact, no sampling), from the week 15% of those futures finished to the week 85% did. " +
      `The due date: overdue once its day is over with open cards; with ${MIN_VERDICT_DONE} or more done cards, likely late when before the range, at risk when before its middle (50%), else no finding; with fewer, no verdict. ` +
      `The range is 'unknown' with the reason under ${MIN_DONE} done cards or ${MIN_WEEKS} weeks, when a read failed or was cut, or when the epic has open cards outside the scope. Most serious first; cards with no epic get one line of counts. Always now: a past until is refused. Read-only. ` +
      "Beyond what jira_diff reads with its history: one search for the scope's open cards, one search per 100 epics for their cards outside the scope, and one bulk read per 100 epics for their own fields. " +
      `format=text (default) is compact text for agents: a fixed line order, the ${EPICS_SHOWN} most serious epics, ${EPIC_KEYS_SHOWN} card keys per kind. format=json has every epic, card and finding.`,
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE,
        until: str(
          "Only now (the default): the open cards, links and flags are read as they are now; any other time is refused.",
        ),
        timezone: WINDOW.timezone,
        ...WORKING,
        format: { type: "string", enum: ["text", "json"], description: "Output format. Default text." },
        stalled_days: {
          type: "integer",
          minimum: 0,
          description:
            "The stalled finding: in-progress cards with no change or comment for this many days (default 5, 0 turns it off).",
        },
        history: str("How far back the pace and the usual times go, e.g. 12w (default) or 84d."),
        history_max: {
          type: "integer",
          minimum: 1,
          description: "Card limit per scope for the history and the open cards (default 3000).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "jira_pace",
    title: "Cards done by a day, or when N are done",
    description:
      "From the scope's cards done per whole week in the history (default 12 weeks; standard cards: no sub-tasks, no epics): how many cards finish by a day (`by`: a range from its 15% to its 85% value, with the 50% value), and when N cards are done (`cards`: a range of dates from the week 15% of the futures had done them to the week 85% had). " +
      `With neither: the counts for the next ${DEFAULT_HORIZONS.join(", ")} weeks and the dates for the cards open now. ` +
      "The model is jira_epics' range at scope level: weekly counts taken as Poisson with a rate from Gamma(done + 0.5, weeks), exact, no sampling; when the weekly counts vary more than Poisson allows (99% χ² test), the ranges are widened and a line says so. " +
      `'unknown' with the reason under ${MIN_DONE} done cards or ${MIN_WEEKS} whole weeks, or when the history or open-card read failed or was cut. It assumes the pace holds, cards alike in size and, for a date, no cards added; not a promise. Always now: a past until is refused. Read-only. ` +
      "Beyond what jira_diff reads with its history (less its stalled search): one search for the scope's open cards. format=text (default) is compact text for agents; format=json has the same with ISO times.",
    inputSchema: {
      type: "object",
      properties: {
        ...SCOPE,
        by: strs(
          'Days to count the cards done by: "2026-12-31" (to the end of that day in the Jira profile\'s zone), a time ahead ("6w", "30d") or an ISO time with a zone. Up to 104 weeks ahead.',
        ),
        cards: {
          type: "array",
          items: { type: "integer", minimum: 1, maximum: MAX_CARDS },
          description: "Numbers of cards to find the date range for.",
        },
        until: str("Only now (the default): the open cards are read as they are now; any other time is refused."),
        timezone: WINDOW.timezone,
        format: { type: "string", enum: ["text", "json"], description: "Output format. Default text." },
        history: str("How far back the pace goes, e.g. 12w (default) or 84d."),
        history_max: {
          type: "integer",
          minimum: 1,
          description: "Card limit per scope for the history and the open cards (default 3000).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_boards",
    title: "List boards",
    description:
      "Jira boards (id, type, project, name), for the `boards` argument of jira_diff. details=true adds each board's filter and JQL.",
    inputSchema: {
      type: "object",
      properties: {
        name: str("Part of the board name."),
        project: str("Only boards of this project key."),
        details: bool("Add each board's saved filter and JQL (slower)."),
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_filters",
    title: "List saved filters",
    description: "Saved filters (id, name, owner, JQL), for the `filters` argument of jira_diff.",
    inputSchema: { type: "object", properties: { name: str("Part of the filter name.") }, additionalProperties: false },
    annotations: READ_ONLY,
  },
  {
    name: "list_projects",
    title: "List projects",
    description: "Projects (key, name, type, lead), for the `projects` argument of jira_diff.",
    inputSchema: {
      type: "object",
      properties: { name: str("Part of the project key or name.") },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_fields",
    title: "List fields",
    description:
      "Every Jira field (name, id, group), for the `fields` and `exclude` arguments of jira_diff. " +
      "With a scope (boards, filters, projects, jql or view) and a window, lists only the fields that changed there, with counts.",
    inputSchema: {
      type: "object",
      properties: { name: str("Part of the field name or id."), ...SCOPE, ...WINDOW, all_fields: FIELDS.all_fields },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_versions",
    title: "List fix versions",
    description:
      "Fix versions of a project (open ones; all=true adds released and archived), for JQL in `jql` or `where`.",
    inputSchema: {
      type: "object",
      properties: {
        project: str("Project key."),
        name: str("Part of the version name."),
        all: bool("Include released and archived versions."),
      },
      required: ["project"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_statuses",
    title: "List statuses",
    description: "Statuses and their category, for JQL in `jql` or `where`.",
    inputSchema: {
      type: "object",
      properties: { project: str("Only the statuses of this project key."), name: str("Part of the status name.") },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_users",
    title: "Find users",
    description: "Users matching a name, with their account ids, for JQL in `jql` or `where`.",
    inputSchema: {
      type: "object",
      properties: { name: str("Part of the user's name or email.") },
      required: ["name"],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
  },
  {
    name: "list_views",
    title: "List saved views",
    description: "Saved views from the jiradiff config file, for the `view` argument of jira_diff.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { ...READ_ONLY, openWorldHint: false },
  },
  {
    name: "attention_rules",
    title: "Needs-attention rules",
    description:
      "The rules that mark a change as needing attention, with their codes (as used in jira_diff's attention list).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { ...READ_ONLY, openWorldHint: false },
  },
];

const list = (v: unknown): string[] | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  const arr = Array.isArray(v) ? v : [v];
  return arr.map((x) => String(x)).filter((x) => x.trim() !== "");
};
const text = (v: unknown): string | undefined => (v === undefined || v === null || v === "" ? undefined : String(v));
const flag = (v: unknown): boolean | undefined =>
  v === undefined || v === null ? undefined : v === true || v === "true" || v === 1;

/** Tool arguments (snake_case, JSON types) to the options of a diff. */
export function diffArgsFrom(a: Json): DiffArgs {
  const max = a.max_issues;
  if (max !== undefined && (!Number.isInteger(Number(max)) || Number(max) < 1))
    throw new UsageError("max_issues needs a whole number of at least 1.");
  const stalled = a.stalled_days;
  if (stalled !== undefined && (!Number.isInteger(Number(stalled)) || Number(stalled) < 0))
    throw new UsageError("stalled_days needs a whole number of at least 0.");
  const historyMax = a.history_max;
  if (historyMax !== undefined && (!Number.isInteger(Number(historyMax)) || Number(historyMax) < 1))
    throw new UsageError("history_max needs a whole number of at least 1.");
  return {
    board: list(a.boards),
    filter: list(a.filters),
    project: list(a.projects),
    jql: list(a.jql),
    where: text(a.where),
    view: text(a.view),
    since: text(a.since),
    until: text(a.until),
    tz: text(a.timezone),
    "working-days": text(a.working_days),
    "working-hours": text(a.working_hours),
    "working-tz": text(a.working_tz),
    fields: list(a.fields),
    exclude: list(a.exclude),
    "all-fields": flag(a.all_fields),
    "ignore-bots": flag(a.ignore_bots),
    "show-reverted": flag(a.show_reverted),
    log: a.mode === "log" ? true : undefined,
    "all-cards": flag(a.all_cards),
    "max-issues": max === undefined ? undefined : String(max),
    "stalled-days": stalled === undefined ? undefined : String(stalled),
    history: text(a.history),
    "history-max": historyMax === undefined ? undefined : String(historyMax),
  };
}

function listingText(l: Listing): string {
  return JSON.stringify(l.data, null, 2);
}

// ---------------------------------------------------------------------------------------------
// JSON-RPC

interface Rpc {
  jsonrpc?: string;
  id?: Id;
  method?: unknown;
  params?: unknown;
}

/** A JSON-RPC error with its code (an unknown tool is -32602, invalid params). */
class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

export class McpServer {
  private readonly o: McpOptions;
  private readonly log: (s: string) => void;
  private readonly makeClient: ClientFactory;
  private readonly historyCache: HistoryCache;

  constructor(o: McpOptions) {
    this.o = o;
    this.historyCache = o.historyCache ?? new HistoryCache();
    this.log = o.log ?? ((s) => process.stderr.write(`${s}\n`));
    this.makeClient = o.makeClient ?? envClient({}, this.log);
  }

  /** Handle one message. Returns the response, or null for a notification. */
  async handle(message: unknown): Promise<Json | null> {
    if (!isObj(message)) return this.error(null, -32600, "Invalid request: expected a JSON-RPC object.");
    const m = message as Rpc;
    const id = m.id ?? null;
    const isNotification = !("id" in m);
    if (m.jsonrpc !== "2.0" || typeof m.method !== "string") {
      return isNotification ? null : this.error(id, -32600, 'Invalid request: needs "jsonrpc": "2.0" and a method.');
    }
    if (isNotification) return null; // notifications/initialized, notifications/cancelled, ...
    const params = isObj(m.params) ? m.params : {};
    try {
      switch (m.method) {
        case "initialize": {
          const asked = String(params.protocolVersion ?? "");
          return this.result(id, {
            protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: "jiradiff", title: "Jira diff", version: VERSION },
            instructions:
              "Read-only tools over the user's Jira. jira_briefing (scope) gives the top risks in a few lines; jira_unplanned lists the cards started soon after creation, with evidence for you to judge; jira_diff (scope + window) tells what changed; " +
              "use list_boards / list_filters / list_projects / list_views to find scope names, and list_fields for field names; " +
              "jira_explain KEY (with the scope) tells where one card's time went; jira_flow charts cards per column per day, where work piles up; jira_blocked adds up blocked time by cause; " +
              "jira_weekly summarises the last 7 days for a staff meeting; jira_epics rolls risk up per epic; jira_pace tells how many cards finish by a day, or when N are done.",
          });
        }
        case "ping":
          return this.result(id, {});
        case "tools/list":
          return this.result(id, { tools: TOOLS });
        case "tools/call":
          return this.result(
            id,
            await this.call(String(params.name ?? ""), isObj(params.arguments) ? params.arguments : {}),
          );
        default:
          return this.error(id, -32601, `Method not found: ${m.method}`);
      }
    } catch (err) {
      return this.error(id, err instanceof RpcError ? err.code : -32603, (err as Error).message ?? String(err));
    }
  }

  private result(id: Id, result: Json): Json {
    return { jsonrpc: "2.0", id, result };
  }

  private error(id: Id, code: number, message: string): Json {
    return { jsonrpc: "2.0", id, error: { code, message } };
  }

  /** Run a tool. Bad input and Jira errors are tool errors (isError), so the agent can read and fix them. */
  async call(name: string, args: Json): Promise<Json> {
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) throw new RpcError(-32602, `Unknown tool: ${name}. Tools: ${TOOLS.map((t) => t.name).join(", ")}.`);
    try {
      const out = await this.run(name, args);
      return { content: (Array.isArray(out) ? out : [out]).map((t) => ({ type: "text", text: t })) };
    } catch (err) {
      if (err instanceof UsageError || err instanceof JiraError || err instanceof NotFoundError)
        return { content: [{ type: "text", text: sanitize(err.message) }], isError: true };
      return {
        content: [{ type: "text", text: `jiradiff error: ${sanitize((err as Error).message ?? String(err))}` }],
        isError: true,
      };
    }
  }

  /** A tool's text; a list is several text blocks (the text for agents, then its warnings). */
  private async run(name: string, a: Json): Promise<string | string[]> {
    const config = this.o.config;
    const lookup = async (command: string, args: DiffArgs, rest: string[] = []): Promise<string> => {
      const l = await runLookup(command, args, rest, this.log, this.makeClient);
      return listingText(l!);
    };
    switch (name) {
      case "jira_diff": {
        const args = diffArgsFrom(a);
        const format = text(a.format) ?? "json";
        if (!["json", "markdown", "text", "board"].includes(format))
          throw new UsageError(`Unknown format "${format}". Use json, markdown, text or board.`);
        const brief = Boolean(flag(a.brief));
        const { report, boardExtras } = await loadReport(args, config, this.log, this.makeClient, {
          historyCache: this.historyCache,
        });
        if (format === "markdown") return renderMarkdown(report, { brief, textLines: 8 });
        if (format === "text") return renderText(report, { color: false, brief, textLines: 8, width: 120 });
        if (format === "board") {
          const extras = brief || report.mode === "log" ? undefined : await boardExtras();
          return renderBoards(report, new Painter("none"), { width: 120, brief, extras });
        }
        const json = renderJson(report);
        if (!brief) return json;
        const full = JSON.parse(json) as Json;
        return JSON.stringify(
          {
            schemaVersion: full.schemaVersion,
            mode: full.mode,
            site: full.site,
            window: full.window,
            scopes: full.scopes,
            summary: full.summary,
            stalledDays: full.stalledDays,
            attention: full.attention,
            ...(full.flow ? { flow: briefFlow(full.flow) } : {}),
            warnings: full.warnings,
          },
          null,
          2,
        );
      }
      case "jira_briefing": {
        const format = (text(a.format) ?? "text").toLowerCase();
        if (!["text", "json"].includes(format)) throw new UsageError(`Unknown format "${format}". Use text or json.`);
        const limit = briefingLimit(a.limit);
        const { report } = await loadReport(diffArgsFrom(a), config, this.log, this.makeClient, {
          historyCache: this.historyCache,
        });
        return format === "json" ? briefingJson(report, limit) : briefingText(report, limit);
      }
      case "jira_unplanned": {
        const format = (text(a.format) ?? "text").toLowerCase();
        if (!["text", "json"].includes(format)) throw new UsageError(`Unknown format "${format}". Use text or json.`);
        const limit = a.limit === undefined ? UNPLANNED_LIMIT : briefingLimit(a.limit);
        const { report } = await loadReport(diffArgsFrom(a), config, this.log, this.makeClient, {
          historyCache: this.historyCache,
        });
        return format === "json" ? unplannedJson(report) : unplannedToolText(report, limit);
      }
      case "jira_explain": {
        const key = text(a.key);
        if (!key) throw new UsageError("jira_explain needs key, the issue key, e.g. APP-311.");
        const format = text(a.format) ?? "text";
        if (!["text", "json"].includes(format)) throw new UsageError(`Unknown format "${format}". Use text or json.`);
        const { explanation, tz, warnings } = await loadExplanation(
          key,
          diffArgsFrom(a),
          config,
          this.log,
          this.makeClient,
          {
            historyCache: this.historyCache,
          },
        );
        if (format === "json") return explainJson(explanation, tz, warnings);
        return explainToolText(explainText(explanation), warnings);
      }
      case "jira_flow": {
        const format = text(a.format) ?? "text";
        if (!["text", "json"].includes(format)) throw new UsageError(`Unknown format "${format}". Use text or json.`);
        const { flows, tz, warnings } = await loadColumnFlow(diffArgsFrom(a), config, this.log, this.makeClient, {
          historyCache: this.historyCache,
        });
        if (format === "json") return columnFlowJson(flows, tz, warnings);
        return explainToolText(columnFlowText(flows), warnings);
      }
      case "jira_weekly": {
        const format = (text(a.format) ?? "text").toLowerCase();
        if (!["text", "json", "markdown"].includes(format))
          throw new UsageError(`Unknown format "${format}". Use text, json or markdown.`);
        const report = await loadWeekly(diffArgsFrom(a), config, this.log, this.makeClient, {
          historyCache: this.historyCache,
        });
        return format === "json"
          ? weeklyJson(report)
          : format === "markdown"
            ? weeklyMarkdown(report)
            : weeklyText(report);
      }
      case "jira_blocked": {
        const format = text(a.format) ?? "text";
        if (!["text", "json"].includes(format)) throw new UsageError(`Unknown format "${format}". Use text or json.`);
        const { scopes, tz, warnings } = await loadBlocked(diffArgsFrom(a), config, this.log, this.makeClient, {
          historyCache: this.historyCache,
        });
        if (format === "json") return blockedJson(scopes, tz, warnings);
        return explainToolText(blockedText(scopes), warnings);
      }
      case "jira_epics": {
        const format = text(a.format) ?? "text";
        if (!["text", "json"].includes(format)) throw new UsageError(`Unknown format "${format}". Use text or json.`);
        const { scopes, tz, dueTz, warnings } = await loadEpics(diffArgsFrom(a), config, this.log, this.makeClient, {
          historyCache: this.historyCache,
        });
        if (format === "json") return epicsJson(scopes, tz, dueTz, warnings);
        return explainToolText(epicsText(scopes, dueTz), warnings);
      }
      case "jira_pace": {
        const format = text(a.format) ?? "text";
        if (!["text", "json"].includes(format)) throw new UsageError(`Unknown format "${format}". Use text or json.`);
        const ask = { by: list(a.by), cards: list(a.cards) };
        const { scopes, tz, dueTz, warnings } = await loadPace(
          diffArgsFrom(a),
          ask,
          config,
          this.log,
          this.makeClient,
          {
            historyCache: this.historyCache,
          },
        );
        if (format === "json") return paceJson(scopes, tz, dueTz, warnings);
        return explainToolText(paceText(scopes, dueTz), warnings);
      }
      case "list_boards":
        return lookup("boards", { project: list(a.project), details: flag(a.details) }, list(a.name) ?? []);
      case "list_filters":
        return lookup("filters", {}, list(a.name) ?? []);
      case "list_projects":
        return lookup("projects", {}, list(a.name) ?? []);
      case "list_versions":
        return lookup("versions", { project: list(a.project), all: flag(a.all) }, list(a.name) ?? []);
      case "list_statuses":
        return lookup("statuses", { project: list(a.project) }, list(a.name) ?? []);
      case "list_users":
        return lookup("users", {}, list(a.name) ?? []);
      case "list_fields": {
        const args = diffArgsFrom(a);
        const nameFilter = text(a.name);
        if (hasScopeArgs(args))
          return listingText(await runChangedFields(args, config, nameFilter, this.log, this.makeClient));
        return listingText(
          await fieldCatalogListing(this.makeClient(), {
            name: nameFilter,
            defaultExclude: args["all-fields"] ? [] : DEFAULT_EXCLUDE,
          }),
        );
      }
      case "list_views":
        return listingText(viewsListing(config, this.o.configPath));
      case "attention_rules":
        return lookup("rules", {});
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }
}

/** stdio transport: one JSON-RPC message per line on stdin, responses on stdout, logs on stderr. */
export async function runMcpStdio(server: McpServer): Promise<void> {
  const write = (msg: Json): void => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };
  const pending = new Set<Promise<void>>();
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: not valid JSON." } });
      continue;
    }
    // Calls run concurrently, so a ping is answered while a long diff is still running.
    const job = (async () => {
      const batch = Array.isArray(msg) ? msg : [msg];
      const out = (await Promise.all(batch.map((m) => server.handle(m)))).filter((r): r is Json => r !== null);
      if (Array.isArray(msg) && out.length) process.stdout.write(`${JSON.stringify(out)}\n`);
      else for (const r of out) write(r);
    })().finally(() => pending.delete(job));
    pending.add(job);
  }
  await Promise.all(pending);
}
