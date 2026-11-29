// The board view: the board's columns with its cards, and the change in the window drawn on it.
// A card that is new, joined the board or moved into a column is green; a card that changed in
// place is marked "~"; the place a card moved away from (or left the board from) keeps a red
// "ghost" card. A move's ghost (before) and card (after) are drawn on the same row, joined by
// an arrow from the ghost to the card. Unchanged cards are counted per column, or shown dimmed
// with --all-cards.

import type { BoardExtras } from "../collect.ts";
import { trimStalled, type Report } from "../report.ts";
import type { StatusCategory } from "../types.ts";
import { clip, sanitize, strWidth, wrapSegs, type Painter, type Role } from "./ansi.ts";
import { usualPhrase } from "../flow.ts";
import { formatElapsed } from "../time.ts";
import { dayOf, plural } from "./common.ts";
import { compose, scopeRule, type Part } from "./visual.ts";
import { renderText } from "./text.ts";
import { cleanReport } from "./clean.ts";

export type CardKind = "added" | "moved" | "changed" | "gone" | "same";

export interface Card {
  key: string;
  summary: string;
  url: string;
  kind: CardKind;
  /** The move went to an earlier column. */
  back: boolean;
  /** What happened: "new", "from Review · Due date", "moved to Done", ... */
  note: string;
  /** A shorter note for a terminal card too narrow for `note` ("6d 4h ×2 vs 1d–2d" for "6d 4h ×2 · usual 1d–2d"). */
  shortNote?: string;
  /** On a moved card and on its ghost: the column the card left and the column it is in now. */
  move: { from: string; to: string } | null;
  /** On a moved card: what else changed ("Due date · 1 comment"), the note without the move. */
  detail: string;
  /** On a moved card: the time it spent in the column it left ("6d 4h"), when known. */
  time?: string;
  attention: number;
  /** The card is slow for the column it is in (see IssueDiff.flow). */
  slow?: boolean;
  /** The card's due date is at risk: a due_date_at_risk item (overdue, likely late or at risk). */
  due?: boolean;
  /** Index of the issue in report.issues; null for unchanged cards. */
  issue: number | null;
}

export interface BoardColumnView {
  name: string;
  cards: Card[];
  /** Cards in the column now (from Jira), when known. */
  total: number | null;
  added: number;
  removed: number;
  changed: number;
}

export interface BoardView {
  scopeId: string;
  title: string;
  /** A note shown under the board title, when the board needs one. */
  note: string | null;
  /** True when the scope is not a board: one column per status. */
  byStatus: boolean;
  /** Unchanged cards are shown as cards (--all-cards), not only counted. */
  allCards: boolean;
  columns: BoardColumnView[];
}

export interface BoardOptions {
  extras?: BoardExtras;
  attentionOnly?: boolean;
}

const KIND_ORDER: Record<CardKind, number> = { added: 0, moved: 1, changed: 2, gone: 3, same: 4 };
const CATEGORY_ORDER: Record<StatusCategory, number> = { new: 0, indeterminate: 1, done: 2, unknown: 3 };

const join = (parts: Array<string | null | undefined | false>): string => parts.filter(Boolean).join(" · ");

