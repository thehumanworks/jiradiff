// The weekly summary (`jiradiff weekly`): one page for a staff meeting, composed from the report of
// the last 7 days with its history; no analysis of its own. What finished; what is slow, stalled or
// at risk of missing its due date, with the evidence the attention items already give; and how the
// week compares with the weeks before ("Compared with before" and Rework, in their own words).
//
// Rules:
// - The period and its time zone always open it; the risk summary follows as it is, so a question
//   that could not be judged keeps its `unknown` line.
// - Never zero or "none" over something not judged: "None found" only when the At risk and Slow
//   lines were fully judged, every scope has its history and every read came back whole (otherwise
//   it says that not everything could be judged); a count of 0 for a question not fully judged is
//   null (`?`).
// - Reads that failed or were cut are said in words (`unknown`); a cut window search or a failed or
//   cut read for cards that left the scope makes the finished count "at least", and with none
//   found, "none found in the cards read".
// - Lists are capped (FINISHED_SHOWN, WATCH_SHOWN) with "and N more"; the JSON has every card.
// - It states what the data shows, never why, and gives no advice.

import { cell, utcMinute } from "./explain.ts";
import type { IssueDiff } from "./diff.ts";
import { cleanReport } from "./render/clean.ts";
import { esc } from "./render/markdown.ts";
import { movedToDone, type Report } from "./report.ts";
import { noHistoryWhy, riskSegments, type RiskLine } from "./risksummary.ts";
import { reworkDetail, reworkHeading, reworkLabel, reworkShown, type ReworkRow } from "./rework.ts";
import { formatDateTime, formatDuration, formatIsoInZone } from "./time.ts";
import {
  measureDetail,
  spanLabel,
  trendHeading,
  trendLabel,
  trendSeries,
  type TrendMeasure,
  type TrendMeasureName,
} from "./trend.ts";

/** Finished cards listed at most, then "and N more". */
export const FINISHED_SHOWN = 10;
/** Cards listed per group of the watch list at most. */
export const WATCH_SHOWN = 5;
/** Under the Finished heading in every output: the two counts measure different things. */
export const FINISHED_NOTE = "Finished counts cards that ended the week done; Done below counts every move into done.";
/** The measures of "Compared with before", in this fixed order, so that one week reads like the next. */
const MEASURE_ORDER: TrendMeasureName[] = ["done", "started", "moved_back", "reopened", "cycle_time", "wip"];

export interface WeeklyCard {
  issueKey: string;
  summary: string;
  url: string;
  assignee: string | null;
  /** The attention item's message: the numbers behind the card's place in the list. */
  evidence?: string;
}

export type WatchCode = "due_date_at_risk" | "slow_for_column" | "stalled";

export interface WatchGroup {
  code: WatchCode;
  label: string;
  cards: WeeklyCard[];
  /** slow_for_column only: slow cards that are listed under Stalled instead (one item per card). */
  alsoStalled?: number;
}

export interface WeeklyMeasure {
  measure: TrendMeasureName;
  label: string;
  value: number | null;
  previous: number | null;
  usual: TrendMeasure["usual"];
  verdict: TrendMeasure["verdict"];
  attention: boolean;
  /** The measure in the earlier windows (the newest 24 at most), oldest first, for a trend strip; null unknown. */
  earlier: Array<number | null>;
  /** As "Compared with before" words it: "0 cards; previous 7d: 9; usual 6 to 11: fewer than usual". */
  text: string;
}

export interface WeeklyFlow {
  scopeId: string;
  title: string;
  /** What is compared, or why nothing is: "the last 7d against the 11 7d windows before it; …". */
  heading: string;
  measures: WeeklyMeasure[];
  rework: { heading: string; rows: Array<{ label: string; text: string; attention: boolean }>; more: number } | null;
}

