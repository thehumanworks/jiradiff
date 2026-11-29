// Terminal output, optionally coloured.

import type { FieldChange, IssueDiff } from "../diff.ts";
import { usualPhrase } from "../flow.ts";
import { fastPhrase, type DueCard, type ScopeFlow } from "../flowreport.ts";
import type { DueRiskKind } from "../forecast.ts";
import { reworkHeading, reworkLabel, reworkShown, type ScopeRework } from "../rework.ts";
import { type ScopeUnplanned, unplannedShown } from "../unplanned.ts";
import { STALLED_SHOWN, trimStalled, type Report, type ScopeSummary } from "../report.ts";
import type { RiskLine } from "../risksummary.ts";
import { formatClock, formatDateTime, formatDay, formatDuration } from "../time.ts";
import {
  foldedNotEnough,
  foldedTooFew,
  foldedUsual,
  measureDetail,
  type ScopeTrend,
  sparkline,
  spanLabel,
  trendHeading,
  trendLabel,
  trendSeries,
  trendValue,
} from "../trend.ts";
import {
  clockLine,
  dayOf,
  describeChange,
  describeColumn,
  plural,
  scopeTags,
  textLines,
  timeSuffix,
  truncate,
  when,
} from "./common.ts";
import { cleanReport } from "./clean.ts";

export interface TextOptions {
  color: boolean;
  brief: boolean;
  /** Changed lines shown per long text field. */
  textLines: number;
  width: number;
  /** Wrap the risk summary's lines at `width` (the split, unified and board views, drawn within the width). */
  wrapRisk?: boolean;
}

type Paint = (s: string) => string;

function palette(on: boolean): Record<"bold" | "dim" | "red" | "green" | "yellow" | "cyan" | "magenta", Paint> {
  const wrap =
    (open: number, close: number): Paint =>
    (s) =>
      on ? `\x1b[${open}m${s}\x1b[${close}m` : s;
  return {
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    red: wrap(31, 39),
    green: wrap(32, 39),
    yellow: wrap(33, 39),
    cyan: wrap(36, 39),
    magenta: wrap(35, 39),
  };
}

export function summaryLine(r: Report): string {
  const s = r.summary;
  const parts = [plural(s.issues, "issue") + " changed"];
  if (s.newIssues) parts.push(`${s.newIssues} new`);
  if (s.movedToDone) parts.push(`${s.movedToDone} done`);
  if (s.joinedScope) parts.push(`${s.joinedScope} joined`);
  if (s.leftScope) parts.push(`${s.leftScope} left`);
  if (s.comments) parts.push(plural(s.comments, "comment"));
  if (s.stalled) parts.push(`${s.stalled} stalled`);
  if (s.slow) parts.push(`${s.slow} slow`);
  if (s.dueAtRisk) parts.push(`${s.dueAtRisk} due at risk`);
  parts.push(`${s.attention} need attention`);
  return parts.join(" · ");
}

/** "and 12 more stalled" (and "slow", "overdue or at risk") lines for the issues a display copy left out (see trimStalled). */
export function stalledMoreLines(r: Report, due = true): string[] {
  const lines = (hidden: Record<string, number> | undefined, what: string, which: string): string[] =>
    Object.entries(hidden ?? {}).map(([id, n]) => {
      const title = r.scopes.length > 1 ? ` in ${r.scopes.find((s) => s.id === id)?.title ?? id}` : "";
      return `and ${n} more ${what}${title} (the ${STALLED_SHOWN} ${which} are listed; JSON has all)`;
    });
  return [
    ...(due ? lines(r.dueHidden, "overdue or at risk", "most at risk") : []),
    ...lines(r.slowHidden, "slow", "slowest"),
    ...lines(r.stalledHidden, "stalled", "longest"),
  ];
}

/** Fast passes shown per scope in printed outputs; also the cards shown per due-date group. */
export const FAST_SHOWN = 5;
/** Keys shown on a folded due-date line (on track, unknown). */
export const DUE_KEYS_SHOWN = 10;

const DUE_LABEL: Record<DueRiskKind, string> = {
  overdue: "Overdue",
  likely_late: "Likely late",
  at_risk: "At risk",
  on_track: "On track",
  unknown: "Unknown",
};