/** The board for one scope, with every card placed for the end of the window. */
export function buildBoard(r: Report, scopeId: string, o: BoardOptions = {}): BoardView {
  const scope = r.scopes.find((s) => s.id === scopeId)!;
  const all = r.issues
    .map((d, i) => ({ d, i }))
    .filter(({ d }) => d.scopeIds.includes(scopeId) || d.leftScopeIds.includes(scopeId));
  const issues = o.attentionOnly ? all.filter(({ d }) => d.attention.length) : all;
  const changedKeys = new Set(all.map(({ d }) => d.key));
  const plain = o.attentionOnly ? [] : (o.extras?.cards.get(scopeId) ?? []).filter((c) => !changedKeys.has(c.key));

  // Columns: the board's own (those that hold statuses), or one per status for other scopes.
  const boardCols = (scope.columns ?? []).map((c, k) => ({ ...c, k })).filter((c) => c.statusIds.length);
  const byStatus = boardCols.length === 0;
  let names: string[];
  let col: (id: string | null, name: string | null) => number | null;
  if (!byStatus) {
    names = boardCols.map((c) => c.name);
    col = (id) => {
      const k = id ? boardCols.findIndex((c) => c.statusIds.includes(id)) : -1;
      return k >= 0 ? k : null;
    };
  } else {
    // Statuses by category (to do, in progress, done); within a category by status id, which
    // usually follows the order the statuses were created in.
    const seen = new Map<string, { cat: StatusCategory; id: number }>();
    const see = (
      name: string | null | undefined,
      id: string | null | undefined,
      cat: StatusCategory | null | undefined,
    ): void => {
      if (!name) return;
      const n = Number(id ?? Number.NaN);
      const prev = seen.get(name);
      seen.set(name, {
        cat: prev?.cat && prev.cat !== "unknown" ? prev.cat : (cat ?? "unknown"),
        id: Math.min(prev?.id ?? Infinity, Number.isNaN(n) ? Infinity : n),
      });
    };
    for (const { d } of issues) {
      for (const c of d.changes) {
        if (c.fieldId !== "status") continue;
        see(c.from, c.fromId, c.fromCategory);
        see(c.to, c.toId, c.toCategory);
      }
      see(d.status, d.statusId, d.statusCategory);
    }
    for (const c of plain) see(c.status, c.statusId, c.statusCategory);
    names = [...seen]
      .sort(
        (a, b) => CATEGORY_ORDER[a[1].cat] - CATEGORY_ORDER[b[1].cat] || a[1].id - b[1].id || a[0].localeCompare(b[0]),
      )
      .map(([n]) => n);
    col = (_id, name) => {
      const k = name ? names.indexOf(name) : -1;
      return k >= 0 ? k : null;
    };
  }

  const offName = byStatus ? "No status" : "Not on the board";
  const cols: Card[][] = names.map(() => []);
  const off: Card[] = [];
  // Notes and move ends hold status, column and people names from Jira: clean them for the terminal.
  const place = (k: number | null, card: Card): void => {
    const short = card.shortNote === undefined ? {} : { shortNote: sanitize(card.shortNote, true) };
    (k === null ? off : cols[k]!).push({ ...card, note: sanitize(card.note, true), ...short });
  };
  const colName = (k: number | null): string => sanitize(k === null ? offName : names[k]!, true);
  const nameOf = (k: number | null): string => (k === null ? offName.toLowerCase() : names[k]!);

  for (const { d, i } of issues) {
    const st = d.changes.find((c) => c.fieldId === "status" && !c.reverted);
    const end = col(d.statusId, d.status);
    const start = st ? col(st.fromId, st.from) : end;
    const changed = d.changes.filter((c) => c.fieldId !== "status");
    const others = changed.map((c) => c.field);
    const only = changed.length === 1 && changed[0]!.kind === "scalar" ? changed[0]! : null;
    const short = (v: string | null): boolean => (v ?? "").length <= 20;
    const fields =
      only && short(only.from) && short(only.to)
        ? `${only.field} ${only.from ?? "(empty)"} → ${only.to ?? "(empty)"}`
        : `${others.slice(0, 3).join(", ")}${others.length > 3 ? ` +${others.length - 3}` : ""}`;
    const detail = join([
      others.length ? sanitize(fields, true) : null,
      d.comments.length ? plural(d.comments.length, "comment") : null,
    ]);
    const dueItem = d.attention.find((a) => a.code === "due_date_at_risk");
    const base = {
      key: d.key,
      summary: sanitize(d.summary, true),
      url: d.url,
      attention: d.attention.length,
      ...(d.flow?.verdict === "slow" ? { slow: true } : {}),
      ...(dueItem ? { due: true } : {}),
      issue: i,
      back: false,
      move: null,
      detail: "",
    };
    if (d.unchanged) {
      // Stalled or slow: unchanged, so drawn like an unchanged card, with its attention mark, how
      // long it has been quiet, and its time in the column against the usual.
      const f = d.flow?.verdict === "slow" ? d.flow : null;
      const time = f ? `${formatElapsed(f.seconds, dayOf(r))}${f.visits > 1 ? ` ×${f.visits}` : ""}` : null;
      const range = f
        ? usualPhrase(f.usual, dayOf(r))
            .replace(" to ", "–")
            .replace(/^usual /, "")
        : null;
      const rest = [
        dueItem ? dueNote(dueItem.message) : null,
        d.stalled ? `no activity ${formatElapsed(d.stalled.seconds, dayOf(r))}` : null,
        d.assignee ?? "Unassigned",
      ];
      place(end, {
        ...base,
        kind: "same",
        // The slow part first, short ("6d 4h ×2 · usual 1d–2d", ×2: over 2 visits), so a narrow card keeps the range.
        note: join([time, range && `usual ${range}`, ...rest]),
        // Narrow cards (80 columns) keep the range: "6d 4h ×2 vs 1d–2d".
        ...(f ? { shortNote: join([`${time} vs ${range}`, ...rest]) } : {}),
      });
    } else if (d.leftScopeIds.includes(scopeId)) {
      place(start, { ...base, kind: "gone", note: join(["left the board", d.status ? `now ${d.status}` : null]) });
    } else if (d.isNew) {
      place(end, { ...base, kind: "added", note: join(["new", d.assignee]) });
    } else if (d.joinedScopeIds.includes(scopeId)) {
      place(end, { ...base, kind: "added", note: join(["joined", detail]) });
    } else if (start !== end) {
      const back = start !== null && end !== null && end < start;
      const move = { from: colName(start), to: colName(end) };
      // Time in the column it left. Step columns follow the issue's primary scope, so other boards show none.
      const seconds = !st?.steps?.length
        ? null
        : byStatus
          ? st.steps[0]!.seconds
          : scopeId === d.primaryScopeId
            ? (st.steps.find((s) => s.columnSeconds !== undefined)?.columnSeconds ?? null)
            : null;
      // "6d 4h in column Review" says where the card came from, and comes first so a narrow card keeps it.
      const time = seconds === null || start === null ? undefined : formatElapsed(seconds, dayOf(r));
      place(end, {
        ...base,
        kind: "moved",
        back,
        move,
        detail,
        time,
        note: join([
          time ? `${time} in ${byStatus ? "status" : "column"} ${nameOf(start)}` : `from ${nameOf(start)}`,
          detail,
        ]),
      });
      place(start, { ...base, kind: "gone", back, move, attention: 0, note: `moved to ${nameOf(end)}` });
    } else {
      place(end, { ...base, kind: "changed", note: join([st ? `${st.from} → ${st.to}` : null, detail]) || "changed" });
    }
  }
  for (const c of plain) {
    const k = col(c.statusId, c.status);
    if (k === null && !byStatus) continue; // Not shown on the board in Jira either.
    place(k, {
      key: sanitize(c.key, true),
      summary: sanitize(c.summary, true),
      url: c.url,
      kind: "same",
      back: false,
      note: c.assignee ?? "Unassigned",
      move: null,
      detail: "",
      attention: 0,
      issue: null,
    });
  }

  const counts = o.extras?.cards.has(scopeId) ? undefined : o.extras?.counts.get(scopeId);
  const allCards = Boolean(o.extras?.cards.has(scopeId));
  const column = (name: string, cards: Card[], total: number | null): BoardColumnView => {
    cards.sort(
      (a, b) =>
        KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.attention - a.attention || (a.issue ?? 1e9) - (b.issue ?? 1e9),
    );
    return {
      name: sanitize(name, true),
      cards,
      total: allCards ? cards.filter((c) => c.kind !== "gone").length : total,
      added: cards.filter((c) => c.kind === "added" || c.kind === "moved").length,
      removed: cards.filter((c) => c.kind === "gone").length,
      changed: cards.filter((c) => c.kind === "changed").length,
    };
  };
  // A status board shows only the statuses that hold a card (a new issue's earlier statuses do not).
  const columns = names
    .map((n, k) => column(n, cols[k]!, byStatus ? null : (counts?.[boardCols[k]!.k] ?? null)))
    .filter((c) => !byStatus || c.cards.length);
  if (off.length) columns.push(column(offName, off, null));
  const note = byStatus
    ? "Not a board: one column per status."
    : scope.boardType === "scrum"
      ? "Scrum board: counts and unchanged cards are for the open sprints; changed cards are shown whether or not they are in a sprint."
      : null;
  return { scopeId, title: scope.title, note, byStatus, allCards, columns };
}

