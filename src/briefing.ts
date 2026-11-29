// The briefing: one short answer for an agent to "what are the top risks on this board?", from
// a finished report and nothing else (no Jira request of its own). Pure.
//
// - The risk summary lines first, as every output prints them (risksummary.ts).
// - Then one item per card with a risk: due date overdue, likely late or at risk; became blocked
//   or flagged in the window; stalled; slow for its column; reopened in the window (the
//   attention item, and the cards behind the reopened share of Rework, `flow[].rework`). Each
//   risk carries its evidence, the attention item's message (days in the column against the
//   usual, the due date against the forecast, the time without activity) or the rework count,
//   and since when where the report knows it.
// - Most serious first: by the card's worst risk (KIND_RANK), then by that risk's place in the
//   attention list (due dates by risk and day, slow cards by ratio, stalled cards by time).
// - At most `limit` items, then one line that counts the rest by their worst risk.
// - Never an all-clear over what could not be judged: the unknown lines are named again, and
//   every Jira read that failed or was cut gets a line in words, as does a scope whose reopened
//   cards a changelog gap leaves unknown.
// - Text for agents (briefingText) is built from cleanReport and `cell`; the JSON (briefingJson)
//   keeps the raw Jira text, as the report's JSON does.

import type { ScopeReads } from "./collect.ts";
import { UsageError } from "./errors.ts";
import { cell, utcMinute } from "./explain.ts";
import type { DueRiskKind } from "./forecast.ts";
import { cleanReport } from "./render/clean.ts";
import { jsonWithTimes } from "./render/json.ts";
import type { Report } from "./report.ts";
import { reworkParts } from "./rework.ts";
import type { RiskLine, RiskQuestion } from "./risksummary.ts";

/** The risks a briefing lists: the due-date risks of an attention item, and the other risks. */
export type BriefingKind =
  | Exclude<DueRiskKind, "unknown" | "on_track">
  | "blocked"
  | "flagged"
  | "stalled"
  | "slow"
  | "reopened";

/** Most serious first: a due date already missed or likely to be, work that stopped, work that is slow, rework. */
export const KIND_RANK: Record<BriefingKind, number> = {
  overdue: 0,
  likely_late: 1,
  at_risk: 2,
  blocked: 3,
  flagged: 3,
  stalled: 4,
  slow: 5,
  reopened: 6,
};

const WORDS: Record<BriefingKind, string> = {
  overdue: "overdue",
  likely_late: "likely late",
  at_risk: "at risk",
  blocked: "blocked",
  flagged: "flagged",
  stalled: "stalled",
  slow: "slow",
  reopened: "reopened",
};

/** Items shown by default. */
export const BRIEFING_LIMIT = 10;

export interface BriefingRisk {
  kind: BriefingKind;
  /** The evidence: the attention item's message. */
  message: string;
  /** Since when, where the report knows it: the last activity of a stalled card, the change that blocked or flagged it. */
  since?: number;
}

export interface BriefingItem {
  issueKey: string;
  /** "" when not known (see `known`). */
  summary: string;
  url: string;
  /** null when unassigned, or when not known (see `known`). */
  assignee: string | null;
  scopeId: string;
  /**
   * false for a card that only Rework names (reopened and done again in the window, so with no net
   * change and not in the report's issues): its title and assignee are not known, `summary` is ""
   * and `assignee` null. Absent otherwise.
   */
  known?: false;
  /** Its risks, most serious first. */
  risks: BriefingRisk[];
}

export interface Briefing {
  schemaVersion: 1;
  site: string;
  window: Report["window"];
  scopes: Array<{ id: string; title: string }>;
  /** The risk summary, as in `summary.risk` of the report. */
  risk: RiskLine[];
  /** Cards with a risk, listed or not. */
  cards: number;
  limit: number;
  /** The first `limit` cards, most serious first. */
  items: BriefingItem[];
  /** The cards not listed, counted by their worst risk. */
  more: Partial<Record<BriefingKind, number>>;
  /**
   * The questions whose level is `unknown`: their line says why. A line at `attention` can still
   * name parts it could not judge in its text.
   */
  unknown: RiskQuestion[];
  /** Scopes whose reopened cards are unknown: a gap in these cards' changelogs may hide a reopening in the window (`flow[].rework.gapCards`). */
  reopenedUnknown: Array<{ scopeId: string; issueKeys: string[] }>;
  /** The Jira reads that failed or were cut, as in the report. */
  reads: ScopeReads[];
  warnings: string[];
}