/** A scope's due dates by risk, in the order shown: overdue, likely late, at risk (listed), on track, unknown (folded). Empty groups left out. */
export function dueGroups(
  f: ScopeFlow,
): Array<{ risk: DueRiskKind; label: string; folded: boolean; cards: DueCard[] }> {
  const order: DueRiskKind[] = ["overdue", "likely_late", "at_risk", "on_track", "unknown"];
  return order
    .map((risk) => ({
      risk,
      label: `${DUE_LABEL[risk]} (${(f.due ?? []).filter((c) => c.risk === risk).length})`,
      folded: risk === "on_track" || risk === "unknown",
      cards: (f.due ?? []).filter((c) => c.risk === risk),
    }))
    .filter((g) => g.cards.length);
}

/** The flow section's line for a past window with open cards that have a due date. */
export const DUE_NOT_JUDGED = "judged only for a window that ends now";

/** Keys shown per risk when due dates at risk are folded (brief outputs). */
export const DUE_FOLDED_KEYS = 5;

/**
 * Brief outputs: the due_date_at_risk items folded to one line per risk, most at risk first,
 * with the count and the first keys: "Overdue (80)  ABC-1, ABC-2, …, and 75 more (JSON has all)".
 * Empty without such items. Pass the untrimmed report: a trimmed one has left some out.
 */
export function dueFolded(r: Report): Array<{ label: string; text: string; count: number }> {
  const items = r.attention.filter((a) => a.code === "due_date_at_risk");
  return (["overdue", "likely_late", "at_risk"] as const).flatMap((risk) => {
    const keys = items.filter((a) => a.risk === risk).map((a) => a.issueKey);
    if (!keys.length) return [];
    const text = keys.slice(0, DUE_FOLDED_KEYS).join(", ") + moreThan(keys.length, DUE_FOLDED_KEYS, ", ");
    return [{ label: `${DUE_LABEL[risk]} (${keys.length})`, text, count: keys.length }];
  });
}

/** "and 3 more (JSON has all)" after the first `shown` of `n`, or nothing. */
export function moreThan(n: number, shown: number, sep = " · "): string {
  return n > shown ? `${sep}and ${n - shown} more (JSON has all)` : "";
}

/**
 * The due-date heading: how many open cards have a due date, what forecasts them, and how many
 * have no forecast (their status is on no board column).
 */
export function dueHeading(f: ScopeFlow): string {
  const due = f.due ?? [];
  const bare = due.filter((c) => c.method === "none").length;
  return `${plural(due.length, "open card")} with a due date, forecast from the cards done in the last ${historyLength(f.historyDays)}${bare ? ` (${bare} without a forecast)` : ""}`;
}

/** The due-date part of a scope's flow section: a heading, a line per risk group. Nothing when no open card has a due date. */
export function dueLines(f: ScopeFlow, title = ""): FlowLine[] {
  if (f.dueJudged === false) return [{ label: `Due dates${title}`, text: DUE_NOT_JUDGED }];
  if (!f.due?.length) return [];
  const out: FlowLine[] = [
    {
      label: `Due dates${title}`,
      text: dueHeading(f),
    },
  ];
  for (const g of dueGroups(f)) {
    const text = g.folded
      ? g.cards
          .slice(0, DUE_KEYS_SHOWN)
          .map((c) => c.issueKey)
          .join(", ") + moreThan(g.cards.length, DUE_KEYS_SHOWN, ", ")
      : g.cards
          .slice(0, FAST_SHOWN)
          .map((c) => `${c.issueKey} ${c.message}`)
          .join(" · ") + moreThan(g.cards.length, FAST_SHOWN);
    out.push({ label: g.label, text, ...(g.folded ? {} : { tone: "attention" as const }) });
  }
  return out;
}

/**
 * The flow section, a line or two per scope: the usual time per in-progress column from the
 * cards done in the history, and the cards that passed a column quickly in the window. Nothing
 * without a history read.
 */