// ---------------------------------------------------------------------------------------------
// Layout

/** Where a card was drawn, for keyboard and mouse navigation in the viewer. */
export interface CardPos {
  key: string;
  issue: number | null;
  kind: CardKind;
  /** Column number on this board, left to right. */
  column: number;
  line: number;
  height: number;
  x: number;
  width: number;
}

export interface BoardLayoutOptions {
  width: number;
  /** Key of the card to highlight. */
  selected?: string | null;
}

const MIN_COLUMN = 24;
const MAX_COLUMN = 44;
/** Space between columns: room for the arrow from a moved card's ghost to the card. */
const GAP = 3;

interface Look {
  on?: Role;
  mark: [string, Role | null];
  bar: Role | null;
  key: Role;
  text: Role;
  note: Role;
}

function look(c: Card, p: Painter): Look {
  switch (c.kind) {
    case "added":
      return { on: "add", mark: ["+", "addSign"], bar: "addSign", key: "bold", text: "add", note: "muted" };
    case "moved":
      return {
        on: "add",
        mark: c.back ? ["←", "note"] : ["→", "addSign"],
        bar: "addSign",
        key: "bold",
        text: "add",
        note: "muted",
      };
    case "changed":
      return { on: "head", mark: ["~", "letterM"], bar: "letterM", key: "bold", text: "head", note: "muted" };
    case "gone":
      return { on: "del", mark: ["−", "delSign"], bar: "delSign", key: "delNo", text: "delNo", note: "muted" };
    default:
      return {
        on: undefined,
        mark: [" ", null],
        bar: null,
        key: p.on ? "muted" : "text",
        text: "muted",
        note: "muted",
      };
  }
}

