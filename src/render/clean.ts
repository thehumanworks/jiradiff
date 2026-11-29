// The report as the terminal, Markdown and MCP text outputs show it: every string from Jira
// cleaned once (see sanitize), so no renderer has to remember to.

import type { Report } from "../report.ts";
import { sanitize } from "./ansi.ts";

const cleaned = new WeakSet<Report>();

/**
 * Strings that keep their line breaks (each line cleaned): comment bodies and the full texts of a
 * text field (description), which the outputs show as blocks or diff by line. Every other string
 * is one line.
 */
function multiLine(parent: Record<string, unknown>, key: string): boolean {
  if (key === "body") return "authorIsBot" in parent && "edited" in parent;
  if (key === "text") return parent.type === "comment" && "issueKey" in parent;
  return (key === "from" || key === "to") && parent.kind === "text";
}

function clean(v: unknown, lines: boolean): unknown {
  if (typeof v === "string") return sanitize(v, !lines);
  if (Array.isArray(v)) return v.map((x) => clean(x, false));
  if (v === null || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(o)) out[k] = clean(x, multiLine(o, k));
  return out;
}

/**
 * A copy of the report with escape sequences, control characters, line breaks (but in
 * multi-line texts) and characters that reorder or hide text taken out of every string, for the
 * text, Markdown, board and visual outputs and the viewer. Ordinary text is unchanged. JSON keeps
 * the raw values; HTML escapes through sanitize itself. Cleaning a cleaned report returns it.
 */
export function cleanReport(r: Report): Report {
  if (cleaned.has(r)) return r;
  const c = clean(r, false) as Report;
  cleaned.add(c);
  return c;
}