export interface WeeklySummary {
  schemaVersion: 1;
  site: string;
  generatedAt: number;
  window: { since: number; until: number; timezone: string; endsNow: boolean };
  /** "Thu 19 Nov 2026 12:00 → Thu 26 Nov 2026 12:00 (7d to now, UTC)". */
  period: string;
  /** Under working time: the clock the durations use. */
  clock?: string;
  scopes: Array<{ id: string; title: string }>;
  /** The report's risk summary, as every output prints it. */
  risk: RiskLine[];
  /** Cards moved to done in the window (net), in scope order, earliest first. */
  finished: {
    count: number;
    /** A read that could hold more finished cards was cut or failed: the count is a lower bound. */
    atLeast: boolean;
    /** Why, when atLeast: "the window search was cut". */
    why?: string;
    cards: WeeklyCard[];
    /** With no card: "No card moved to done in the period.", or "None found in the cards read (…)". */
    text: string;
  };
  /** Due dates at risk, slow and stalled cards, each group in the report's order (worst first). */
  watch: {
    groups: WatchGroup[];
    /** At risk, slow and stalled were fully judged everywhere, with every read whole. */
    judged: boolean;
    text: string;
    /** Cards per question (slow: every slow card, stalled ones too); null when 0 but not fully judged. */
    counts: Record<"due" | "slow" | "stalled", number | null>;
  };
  flow: WeeklyFlow[];
  /** Jira reads that failed or were cut, and what that leaves unknown. */
  unknown: string[];
  warnings: string[];
}

const GROUPS: Array<[WatchCode, string]> = [
  ["due_date_at_risk", "Due date at risk"],
  ["slow_for_column", "Slow for its column"],
  ["stalled", "Stalled"],
];

const card = (d: Pick<IssueDiff, "key" | "summary" | "url" | "assignee">, evidence?: string): WeeklyCard => ({
  issueKey: d.key,
  summary: d.summary,
  url: d.url,
  assignee: d.assignee,
  ...(evidence === undefined ? {} : { evidence }),
});

/** When a card moved to done in the window: its last status change. */
const doneAt = (d: IssueDiff): number => d.changes.find((c) => c.fieldId === "status")?.lastAt ?? 0;

/** What the reads that failed or were cut leave unknown, per scope. */
function readWords(r: Report): string[] {
  const title = (id: string): string => r.scopes.find((s) => s.id === id)?.title ?? id;
  const cut = "cut at --max-issues; raise it";
  return (r.reads ?? []).flatMap((x) => {
    const t = title(x.scopeId);
    return [
      ...(x.search ? [`${t}: the window search was ${cut}: finished cards and changes may be missing`] : []),
      ...(x.left === "failed"
        ? [`${t}: the read for cards that left the scope failed: finished cards that left it may be missing`]
        : x.left
          ? [`${t}: the read for cards that left the scope was ${cut}: finished cards that left it may be missing`]
          : []),
      ...(x.stalled === "failed"
        ? [`${t}: the stalled read failed: stalled cards unknown`]
        : x.stalled
          ? [`${t}: the stalled read was ${cut}: more cards may be stalled`]
          : []),
      ...(x.history === "failed"
        ? [`${t}: the history read failed: slow cards, due dates and the comparison with earlier weeks unknown`]
        : x.history
          ? [`${t}: the history was cut at --history-max: open cards may be missing; raise --history-max`]
          : []),
    ];
  });
}

function flowOf(r: Report): WeeklyFlow[] {
  const day = r.clock?.daySeconds;
  return r.scopes.map((s) => {
    const f = r.flow?.find((x) => x.scopeId === s.id);
    const t = f?.compare;
    if (!t) {
      const why = noHistoryWhy(r, [s.id]);
      return { scopeId: s.id, title: s.title, heading: `unknown (${why})`, measures: [], rework: null };
    }
    const len = spanLabel(t.windowMs);
    const measures = MEASURE_ORDER.flatMap((name) => {
      const m = t.measures.find((x) => x.measure === name);
      return m
        ? [
            {
              measure: m.measure,
              label: trendLabel(m.measure),
              value: m.value,
              previous: m.previous,
              usual: m.usual,
              verdict: m.verdict,
              attention: m.attention,
              earlier: trendSeries(t, m.measure),
              text: measureDetail(m, len, day),
            },
          ]
        : [];
    });
    const w = f.rework;
    const shown = w ? reworkShown(w) : null;
    const row = (x: ReworkRow) => ({ label: reworkLabel(x), text: reworkDetail(x), attention: x.attention });
    return {
      scopeId: s.id,
      title: s.title,
      heading: t.limit ? `not enough history: ${t.limit}` : trendHeading(t),
      measures,
      rework: w && shown ? { heading: reworkHeading(w), rows: shown.rows.map(row), more: shown.more } : null,
    };
  });
}