function cardLines(p: Painter, c: Card, w: number, selected: boolean): string[] {
  const l = look(c, p);
  const on = l.on;
  const barChar = selected ? (p.on ? "▌" : ">") : c.kind === "same" ? " " : p.backgrounds ? "▌" : "│";
  const bar: Part = [barChar, selected ? "selBar" : l.bar, on];
  const attn = c.attention ? ` !${c.attention} ` : "";
  // The ghost of a moved card is where the card was: not slow there, and not the card whose due date is at risk.
  const marks = c.kind === "gone" ? "" : `${c.slow ? " T" : ""}${c.due ? " D" : ""}`;
  const slow = marks && !attn ? `${marks} ` : marks;
  const keyW = Math.max(1, w - 3 - strWidth(slow) - strWidth(attn));
  const first = compose(
    p,
    [
      bar,
      [l.mark[0], l.mark[1], on],
      [" ", null, on],
      selected ? [clip(c.key, keyW), "selKey"] : [clip(c.key, keyW), l.key, on],
      [" ".repeat(Math.max(0, keyW - strWidth(clip(c.key, keyW)))), null, on],
      [slow, "attn", on],
      [attn, "attn", on],
    ],
    w,
    on ?? null,
  );
  const textW = Math.max(1, w - 3);
  const wrapped = wrapSegs([{ text: c.summary || "(no summary)" }], textW).map((segs) =>
    segs.map((s) => s.text).join(""),
  );
  const summary = wrapped.length > 2 ? [wrapped[0]!, clip(`${wrapped[1]} ${wrapped[2]}`, textW)] : wrapped;
  const out = [first];
  for (const t of summary) out.push(compose(p, [bar, ["  ", null, on], [t, l.text, on]], w, on ?? null));
  // The short note only when the slow part ("6d 4h ×2 · usual 1d–2d") would be cut.
  const slowPart = c.note.split(" · ").slice(0, 2).join(" · ");
  const note = c.shortNote !== undefined && strWidth(slowPart) > textW ? c.shortNote : c.note;
  if (note) out.push(compose(p, [bar, ["  ", null, on], [clip(note, textW), l.note, on]], w, on ?? null));
  return out;
}

