// The risk summary that opens every output: three short answers, from what the finished report
// already holds, to "are we at risk of delay?", "what is slow, and where?" and "did anything
// change against the earlier windows?". Pure; every renderer prints these lines as they are.
//
// Rules (README, "Risk summary"):
// - One line per question, always, in this order: At risk, Slow, Changed. A question the data
//   cannot answer, wholly or in part, says so in its line ("unknown (<why>)", "slow for their
//   column unknown in Blocked (not enough history)", "not judged: cycle time"), and its level is
//   then `unknown`; a line is never left out, so that a missing line cannot read as "nothing to
//   see". Only when all three were fully judged and found nothing do they become one line:
//   "nothing at risk, slow, newly blocked or changed" (blocked and flagged: in the window).
// - One summary per report, not per scope: each card counts once, in its primary scope, as in the
//   summary counts; "Compared with before" is per scope, so its changes name the scope when the
//   report has several.
// - Each part of a line names its cards after it, at most RISK_KEYS_SHOWN, the worst first, then
//   "and N more"; a card named in one part is not named again in a later one. The JSON's
//   issueKeys has every card the line counts, in order, once.
// - It says what happened and where (the column the slow cards are in), never why.
// - Jira text (keys, column names, scope titles) goes in raw, as everywhere in the JSON. The
//   printed outputs clean the whole report first (cleanReport), summary.risk included; HTML
//   escapes each piece (riskSegments) through sanitize.

import type { AttentionCode } from "./attention.ts";
import { compareDue, compareSlow, dueAtRisk, type DueCard, type UnjudgedCard } from "./flowreport.ts";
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
  /** Every card the line counts, part by part, worst first, each once; the text names at most RISK_KEYS_SHOWN per part. */
  issueKeys: string[];
}

/** Cards named per part of a line at most. */
export const RISK_KEYS_SHOWN = 3;
/** Columns named in the Slow line at most; the rest are counted as "elsewhere". */
export const RISK_COLUMNS_SHOWN = 3;

export type RiskInput = Pick<Report, "scopes" | "issues" | "attention" | "flow" | "stalledDays" | "reads">;

/** The single line when nothing was found: "newly blocked", since blocked and flagged are what happened in the window. */
export const ALL_CLEAR = "nothing at risk, slow, newly blocked or changed";
const NO_HISTORY = "no history read";
const FAILED = "the read failed";
const HISTORY_FAILED = "the history read failed";
const CUT = "history cut at --history-max: open cards may be missing; raise --history-max";
const SEARCH_CUT = "search cut at --max-issues; raise it";
const n = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

type ReadKind = "search" | "left" | "stalled" | "history";

/** The scopes whose `kind` read came back `state` (see Report.reads), in scope order. */
function readsOf(r: RiskInput, kind: ReadKind, state: "failed" | "truncated"): string[] {
  return r.scopes.filter((s) => r.reads?.some((x) => x.scopeId === s.id && x[kind] === state)).map((s) => s.id);
}

/** Why a scope has no history: its read failed, or it was not read. */
export const noHistoryWhy = (r: RiskInput, ids: string[]): string =>
  ids.length && ids.every((id) => readsOf(r, "history", "failed").includes(id)) ? HISTORY_FAILED : NO_HISTORY;

/** With a history read for some scopes only: "unknown in A (…)" per reason, for the scopes without one. */
function noHistory(r: RiskInput): string[] {
  const flow = r.flow ?? [];
  if (!flow.length) return [];
  const without = r.scopes.filter((s) => !flow.some((f) => f.scopeId === s.id));
  const failed = new Set(readsOf(r, "history", "failed"));
  return [without.filter((s) => failed.has(s.id)), without.filter((s) => !failed.has(s.id))].flatMap((ss) =>
    ss.length
      ? [
          `unknown in ${ss.map((s) => s.title).join(", ")} (${noHistoryWhy(
            r,
            ss.map((s) => s.id),
          )})`,
        ]
      : [],
  );
}

/** The reason all of the history is missing. */
const allHistoryWhy = (r: RiskInput): string =>
  noHistoryWhy(
    r,
    r.scopes.map((s) => s.id),
  );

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

/**
 * Question (a): due dates overdue, likely late or at risk. A history cut at --history-max may
 * have left open cards with a due date out: the line then says so and is not clear.
 */
