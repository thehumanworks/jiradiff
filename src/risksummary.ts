// The risk summary that opens every output: three short answers, from what the finished report
// already holds, to "are we at risk of delay?", "what is slow, and where?" and "did anything
// change against the earlier windows?". Pure; every renderer prints these lines as they are.
//
// Rules (README, "Risk summary"):
// - One line per question, always, in this order: At risk, Slow, Changed. A question the data
//   cannot answer says "unknown (<why>)" in its line; it is never left out, so that a missing line
//   cannot read as "nothing to see". When all three were judged and found nothing, the three lines
//   become one: "nothing at risk, slow or changed".
// - One summary per report, not per scope: each card counts once, in its primary scope, as in the
//   summary counts; "Compared with before" is per scope, so its changes name the scope when the
//   report has several.
// - A line names at most RISK_KEYS_SHOWN cards, the worst first, then "and N more"; the JSON's
//   issueKeys has every card the line counts.
// - It says what happened and where (the column the slow cards are in), never why.
// - Jira text (keys, column names, scope titles) goes in raw, as everywhere in the JSON. The
//   printed outputs clean the whole report first (cleanReport), summary.risk included; HTML
//   escapes each piece (riskSegments) through sanitize.

import type { AttentionCode } from "./attention.ts";
import { compareDue, compareSlow, dueAtRisk, type DueCard } from "./flowreport.ts";
import type { DueRiskKind } from "./forecast.ts";
import type { Report } from "./report.ts";
import { spanLabel, trendLabel, trendValue, verdictWords, type TrendMeasure } from "./trend.ts";

export type RiskQuestion = "at_risk" | "slow" | "changed" | "all";
/** attention: found something that can delay work; change: a change in the other direction; ok: judged, nothing found; unknown: not (fully) judged. */
export type RiskLevel = "attention" | "change" | "ok" | "unknown";

/** One line of the risk summary (`summary.risk[]` in the JSON). */
export interface RiskLine {
  question: RiskQuestion;
  level: RiskLevel;
  /** "At risk", "Slow", "Changed"; "Risk" for the single all-clear line. */
  label: string;
  /** The line after its label, as every output prints it. */
  text: string;
  /** Every card the line counts, worst first; the text names the first RISK_KEYS_SHOWN. */
  issueKeys: string[];
}

/** Cards named per line at most. */
export const RISK_KEYS_SHOWN = 3;
/** Columns named in the Slow line at most; the rest are counted as "elsewhere". */
export const RISK_COLUMNS_SHOWN = 3;

export type RiskInput = Pick<Report, "scopes" | "issues" | "attention" | "flow" | "stalledDays">;

const NO_HISTORY = "no history read";
const n = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

/** "ABC-1, ABC-2, ABC-3 and 4 more": the first `shown` keys, then how many are not named. */
export function keyList(keys: string[], shown = RISK_KEYS_SHOWN): string {
  const named = keys.slice(0, shown).join(", ");
  return keys.length > shown ? `${named} and ${keys.length - shown} more` : named;
}