function headerLines(p: Painter, c: BoardColumnView, w: number): string[] {
  const total = c.total === null ? "" : String(c.total);
  const name = clip(c.name, Math.max(1, w - strWidth(total) - 1));
  const counts: Part[] = [];
  if (c.added) counts.push([`+${c.added} `, "after"]);
  if (c.removed) counts.push([`−${c.removed} `, "before"]);
  if (c.changed) counts.push([`~${c.changed} `, "note"]);
  return [
    compose(
      p,
      [
        [name, "bold"],
        [" ".repeat(Math.max(1, w - strWidth(name) - strWidth(total))), null],
        [total, "muted"],
      ],
      w,
    ),
    compose(p, counts.length ? counts : [["no changes", "muted"]], w),
    compose(p, [["━".repeat(w), "muted"]], w),
  ];
}

/** What closes a column: its count of unchanged cards, or a dash when it shows nothing. */
function footerLines(p: Painter, c: BoardColumnView, w: number, allCards: boolean): string[] {
  const shown = c.cards.filter((x) => x.kind !== "gone").length;
  if (!allCards && c.total !== null && c.total > shown)
    return [" ".repeat(w), compose(p, [[`· ${c.total - shown} unchanged`, "muted"]], w)];
  if (!c.cards.length) return [" ".repeat(w), compose(p, [["—", "muted"]], w)];
  return [];
}

/** A move with both ends on the board: the ghost where the card was and the card where it is. */
export interface Lane {
  key: string;
  /** Columns of the ghost (before) and of the card (after). */
  from: number;
  to: number;
  ghost: Card;
  card: Card;
}

/** The board's moves, most attention first. */
export function lanesOf(b: BoardView): Lane[] {
  const ends = new Map<string, { ghost?: [number, Card]; card?: [number, Card] }>();
  b.columns.forEach((col, k) => {
    for (const c of col.cards) {
      if (!c.move) continue;
      const e = ends.get(c.key) ?? {};
      if (c.kind === "moved") e.card = [k, c];
      else e.ghost = [k, c];
      ends.set(c.key, e);
    }
  });
  const lanes: Lane[] = [];
  for (const [key, e] of ends)
    if (e.ghost && e.card) lanes.push({ key, from: e.ghost[0], to: e.card[0], ghost: e.ghost[1], card: e.card[1] });
  return lanes.sort((a, b) => b.card.attention - a.card.attention || (a.card.issue ?? 0) - (b.card.issue ?? 0));
}

const lo = (l: Lane): number => Math.min(l.from, l.to);
const hi = (l: Lane): number => Math.max(l.from, l.to);

/** A place on an aligned row: a card (one end of a move, or a card filling a free column), or a move's arrow passing through (no card). */
export interface Slot {
  card: Card | null;
  lane: Lane | null;
}

/** Columns `start` to `end - 1` drawn with their moves aligned. */
export interface AlignedBand {
  /** Rows of moves, one slot per column (null: empty). */
  rows: Array<Array<Slot | null>>;
  /** Each column's other cards, one under the other below the rows. */
  stacks: Card[][];
}

/**
 * Each move whose two ends are in the band gets a row, shared with the moves that share no
 * column with it: the red ghost and the green card on one row, the columns between them crossed
 * by the arrow. A column a row's moves leave free takes its next card there; the cards left over
 * stack under each column. A move with an end outside the band is two plain cards.
 */