/** The weekly summary of a report (see the rules above). */
export function weeklySummary(r: Report): WeeklySummary {
  const tz = r.window.timezone;
  const endsNow = r.window.until >= r.generatedAt;
  const len = formatDuration(r.window.until - r.window.since);
  const order = r.scopes.map((s) => s.id);
  const finished = r.issues
    .filter(movedToDone)
    .sort((a, b) => order.indexOf(a.primaryScopeId) - order.indexOf(b.primaryScopeId) || doneAt(a) - doneAt(b));
  // A slow card that is also stalled has one item, the stalled one: the slow group counts it there.
  const alsoStalled = r.issues.filter((d) => d.stalled && d.flow?.verdict === "slow").length;
  const groups = GROUPS.flatMap(([code, label]): WatchGroup[] => {
    const cards = r.attention.filter((a) => a.code === code).map((a) => card({ ...a, key: a.issueKey }, a.message));
    const also = code === "slow_for_column" && alsoStalled ? { alsoStalled } : {};
    return cards.length || "alsoStalled" in also ? [{ code, label, cards, ...also }] : [];
  });
  const lines = r.summary.risk;
  const level = (q: string): string | undefined => lines.find((l) => l.question === q || l.question === "all")?.level;
  const flows = r.scopes.map((s) => r.flow?.find((f) => f.scopeId === s.id));
  const reads = (k: "search" | "left" | "stalled" | "history"): boolean => Boolean(r.reads?.some((x) => x[k]));
  // What each question needs to be fully judged (as the risk summary's Slow line reads it).
  const dueJudged = level("at_risk") !== "unknown";
  const slowJudged =
    !reads("history") &&
    flows.every((f) => f && !f.truncated && !f.unjudged?.length && f.columns.every((c) => c.enough || !c.openCards));
  const stalledJudged = r.stalledDays !== null && !reads("stalled");
  // The watch list answers At risk and Slow; Changed is the comparison below.
  const judged = level("slow") !== "unknown" && dueJudged && slowJudged && stalledJudged && !r.reads?.length;
  const n = (code: WatchCode): number => groups.find((g) => g.code === code)?.cards.length ?? 0;
  const known = (x: number, ok: boolean): number | null => (x || ok ? x : null);
  const counts = {
    due: known(n("due_date_at_risk"), dueJudged),
    slow: known(n("slow_for_column") + alsoStalled, slowJudged),
    stalled: known(n("stalled"), stalledJudged),
  };
  const why = r.reads?.some((x) => x.search)
    ? "the window search was cut"
    : r.reads?.some((x) => x.left === "failed")
      ? "the read for cards that left the scope failed"
      : r.reads?.some((x) => x.left)
        ? "the read for cards that left the scope was cut"
        : undefined;
  const text = groups.length
    ? judged
      ? ""
      : "Not everything could be judged: see At risk and Slow above."
    : judged
      ? "None found: no card is slow for its column, stalled or at risk of missing its due date."
      : "None found among the cards judged, but not everything could be judged: see At risk and Slow above.";
  return {
    schemaVersion: 1,
    site: r.site,
    generatedAt: r.generatedAt,
    window: { since: r.window.since, until: r.window.until, timezone: tz, endsNow },
    period: `${formatDateTime(r.window.since, tz)} → ${formatDateTime(r.window.until, tz)} (${len}${endsNow ? " to now" : ""}, ${tz})`,
    ...(r.clock ? { clock: r.clock.text } : {}),
    scopes: r.scopes.map((s) => ({ id: s.id, title: s.title })),
    risk: lines,
    finished: {
      count: finished.length,
      atLeast: Boolean(why),
      ...(why ? { why } : {}),
      cards: finished.map((d) => card(d)),
      text: finished.length
        ? ""
        : why
          ? `None found in the cards read (${why}).`
          : "No card moved to done in the period.",
    },
    watch: { groups, judged, text, counts },
    flow: flowOf(r),
    unknown: readWords(r),
    warnings: r.warnings,
  };
}