export function atRiskLine(r: RiskInput): RiskLine {
  const l = dueLine(r);
  const missing = noHistory(r);
  const notes = [...(r.flow?.some((f) => f.truncated && f.due) ? [CUT] : []), ...missing];
  if (!notes.length) return l;
  return { ...l, level: l.level === "attention" ? "attention" : "unknown", text: [l.text, ...notes].join("; ") };
}

function dueLine(r: RiskInput): RiskLine {
  const line = (level: RiskLevel, text: string, issueKeys: string[] = []): RiskLine => ({
    question: "at_risk",
    level,
    label: "At risk",
    text,
    issueKeys,
  });
  const flow = r.flow ?? [];
  if (!flow.length) return line("unknown", `unknown (${allHistoryWhy(r)})`);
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
  // A card whose risk is unknown could be late: the line is unknown then, not clear.
  return line(
    unknown ? "unknown" : "ok",
    `none overdue or at risk: ${onTrack} on track${unknown ? `, ${unknown} unknown` : ""}`,
  );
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

  // What could not be judged for slow: everything without a history; with one, the columns that
  // hold cards but have too few done cards, the cards a changelog gap or a status on no board
  // column keeps from being judged, and the cards a cut history may have left out. Stalled needs
  // the rule on.
  const flow = r.flow ?? [];
  const many = r.scopes.length > 1;
  const title = (id: string): string => r.scopes.find((s) => s.id === id)?.title ?? id;
  const thin = flow.flatMap((f) =>
    f.columns
      .filter((c) => !c.enough && c.openCards > 0)
      .map((c) => (many ? `${c.column} (${title(f.scopeId)})` : c.column)),
  );
  const unjudged = flow.flatMap((f) => f.unjudged ?? []);
  const cards = (reason: UnjudgedCard["reason"], why: string): Array<[string, string[]]> => {
    const keys = unjudged.filter((u) => u.reason === reason).map((u) => u.issueKey);
    return keys.length ? [[`unknown for ${n(keys.length, "card")} (${why})`, keys]] : [];
  };
  const notJudged: Array<[string, string[]]> = flow.length
    ? [
        ...(thin.length
          ? [
              [`unknown in ${listOf(thin, RISK_COLUMNS_SHOWN, "column")} (not enough history)`, []] as [
                string,
                string[],
              ],
            ]
          : []),
        ...cards("changelog_gap", "gap in the changelog"),
        ...cards("no_column", "status on no board column"),
        ...(flow.some((f) => f.truncated) ? [[`unknown (${CUT})`, []] as [string, string[]]] : []),
        ...noHistory(r).map((t): [string, string[]] => [t, []]),
      ]
    : [[`unknown (${allHistoryWhy(r)})`, []]];
  const stalledOff = r.stalledDays === null ? ["stalled not checked"] : [];

  // Reads that failed or were cut: what they leave unknown, and where when not everywhere.
  const all = r.scopes.length;
  const where = (ids: string[]): string =>
    many && ids.length < all ? ` in ${ids.map((id) => title(id)).join(", ")}` : "";
  const readNotes: string[] = [];
  const note = (ids: string[], text: (at: string) => string): void => {
    if (ids.length) readNotes.push(text(where(ids)));
  };
  const more = (found: number): string => (found ? "more " : "");
  if (r.stalledDays !== null) {
    note(readsOf(r, "stalled", "failed"), (at) => `stalled unknown${at} (${FAILED})`);
    note(readsOf(r, "stalled", "truncated"), (at) => `${more(stalled.length)}stalled unknown${at} (${SEARCH_CUT})`);
  }
  note(
    readsOf(r, "search", "truncated"),
    (at) => `${more(blocked.length)}blocked or flagged in the window unknown${at} (${SEARCH_CUT})`,
  );
  note(
    readsOf(r, "left", "failed"),
    (at) => `blocked or flagged in the window unknown for cards that left the scope${at} (${FAILED})`,
  );
  note(
    readsOf(r, "left", "truncated"),
    (at) => `blocked or flagged in the window unknown for cards that left the scope${at} (${SEARCH_CUT})`,
  );
  // What was checked in every scope, for "no card …".
  const everywhere = (...kinds: ReadKind[]): boolean =>
    r.scopes.every((s) => !kinds.some((k) => r.reads?.some((x) => x.scopeId === s.id && x[k])));
  const stalledChecked = r.stalledDays !== null && everywhere("stalled");
  // Blocked and flagged are what happened in the window, not the state now: the sentence says so.
  const blockedChecked = everywhere("search", "left");
  /** "no card slow for its column or stalled; none became blocked or flagged in the window", from what was checked. */
  const noCard = (slowChecked: boolean): string[] => {
    const first = [...(slowChecked ? ["slow for its column"] : []), ...(stalledChecked ? ["stalled"] : [])];
    const window = "became blocked or flagged in the window";
    if (first.length) return [`no card ${first.join(" or ")}${blockedChecked ? `; none ${window}` : ""}`];
    return blockedChecked ? [`no card ${window}`] : [];
  };

  const parts: Array<[string, string[]]> = [
    ...(slow.length
      ? [
          [
            `${slow.length} slow for ${slow.length === 1 ? "its" : "their"} column (${columnsOf(slow.map((d) => d.flow!.column))})`,
            slow.map((d) => d.key),
          ] as [string, string[]],
        ]
      : []),
    ...(stalled.length ? [[`${stalled.length} stalled`, stalled.map((d) => d.key)] as [string, string[]]] : []),
    ...(blocked.length ? [[`${blocked.length} ${blockWord} in the window`, blocked] as [string, string[]]] : []),
  ];
  // Each part names its cards, at most RISK_KEYS_SHOWN, leaving out those named before.
  const named = new Set<string>();
  const say = ([what, keys]: [string, string[]]): string => {
    if (!keys.length) return what;
    const fresh = keys.filter((k) => !named.has(k));
    const above = keys.length - fresh.length;
    for (const k of fresh.slice(0, RISK_KEYS_SHOWN)) named.add(k);
    if (!fresh.length) return `${what} (named above)`;
    return `${what}: ${keyList(fresh)}${above ? ` (and ${above} named above)` : ""}`;
  };
  const keys = [...new Set([...parts, ...notJudged].flatMap(([, k]) => k))];
  const line = (level: RiskLevel, text: string): RiskLine => ({
    question: "slow",
    level,
    label: "Slow",
    text,
    issueKeys: keys,
  });
  if (parts.length) {
    const found = parts.map(say);
    const unknown = notJudged.map((u) => `slow for their column ${say(u)}`);
    return line("attention", [...found, ...unknown, ...readNotes, ...stalledOff].join("; "));
  }
  const none = noCard(false);
  if (!flow.length)
    return line(
      "unknown",
      [...none, `slow for their column ${say(notJudged[0]!)}`, ...readNotes, ...stalledOff].join("; "),
    );
  if (!notJudged.length)
    return line(
      stalledOff.length || readNotes.length ? "unknown" : "ok",
      [...noCard(true), ...readNotes, ...stalledOff].join("; "),
    );
  const judged = notJudged.length === 1 && thin.length ? "none in the judged columns" : "none among the judged cards";
  return line(
    "unknown",
    [...none, `slow for their column: ${judged}`, ...notJudged.map(say), ...readNotes, ...stalledOff].join("; "),
  );
}