export function alignBand(b: BoardView, lanes: Lane[], start: number, end: number): AlignedBand {
  const here = lanes.filter((l) => lo(l) >= start && hi(l) < end);
  const packed: Lane[][] = [];
  for (const l of here) {
    const row = packed.find((r) => r.every((x) => hi(x) < lo(l) || lo(x) > hi(l)));
    if (row) row.push(l);
    else packed.push([l]);
  }
  const inLane = new Set(here.flatMap((l) => [l.ghost, l.card]));
  const stacks = b.columns.slice(start, end).map((c) => c.cards.filter((x) => !inLane.has(x)));
  const rows = packed.map((row) => {
    const slots: Array<Slot | null> = stacks.map(() => null);
    for (const l of row) {
      for (let k = lo(l); k <= hi(l); k++) slots[k - start] = { card: null, lane: l };
      slots[l.from - start] = { card: l.ghost, lane: l };
      slots[l.to - start] = { card: l.card, lane: l };
    }
    stacks.forEach((q, k) => {
      if (!slots[k] && q.length) slots[k] = { card: q.shift()!, lane: null };
    });
    return slots;
  });
  return { rows, stacks };
}

/**
 * Columns side by side, as many as fit at a readable width; the rest continue below in further
 * rows of columns ("bands"). Within a band, each move gets a row of its own, shared with moves
 * in other columns: the red ghost and the green card side by side, with an arrow from the ghost
 * to the card. Columns a row's moves leave free take their next card, and the cards left over
 * stack under each column. A move whose ends are in different bands is two plain cards.
 */
export function layoutBoard(p: Painter, b: BoardView, o: BoardLayoutOptions): { lines: string[]; cards: CardPos[] } {
  const n = b.columns.length;
  const lines: string[] = [];
  const cards: CardPos[] = [];
  if (!n) return { lines: [compose(p, [["  No cards changed on this board.", "muted"]], o.width)], cards };
  // The selected issue is highlighted on its card; on its ghost only when it has no other card here.
  const placed = new Set(b.columns.flatMap((c) => c.cards.filter((x) => x.kind !== "gone").map((x) => x.key)));
  const isSelected = (card: Card): boolean =>
    card.key === o.selected &&
    (card.kind !== "same" || card.issue !== null) &&
    (card.kind !== "gone" || !placed.has(card.key));
  const perBand = Math.max(1, Math.min(n, Math.floor((o.width + GAP) / (MIN_COLUMN + GAP))));
  const colW = Math.max(8, Math.min(MAX_COLUMN, Math.floor((o.width - (perBand - 1) * GAP) / perBand)));
  const blankCol = " ".repeat(colW);
  const space = " ".repeat(GAP);
  const lanes = lanesOf(b);

  for (let start = 0; start < n; start += perBand) {
    const end = Math.min(n, start + perBand);
    const m = end - start;
    const tail = " ".repeat(Math.max(0, o.width - (m * colW + (m - 1) * GAP)));
    /** One line of the band: `gap(k)` is drawn between column k - 1 and column k. */
    const emit = (cell: (k: number) => string, gap: (k: number) => string = () => space): void => {
      let s = cell(0);
      for (let k = 1; k < m; k++) s += gap(k) + cell(k);
      lines.push(s + tail);
    };
    const at = (k: number, card: Card, line: number, height: number): void => {
      cards.push({
        key: card.key,
        issue: card.issue,
        kind: card.kind,
        column: start + k,
        line,
        height,
        x: k * (colW + GAP),
        width: colW,
      });
    };
    const cols = b.columns.slice(start, end);
    if (start) lines.push(" ".repeat(o.width));
    const heads = cols.map((c) => headerLines(p, c, colW));
    for (let r = 0; r < heads[0]!.length; r++) emit((k) => heads[k]![r]!);

    const band = alignBand(b, lanes, start, end);
    for (const slots of band.rows) {
      lines.push(" ".repeat(o.width));
      const top = lines.length;
      const lane = slots.map((s) => s?.lane ?? null);
      const cells = slots.map((s, k) => {
        if (!s?.card) return null;
        const cl = cardLines(p, s.card, colW, isSelected(s.card));
        at(k, s.card, top, cl.length);
        return cl;
      });
      const h = Math.max(...cells.map((c) => c?.length ?? 0));
      // The arrow runs along the cards' first line, through any columns between them.
      const tone = (l: Lane): Role => (l.key === o.selected ? "attn" : "before");
      const arrowCell = (k: number): string => {
        const l = lane[k];
        return l ? p.paint("─".repeat(colW), tone(l)) : blankCol;
      };
      const arrowGap = (k: number): string => {
        const l = lane[k - 1];
        if (!l || l !== lane[k]) return space;
        const line = (w: number): string => p.paint("─".repeat(w), tone(l));
        if (l.to - start === k) return line(GAP - 1) + p.paint("▶", "after");
        if (l.to - start === k - 1) return p.paint("◀", "after") + line(GAP - 1);
        return line(GAP);
      };
      emit((k) => cells[k]?.[0] ?? arrowCell(k), arrowGap);
      for (let r = 1; r < h; r++) emit((k) => cells[k]?.[r] ?? blankCol);
    }

    // The rest of each column, one card under the other.
    const stacks = band.stacks.map((q, k) => {
      const out: string[] = [];
      for (const card of q) {
        out.push(blankCol);
        const cl = cardLines(p, card, colW, isSelected(card));
        at(k, card, lines.length + out.length, cl.length);
        out.push(...cl);
      }
      return [...out, ...footerLines(p, cols[k]!, colW, b.allCards)];
    });
    const h = Math.max(...stacks.map((s) => s.length));
    for (let r = 0; r < h; r++) emit((k) => stacks[k]![r] ?? blankCol);
  }
  // Column by column, top to bottom: the order the viewer's arrow keys walk.
  cards.sort((a, b) => a.column - b.column || a.line - b.line);
  return { lines, cards };
}

