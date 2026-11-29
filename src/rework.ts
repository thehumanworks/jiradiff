// Rework, next to "Compared with before": per board column, the share of the cards that left the
// column in a window and went back to an earlier column; and the share of the cards done in the
// window that were reopened in it. Each share is compared with the same share in the earlier
// windows that "Compared with before" uses, by a rule as strict as its count rule. Pure, from the
// full changelogs, so it adds no Jira request. It says what happened, never why.
//
// The rules:
// - Back: a status change from a column to an earlier board column (board order). A change between
//   statuses of one column is no move; a change to or from a status on no column is left out (its
//   place in the order is unknown). Without board columns there is no order: only reopened.
// - The columns judged: every board column except to-do columns (all statuses "new": going back
//   from there is not rework) and done columns (all statuses "done": reopened covers them). A move
//   out of a done status is a reopening (or the end of a done too short to count), never a move back.
// - The share of a column: cards with at least one move back out of it in the window, of the cards
//   with at least one move out of it to another column in the window (either direction). A card
//   that bounces several times counts once in each; its moves are kept in `moves`.
// - Reopened: the cards with a done that counts (flow.ts's cycle rule), at any time, that was
//   reopened in the window; of the cards done (a done that counts) or reopened in the window. A
//   card counts once in each.
// - A window is unknown when a gap in a card's changelog may hide a move in it.

import { doneMoves } from "./flow.ts";
import { statusSteps } from "./timeinstatus.ts";
import { MIN_COUNT_CHANGE, MIN_WINDOWS, type ScopeTrend, spanLabel, type TrendVerdict } from "./trend.ts";
import type { BoardColumn, IssueRecord, StatusInfo } from "./types.ts";

/** Column rows printed at most (then "and N more"); JSON has all. */
export const REWORK_COLUMNS_SHOWN = 3;
/** Card keys printed per row at most. */
export const REWORK_CARDS_SHOWN = 5;

/** A share in one window: `count` of `of` cards. */
export interface ReworkCount {
  count: number;
  of: number;
}

/** One window: per judged column (board order) and reopened; null when a changelog gap may hide a move. */
export interface ReworkWindow {
  since: number;
  until: number;
  columns: Array<{ column: string } & ReworkCount> | null;
  reopened: ReworkCount | null;
}

/** A card behind a share: how many moves back (or reopenings) in the window, and where to. */
export interface ReworkCard {
  issueKey: string;
  url: string;
  moves: number;
  /** The earlier columns it went back to, in board order (column rows only). */
  to?: string[];
}

/** One share: this window against the earlier windows. */
export interface ReworkRow {
  /** The column the cards moved back out of; null for reopened. */
  column: string | null;
  count: number;
  of: number;
  /** count / of, rounded to 4 places; null when no card left the column (no card done or reopened). */
  share: number | null;
  cards: ReworkCard[];
  /** Shares of the earlier windows with a card that left the column (was done or reopened): lowest, median, highest. */
  usual: { low: number; median: number; high: number; windows: number } | null;
  verdict: TrendVerdict;
  /** Higher than usual: more rework. */
  attention: boolean;
  reason?: string;
  /** The line as the outputs print it, after the label. */
  text: string;
}

/** Rework of one scope (`flow[].rework` in the JSON). */
export interface ScopeRework {
  windowMs: number;
  /** Why nothing is compared: the reason of "Compared with before", or a gap in the window. */
  limit?: string;
  /** The window is unknown: a gap in these cards' changelogs may hide a move in it. Then no rows. */
  gapCards?: string[];
  /** Judged columns: more than usual, fewer than usual, other rework (larger share first), none; board order within. Empty without board columns. */
  columns: ReworkRow[];
  reopened: ReworkRow | null;
  /** The earlier windows of "Compared with before", oldest first. */
  earlier: ReworkWindow[];
}

/** One card's moves out of columns, counted dones and hidden spans, from its changelog. */
export interface ReworkEvents {
  key: string;
  url: string;
  /** Moves out of a judged column to another board column. */
  /** `toIndex`: the destination's place in the board order. */
  out: Array<{ at: number; column: string; back: boolean; to: string; toIndex: number }>;
  /** Counted dones, each with its reopening if any. */
  done: Array<{ at: number; reopenedAt: number | undefined }>;
  /** Spans (from, to) a changelog gap may hide moves in. */
  hidden: Array<[number, number]>;
}