/** "Blocked, QA and 2 more columns". */
function listOf(xs: string[], shown: number, what: string): string {
  const named = xs.slice(0, shown).join(", ");
  const more = xs.length - shown;
  return more > 0 ? `${named} and ${more} more ${more === 1 ? what : `${what}s`}` : named;
}

/**
 * "done fewer than usual (1; usual 6 to 7; the previous 24h was usual)": the value, the usual
 * range, and whether the previous window was flagged the same way (ongoing) or was usual (sudden),
 * in the words of "Compared with before"; nothing when the previous window was judged otherwise or
 * not at all.
 */
export function measurePhrase(m: TrendMeasure, len: string, daySeconds?: number): string {
  const v = (x: number | null): string => trendValue(m.measure, x, daySeconds);
  const usual = m.usual
    ? m.usual.low === m.usual.high
      ? v(m.usual.low)
      : `${v(m.usual.low)} to ${v(m.usual.high)}`
    : "";
  const before =
    m.previousVerdict === m.verdict
      ? `as in the previous ${len}`
      : m.previousVerdict === "usual"
        ? `the previous ${len} was usual`
        : "";
  const detail = [v(m.value), ...(usual ? [`usual ${usual}`] : []), ...(before ? [before] : [])];
  return `${trendLabel(m.measure).toLowerCase()} ${verdictWords(m)} (${detail.join("; ")})`;
}

