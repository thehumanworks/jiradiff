// Terminal output, optionally coloured.

import type { FieldChange, IssueDiff } from "../diff.ts";
import { STALLED_SHOWN, trimStalled, type Report, type ScopeSummary } from "../report.ts";
import { formatClock, formatDateTime, formatDay, formatDuration } from "../time.ts";
import { describeChange, describeColumn, plural, scopeTags, textLines, timeSuffix, truncate, when } from "./common.ts";

export interface TextOptions {
  color: boolean;
  brief: boolean;
  /** Changed lines shown per long text field. */
  textLines: number;
  width: number;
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
  parts.push(`${s.attention} need attention`);
  return parts.join(" · ");
}

/** "and 12 more stalled" lines for the stalled issues a display copy left out (see trimStalled). */
export function stalledMoreLines(r: Report): string[] {
  return Object.entries(r.stalledHidden ?? {}).map(([id, n]) => {
    const title = r.scopes.length > 1 ? ` in ${r.scopes.find((s) => s.id === id)?.title ?? id}` : "";
    return `and ${n} more stalled${title} (the ${STALLED_SHOWN} longest are listed; JSON has all)`;
  });
}

/** Scope header counts: new, done, joined, left, stalled. */
export function scopeExtras(s: ScopeSummary): string[] {
  return [
    s.newIssues ? `${s.newIssues} new` : "",
    s.movedToDone ? `${s.movedToDone} done` : "",
    s.joinedScope ? `${s.joinedScope} joined` : "",
    s.leftScope ? `${s.leftScope} left` : "",
    s.stalled ? `${s.stalled} stalled` : "",
  ].filter(Boolean);
}

function header(r: Report, p: ReturnType<typeof palette>): string[] {
  const tz = r.window.timezone;
  const lines = [
    `${p.bold("Jira diff")}  ${formatDateTime(r.window.since, tz)} → ${formatDateTime(r.window.until, tz)}  ${p.dim(`(${formatDuration(r.window.until - r.window.since)}, ${tz})`)}`,
    `${p.dim("Scope")}      ${r.scopes.map((s) => s.title).join(", ")}`,
  ];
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
  let desc = describeChange(c, 50);
  if (c.kind === "set") {
    desc = [
      ...(c.added ?? []).map((v) => p.green(`+ ${truncate(v, 60)}`)),
      ...(c.removed ?? []).map((v) => p.red(`− ${truncate(v, 60)}`)),
    ].join(", ");
  }
  const col = describeColumn(c);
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
  for (const c of d.changes) lines.push(...fieldLine(c, r, opts, p, nameWidth));
  for (const c of d.comments) {
    const label = (c.edited ? "Comment edited" : "Comment").padEnd(nameWidth);
    lines.push(
      `    ${p.cyan(label)} ${c.author}: “${truncate(c.body, opts.width - 40)}”  ${p.dim(when(c.edited ? c.updated : c.created, r))}`,
    );
  }
  return lines;
}

export function renderText(report: Report, opts: TextOptions): string {
  const r = trimStalled(report);
  const p = palette(opts.color);
  const out: string[] = [...header(r, p), "", p.bold(summaryLine(r))];

  for (const w of r.warnings) out.push(p.yellow(`Warning: ${w}`));

  if (r.attention.length) {
    out.push("", p.red(p.bold(`NEEDS ATTENTION (${r.attention.length})`)));
    const keyWidth = Math.max(...r.attention.map((a) => a.issueKey.length));
    for (const a of r.attention) {
      out.push(
        `  ${p.bold(a.issueKey.padEnd(keyWidth))}  ${a.message}  ${p.dim(`${truncate(a.summary, 50)} · ${a.assignee ?? "Unassigned"}`)}`,
      );
    }
    for (const l of stalledMoreLines(r)) out.push(`  ${p.dim(l)}`);
  }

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
            : `${p.cyan(truncate(e.field ?? "", 16).padEnd(16))} ${truncate(e.from ?? "—", 40)}${timeSuffix(e.seconds)} → ${truncate(e.to ?? "—", 40)}`;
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
