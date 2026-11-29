// The explanation of one card (src/explain.ts) drawn for people: its path through the columns
// in time order, as a heat strip per column on one time axis, the conditions as bands on the
// same axis, and each column's total against its usual range. This file holds the timeline model
// shared with the HTML page (src/render/explainhtml.ts) and the terminal view
// (`jiradiff explain KEY` on a terminal, the `e` key of the viewer). It says "while", never
// "because": the changelog tells what was true, not why.

import type { CardExplanation, ConditionKind } from "../explain.ts";
import { type DueRiskKind, duePhrase, forecastPhrase } from "../forecast.ts";
import { formatDateTime, formatDay, formatElapsed, startOfDay, zonedParts } from "../time.ts";
import { clockOf, workingFromJson } from "../workingtime.ts";
import { fit as cut, type Painter, type Role, sanitize, strWidth } from "./ansi.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Heat step: 0 for no share, then by share of the elapsed time. Columns that are not in progress always get 0 (see heatOfColumn). */
export type Heat = 0 | 1 | 2 | 3 | 4;

/** Steps of the heat scale: below 10%, below 25%, below 50%, then 50% and more of the elapsed time. */
export const HEAT_STEPS = [0.1, 0.25, 0.5] as const;

export function heatOf(share: number | null): Heat {
  if (share === null || !(share > 0)) return 0;
  return share < HEAT_STEPS[0] ? 1 : share < HEAT_STEPS[1] ? 2 : share < HEAT_STEPS[2] ? 3 : 4;
}

/** A column's heat: grey (0) when it is not in progress (To Do, Done), whatever its share; else by its share. */
export function heatOfColumn(c: { verdict: unknown; share: number | null }): Heat {
  return c.verdict === null ? 0 : heatOf(c.share);
}

/** A done card's axis ends this share of its drawn time after the done (at least an hour), not at `asof`. */
export const DONE_TAIL = 0.05;

/** One visit to a column, in time order. */
export interface Visit {
  column: string;
  start: number;
  end: number;
  /** The card is still in the column at `asof`. */
  open: boolean;
  /** Whole seconds of the visit, to its end or to `asof`; the bar may be cut at the axis' end. */
  seconds: number;
  /** The visit began with a move back, from `backFrom` (null when the changelog does not tell), by `backBy`. */
  back: boolean;
  backFrom: string | null;
  backBy: string | null;
  /** The column's heat (heatOfColumn), so all its visits look alike. */
  heat: Heat;
}

/** Time in the cycle in no known column: a gap in the changelog, or a status that is on no board column. */
export interface Gap {
  start: number;
  end: number;
}

export interface CardTimeline {
  /**
   * The axis: from the reopening of a reopened card, else from the start of the cycle (or the
   * first visit, if earlier); to `asof`, or for a done card a short tail after the done.
   */
  from: number;
  to: number;
  /** The axis starts at this reopening. */
  reopenedAt: number | null;
  /** The axis ends shortly after this done, before `asof`. */
  doneAt: number | null;
  /** Oldest first; they never overlap. */
  visits: Visit[];
  gaps: Gap[];
}

/**
 * The card's path as visits in time order, with the gaps between them. Visits and gaps together
 * cover the axis exactly once, so their lengths add up to `to - from`. Null when the explanation
 * has no time to draw (no cycle start and no visit).
 */