/** The columns judged: not all-to-do, not all-done. */
export function judgedColumns(columns: BoardColumn[], statuses: Map<string, StatusInfo>): Set<string> {
  const all = (c: BoardColumn, cat: string): boolean =>
    c.statusIds.length > 0 && c.statusIds.every((id) => statuses.get(id)?.category === cat);
  // A column with no status holds no card: left out.
  return new Set(columns.filter((c) => c.statusIds.length > 0 && !all(c, "new") && !all(c, "done")).map((c) => c.name));
}

export function reworkEvents(
  issue: IssueRecord,
  columns: BoardColumn[] | undefined,
  until: number,
  statuses: Map<string, StatusInfo>,
): ReworkEvents {
  const isDone = (id: string | null): boolean => !!id && statuses.get(id)?.category === "done";
  const all = statusSteps(issue.histories, issue.created);
  const index = (id: string | null): number =>
    id && columns ? columns.findIndex((c) => c.statusIds.includes(id)) : -1;
  const judged = columns ? judgedColumns(columns, statuses) : new Set<string>();
  const out: ReworkEvents["out"] = [];
  const hidden: ReworkEvents["hidden"] = [];
  all.forEach((s, i) => {
    if (i > 0 && s.seconds === null) hidden.push([all[i - 1]!.at, s.at]);
    if (s.at > until || !columns) return;
    if (isDone(s.fromId) && !isDone(s.toId)) return; // a reopening, or the end of a done too short to count
    const [f, t] = [index(s.fromId), index(s.toId)];
    if (f < 0 || t < 0 || f === t || !judged.has(columns[f]!.name)) return;
    out.push({ at: s.at, column: columns[f]!.name, back: t < f, to: columns[t]!.name, toIndex: t });
  });
  return { key: issue.key, url: issue.url, out, done: doneMoves(issue, until, statuses).done, hidden };
}

/** The cards behind each share of the window (since, until]; null when a gap may hide a move. */
function windowCards(cards: ReworkEvents[], since: number, until: number, columns: string[]) {
  const inside = (t: number | undefined): boolean => t !== undefined && t > since && t <= until;
  // A gap hides moves strictly between its two changes: none in the window when the second is at `since` or before.
  const gaps = cards.filter((c) => c.hidden.some(([a, b]) => a < until && b > since)).map((c) => c.key);
  const byColumn = new Map(columns.map((c) => [c, { left: 0, back: [] as ReworkCard[] }]));
  const reopened: ReworkCard[] = [];
  let done = 0;
  for (const c of cards) {
    for (const [name, col] of byColumn) {
      const outs = c.out.filter((o) => o.column === name && inside(o.at));
      if (!outs.length) continue;
      col.left++;
      const back = outs.filter((o) => o.back);
      if (back.length) {
        const to = [...new Set([...back].sort((a, b) => a.toIndex - b.toIndex).map((o) => o.to))];
        col.back.push({ issueKey: c.key, url: c.url, moves: back.length, to });
      }
    }
    // Reopened: a counted done, at any earlier time, reopened in the window. Of: the cards done or reopened in it.
    const re = c.done.filter((d) => inside(d.reopenedAt)).length;
    if (re) reopened.push({ issueKey: c.key, url: c.url, moves: re });
    if (re || c.done.some((d) => inside(d.at))) done++;
  }
  return { gaps, byColumn, reopened, done };
}

/** The window's counts, as the JSON keeps them for the earlier windows. */
export function countRework(cards: ReworkEvents[], since: number, until: number, columns: string[]): ReworkWindow {
  const w = windowCards(cards, since, until, columns);
  if (w.gaps.length) return { since, until, columns: null, reopened: null };
  return {
    since,
    until,
    columns: [...w.byColumn].map(([column, c]) => ({ column, count: c.back.length, of: c.left })),
    reopened: { count: w.reopened.length, of: w.done },
  };
}

/**
 * The verdict on a share: `higher` when this window has at least MIN_COUNT_CHANGE more cards than
 * the highest earlier share would give on this window's cards (count − high × of ≥ 3), `lower`
 * when at least that many fewer than the lowest would (low × of − count ≥ 3); else `usual`. Not
 * enough history with fewer than MIN_WINDOWS earlier windows with a card (of > 0), or none now.
 * Exact: the shares are compared as fractions.
 */