/**
 * Question (c): the measures of "Compared with before" beyond the range of the earlier windows.
 * With none, the line is clear only when every measure of every scope was judged.
 */
export function changedLine(r: RiskInput): RiskLine {
  const line = (level: RiskLevel, text: string): RiskLine => ({
    question: "changed",
    level,
    label: "Changed",
    text,
    issueKeys: [],
  });
  const flow = (r.flow ?? []).filter((f) => f.compare);
  if (!flow.length) return line("unknown", `unknown (${allHistoryWhy(r)})`);
  const many = r.scopes.length > 1;
  const title = (id: string): string => r.scopes.find((s) => s.id === id)?.title ?? id;
  const len = spanLabel(flow[0]!.compare!.windowMs);
  const against = `against the earlier ${len} windows`;
  const changed: string[] = [];
  let attention = false;
  // Per scope without a change: what it says, and whether all of it was judged.
  const quiet: Array<{ id: string; text: string; whole: boolean }> = [];
  for (const f of flow) {
    const t = f.compare!;
    const ms = t.measures.filter((m) => m.verdict === "higher" || m.verdict === "lower");
    if (ms.length) {
      attention ||= ms.some((m) => m.attention);
      const list = ms.map((m) => measurePhrase(m, len, t.daySeconds)).join(", ");
      changed.push(many ? `${title(f.scopeId)}: ${list}` : list);
      continue;
    }
    if (t.limit || !t.measures.some((m) => m.verdict === "usual")) {
      quiet.push({ id: f.scopeId, text: "unknown (not enough history)", whole: false });
      continue;
    }
    const missing = t.measures
      .filter((m) => m.verdict === "not_enough_history")
      .map((m) => trendLabel(m.measure).toLowerCase());
    const tooFew = t.measures.some((m) => m.tooFewToShowDrop);
    const text = [
      `no notable change${tooFew ? `, but too few cards per ${len} to show a drop` : ""}`,
      ...(missing.length ? [`not judged: ${missing.join(", ")} (not enough history)`] : []),
    ].join("; ");
    quiet.push({ id: f.scopeId, text, whole: !tooFew && !missing.length });
  }
  const without = r.scopes.filter((s) => !r.flow!.some((f) => f.scopeId === s.id)).map((s) => s.id);
  for (const id of without) quiet.push({ id, text: `unknown (${noHistoryWhy(r, [id])})`, whole: false });
  if (changed.length) {
    const rest = noHistory(r);
    const tail = rest.length ? `; ${rest.join("; ")}` : "";
    return line(attention ? "attention" : "change", `${against}: ${changed.join(" · ")}${tail}`);
  }
  // Every scope unknown for the same reason: one short line.
  if (new Set(quiet.map((q) => q.text)).size === 1 && quiet[0]!.text.startsWith("unknown"))
    return line("unknown", quiet[0]!.text);
  const level = quiet.every((q) => q.whole) ? "ok" : "unknown";
  if (!many) return line(level, quiet[0]!.text.replace(/^no notable change/, `no notable change ${against}`));
  // Scopes that say the same thing share one part: "Team A, Team B: no notable change".
  const groups = new Map<string, string[]>();
  for (const q of quiet) groups.set(q.text, [...(groups.get(q.text) ?? []), title(q.id)]);
  return line(level, `${against}: ${[...groups].map(([text, ts]) => `${ts.join(", ")}: ${text}`).join(" · ")}`);
}

/** The risk summary of a finished report: one line per question, or one all-clear line. */
export function riskSummary(r: RiskInput): RiskLine[] {
  const lines = [atRiskLine(r), slowLine(r), changedLine(r)];
  // The one all-clear line only when every read came back whole.
  if (lines.every((l) => l.level === "ok") && !r.reads?.length)
    return [{ question: "all", level: "ok", label: "Risk", text: ALL_CLEAR, issueKeys: [] }];
  return lines;
}

/**
 * A line's text cut at the cards it names, so that HTML and Markdown can link them: plain text
 * and keys in order. The line's keys are cut out where they stand as whole words.
 */
export function riskSegments(l: RiskLine): Array<{ text: string; key?: string }> {
  const named = l.issueKeys;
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