export function cardTimeline(e: CardExplanation): CardTimeline | null {
  const raw = e.columns.flatMap((c) =>
    c.spans.map(([start, end]) => ({ column: c.column, start, end, heat: heatOfColumn(c), open: c.open })),
  );
  const firstSpan = Math.min(...raw.map((v) => v.start));
  // A reopened card's cycle begins with the done before the reopening; that stay is not drawn.
  const reopenedAt = e.cycle.reopenedAt;
  const from = reopenedAt ?? Math.min(e.cycle.from ?? Number.POSITIVE_INFINITY, firstSpan);
  if (!Number.isFinite(from) || from > e.asof) return null;
  const done = e.cycle.doneAt !== null && e.cycle.doneAt >= from ? e.cycle.doneAt : null;
  const tailEnd = done === null ? e.asof : done + Math.max(HOUR, (done - from) * DONE_TAIL);
  const to = Math.min(e.asof, tailEnd);
  raw.sort((a, b) => a.start - b.start || a.end - b.end);
  const visits: Visit[] = [];
  const gaps: Gap[] = [];
  let cursor = from;
  for (const r of raw) {
    // Clip to the axis and to what came before, so that nothing is counted twice.
    // Nothing of a visit that begins after the axis' end (after a done card's tail) is drawn.
    if (r.start > to) continue;
    const start = Math.max(r.start, cursor);
    const end = Math.min(r.end, to);
    if (start > cursor) gaps.push({ start: cursor, end: start });
    if (end < start) continue;
    const mb = e.movesBack.find((m) => m.at === r.start && m.to === r.column);
    visits.push({
      column: r.column,
      start,
      end,
      open: r.open && r.end >= e.asof,
      seconds: spanSeconds(e, start, Math.min(r.end, e.asof)),
      back: Boolean(mb),
      backFrom: mb?.from ?? null,
      backBy: mb?.by ?? null,
      heat: r.heat,
    });
    cursor = end;
  }
  if (cursor < to) gaps.push({ start: cursor, end: to });
  return { from, to, reopenedAt, doneAt: to < e.asof ? done : null, visits, gaps };
}

/** Whole seconds from `a` to `b` on the explanation's clock (working time under --working-days). */
export function spanSeconds(e: Pick<CardExplanation, "clock">, a: number, b: number): number {
  return Math.floor(clockOf(workingFromJson(e.clock)).between(a, b) / 1000);
}

/** A condition's name for people: "Flagged", "Blocked by APP-290". */
export function conditionLabel(c: { kind: ConditionKind; blocker?: string; any?: true }): string {
  switch (c.kind) {
    case "flagged":
      return "Flagged";
    case "blocked_status":
      return "Blocked status";
    case "blocked_link":
      return c.blocker ? `Blocked by ${sanitize(c.blocker, true)}` : "Blocked, any link";
    case "unassigned":
      return "Unassigned";
  }
}

/** What a condition was, after "while": "while flagged", "while blocked by APP-290". */
export function conditionPhrase(c: { kind: ConditionKind; blocker?: string; any?: true }): string {
  switch (c.kind) {
    case "flagged":
      return "flagged";
    case "blocked_status":
      return "in a blocked status";
    case "blocked_link":
      return c.blocker ? `blocked by ${sanitize(c.blocker, true)}` : "blocked by a link (any of them)";
    case "unassigned":
      return "unassigned";
  }
}

/** A duration for people: "14d 21h", "2h 50m", "<1m"; a lower bound starts with "≥". `day` as formatElapsed's daySeconds. */
export function duration(seconds: number, complete = true, day?: number): string {
  return `${complete ? "" : "≥"}${formatElapsed(seconds, day)}`;
}

/** A share in whole percent rounded down, as the agent text prints it; "" for none. */
export const pctOf = (share: number | null): string =>
  share === null ? "" : `${Math.floor(Math.round(share * 1e9) / 1e7)}%`;

/**
 * The main line: the condition that covers at least 40% of the elapsed time, or the column with
 * most of it. Worded with "while", never "because".
 */
export function mainSentence(e: CardExplanation): string {
  const m = e.main;
  const day = e.clock?.daySeconds;
  const total = formatElapsed(e.cycle.elapsedSeconds, day);
  if (!m)
    return e.cycle.elapsedSeconds > 0
      ? `No column time recorded in the ${total} elapsed: the changelog has a gap.`
      : "No elapsed time yet in this cycle.";
  if (m.kind === "condition")
    return `${formatElapsed(m.seconds, day)} of the ${total} elapsed were while ${conditionPhrase({ kind: m.condition, blocker: m.blocker, any: m.any })} (${pctOf(m.share)}).`;
  return `No single condition covers 40% of the ${total} elapsed; most time was in ${sanitize(m.column, true)}: ${formatElapsed(m.seconds, day)} (${pctOf(m.share)}).`;
}