export function judgeShare(now: ReworkCount, earlier: Array<ReworkCount | null>): Pick<ReworkRow, "verdict" | "usual"> {
  const xs = earlier.filter((x): x is ReworkCount => x !== null && x.of > 0);
  const shares = xs.map((x) => x.count / x.of).sort((a, b) => a - b);
  const usual = shares.length
    ? {
        low: round(shares[0]!),
        median: round(median(shares)),
        high: round(shares[shares.length - 1]!),
        windows: shares.length,
      }
    : null;
  if (now.of === 0 || xs.length < MIN_WINDOWS) return { verdict: "not_enough_history", usual };
  // The windows with the highest and lowest share, by cross-multiplication.
  const hi = xs.reduce((a, b) => (b.count * a.of > a.count * b.of ? b : a));
  const lo = xs.reduce((a, b) => (b.count * a.of < a.count * b.of ? b : a));
  if (now.count * hi.of - hi.count * now.of >= MIN_COUNT_CHANGE * hi.of) return { verdict: "higher", usual };
  if (lo.count * now.of - now.count * lo.of >= MIN_COUNT_CHANGE * lo.of) return { verdict: "lower", usual };
  return { verdict: "usual", usual };
}

/** The median of sorted shares (flow.ts's percentile rounds to whole seconds). */
const median = (xs: number[]): number => {
  const m = (xs.length - 1) / 2;
  return (xs[Math.floor(m)]! + xs[Math.ceil(m)]!) / 2;
};
const round = (x: number): number => Math.round(x * 10_000) / 10_000;
/** "44%". */
export const pct = (x: number): string => `${Math.round(x * 100)}%`;

/**
 * Rework for one scope, over the same cards and windows as its "Compared with before" (`trend`).
 * Pass the scope's board columns, or undefined without a board.
 */
export function scopeRework(
  issues: IssueRecord[],
  boardColumns: BoardColumn[] | undefined,
  trend: ScopeTrend,
  statuses: Map<string, StatusInfo>,
): ScopeRework {
  const { since, until } = trend.current;
  const names = boardColumns ? [...judgedColumns(boardColumns, statuses)] : [];
  const order = boardColumns?.map((c) => c.name).filter((n) => names.includes(n)) ?? [];
  const cards = issues.map((i) => reworkEvents(i, boardColumns, until, statuses));
  const earlier = trend.earlier.map((w) => countRework(cards, w.since, w.until, order));
  const now = windowCards(cards, since, until, order);
  const base = { windowMs: trend.windowMs, earlier };
  if (now.gaps.length)
    return {
      ...base,
      limit: "a gap in a card's changelog may hide moves in the window",
      gapCards: now.gaps,
      columns: [],
      reopened: null,
    };
  const len = spanLabel(trend.windowMs);
  const row = (
    column: string | null,
    count: number,
    of: number,
    list: ReworkCard[],
    pick: (w: ReworkWindow) => ReworkCount | null,
  ): ReworkRow => {
    const j = judgeShare({ count, of }, earlier.map(pick));
    const verdict = trend.limit ? "not_enough_history" : j.verdict;
    let reason: string | undefined;
    if (verdict === "not_enough_history")
      reason =
        trend.limit ??
        (of === 0
          ? column === null
            ? `no card done or reopened in the ${len}`
            : `no card left ${column} in the ${len}`
          : `${j.usual?.windows ?? 0} earlier ${j.usual?.windows === 1 ? "window" : "windows"} with ${column === null ? "a card done or reopened" : `a card leaving ${column}`}; ${MIN_WINDOWS} needed`);
    const cardsSorted = [...list].sort((a, b) => b.moves - a.moves);
    const r: ReworkRow = {
      column,
      count,
      of,
      share: of ? round(count / of) : null,
      cards: cardsSorted,
      usual: j.usual,
      verdict,
      attention: verdict === "higher",
      ...(reason ? { reason } : {}),
      text: "",
    };
    r.text = reworkDetail(r);
    return r;
  };
  const columns = order.map((name) => {
    const c = now.byColumn.get(name)!;
    return row(name, c.back.length, c.left, c.back, (w) => w.columns?.find((x) => x.column === name) ?? null);
  });
  const rank = (r: ReworkRow): number => (r.attention ? 0 : r.verdict === "lower" ? 1 : r.count > 0 ? 2 : 3);
  columns.sort((a, b) => rank(a) - rank(b) || (b.share ?? 0) - (a.share ?? 0)); // stable: board order within
  return {
    ...base,
    ...(trend.limit ? { limit: trend.limit } : {}),
    columns,
    reopened: row(null, now.reopened.length, now.done, now.reopened, (w) => w.reopened),
  };
}