const more = (n: number, shown: number): string => (n > shown ? `and ${n - shown} more` : "");
/** "2 cards", "at least 2 cards"; "?" when none were found in reads that were cut or failed. */
const count = (f: WeeklySummary["finished"]): string =>
  f.atLeast && !f.count ? "?" : `${f.atLeast ? "at least " : ""}${f.count} ${f.count === 1 ? "card" : "cards"}`;
/** "Slow for its column (2, and 1 more under Stalled)". */
export const groupHeading = (g: WatchGroup): string =>
  `${g.label} (${g.cards.length}${g.alsoStalled ? `, and ${g.alsoStalled} more under Stalled` : ""})`;
const scopeTitles = (w: WeeklySummary): string => w.scopes.map((s) => s.title).join(", ");

// ---------------------------------------------------------------------------------------------
// Markdown: the default of the command, to paste into a document or a chat.

export function weeklyMarkdown(report: Report): string {
  const w = weeklySummary(cleanReport(report));
  const link = (key: string): string => `[${esc(key)}](${w.site}/browse/${encodeURIComponent(key)})`;
  const who = (c: WeeklyCard): string => esc(c.assignee ?? "Unassigned");
  const out = [
    `# Weekly summary: ${esc(scopeTitles(w))}`,
    "",
    `_${esc(w.period)}_${w.clock ? `  \n_Durations in ${esc(w.clock)}_` : ""}`,
    "",
  ];
  for (const l of w.risk) {
    const text = riskSegments(l)
      .map((s) => (s.key ? link(s.key) : esc(s.text)))
      .join("");
    out.push(`**${esc(l.label)}:** ${text}  `);
  }
  out.push("", `## Finished: ${count(w.finished)}`, "", `_${esc(FINISHED_NOTE)}_`, "");
  if (w.finished.text) out.push(esc(w.finished.text));
  for (const c of w.finished.cards.slice(0, FINISHED_SHOWN))
    out.push(`- ${link(c.issueKey)} ${esc(c.summary)} (${who(c)})`);
  const rest = more(w.finished.count, FINISHED_SHOWN);
  if (rest) out.push(`- _${rest}_`);
  out.push("", "## Slow, stalled or at risk of missing its due date", "");
  for (const g of w.watch.groups) {
    out.push(`**${esc(groupHeading(g))}**`, "");
    for (const c of g.cards.slice(0, WATCH_SHOWN))
      out.push(`- ${link(c.issueKey)} ${esc(c.evidence ?? "")} — ${esc(c.summary)} (${who(c)})`);
    const r = more(g.cards.length, WATCH_SHOWN);
    if (r) out.push(`- _${r}_`);
    out.push("");
  }
  if (w.watch.text) out.push(`_${esc(w.watch.text)}_`, "");
  out.push("## Compared with the weeks before", "");
  for (const f of w.flow) {
    const title = w.scopes.length > 1 ? `${esc(f.title)}: ` : "";
    out.push(`_${title}${esc(f.heading)}_`, "");
    for (const m of f.measures) out.push(`- ${m.attention ? "⚠ " : ""}**${esc(m.label)}:** ${esc(m.text)}`);
    if (f.rework) {
      out.push(`- **Rework:** ${esc(f.rework.heading)}`);
      for (const x of f.rework.rows) out.push(`  - ${x.attention ? "⚠ " : ""}**${esc(x.label)}:** ${esc(x.text)}`);
      if (f.rework.more) out.push(`  - _and ${f.rework.more} more columns_`);
    }
    out.push("");
  }
  if (w.unknown.length || w.warnings.length) {
    out.push("## Not known", "");
    for (const u of w.unknown) out.push(`- ${esc(u)}`);
    for (const x of w.warnings) out.push(`- ⚠ ${esc(x)}`);
    out.push("");
  }
  return out.join("\n").trimEnd() + "\n";
}