/**
 * Where the card is (now, or at `asof` when that is in the past: `asNow` false), when it started,
 * the elapsed time and the due date, as parts for " · ".
 */
export function nowParts(e: CardExplanation, tz: string, asNow = true): string[] {
  const n = e.now;
  const day = e.clock?.daySeconds;
  const parts: string[] = [];
  const where = n.column && n.column !== n.status ? `${n.status ?? "?"} (column ${n.column})` : (n.status ?? "?");
  const since = n.columnSince ?? n.statusSince;
  const secs = n.columnSince !== null ? n.columnSeconds : n.statusSeconds;
  const at = asNow ? "now in" : `at ${formatDateTime(e.asof, tz, false)} in`;
  parts.push(
    since === null || secs === null
      ? `${at} ${sanitize(where, true)}`
      : `${at} ${sanitize(where, true)} for ${formatElapsed(secs, day)}, since ${formatDateTime(since, tz, false)}`,
  );
  const c = e.cycle;
  if (c.reopenedAt !== null) parts.push(`reopened ${formatDateTime(c.reopenedAt, tz, false)}`);
  parts.push(c.startedAt === null ? "not started" : `started ${formatDateTime(c.startedAt, tz, false)}`);
  if (c.doneAt !== null) parts.push(`done ${formatDateTime(c.doneAt, tz, false)}`);
  parts.push(
    `${c.startedAt === null ? "elapsed since created" : "elapsed"} ${formatElapsed(c.elapsedSeconds, day)}${c.doneAt === null ? "" : " to done"}`,
  );
  if (e.dueDate) parts.push(`due ${sanitize(e.dueDate, true)}`);
  return parts;
}

/** How strongly a due-date risk is shown: overdue and likely late strongest, at risk medium, the rest plain. */
export type DueTone = "strong" | "medium" | "plain";

export const DUE_LABEL: Record<DueRiskKind, string> = {
  overdue: "overdue",
  likely_late: "likely late",
  at_risk: "at risk",
  on_track: "on track",
  unknown: "risk unknown",
};

export const dueTone = (risk: DueRiskKind): DueTone =>
  risk === "overdue" || risk === "likely_late" ? "strong" : risk === "at_risk" ? "medium" : "plain";

/**
 * The forecast and the due-date risk for people, as sentences of the phrases in src/forecast.ts
 * (which sanitise names): null without a forecast. A forecast of method none gives its note.
 * The due line carries its risk in words (`label`), so it reads without colour.
 */