/** `limit` from a tool argument or a query: a whole number of at least 1, else the default. */
export function briefingLimit(v: unknown): number {
  if (v === undefined || v === null || v === "") return BRIEFING_LIMIT;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : Number.NaN;
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`limit needs a whole number of at least 1, got "${v}".`);
  return n;
}

/** The briefing of a report: every card with a risk, ranked, the first `limit` of them listed. */
export function briefing(r: Report, limit = BRIEFING_LIMIT): Briefing {
  const byKey = new Map(r.issues.map((d) => [d.key, d]));
  // Per card: its item, and the attention list's index of each risk (for ties in rank).
  const cards = new Map<string, { item: BriefingItem; index: Map<BriefingRisk, number> }>();
  const add = (
    a: Pick<BriefingItem, "issueKey" | "summary" | "url" | "assignee" | "scopeId" | "known">,
    risk: BriefingRisk,
    i: number,
  ): void => {
    const card = cards.get(a.issueKey) ?? {
      item: {
        issueKey: a.issueKey,
        summary: a.summary,
        url: a.url,
        assignee: a.assignee,
        scopeId: a.scopeId,
        ...(a.known === false ? { known: false as const } : {}),
        risks: [],
      },
      index: new Map<BriefingRisk, number>(),
    };
    card.item.risks.push(risk);
    card.index.set(risk, i);
    cards.set(a.issueKey, card);
  };
  r.attention.forEach((a, i) => {
    const kind: BriefingKind | null =
      a.code === "due_date_at_risk" && a.risk && a.risk in KIND_RANK
        ? (a.risk as BriefingKind)
        : a.code === "slow_for_column"
          ? "slow"
          : a.code === "blocked" || a.code === "flagged" || a.code === "stalled" || a.code === "reopened"
            ? a.code
            : null;
    if (!kind) return;
    const d = byKey.get(a.issueKey);
    // Since when: a stalled card's last activity; a blocked status or a flag holds since its field last changed.
    const change = a.field ? d?.changes.find((c) => c.field === a.field && !c.reverted) : undefined;
    const since =
      kind === "stalled"
        ? d?.stalled?.lastActivityAt
        : (kind === "blocked" && change?.fieldId === "status") || kind === "flagged"
          ? change?.lastAt
          : undefined;
    add(a, { kind, message: a.message, ...(since !== undefined ? { since } : {}) }, i);
  });
  // Rework's reopened cards: a done that counts (24 hours, or still done) reopened in the window.
  for (const f of r.flow ?? []) {
    const row = f.rework?.reopened;
    for (const c of row?.cards ?? []) {
      if (cards.get(c.issueKey)?.item.risks.some((k) => k.kind === "reopened")) continue;
      const d = byKey.get(c.issueKey);
      const times = c.moves > 1 ? ` ${c.moves} times` : "";
      add(
        {
          issueKey: c.issueKey,
          summary: d?.summary ?? "",
          url: c.url,
          assignee: d?.assignee ?? null,
          scopeId: d?.primaryScopeId ?? f.scopeId,
          ...(d ? {} : { known: false as const }),
        },
        { kind: "reopened", message: `reopened in the window${times}; scope rework: ${reworkParts(row!)[0]}` },
        r.attention.length,
      );
    }
  }
  // Each card's risks worst first (ties in list order); cards by their worst risk, then its place in the list.
  const ranked = [...cards.values()]
    .map((c) => {
      c.item.risks.sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind] || c.index.get(a)! - c.index.get(b)!);
      return { item: c.item, rank: KIND_RANK[c.item.risks[0]!.kind], at: c.index.get(c.item.risks[0]!)! };
    })
    .sort((a, b) => a.rank - b.rank || a.at - b.at)
    .map((c) => c.item);
  const more: Briefing["more"] = {};
  for (const k of Object.keys(KIND_RANK) as BriefingKind[]) {
    const n = ranked.slice(limit).filter((x) => x.risks[0]!.kind === k).length;
    if (n) more[k] = n;
  }
  return {
    schemaVersion: 1,
    site: r.site,
    window: r.window,
    scopes: r.scopes.map((s) => ({ id: s.id, title: s.title })),
    risk: r.summary.risk,
    cards: ranked.length,
    limit,
    items: ranked.slice(0, limit),
    more,
    unknown: r.summary.risk.filter((l) => l.level === "unknown").map((l) => l.question),
    reopenedUnknown: (r.flow ?? []).flatMap((f) =>
      f.rework?.gapCards?.length ? [{ scopeId: f.scopeId, issueKeys: f.rework.gapCards }] : [],
    ),
    reads: r.reads ?? [],
    warnings: r.warnings,
  };
}