export function flowLines(r: Report, scopeId?: string): FlowLine[] {
  const out: FlowLine[] = [];
  for (const f of r.flow ?? []) {
    if (scopeId !== undefined && f.scopeId !== scopeId) continue;
    const title = r.scopes.length > 1 ? ` · ${r.scopes.find((s) => s.id === f.scopeId)?.title ?? f.scopeId}` : "";
    out.push(...dueLines(f, title));
    if (f.compare) out.push(...compareLines(f.compare, title));
    if (f.rework) out.push(...reworkLines(f.rework, title));
    if (f.unplanned && unplannedShown(f.unplanned)) out.push(unplannedLine(f.unplanned, title));
    const cols = f.columns.map((c) =>
      c.enough && c.p25Seconds !== null && c.p75Seconds !== null
        ? `${c.column} ${usualPhrase({ p25Seconds: c.p25Seconds, p75Seconds: c.p75Seconds }, dayOf(r)).replace(/^usual /, "")} (${plural(c.n, "card")})`
        : `${c.column} not enough history (${c.n} of ${f.minCards} done cards)`,
    );
    const head = `usual = the middle half of cards done in the last ${historyLength(f.historyDays)}${f.truncated ? ` (${f.issuesRead} cards read, cut at --history-max)` : ""}`;
    out.push({ label: `Flow${title}`, text: `${head}: ${cols.length ? cols.join(" · ") : "not enough history"}` });
    if (f.fast.length) {
      const shown = f.fast.slice(0, FAST_SHOWN).map((c) => `${c.issueKey} ${fastPhrase(c, dayOf(r))}`);
      const more = moreThan(f.fast.length, FAST_SHOWN);
      out.push({ label: "Passed quickly", text: `${shown.join(" · ")}${more}` });
    }
    const bl = blockedLine(f);
    if (bl) out.push({ label: `Blocked time${title}`, text: bl });
    const ep = epicsLine(f);
    if (ep) out.push({ label: `Epics${title}`, text: ep });
  }
  if (out.length)
    out.push({ label: "Flow chart", text: "cards per column per day over the history: jiradiff flow (MCP jira_flow)" });
  return out;
}

/**
 * The flow section's line on blocked time: the costliest cause from the history, and where to see
 * all of them. Null when nothing was blocked.
 */
export function blockedLine(f: ScopeFlow): string | null {
  const b = f.blocked;
  if (!b) return null;
  const unread = b.unreadBlockers
    ? `${b.unreadBlockers} blocking ${b.unreadBlockers === 1 ? "issue" : "issues"} outside the history not read here`
    : "";
  const head = b.top
    ? `most in the last ${historyLength(f.historyDays)}, from the history: ${b.top.text}${unread ? ` (${unread})` : ""}`
    : `${unread}`;
  return `${head} · links Jira holds now not checked here; all causes: jiradiff blocked (MCP jira_blocked)`;
}

/** Epics the flow section's Epics line names; the rest are counted. */
export const EPICS_IN_LINE = 3;

/**
 * The flow section's line on epics: those with the most open cards needing attention, and where
 * to see risk per epic. Null when no open card that needs attention has an epic.
 */
export function epicsLine(f: ScopeFlow): string | null {
  const e = f.epics;
  if (!e?.length) return null;
  const shown = e.slice(0, EPICS_IN_LINE).map((x) => `${x.key} ${x.cards}`);
  const more = e.length > EPICS_IN_LINE ? ` and ${e.length - EPICS_IN_LINE} more` : "";
  return `open cards with a finding: ${shown.join(", ")}${more} · jiradiff epics`;
}

/** A line of the flow section. `tone`: a compared measure outside the usual range ("attention": in the direction that can delay work). */
export interface FlowLine {
  label: string;
  text: string;
  tone?: "attention" | "change";
}

/**
 * "Compared with before": one line when nothing changed (or nothing can be judged); otherwise a
 * heading, one line per measure outside the usual range (attention first) with its trend strip,
 * and the rest folded into one line each.
 */