export function forecastLines(
  e: CardExplanation,
  tz: string,
): { forecast: string; due: { text: string; label: string; tone: DueTone } | null } | null {
  const f = e.forecast;
  if (!f) return null;
  const sentence = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}.`;
  return {
    forecast: sentence(forecastPhrase(f, tz, e.clock?.daySeconds)),
    due: f.due
      ? { text: sentence(duePhrase(f.due, f, tz)), label: DUE_LABEL[f.due.risk], tone: dueTone(f.due.risk) }
      : null,
  };
}

/** The last activity, for people. */
export function lastActivitySentence(e: CardExplanation, tz: string): string {
  const la = e.lastActivity;
  if (!la) return "Last activity: unknown.";
  const what =
    la.kind === "change"
      ? `change of ${(la.fields ?? []).map((f) => sanitize(f, true)).join(", ")}`
      : la.kind === "comment"
        ? "comment"
        : "created";
  return `Last activity ${formatDateTime(la.at, tz, false)}: ${what}${la.by ? ` by ${sanitize(la.by, true)}` : ""} (${formatElapsed(la.secondsAgo, e.clock?.daySeconds)} ago).`;
}

/** Why there is little to draw, or null when the card moved. */
export function emptyNote(e: CardExplanation, t: CardTimeline | null): string | null {
  if (!t?.visits.length)
    return `No column stays recorded for ${sanitize(e.key, true)} in this cycle: no status change in its changelog, or its status is on no board column.`;
  if (t.visits.length === 1 && !t.gaps.length)
    return t.reopenedAt === null
      ? `No column moves recorded in this cycle: ${sanitize(e.key, true)} has been in ${sanitize(t.visits[0]!.column, true)} all along.`
      : `No column moves recorded since the reopening: ${sanitize(e.key, true)} has been in ${sanitize(t.visits[0]!.column, true)} since then.`;
  return null;
}

// ---------------------------------------------------------------------------------------------
// The time axis in cells of a fixed span.

const CELL_SIZES = [
  MINUTE,
  2 * MINUTE,
  5 * MINUTE,
  10 * MINUTE,
  15 * MINUTE,
  30 * MINUTE,
  HOUR,
  2 * HOUR,
  3 * HOUR,
  4 * HOUR,
  6 * HOUR,
  8 * HOUR,
  12 * HOUR,
  16 * HOUR,
  18 * HOUR,
  DAY,
  36 * HOUR,
  2 * DAY,
  3 * DAY,
  7 * DAY,
  14 * DAY,
  30 * DAY,
  60 * DAY,
  91 * DAY,
  182 * DAY,
  365 * DAY,
];

/** The smallest round cell span that fits `ms` into `cells` cells. */
export function cellSize(ms: number, cells: number): number {
  return CELL_SIZES.find((c) => Math.ceil(ms / c) <= cells) ?? Math.ceil(ms / Math.max(1, cells));
}

/** Cells [a, b) for the span [start, end]: rounded, at least one cell, within [0, n). */
export function cellsOf(start: number, end: number, from: number, cell: number, n: number): [number, number] {
  const a = Math.min(n - 1, Math.max(0, Math.round((start - from) / cell)));
  const b = Math.min(n, Math.max(a + 1, Math.round((end - from) / cell)));
  return [a, b];
}

/** "8h", "1d", "7d" */
function spanName(ms: number): string {
  if (ms % DAY === 0) return `${ms / DAY}d`;
  if (ms % HOUR === 0) return `${ms / HOUR}h`;
  return `${Math.round(ms / MINUTE)}m`;
}

/** Tick times on the axis: midnights in `tz` (every k days) for long axes, else every k hours. */
export function axisTicks(from: number, to: number, cell: number, minCells: number, tz: string): number[] {
  const out: number[] = [];
  if (to - from >= 2 * DAY) {
    const step = [1, 2, 3, 7, 14, 28, 56, 91, 182, 365].find((k) => (k * DAY) / cell >= minCells) ?? 365;
    // Every step-th midnight, counted from the first one on the axis.
    let k = 0;
    for (let d = 0, t = startOfDay(from, tz); t <= to && d < 4000; d++, t = startOfDay(from, tz, d)) {
      if (t < from) continue;
      if (k++ % step === 0) out.push(t);
    }
  } else {
    const step = [1, 2, 3, 6, 12, 24].find((k) => (k * HOUR) / cell >= minCells) ?? 24;
    const first = Math.ceil(from / HOUR) * HOUR;
    for (let t = first; t <= to; t += HOUR) {
      if (zonedParts(t, tz).hour % step === 0) out.push(t);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Terminal view.

export interface ExplainViewOptions {
  /** Line width; drawn for 60 to 160 columns (narrower clips, wider stays at 160). */
  width: number;
  /** Time zone for the dates people read; named on the picture. */
  tz: string;
  /** `asof` is now (default). False for a past --until: the picture names the time instead of "now". */
  asNow?: boolean;
}

/** At most this many "moved back" lines under the timeline; the rest are counted. */
export const MAX_BACK_LINES = 3;
/** At most this many steps on the path line; the middle ones are counted. */
export const MAX_PATH_STEPS = 12;

const HEAT_ROLE: Role[] = ["heat0", "heat1", "heat2", "heat3", "heat4"];
/** Without colour (or with only 8 colours), the glyph carries the heat. */
const HEAT_GLYPH = ["·", "░", "▒", "▓", "█"];
const BACK = "◀";

type Piece = [text: string, role: Role | null];

function line(p: Painter, pieces: Piece[]): string {
  return pieces.map(([t, r]) => (r ? p.paint(t, r) : t)).join("");
}

/** Cells as pieces, `w` wide: runs of one role joined, empty cells as spaces. */
function strip(cells: Array<Piece | null>, w: number): Piece[] {
  const out: Piece[] = [];
  for (let i = 0; i < w; i++) {
    const piece = cells[i] ?? [" ", null];
    const last = out[out.length - 1];
    if (last && last[1] === piece[1]) last[0] += piece[0];
    else out.push([piece[0], piece[1]]);
  }
  return out;
}

/** The right-hand columns of a row: total, share, and a tag such as "slow". */
function right(total: string, share: string, tag: Piece | null): Piece[] {
  return [[` ${total.padStart(9)} ${share.padStart(4)}`, null], ...(tag ? [[" ", null] as Piece, tag] : [])];
}

/** A bold heading with a muted note after it, or below it when both do not fit. */
function heading(p: Painter, title: string, note: string, w: number): string[] {
  if (strWidth(title) + 2 + strWidth(note) <= w)
    return [
      line(p, [
        [title, "bold"],
        [`  ${note}`, "muted"],
      ]),
    ];
  return [p.paint(title, "bold"), ...wrapWords(note, w).map((l) => p.paint(l, "muted"))];
}

/** Greedy wrap of parts joined by `sep`, each line at most `w` wide; later lines start with `indent`. */
function wrapParts(parts: string[], sep: string, w: number, indent = ""): string[] {
  const lines: string[] = [];
  let cur = "";
  for (const part of parts) {
    const next = cur ? `${cur}${sep}${part}` : part;
    if (cur && strWidth(next) > w) {
      lines.push(cur);
      cur = `${indent}${part}`;
    } else cur = next;
  }
  if (cur) lines.push(cur);
  return lines.flatMap((l) => wrapWords(l, w, indent));
}

/** Break a too-long line at spaces; later lines start with `indent` (default: the line's own indent). */
function wrapWords(s: string, w: number, indent?: string): string[] {
  if (strWidth(s) <= w) return [s];
  const lead = /^ */.exec(s)![0];
  const next = indent ?? lead;
  const out: string[] = [];
  let cur = lead;
  for (const word of s.slice(lead.length).split(/ +/)) {
    const cand = cur.trim() ? `${cur} ${word}` : `${cur}${word}`;
    if (cur.trim() && strWidth(cand) > w) {
      out.push(cur);
      cur = `${next}${word}`;
    } else cur = cand;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/**
 * The explanation as a picture for a terminal: lines without trailing padding, painted with `p`
 * (plain with a Painter of depth "none"). With 256 colours or more, each cell is a block in the
 * column's heat colour; otherwise the glyphs ░ ▒ ▓ █ carry the heat.
 */
export function explainView(e: CardExplanation, p: Painter, o: ExplainViewOptions): string[] {
  const W = Math.max(20, Math.min(160, Math.floor(o.width)));
  const tz = o.tz;
  const asNow = o.asNow ?? true;
  const day = e.clock?.daySeconds;
  const L: string[] = [];
  const rich = p.backgrounds;
  const glyph = (h: Heat): string => (rich ? "█" : HEAT_GLYPH[h]!);
  const t = cardTimeline(e);

  // Header: the card, then where it is now.
  const facts = [e.issueType, e.priority, e.assignee ?? "unassigned", e.scopeLabel ?? e.scopeId]
    .filter((x): x is string => Boolean(x))
    .map((x) => sanitize(x, true));
  const head = `${sanitize(e.key, true)}  `;
  L.push(
    line(p, [
      [head, "scope"],
      [cut(sanitize(e.summary, true), Math.max(1, W - strWidth(head))).trimEnd(), "bold"],
    ]),
  );
  for (const l of wrapParts(facts, " · ", W)) L.push(p.paint(l, "muted"));
  const now = nowParts(e, tz, asNow);
  now[0] = now[0]!.charAt(0).toUpperCase() + now[0]!.slice(1);
  for (const l of wrapParts(now, " · ", W, "  ")) L.push(l);
  L.push("");

  const note = emptyNote(e, t);
  const rows = e.columns.filter((c) => c.spans.length);
  if (t?.visits.length) {
    // Rows: one per column (board order), then the conditions, on one time axis.
    const conds = e.conditions;
    const labels = [...rows.map((c) => sanitize(c.column, true)), ...conds.map(conditionLabel)];
    if (t.gaps.length) labels.push("Not recorded");
    const LW = Math.max(6, Math.min(Math.floor(W * 0.3), 20, Math.max(...labels.map(strWidth))));
    const RW = 20;
    const BW = Math.max(10, W - LW - 1 - RW);
    const span = Math.max(1, t.to - t.from);
    const cell = cellSize(span, BW);
    const n = Math.max(1, Math.min(BW, Math.ceil(span / cell)));

    L.push(
      ...heading(
        p,
        "Where the time went",
        `${formatDay(t.from, tz)} → ${formatDateTime(t.to, tz, false)} · 1 cell = ${spanName(cell)} · ${sanitize(tz, true)}`,
        W,
      ),
    );
    // The axis is calendar time; the totals, shares and the path are working time.
    if (e.clock)
      for (const l of wrapWords(`Durations in ${e.clock.text}; the axis shows calendar time.`, W))
        L.push(p.paint(l, "muted"));
    const bounds = [
      t.reopenedAt === null ? "" : `Reopened ${formatDateTime(t.reopenedAt, tz, false)}: the axis starts there.`,
      t.doneAt === null ? "" : `Done ${formatDateTime(t.doneAt, tz, false)}: the axis ends shortly after.`,
    ].filter(Boolean);
    for (const b of bounds) for (const l of wrapWords(b, W)) L.push(p.paint(l, "muted"));
    // Tick labels above the strip.
    const ticks = axisTicks(t.from, t.to, cell, 7, tz);
    const tickLine = Array.from({ length: n }, () => " ");
    let free = 0;
    for (const at of ticks) {
      const i = Math.round((at - t.from) / cell);
      const label = span >= 2 * DAY ? formatDay(at, tz).slice(4) : formatDateTime(at, tz, false).slice(-5);
      if (i < free || i + label.length > n) continue;
      for (let k = 0; k < label.length; k++) tickLine[i + k] = label[k]!;
      free = i + label.length + 1;
    }
    L.push(p.paint(`${" ".repeat(LW + 1)}${tickLine.join("").trimEnd()}`, "muted"));

    for (const c of rows) {
      const cells: Array<Piece | null> = Array.from({ length: n }, () => null);
      // A move back starting in a cell no earlier visit drew (◀ hides no bar), by cell.
      const marks = new Map<number, Role>();
      for (const v of t.visits.filter((x) => x.column === c.column)) {
        const [a, b] = cellsOf(v.start, v.end, t.from, cell, n);
        if (v.back && cells[a] === null) marks.set(a, HEAT_ROLE[Math.max(1, v.heat)]!);
        for (let i = a; i < b; i++) cells[i] = [glyph(v.heat), HEAT_ROLE[v.heat]!];
      }
      // ◀ only on the first such move back in each run of drawn cells: many short visits stay a block.
      let marked = false;
      for (let i = 0; i < n; i++) {
        if (cells[i] === null) marked = false;
        else if (!marked && marks.has(i)) {
          cells[i] = [BACK, marks.get(i)!];
          marked = true;
        }
      }
      const tag: Piece | null =
        c.verdict === "slow" ? ["slow", "attn"] : c.verdict === "fast" ? ["fast", "after"] : null;
      L.push(
        line(p, [
          [cut(sanitize(c.column, true), LW), c.verdict === "slow" ? "attn" : null],
          [" ", null],
          ...strip(cells, BW),
          ...right(duration(c.seconds, c.complete, day), pctOf(c.share), tag),
        ]),
      );
    }
    if (t.gaps.length) {
      const cells: Array<Piece | null> = Array.from({ length: n }, () => null);
      for (const g of t.gaps) {
        const [a, b] = cellsOf(g.start, g.end, t.from, cell, n);
        for (let i = a; i < b; i++) cells[i] = ["?", "muted"];
      }
      const clock = clockOf(workingFromJson(e.clock));
      const secs = Math.floor(t.gaps.reduce((s, g) => s + clock.between(g.start, g.end), 0) / 1000);
      L.push(
        line(p, [
          [cut("Not recorded", LW), "muted"],
          [" ", null],
          ...strip(cells, BW),
          ...right(duration(secs, true, day), "", null),
        ]),
      );
    }
    for (const k of conds) {
      const cells: Array<Piece | null> = Array.from({ length: n }, () => null);
      for (const per of k.periods) {
        if (per.span[1] <= t.from || per.span[0] >= t.to) continue; // off the axis
        const [a, b] = cellsOf(per.span[0], per.span[1], t.from, cell, n);
        for (let i = a; i < b; i++) cells[i] = ["━", "cond"];
      }
      L.push(
        line(p, [
          [cut(conditionLabel(k), LW), "cond"],
          [" ", null],
          ...strip(cells, BW),
          ...right(duration(k.seconds, true, day), pctOf(k.share), null),
        ]),
      );
    }
    const backs = t.visits.filter((v) => v.back);
    for (const v of backs.slice(0, MAX_BACK_LINES)) {
      const who = v.backBy ? ` by ${sanitize(v.backBy, true)}` : "";
      for (const l of wrapWords(
        `${" ".repeat(LW + 1)}${BACK} moved back ${formatDateTime(v.start, tz, false)}: ${sanitize(v.backFrom ?? "?", true)} → ${sanitize(v.column, true)}${who}`,
        W,
        " ".repeat(LW + 3),
      ))
        L.push(p.paint(l, "muted"));
    }
    if (backs.length > MAX_BACK_LINES)
      L.push(p.paint(`${" ".repeat(LW + 1)}and ${backs.length - MAX_BACK_LINES} more moves back`, "muted"));
    // Legend: the heat steps, then the grey of columns that are not in progress.
    const heatSteps: Piece[] = rich
      ? [
          ["Heat = share of the elapsed time: ", "muted"],
          ...([1, 2, 3, 4] as const).flatMap((h): Piece[] => [
            ["█", HEAT_ROLE[h]!],
            [` ${["<10%", "<25%", "<50%", "50%+"][h - 1]} `, "muted"],
          ]),
        ]
      : [
          [
            W >= 62
              ? "Heat = share of the elapsed time: ░ <10% ▒ <25% ▓ <50% █ 50%+ "
              : "Heat = share of elapsed: ░ <10% ▒ <25% ▓ <50% █ 50%+ ",
            "muted",
          ],
        ];
    const grey: Piece[] = [
      [rich ? "█" : "·", "heat0"],
      [" not in progress (To Do, Done)", "muted"],
    ];
    const width = (ps: Piece[]): number => ps.reduce((sum, [x]) => sum + strWidth(x), 0);
    if (width(heatSteps) + width(grey) <= W) L.push(line(p, [...heatSteps, ...grey]));
    else L.push(line(p, heatSteps), line(p, grey));
    const more = [
      backs.length ? `${BACK} moved back` : "",
      conds.length ? "━ while the condition held" : "",
      t.gaps.length ? "? no column known" : "",
    ].filter(Boolean);
    if (more.length) L.push(p.paint(more.join(" · "), "muted"));
    L.push("");

    // In order of time.
    L.push(p.paint("Path", "bold"));
    const steps = [...t.visits.map((v) => ({ at: v.start, v })), ...t.gaps.map((g) => ({ at: g.start, g }))].sort(
      (a, b) => a.at - b.at,
    );
    const parts = steps.map((s, i) => {
      const lead = i === 0 ? "" : "v" in s && s.v.back ? `${BACK} ` : "→ ";
      if ("g" in s) return `${lead}? ${duration(spanSeconds(e, s.g.start, s.g.end), true, day)} not recorded`;
      const v = s.v;
      return `${lead}${sanitize(v.column, true)} ${duration(v.seconds, true, day)}${v.open ? (asNow ? " (now)" : " (at the end)") : ""}`;
    });
    // A long path keeps its first and last steps.
    const shown =
      parts.length > MAX_PATH_STEPS
        ? [
            ...parts.slice(0, MAX_PATH_STEPS / 2),
            `… ${parts.length - MAX_PATH_STEPS} more …`,
            ...parts.slice(parts.length - MAX_PATH_STEPS / 2),
          ]
        : parts;
    for (const l of wrapParts(shown, " ", W - 2)) L.push(`  ${l}`);

    // Totals against the usual range.
    const judged = e.columns.filter((c) => c.verdict !== null);
    if (judged.length) {
      L.push("");
      L.push(...heading(p, "Total per column against the usual", "[ ] middle half of done cards", W));
      const scale = Math.max(1, ...judged.map((c) => Math.max(c.seconds, c.usual?.p75Seconds ?? 0)));
      const UW = Math.max(10, W - LW - 1 - RW);
      for (const c of judged) {
        const len = c.seconds > 0 ? Math.max(1, Math.round((c.seconds / scale) * UW)) : 0;
        const cells: Array<Piece | null> = Array.from({ length: UW }, (_, i) =>
          i < len ? [glyph(heatOf(c.share)), HEAT_ROLE[heatOf(c.share)]!] : null,
        );
        if (c.usual) {
          const a = Math.min(UW - 1, Math.round((c.usual.p25Seconds / scale) * UW));
          const b = Math.min(UW - 1, Math.max(a + 1, Math.round((c.usual.p75Seconds / scale) * UW)));
          for (let i = a + 1; i < b; i++) if (!cells[i]) cells[i] = ["·", "muted"];
          cells[a] = ["[", "bold"];
          cells[b] = ["]", "bold"];
        }
        const tag: Piece | null =
          c.verdict === "slow"
            ? ["slow", "attn"]
            : c.verdict === "fast"
              ? ["fast", "after"]
              : c.verdict === "unknown"
                ? ["?", "muted"]
                : null;
        L.push(
          line(p, [
            [cut(sanitize(c.column, true), LW), c.verdict === "slow" ? "attn" : null],
            [" ", null],
            ...strip(cells, UW),
            ...right(duration(c.seconds, c.complete, day), c.ratio === null ? "" : `${c.ratio.toFixed(1)}×`, tag),
          ]),
        );
        const u = c.usual;
        const usual = u
          ? `usual ${formatElapsed(u.p25Seconds, day)}–${formatElapsed(u.p75Seconds, day)}, 85% within ${formatElapsed(u.p85Seconds, day)} (${u.n} cards${u.n < e.baseline.minCards ? `, needs ${e.baseline.minCards}` : ""})`
          : e.baseline.until > e.baseline.since
            ? "no done cards in the history"
            : "no history read";
        const visits = c.visits > 1 ? `${c.visits} visits · ` : "";
        for (const l of wrapWords(`${" ".repeat(LW + 1)}${visits}${usual}`, W, " ".repeat(LW + 1)))
          L.push(p.paint(l, "muted"));
      }
      for (const l of wrapWords(`${" ".repeat(LW + 1)}× = total as a multiple of the usual median`, W))
        L.push(p.paint(l, "muted"));
    }
    L.push("");
  }
  if (note) {
    for (const l of wrapWords(note, W)) L.push(p.paint(l, "warn"));
    L.push("");
  }

  for (const l of wrapWords(mainSentence(e), W)) L.push(line(p, [[l, "bold"]]));
  const fc = forecastLines(e, tz);
  if (fc) {
    for (const l of wrapWords(fc.forecast, W)) L.push(l);
    const due = fc.due;
    if (due)
      for (const l of wrapWords(due.text, W))
        L.push(due.tone === "plain" ? l : p.paint(l, due.tone === "strong" ? "before" : "warn"));
  }
  if (e.conditions.length > 1)
    for (const l of wrapWords("Conditions overlap, so their shares can add up to more than 100%.", W))
      L.push(p.paint(l, "muted"));
  for (const l of wrapWords(lastActivitySentence(e, tz), W)) L.push(l);
  for (const l of wrapWords(`Not known: ${e.unknown.map((u) => sanitize(u, true)).join("; ")}.`, W))
    L.push(p.paint(l, "muted"));
  return L.map((l) => l.replace(/ +$/, ""));
}