/** One risk of an item: its word, then its evidence (the word only once when the message starts with it). */
function riskText(k: BriefingRisk): string {
  const word = WORDS[k.kind];
  const msg = cell(k.message);
  const due = k.kind === "overdue" || k.kind === "likely_late" || k.kind === "at_risk";
  const head = due || msg.toLowerCase().startsWith(word) ? msg : `${word}: ${msg}`;
  if (k.since === undefined) return head;
  return `${head}; ${k.kind === "stalled" ? "last activity" : "since"} ${utcMinute(k.since)}`;
}

/** What a failed or cut read leaves out, in words. */
function readWords(x: ScopeReads): string[] {
  const out: string[] = [];
  if (x.search) out.push("the window search was cut at --max-issues");
  if (x.left)
    out.push(`the read for cards that left the scope ${x.left === "failed" ? "failed" : "was cut at --max-issues"}`);
  if (x.stalled) out.push(`the stalled read ${x.stalled === "failed" ? "failed" : "was cut at --max-issues"}`);
  if (x.history) out.push(`the history read ${x.history === "failed" ? "failed" : "was cut at --history-max"}`);
  return out;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * The briefing as compact text for agents: a fixed line order, `|` columns, no colour. The
 * header's and every "since" and "last activity" time are UTC; due days are calendar days in the
 * Jira profile's zone, as in the due-date messages.
 */
export function briefingText(report: Report, limit = BRIEFING_LIMIT): string {
  const r = cleanReport(report);
  const b = briefing(r, limit);
  const title = (id: string): string => b.scopes.find((s) => s.id === id)?.title ?? id;
  const L: string[] = [
    `briefing | ${b.scopes.map((s) => cell(s.title)).join(", ")} | ${utcMinute(b.window.since)} to ${utcMinute(b.window.until)}`,
    ...b.risk.map((l) => `${l.label} | ${l.level} | ${cell(l.text)}`),
  ];
  // "None" only over the single all-clear line; else the scope-level lines still apply.
  const allClear = b.risk.length === 1 && b.risk[0]!.question === "all";
  if (b.cards) L.push(`cards ${b.cards} with a risk, most serious first`);
  else if (b.unknown.length || b.reads.length || b.reopenedUnknown.length)
    L.push("cards none found in what could be judged; see the lines above and below");
  else L.push(allClear ? "cards none with a risk" : "cards none with a risk of their own; the lines above still apply");
  b.items.forEach((x, i) => {
    L.push(
      `${i + 1} | ${cell(x.issueKey)} | ${cell(x.summary)} | ${x.known === false ? "-" : x.assignee ? cell(x.assignee) : "unassigned"} | ${x.risks.map(riskText).join(" | ")}`,
    );
  });
  const rest = b.cards - b.items.length;
  if (rest > 0) {
    const counts = (Object.keys(KIND_RANK) as BriefingKind[])
      .filter((k) => b.more[k])
      .map((k) => `${b.more[k]} ${WORDS[k]}`);
    L.push(`and ${plural(rest, "more card")} (${counts.join(", ")}) | limit ${b.limit}; raise it to list them`);
  }
  const unknown = b.risk.filter((l) => l.level === "unknown").map((l) => l.label);
  if (unknown.length)
    L.push(`not judged | ${unknown.join(", ")} | not fully judged (the line says why): cards may be missing`);
  for (const x of b.reopenedUnknown)
    L.push(
      `not judged | Reopened | ${cell(title(x.scopeId))}: a gap in the changelog of ${x.issueKeys.map(cell).join(", ")} may hide a reopening`,
    );
  for (const x of b.reads) for (const w of readWords(x)) L.push(`read | ${cell(title(x.scopeId))} | ${w}`);
  for (const w of b.warnings) L.push(`warning ${cell(w)}`);
  return `${L.join("\n")}\n`;
}

/** The briefing as JSON (`schemaVersion: 1`), with the raw Jira text and ISO times in the report's zone. */
export function briefingJson(report: Report, limit = BRIEFING_LIMIT): string {
  return jsonWithTimes(briefing(report, limit), report.window.timezone);
}