export function compareLines(t: ScopeTrend, title = ""): FlowLine[] {
  const label = `Compared with before${title}`;
  const len = spanLabel(t.windowMs);
  if (t.limit) {
    const now = t.measures
      .filter((m) => m.value !== null)
      .map((m) => `${trendLabel(m.measure).toLowerCase()} ${trendValue(m.measure, m.value, t.daySeconds)}`);
    return [{ label, text: `not enough history: ${t.limit}. This ${len}: ${now.join(" · ")}` }];
  }
  const changed = t.measures.filter((m) => m.verdict === "higher" || m.verdict === "lower");
  const usual = foldedUsual(t);
  const tooFew = foldedTooFew(t);
  const notEnough = foldedNotEnough(t);
  const tail: FlowLine[] = [
    ...(tooFew ? [{ label: "Too few to show a drop", text: tooFew }] : []),
    ...(notEnough ? [{ label: "Not enough history", text: notEnough }] : []),
  ];
  if (!changed.length) {
    return [
      {
        label,
        text: `${trendHeading(t)}. ${usual ? `No notable change: ${usual}` : tooFew ? "Nothing to flag" : "Nothing to compare"}`,
      },
      ...tail,
    ];
  }
  return [
    { label, text: trendHeading(t) },
    ...changed.map(
      (m): FlowLine => ({
        label: trendLabel(m.measure),
        text: `${sparkline(trendSeries(t, m.measure), m.value)}  ${measureDetail(m, len, t.daySeconds)}`,
        tone: m.attention ? "attention" : "change",
      }),
    ),
    ...(usual ? [{ label: "No notable change", text: usual }] : []),
    ...tail,
  ];
}

/**
 * Rework, after "Compared with before": a heading, then a line per column with moves back (the
 * flagged ones first, at most REWORK_COLUMNS_SHOWN) and one for reopened cards; with none, the
 * heading alone.
 */
export function reworkLines(w: ScopeRework, title = ""): FlowLine[] {
  const { rows, more } = reworkShown(w);
  const tone = (v: string): FlowLine["tone"] => (v === "higher" ? "attention" : v === "lower" ? "change" : undefined);
  return [
    { label: `Rework${title}`, text: reworkHeading(w) },
    ...rows.map((r): FlowLine => {
      const t = tone(r.verdict);
      return { label: reworkLabel(r), text: r.text, ...(t ? { tone: t } : {}) };
    }),
    ...(more ? [{ label: "Back from", text: `and ${plural(more, "more column")} (JSON has all)` }] : []),
  ];
}

/** Unplanned work, after Rework: one line, in the attention tone when more than usual. */
export function unplannedLine(u: ScopeUnplanned, title = ""): FlowLine {
  const tone: FlowLine["tone"] = u.verdict === "higher" ? "attention" : u.verdict === "lower" ? "change" : undefined;
  return { label: `Unplanned${title}`, text: u.text, ...(tone ? { tone } : {}) };
}

/** "12w", "10d", "36h": the history length in its largest whole unit. */
export function historyLength(days: number): string {
  if (days >= 7 && Number.isInteger(days / 7)) return `${days / 7}w`;
  if (Number.isInteger(days)) return `${days}d`;
  return formatDuration(days * 86_400_000);
}

/** Scope header counts: new, done, joined, left, stalled, slow, due at risk. */
export function scopeExtras(s: ScopeSummary): string[] {
  return [
    s.newIssues ? `${s.newIssues} new` : "",
    s.movedToDone ? `${s.movedToDone} done` : "",
    s.joinedScope ? `${s.joinedScope} joined` : "",
    s.leftScope ? `${s.leftScope} left` : "",
    s.stalled ? `${s.stalled} stalled` : "",
    s.slow ? `${s.slow} slow` : "",
    s.dueAtRisk ? `${s.dueAtRisk} due at risk` : "",
  ].filter(Boolean);
}

/** The risk summary's lines, label padded: "At risk  2 overdue (of 5 open cards with a due date): ABC-1, ABC-2". */
export function riskText(
  lines: RiskLine[],
  paint: (l: RiskLine, part: "label" | "text", s: string) => string,
  width = Number.POSITIVE_INFINITY,
): string[] {
  const w = Math.max(0, ...lines.map((l) => l.label.length));
  // A line longer than the width wraps at spaces, under its text.
  const room = Math.max(20, width - w - 2);
  return lines.flatMap((l) => {
    const rows: string[] = [];
    let row = "";
    for (const word of l.text.split(" ")) {
      if (row && row.length + 1 + word.length > room) {
        rows.push(row);
        row = word;
      } else row = row ? `${row} ${word}` : word;
    }
    rows.push(row);
    return rows.map((t, i) => `${i ? " ".repeat(w) : paint(l, "label", l.label.padEnd(w))}  ${paint(l, "text", t)}`);
  });
}