/**
 * A card note's due part, from the due_date_at_risk message ("due 27 Nov; half the comparable
 * cards took until 28 Nov or later: likely late"): its risk and its due day, "likely late · due 27 Nov".
 */
export function dueNote(message: string): string {
  const day = message.split(";")[0]!;
  const risk = message.slice(Math.max(message.lastIndexOf(": "), message.lastIndexOf("; ")) + 2);
  return `${risk} · ${day}`;
}

/** Whether a report's boards show the due-date mark (D): some card has a due_date_at_risk item. */
export const hasDueMark = (r: Report): boolean => r.attention.some((a) => a.code === "due_date_at_risk");

/** One line explaining the card marks; `due` adds the due-date mark (D). */
export function boardLegend(p: Painter, width: number, due = false): string {
  return compose(
    p,
    [
      [" + ", "after"],
      ["new or joined  ", "muted"],
      ["→ ", "after"],
      ["moved here  ", "muted"],
      ["← ", "note"],
      ["moved back  ", "muted"],
      ["~ ", "letterM"],
      ["changed  ", "muted"],
      ["− ", "before"],
      ["was here: moved away or left  ", "muted"],
      ["─", "before"],
      ["▶ ", "after"],
      ["move  ", "muted"],
      ["!n ", "attn"],
      ["needs attention  ", "muted"],
      ["T ", "attn"],
      ["slow", "muted"],
      ...(due
        ? ([
            ["  D ", "attn"],
            ["due", "muted"],
          ] as Part[])
        : []),
    ],
    width,
  );
}

export interface BoardRenderOptions {
  width: number;
  brief: boolean;
  extras?: BoardExtras;
}

/** The report as boards, for printing. */
export function renderBoards(raw: Report, p: Painter, o: BoardRenderOptions): string {
  const report = cleanReport(raw);
  const r = trimStalled(report);
  // The untrimmed report: renderText trims it the same way, and folds due dates from all of them.
  const top = renderText(report, { color: p.on, brief: true, textLines: 0, width: o.width, wrapRisk: true });
  if (o.brief) return top;
  const out = [top];
  for (const s of r.scopes) {
    out.push("", scopeRule(p, r, s.id, o.width), boardLegend(p, o.width, hasDueMark(r)));
    const board = buildBoard(r, s.id, { extras: o.extras });
    if (board.note) out.push(compose(p, [[` ${board.note}`, "muted"]], o.width));
    out.push("", ...layoutBoard(p, board, { width: o.width }).lines);
  }
  return out.map((l) => l.trimEnd()).join("\n");
}
