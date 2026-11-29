// jira_unplanned and /api/unplanned: the unplanned-work candidates of a finished report with their
// evidence (see unplanned.ts), and no Jira request of its own. Pure. jiradiff marks each candidate
// clear or ambiguous by stated rules and leaves the judgement to the agent that reads it.
//
// - Text for agents (unplannedToolText) is built from cleanReport and `cell`: a fixed line order,
//   `|` columns, UTC times, no colour; at most `limit` candidates per scope, then "and N more".
// - The JSON (unplannedJson) has every candidate and keeps the raw Jira text, as the report's does.
// - Never an all-clear over what could not be read: a scope with no history, a failed or cut
//   history read, and a changelog gap that may hide a start each get a line in words.

import { cell, utcMinute } from "./explain.ts";
import { cleanReport } from "./render/clean.ts";
import { jsonWithTimes } from "./render/json.ts";
import type { Report } from "./report.ts";
import { formatElapsed } from "./time.ts";
import { type ScopeUnplanned, unplannedParts } from "./unplanned.ts";

/** Candidates listed per scope in the text by default; JSON has all. */
export const UNPLANNED_LIMIT = 20;

export const UNPLANNED_RULE =
  "candidate: a card whose first move into an In Progress status (or its creation in one) is in the window, at most a day (a working day under working time) after its creation; " +
  "share: the candidates of the cards started in the window (each card once; Compared with before's Started counts cycle starts), against the same share in the earlier windows; " +
  "ambiguous: the changelog shows a sign of planned work (a sub-task, the child of a card in progress, created and started by one person within 15m, moved from another project, created in a batch of 5 or more), or a rule could not run (sign not_checked: reporter or account id unknown, parent not in the history read); " +
  "clear: every rule ran and showed no such sign. Signs of unplanned work (a bug type, priority raised before the start, a top-two priority) are evidence only. " +
  "jiradiff does not decide which cards are unplanned: judge them yourself";

export interface UnplannedListing {
  schemaVersion: 1;
  site: string;
  window: Report["window"];
  scopes: Array<{ id: string; title: string }>;
  /** The rule in words, as the text's second line gives it. */
  rule: string;
  /** Per scope with a history: the share, its verdict and every candidate (as `flow[].unplanned`). */
  unplanned: Array<{ scopeId: string } & ScopeUnplanned>;
  /** Scopes with no answer, and why. */
  unknown: Array<{ scopeId: string; reason: string }>;
  /** The history reads that failed or were cut, as in the report's `reads`. */
  reads: Array<{ scopeId: string; history: "failed" | "truncated" }>;
  warnings: string[];
}

export function unplannedListing(r: Report): UnplannedListing {
  const reads = (r.reads ?? []).flatMap((x) => (x.history ? [{ scopeId: x.scopeId, history: x.history }] : []));
  const flows = new Map((r.flow ?? []).map((f) => [f.scopeId, f]));
  const unknown = r.scopes.flatMap((s) => {
    if (flows.get(s.id)?.unplanned) return [];
    const failed = reads.some((x) => x.scopeId === s.id && x.history === "failed");
    const reason = failed
      ? "unknown: the history read failed"
      : "unknown: no history read (--history 0, or the pseudo-field slow left out)";
    return [{ scopeId: s.id, reason }];
  });
  return {
    schemaVersion: 1,
    site: r.site,
    window: r.window,
    scopes: r.scopes.map((s) => ({ id: s.id, title: s.title })),
    rule: UNPLANNED_RULE,
    unplanned: (r.flow ?? []).flatMap((f) => (f.unplanned ? [{ scopeId: f.scopeId, ...f.unplanned }] : [])),
    unknown,
    reads,
    warnings: r.warnings,
  };
}

/** The candidates as compact text for agents. */
export function unplannedToolText(report: Report, limit = UNPLANNED_LIMIT): string {
  const r = cleanReport(report);
  const x = unplannedListing(r);
  const title = (id: string): string => cell(x.scopes.find((s) => s.id === id)?.title ?? id);
  const L: string[] = [
    `unplanned | ${x.scopes.map((s) => cell(s.title)).join(", ")} | ${utcMinute(x.window.since)} to ${utcMinute(x.window.until)}`,
    `rule | ${x.rule}`,
  ];
  for (const u of x.unplanned) {
    const [now, , verdict] = unplannedParts(u);
    const day = u.workingDay ? u.withinSeconds : 86_400;
    L.push(`share | ${title(u.scopeId)} | ${cell(now + verdict)}`);
    if (!u.cards.length) {
      L.push(`cards | ${title(u.scopeId)} | ${u.gapCards ? "none found in what could be read" : "none"}`);
      continue;
    }
    L.push(
      `cards | ${title(u.scopeId)} | ${u.cards.length} ${u.cards.length === 1 ? "candidate" : "candidates"}, ${u.ambiguous} ambiguous, oldest start first`,
      "columns | n | key | judgement | type | priority | reporter | created | started, by | after | status at the end | labels | title | evidence",
    );
    u.cards.slice(0, limit).forEach((c, i) => {
      L.push(
        [
          i + 1,
          cell(c.issueKey),
          c.judgement,
          cell(c.issueType),
          cell(c.priority),
          cell(c.reporter),
          utcMinute(c.created),
          `${utcMinute(c.startedAt)}${c.startedBy ? ` by ${cell(c.startedBy)}` : ""}`,
          formatElapsed(c.delaySeconds, day),
          cell(c.status),
          c.labels.length ? c.labels.map(cell).join(", ") : "-",
          cell(c.summary),
          cell(c.reason),
        ].join(" | "),
      );
    });
    if (u.cards.length > limit)
      L.push(`and ${u.cards.length - limit} more | limit ${limit}; raise it, or format=json has all`);
  }
  for (const u of x.unknown) L.push(`unknown | ${title(u.scopeId)} | ${u.reason}`);
  for (const rd of x.reads)
    L.push(
      `read | ${title(rd.scopeId)} | ${rd.history === "failed" ? "the history read failed" : "the history read was cut at --history-max: earlier windows may be left out and cards may be missing; raise --history-max"}`,
    );
  for (const w of x.warnings) L.push(`warning ${cell(w)}`);
  return `${L.join("\n")}\n`;
}

/** The listing as JSON (`schemaVersion: 1`), with the raw Jira text and ISO times in the report's zone. */
export function unplannedJson(report: Report): string {
  return jsonWithTimes(unplannedListing(report), report.window.timezone);
}