function header(r: Report, p: ReturnType<typeof palette>): string[] {
  const tz = r.window.timezone;
  const lines = [
    `${p.bold("Jira diff")}  ${formatDateTime(r.window.since, tz)} → ${formatDateTime(r.window.until, tz)}  ${p.dim(`(${formatDuration(r.window.until - r.window.since)}, ${tz})`)}`,
    `${p.dim("Scope")}      ${r.scopes.map((s) => s.title).join(", ")}`,
  ];
  const clock = clockLine(r);
  if (clock) lines.push(`${p.dim("Durations")}  ${clock}`);
  if (r.fields.include || r.fields.exclude.length) {
    const f = [
      r.fields.include ? `only ${r.fields.include.join(", ")}` : null,
      r.fields.exclude.length ? `not ${r.fields.exclude.join(", ")}` : null,
    ]
      .filter(Boolean)
      .join("; ");
    lines.push(`${p.dim("Fields")}     ${f}`);
  }
  if (r.fields.ignoreBots) lines.push(`${p.dim("Authors")}    people only (bots and integrations hidden)`);
  return lines;
}

function fieldLine(
  c: FieldChange,
  r: Report,
  opts: TextOptions,
  p: ReturnType<typeof palette>,
  nameWidth: number,
): string[] {
  const name = truncate(c.field, nameWidth).padEnd(nameWidth);
  let desc = describeChange(c, 50, dayOf(r));
  if (c.kind === "set") {
    desc = [
      ...(c.added ?? []).map((v) => p.green(`+ ${truncate(v, 60)}`)),
      ...(c.removed ?? []).map((v) => p.red(`− ${truncate(v, 60)}`)),
    ].join(", ");
  }
  const col = describeColumn(c, dayOf(r));
  const who = `${c.authors.slice(0, 2).join(", ")}${c.authors.length > 2 ? ` +${c.authors.length - 2}` : ""}`;
  const meta = p.dim(`${who}, ${when(c.lastAt, r)}`);
  const out = [`    ${p.cyan(name)} ${desc}${col ? `  ${p.magenta(col)}` : ""}  ${meta}`];
  for (const l of textLines(c, opts.textLines, opts.width - 24)) {
    out.push(`    ${"".padEnd(nameWidth)} ${l.startsWith("+") ? p.green(l) : l.startsWith("−") ? p.red(l) : p.dim(l)}`);
  }
  return out;
}

function issueBlock(
  d: IssueDiff,
  r: Report,
  opts: TextOptions,
  p: ReturnType<typeof palette>,
  nameWidth: number,
): string[] {
  const st = scopeTags(d, r);
  const tags = [
    d.isNew ? p.green("[NEW]") : null,
    ...st.joined.map((l) => p.green(`[JOINED${l ? ` ${l}` : ""}]`)),
    ...st.left.map((l) => p.yellow(`[LEFT${l ? ` ${l}` : ""}]`)),
    d.attention.length ? p.red("[!]") : null,
  ].filter(Boolean);
  const facts = [d.issueType, d.priority, d.status, d.assignee ?? "Unassigned"].filter(Boolean).join(" · ");
  const lines = [
    `  ${p.bold(d.key)}  ${truncate(d.summary, opts.width - d.key.length - 20)}${tags.length ? `  ${tags.join(" ")}` : ""}`,
  ];
  lines.push(`    ${p.dim(`${facts} · ${d.url}`)}`);
  const stalled = d.attention.find((a) => a.code === "stalled");
  if (stalled) lines.push(`    ${p.cyan("Stalled".padEnd(nameWidth))} ${stalled.message}`);
  const slow = d.attention.find((a) => a.code === "slow_for_column");
  if (slow) lines.push(`    ${p.cyan("Slow".padEnd(nameWidth))} ${slow.message}`);
  const due = d.attention.find((a) => a.code === "due_date_at_risk");
  if (due) lines.push(`    ${p.cyan("Due risk".padEnd(nameWidth))} ${due.message}`);
  if (d.flow?.verdict === "fast")
    lines.push(`    ${p.cyan("Passed quickly".padEnd(nameWidth))} ${fastPhrase(d.flow, dayOf(r))}`);
  for (const c of d.changes) lines.push(...fieldLine(c, r, opts, p, nameWidth));
  for (const c of d.comments) {
    const label = (c.edited ? "Comment edited" : "Comment").padEnd(nameWidth);
    lines.push(
      `    ${p.cyan(label)} ${c.author}: “${truncate(c.body, opts.width - 40)}”  ${p.dim(when(c.edited ? c.updated : c.created, r))}`,
    );
  }
  return lines;
}