/** "a, b or c". */
const orList = (xs: string[]): string =>
  xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`;

const RISK_WORDS: Array<[DueRiskKind, string]> = [
  ["overdue", "overdue"],
  ["likely_late", "likely late"],
  ["at_risk", "at risk"],
];

/** Question (a): due dates overdue, likely late or at risk. */
export function atRiskLine(r: RiskInput): RiskLine {
  const line = (level: RiskLevel, text: string, issueKeys: string[] = []): RiskLine => ({
    question: "at_risk",
    level,
    label: "At risk",
    text,
    issueKeys,
  });
  const flow = r.flow ?? [];
  if (!flow.length) return line("unknown", `unknown (${NO_HISTORY})`);
  if (!flow.some((f) => f.due)) {
    const past = flow.some((f) => f.dueJudged === false);
    return line(
      "unknown",
      past ? "unknown (due dates are judged only for a window that ends now)" : "unknown (due dates not judged)",
    );
  }
  const all: DueCard[] = flow.flatMap((f) => f.due ?? []).sort(compareDue);
  if (!all.length) return line("unknown", "unknown (no open card has a due date)");
  const risky = all.filter((c) => dueAtRisk(c.risk));
  const of = `${all.length === 1 ? "the" : "all"} ${n(all.length, "open card")} with a due date`;
  if (risky.length) {
    const counts = RISK_WORDS.flatMap(([k, w]) => {
      const c = risky.filter((x) => x.risk === k).length;
      return c ? [`${c} ${w}`] : [];
    });
    const keys = risky.map((c) => c.issueKey);
    return line(
      "attention",
      `${counts.join(", ")} (of ${n(all.length, "open card")} with a due date): ${keyList(keys)}`,
      keys,
    );
  }
  const onTrack = all.filter((c) => c.risk === "on_track").length;
  const unknown = all.length - onTrack;
  if (!onTrack) return line("unknown", `unknown for ${of}`);
  return line("ok", `none overdue or at risk: ${onTrack} on track${unknown ? `, ${unknown} unknown` : ""}`);
}

/** "(3 in Review, 1 in QA)": where the slow cards are, most first, then in the order of the slowest card. */
function columnsOf(columns: string[]): string {
  const counts = new Map<string, number>();
  for (const c of columns) counts.set(c, (counts.get(c) ?? 0) + 1);
  const order = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  if (order.length === 1) return columns.length === 1 ? `in ${order[0]![0]}` : `all in ${order[0]![0]}`;
  const shown = order.slice(0, RISK_COLUMNS_SHOWN).map(([c, k]) => `${k} in ${c}`);
  const rest = order.slice(RISK_COLUMNS_SHOWN).reduce((s, [, k]) => s + k, 0);
  return [...shown, ...(rest ? [`${rest} elsewhere`] : [])].join(", ");
}

const BLOCKING = new Set<AttentionCode>(["blocked", "flagged"]);

/** Question (b): cards slow for their column (and which column), stalled, blocked or flagged in the window. */
export function slowLine(r: RiskInput): RiskLine {
  const slow = r.issues.filter((d) => d.flow?.verdict === "slow").sort((a, b) => compareSlow(a.flow!, b.flow!));
  const stalled = r.issues.filter((d) => d.stalled).sort((a, b) => b.stalled!.seconds - a.stalled!.seconds);
  const blockedItems = r.attention.filter((a) => BLOCKING.has(a.code));
  const blocked = [...new Set(blockedItems.map((a) => a.issueKey))];
  const blockWord = orList((["blocked", "flagged"] as const).filter((c) => blockedItems.some((a) => a.code === c)));

  // What can be judged: slow needs a column with enough done cards; stalled needs the rule on.
  const flow = r.flow ?? [];
  const slowUnknown = !flow.length
    ? NO_HISTORY
    : !flow.some((f) => f.columns.some((c) => c.enough))
      ? "not enough history"
      : null;
  const unknown = [
    ...(slowUnknown ? [`slow for their column unknown (${slowUnknown})`] : []),
    ...(r.stalledDays === null ? ["stalled not checked"] : []),
  ];

  const found = [
    ...(slow.length
      ? [
          `${slow.length} slow for ${slow.length === 1 ? "its" : "their"} column (${columnsOf(slow.map((d) => d.flow!.column))})`,
        ]
      : []),
    ...(stalled.length ? [`${stalled.length} stalled`] : []),
    ...(blocked.length ? [`${blocked.length} ${blockWord} in the window`] : []),
  ];
  const keys = [...new Set([...slow, ...stalled].map((d) => d.key).concat(blocked))];
  const line = (level: RiskLevel, text: string, issueKeys: string[] = []): RiskLine => ({
    question: "slow",
    level,
    label: "Slow",
    text,
    issueKeys,
  });
  if (found.length) return line("attention", [`${found.join("; ")}: ${keyList(keys)}`, ...unknown].join("; "), keys);
  const none = [
    ...(slowUnknown ? [] : ["slow for its column"]),
    ...(r.stalledDays === null ? [] : ["stalled"]),
    "blocked or flagged",
  ];
  return line(unknown.length ? "unknown" : "ok", [`no card ${none.join(", ")}`, ...unknown].join("; "));
}

/** "done fewer than usual (1; usual 6 to 7)". */
function measurePhrase(m: TrendMeasure, daySeconds?: number): string {
  const v = (x: number | null): string => trendValue(m.measure, x, daySeconds);
  const usual = m.usual
    ? m.usual.low === m.usual.high
      ? v(m.usual.low)
      : `${v(m.usual.low)} to ${v(m.usual.high)}`
    : "";
  return `${trendLabel(m.measure).toLowerCase()} ${verdictWords(m)} (${v(m.value)}${usual ? `; usual ${usual}` : ""})`;
}

/** Question (c): the measures of "Compared with before" beyond the range of the earlier windows. */
export function changedLine(r: RiskInput): RiskLine {
  const line = (level: RiskLevel, text: string): RiskLine => ({
    question: "changed",
    level,
    label: "Changed",
    text,
    issueKeys: [],
  });
  const flow = (r.flow ?? []).filter((f) => f.compare);
  if (!flow.length) return line("unknown", `unknown (${NO_HISTORY})`);
  const many = r.scopes.length > 1;
  const title = (id: string): string => r.scopes.find((s) => s.id === id)?.title ?? id;
  const len = [...new Set(flow.map((f) => spanLabel(f.compare!.windowMs)))].join(", ");
  const changed: string[] = [];
  let attention = false;
  const judged: string[] = [];
  const unjudged: string[] = [];
  const tooFew: string[] = [];
  for (const f of flow) {
    const t = f.compare!;
    const ms = t.measures.filter((m) => m.verdict === "higher" || m.verdict === "lower");
    if (ms.length) {
      attention ||= ms.some((m) => m.attention);
      const list = ms.map((m) => measurePhrase(m, t.daySeconds)).join(", ");
      changed.push(many ? `${title(f.scopeId)}: ${list}` : list);
    } else if (t.limit || !t.measures.some((m) => m.verdict === "usual")) unjudged.push(title(f.scopeId));
    else if (t.measures.some((m) => m.tooFewToShowDrop)) tooFew.push(title(f.scopeId));
    else judged.push(title(f.scopeId));
  }
  const against = `against the earlier ${len} windows`;
  if (changed.length) return line(attention ? "attention" : "change", `${against}: ${changed.join(" · ")}`);
  const where = (xs: string[]): string => (many ? ` in ${xs.join(", ")}` : "");
  if (!judged.length && !tooFew.length) return line("unknown", "unknown (not enough history)");
  const parts = [
    ...(judged.length ? [`no notable change ${against}${where(judged)}`] : []),
    ...(tooFew.length ? [`no notable change${where(tooFew)}, but too few cards per ${len} to show a drop`] : []),
    ...(unjudged.length ? [`unknown${where(unjudged)} (not enough history)`] : []),
  ];
  return line(tooFew.length || unjudged.length ? "unknown" : "ok", parts.join("; "));
}

/** The risk summary of a finished report: one line per question, or one all-clear line. */
export function riskSummary(r: RiskInput): RiskLine[] {
  const lines = [atRiskLine(r), slowLine(r), changedLine(r)];
  if (lines.every((l) => l.level === "ok"))
    return [{ question: "all", level: "ok", label: "Risk", text: "nothing at risk, slow or changed", issueKeys: [] }];
  return lines;
}

/**
 * A line's text cut at the cards it names, so that HTML and Markdown can link them: plain text
 * and keys in order. Only the named keys (the first RISK_KEYS_SHOWN of issueKeys) are cut out,
 * each as a whole word.
 */
export function riskSegments(l: RiskLine): Array<{ text: string; key?: string }> {
  const named = l.issueKeys.slice(0, RISK_KEYS_SHOWN);
  if (!named.length) return [{ text: l.text }];
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![\\w-])(${named.map(esc).join("|")})(?![\\w-])`, "g");
  const out: Array<{ text: string; key?: string }> = [];
  let at = 0;
  for (const m of l.text.matchAll(re)) {
    if (m.index > at) out.push({ text: l.text.slice(at, m.index) });
    out.push({ text: m[0], key: m[0] });
    at = m.index + m[0].length;
  }
  if (at < l.text.length) out.push({ text: l.text.slice(at) });
  return out;
}
