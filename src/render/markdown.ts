// Markdown output, for notes, chat messages and agents that read Markdown.

import type { IssueDiff } from "../diff.ts";
import { fastPhrase } from "../flowreport.ts";
import { trimStalled, type Report } from "../report.ts";
import { riskSegments } from "../risksummary.ts";
import { formatClock, formatDateTime, formatDay, formatDuration } from "../time.ts";
import {
  clockLine,
  dayOf,
  describeChange,
  describeColumn,
  scopeTags,
  textLines,
  timeSuffix,
  truncate,
} from "./common.ts";
import { dueFolded, flowLines, scopeExtras, stalledMoreLines, summaryLine } from "./text.ts";
import { cleanReport } from "./clean.ts";

export interface MarkdownOptions {
  brief: boolean;
  textLines: number;
}

/**
 * Escape Markdown in one line of Jira text (the report is cleaned first, so it holds no line
 * break and cannot start a heading, list item or code fence): backslash, code, emphasis, link
 * brackets, table pipes and HTML angle brackets. Without `[` no text can make a link.
 */
export const esc = (s: string): string => s.replace(/([\\`*_[\]|<>])/g, "\\$1");

/** An issue's link: the configured site and the key, never a URL from Jira. */
const issueLink = (r: Report, key: string): string => `[${esc(key)}](${r.site}/browse/${encodeURIComponent(key)})`;

function issueSection(d: IssueDiff, r: Report, opts: MarkdownOptions): string[] {
  const st = scopeTags(d, r);
  const tags = [
    d.isNew ? "🆕 new" : null,
    ...st.joined.map((l) => `➕ joined${l ? ` ${esc(l)}` : " scope"}`),
    ...st.left.map((l) => `↩ left${l ? ` ${esc(l)}` : " scope"}`),
    d.attention.length ? "⚠ attention" : null,
  ].filter(Boolean);
  const facts = [d.issueType, d.priority, d.status, d.assignee ?? "Unassigned"]
    .filter(Boolean)
    .map((x) => esc(String(x)));
  const out = [
    `### ${issueLink(r, d.key)} ${esc(d.summary)}`,
    `_${facts.join(" · ")}_${tags.length ? ` — ${tags.join(", ")}` : ""}`,
    "",
  ];
  const tz = r.window.timezone;
  const stalled = d.attention.find((a) => a.code === "stalled");
  if (stalled) out.push(`- **Stalled:** ${esc(stalled.message)}`);
  const slow = d.attention.find((a) => a.code === "slow_for_column");
  if (slow) out.push(`- **Slow:** ${esc(slow.message)}`);
  const due = d.attention.find((a) => a.code === "due_date_at_risk");
  if (due) out.push(`- **Due risk:** ${esc(due.message)}`);
  if (d.flow?.verdict === "fast") out.push(`- **Passed quickly:** ${esc(fastPhrase(d.flow, dayOf(r)))}`);
  for (const c of d.changes) {
    const col = describeColumn(c, dayOf(r));
    out.push(
      `- **${esc(c.field)}:** ${esc(describeChange(c, 80, dayOf(r)))}${col ? ` (${esc(col)})` : ""} — ${esc(c.authors.join(", "))}, ${formatClock(c.lastAt, tz)}`,
    );
    const lines = textLines(c, opts.textLines, 120);
    if (lines.length) {
      out.push("  ```diff");
      for (const l of lines) out.push(`  ${l.replace(/^−/, "-")}`);
      out.push("  ```");
    }
  }
  for (const c of d.comments) {
    out.push(
      `- **${c.edited ? "Comment edited" : "Comment"}** by ${esc(c.author)}, ${formatClock(c.edited ? c.updated : c.created, tz)}: ${esc(truncate(c.body, 200))}`,
    );
  }
  out.push("");
  return out;
}

export function renderMarkdown(raw: Report, opts: MarkdownOptions): string {
  const report = cleanReport(raw);
  const r = trimStalled(report);
  const tz = r.window.timezone;
  const out = [
    `# Jira diff: ${formatDateTime(r.window.since, tz)} → ${formatDateTime(r.window.until, tz)}`,
    "",
    `_${formatDuration(r.window.until - r.window.since)}, ${tz} · ${r.scopes.map((s) => esc(s.title)).join(", ")}_`,
    "",
  ];
  const clock = clockLine(r);
  if (clock) out.push(`_Durations in ${esc(clock)}_`, "");
  // The risk summary, its cards linked as elsewhere.
  const url = (key: string): string =>
    report.issues.find((d) => d.key === key)?.url ?? `${r.site}/browse/${encodeURIComponent(key)}`;
  for (const l of r.summary.risk) {
    const text = riskSegments(l)
      .map((s) => (s.key ? `[${esc(s.key)}](${url(s.key)})` : esc(s.text)))
      .join("");
    out.push(`**${esc(l.label)}:** ${text}  `);
  }
  out.push("", `**${summaryLine(r)}**`, "");
  for (const w of r.warnings) out.push(`> ⚠ ${esc(w)}`, "");

  // Brief: due dates at risk folded to a line per risk (see dueFolded).
  const folded = opts.brief ? dueFolded(report) : [];
  if (r.attention.length) {
    out.push("## Needs attention", "");
    for (const f of folded) out.push(`- **${esc(f.label)}:** ${esc(f.text)}`);
    for (const a of folded.length ? r.attention.filter((x) => x.code !== "due_date_at_risk") : r.attention) {
      out.push(
        `- **${issueLink(r, a.issueKey)}** ${esc(a.message)} — ${esc(truncate(a.summary, 80))} (${esc(a.assignee ?? "Unassigned")})`,
      );
    }
    for (const l of stalledMoreLines(r, !folded.length)) out.push(`- _${esc(l)}_`);
    out.push("");
  }
  const flow = flowLines(r);
  for (const l of flow) out.push(`**${esc(l.label)}:** ${esc(l.text)}  `);
  if (flow.length) out.push("");
  if (opts.brief) return out.join("\n").trimEnd() + "\n";

  if (r.mode === "log") {
    out.push("## Changes in order", "");
    let day = "";
    for (const e of r.events ?? []) {
      const d = formatDay(e.at, tz);
      if (d !== day) {
        out.push("", `**${d}**`, "");
        day = d;
      }
      const what =
        e.type === "created"
          ? "created"
          : e.type === "comment"
            ? `${esc(e.field ?? "")}: ${esc(truncate(e.text ?? "", 120))}`
            : `${esc(e.field ?? "")}: ${esc(truncate(e.from ?? "—", 60))}${timeSuffix(e.seconds, dayOf(r))} → ${esc(truncate(e.to ?? "—", 60))}`;
      out.push(`- ${formatClock(e.at, tz)} **${esc(e.issueKey)}** ${e.author ? `${esc(e.author)} · ` : ""}${what}`);
    }
    return out.join("\n").trimEnd() + "\n";
  }

  for (const s of r.summary.byScope) {
    const own = r.issues.filter((d) => d.primaryScopeId === s.scopeId);
    const extra = scopeExtras(s);
    out.push(`## ${esc(s.title)} — ${s.issues} changed${extra.length ? `, ${extra.join(", ")}` : ""}`, "");
    if (!own.length) out.push("_No changes in this window._", "");
    for (const d of own) out.push(...issueSection(d, r, opts));
  }
  return out.join("\n").trimEnd() + "\n";
}