// ---------------------------------------------------------------------------------------------
// Text for agents: a fixed order of lines, "key value" pairs and "|" columns, no colour.

export function weeklyText(report: Report): string {
  // Every Jira value goes through `cell`, which cleans it.
  const w = weeklySummary(report);
  const c = cell;
  const L = [
    `weekly ${c(scopeTitles(w))} | period ${c(w.period)} | utc ${utcMinute(w.window.since)}..${utcMinute(w.window.until)}`,
  ];
  if (w.clock) L.push(`clock ${c(w.clock)}`);
  for (const l of w.risk) L.push(`risk ${l.question} ${l.level} | ${c(l.text)}`);
  const f = w.finished;
  L.push(
    `finished ${count(f)}${f.count > FINISHED_SHOWN ? ` | shown ${FINISHED_SHOWN}` : ""}${f.text ? ` | ${f.text}` : ""} | note ${FINISHED_NOTE}`,
  );
  for (const x of f.cards.slice(0, FINISHED_SHOWN)) L.push(`  ${c(x.issueKey)} | ${c(x.summary)} | ${c(x.assignee)}`);
  if (f.count > FINISHED_SHOWN) L.push(`  ${more(f.count, FINISHED_SHOWN)} (format=json has all)`);
  for (const g of w.watch.groups) {
    L.push(
      `watch ${g.code} ${g.cards.length}${g.alsoStalled ? ` | and ${g.alsoStalled} more under stalled` : ""}${g.cards.length > WATCH_SHOWN ? ` | shown ${WATCH_SHOWN}` : ""}`,
    );
    for (const x of g.cards.slice(0, WATCH_SHOWN))
      L.push(`  ${c(x.issueKey)} | ${c(x.evidence)} | ${c(x.summary)} | ${c(x.assignee)}`);
    if (g.cards.length > WATCH_SHOWN) L.push(`  ${more(g.cards.length, WATCH_SHOWN)} (format=json has all)`);
  }
  if (w.watch.text) L.push(`watch ${w.watch.judged ? "none" : "unknown"} | ${c(w.watch.text)}`);
  for (const x of w.flow) {
    L.push(`compare ${c(x.scopeId)} ${c(x.title)} | ${c(x.heading)}`);
    for (const m of x.measures) L.push(`  ${m.measure}${m.attention ? " attention" : ""} | ${c(m.text)}`);
    if (x.rework) {
      L.push(`rework ${c(x.scopeId)} | ${c(x.rework.heading)}`);
      for (const r of x.rework.rows) L.push(`  ${c(r.label)}${r.attention ? " attention" : ""} | ${c(r.text)}`);
      if (x.rework.more) L.push(`  and ${x.rework.more} more columns (format=json has all)`);
    }
  }
  for (const u of w.unknown) L.push(`unknown ${c(u)}`);
  for (const x of w.warnings) L.push(`warning ${c(x)}`);
  return `${L.join("\n")}\n`;
}

// ---------------------------------------------------------------------------------------------
// JSON (schemaVersion 1): every card, times ISO 8601 in the report's zone; Jira text raw.

const TIME_KEYS = new Set(["since", "until", "generatedAt"]);

export function weeklyJson(report: Report): string {
  const w = weeklySummary(report);
  const tz = w.window.timezone;
  return JSON.stringify(
    w,
    (key, value) =>
      TIME_KEYS.has(key) && typeof value === "number" && Number.isFinite(value) ? formatIsoInZone(value, tz) : value,
    2,
  );
}