/** "ABC-1 ×2, ABC-4, and 3 more". */
export function reworkKeys(cards: ReworkCard[]): string {
  const shown = cards.slice(0, REWORK_CARDS_SHOWN).map((c) => (c.moves > 1 ? `${c.issueKey} ×${c.moves}` : c.issueKey));
  const more = cards.length > REWORK_CARDS_SHOWN ? `, and ${cards.length - REWORK_CARDS_SHOWN} more` : "";
  return shown.join(", ") + more;
}

/** "4 of 9 (44%): ABC-1 ×2, ABC-4; usual 0% to 20%: more than usual". */
export function reworkDetail(r: ReworkRow): string {
  const [now, verdict] = reworkParts(r);
  return `${now}${r.cards.length ? `: ${reworkKeys(r.cards)}` : ""}${verdict}`;
}

/** The row's line around its card keys: "4 of 9 (44%)" and "; usual 0% to 20%: more than usual". */
export function reworkParts(r: ReworkRow): [now: string, verdict: string] {
  const of = r.column === null ? `${r.of} done or reopened` : `${r.of} that left`;
  const now = `${r.count} of ${of}${r.share === null ? "" : ` (${pct(r.share)})`}`;
  if (r.verdict === "not_enough_history") return [now, `; not enough history (${r.reason})`];
  const u = r.usual!;
  const range = u.low === u.high ? `usual ${pct(u.low)}` : `usual ${pct(u.low)} to ${pct(u.high)}`;
  const words =
    r.verdict === "higher" ? "more than usual" : r.verdict === "lower" ? "fewer than usual" : "no notable change";
  return [now, `; ${range}: ${words}`];
}

/** The row's label: "Back from Review", "Reopened". */
export const reworkLabel = (r: ReworkRow): string => (r.column === null ? "Reopened" : `Back from ${r.column}`);

/** The rows printed: those with rework or a verdict, columns capped; and how many columns were left out. */
export function reworkShown(w: ScopeRework): { rows: ReworkRow[]; more: number } {
  const show = (r: ReworkRow): boolean => r.count > 0 || r.verdict === "higher" || r.verdict === "lower";
  const cols = w.columns.filter(show);
  const rows = cols.slice(0, REWORK_COLUMNS_SHOWN);
  if (w.reopened && show(w.reopened)) rows.push(w.reopened);
  return { rows, more: Math.max(0, cols.length - REWORK_COLUMNS_SHOWN) };
}

/**
 * The heading: "cards that went back to an earlier column, and done cards reopened, in the last 7d, against 11
 * earlier windows; usual = lowest to highest share". With nothing
 * to show: "...: none (no card moved back; 0 of 5 done cards reopened)".
 */
export function reworkHeading(w: ScopeRework): string {
  const len = spanLabel(w.windowMs);
  if (w.gapCards) {
    const keys = w.gapCards.slice(0, REWORK_CARDS_SHOWN).join(", ");
    const more = w.gapCards.length > REWORK_CARDS_SHOWN ? `, and ${w.gapCards.length - REWORK_CARDS_SHOWN} more` : "";
    return `unknown in the last ${len}: a gap in the changelog of ${keys}${more} may hide moves`;
  }
  const known = w.earlier.filter((e) => e.reopened !== null).length;
  const unknown = w.earlier.length - known;
  const what = w.limit
    ? "not compared (not enough history)"
    : `against ${known} earlier ${known === 1 ? "window" : "windows"}${unknown ? ` (${unknown} more unknown: changelog gaps)` : ""}; usual = lowest to highest share`;
  const head = `cards that went back to an earlier column, and done cards reopened, in the last ${len}, ${what}`;
  if (reworkShown(w).rows.length) return head;
  const n = w.reopened?.of ?? 0;
  const done = `0 of ${n} done ${n === 1 ? "card" : "cards"} reopened`;
  return `${head}: none (${w.columns.length ? `no card moved back; ${done}` : done})`;
}