export function renderText(raw: Report, opts: TextOptions): string {
  const report = cleanReport(raw);
  const r = trimStalled(report);
  const p = palette(opts.color);
  const risk = riskText(
    r.summary.risk,
    (l, part, s) =>
      part === "label" ? p.bold(s) : l.level === "attention" ? p.yellow(s) : l.level === "unknown" ? p.dim(s) : s,
    opts.wrapRisk ? opts.width : undefined,
  );
  const out: string[] = [...header(r, p), "", ...risk, "", p.bold(summaryLine(r))];

  for (const w of r.warnings) out.push(p.yellow(`Warning: ${w}`));

  // Brief: due dates at risk folded to a line per risk (from the untrimmed report, so the counts are whole).
  const folded = opts.brief ? dueFolded(report) : [];
  const listed = folded.length ? r.attention.filter((a) => a.code !== "due_date_at_risk") : r.attention;
  if (r.attention.length) {
    // Every item, listed or not: the "and N more" lines (or the folded counts) say what is not listed.
    out.push("", p.red(p.bold(`NEEDS ATTENTION (${report.attention.length})`)));
    const keyWidth = Math.max(...listed.map((a) => a.issueKey.length), ...folded.map((f) => f.label.length));
    for (const f of folded) out.push(`  ${p.bold(f.label.padEnd(keyWidth))}  ${f.text}`);
    for (const a of listed) {
      out.push(
        `  ${p.bold(a.issueKey.padEnd(keyWidth))}  ${a.message}  ${p.dim(`${truncate(a.summary, 50)} · ${a.assignee ?? "Unassigned"}`)}`,
      );
    }
    for (const l of stalledMoreLines(r, !folded.length)) out.push(`  ${p.dim(l)}`);
  }
  const flow = flowLines(r);
  if (flow.length) out.push("");
  for (const l of flow)
    out.push(
      `${p.bold(l.label)}  ${l.tone === "attention" ? p.yellow(l.text) : l.tone === "change" ? l.text : p.dim(l.text)}`,
    );

  if (opts.brief) return out.join("\n");

  if (r.mode === "log") {
    out.push("");
    let day = "";
    for (const e of r.events ?? []) {
      const d = formatDay(e.at, r.window.timezone);
      if (d !== day) {
        out.push(p.bold(d));
        day = d;
      }
      const what =
        e.type === "created"
          ? p.green("created")
          : e.type === "comment"
            ? `${p.cyan(e.field ?? "Comment")}  “${truncate(e.text ?? "", 70)}”`
            : `${p.cyan(truncate(e.field ?? "", 16).padEnd(16))} ${truncate(e.from ?? "—", 40)}${timeSuffix(e.seconds, dayOf(r))} → ${truncate(e.to ?? "—", 40)}`;
      out.push(
        `  ${p.dim(formatClock(e.at, r.window.timezone))}  ${p.bold(e.issueKey.padEnd(10))} ${truncate(e.author || "", 18).padEnd(18)} ${what}`,
      );
    }
    if (!(r.events ?? []).length) out.push(p.dim("No changes in this window."));
    return out.join("\n");
  }

  const nameWidth = Math.min(28, Math.max(14, ...r.issues.flatMap((d) => d.changes.map((c) => c.field.length))));
  for (const s of r.summary.byScope) {
    const own = r.issues.filter((d) => d.primaryScopeId === s.scopeId);
    const extra = scopeExtras(s).join(" · ");
    out.push("", p.bold(`━━ ${s.title} · ${plural(s.issues, "issue")}${extra ? ` · ${extra}` : ""}`));
    if (!own.length) out.push(p.dim("  No changes in this window."));
    for (const d of own) out.push(...issueBlock(d, r, opts, p, nameWidth), "");
  }
  while (out[out.length - 1] === "") out.pop();
  return out.join("\n");
}
