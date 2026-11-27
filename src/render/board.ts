// The board view: the board's columns with its cards, and the change in the window drawn on it.
// A card that is new, joined the board or moved into a column is green; a card that changed in
// place is marked "~"; the place a card moved away from (or left the board from) keeps a red
// "ghost" card. Unchanged cards are counted per column, or shown dimmed with --all-cards.

import type { BoardExtras } from "../collect.ts";
import type { Report } from "../report.ts";
import type { StatusCategory } from "../types.ts";
import { clip, sanitize, strWidth, wrapSegs, type Painter, type Role } from "./ansi.ts";
import { plural } from "./common.ts";
import { compose, scopeRule, type Part } from "./visual.ts";
import { renderText } from "./text.ts";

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
  attention: number;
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
  const all = r.issues.map((d, i) => ({ d, i })).filter(({ d }) => d.scopeIds.includes(scopeId) || d.leftScopeIds.includes(scopeId));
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
    const see = (name: string | null | undefined, id: string | null | undefined, cat: StatusCategory | null | undefined): void => {
      if (!name) return;
      const n = Number(id ?? Number.NaN);
      const prev = seen.get(name);
      seen.set(name, { cat: prev?.cat && prev.cat !== "unknown" ? prev.cat : cat ?? "unknown", id: Math.min(prev?.id ?? Infinity, Number.isNaN(n) ? Infinity : n) });
    };
    for (const { d } of issues) {
      for (const c of d.changes) if (c.fieldId === "status") see(c.from, c.fromId, c.fromCategory), see(c.to, c.toId, c.toCategory);
      see(d.status, d.statusId, d.statusCategory);
    }
    for (const c of plain) see(c.status, c.statusId, c.statusCategory);
    names = [...seen]
      .sort((a, b) => CATEGORY_ORDER[a[1].cat] - CATEGORY_ORDER[b[1].cat] || a[1].id - b[1].id || a[0].localeCompare(b[0]))
      .map(([n]) => n);
    col = (_id, name) => {
      const k = name ? names.indexOf(name) : -1;
      return k >= 0 ? k : null;
    };
  }

  const offName = byStatus ? "No status" : "Not on the board";
  const cols: Card[][] = names.map(() => []);
  const off: Card[] = [];
  const place = (k: number | null, card: Card): void => {
    (k === null ? off : cols[k]!).push(card);
  };
  const nameOf = (k: number | null): string => (k === null ? offName.toLowerCase() : names[k]!);

  for (const { d, i } of issues) {
    const st = d.changes.find((c) => c.fieldId === "status" && !c.reverted);
    const end = col(d.statusId, d.status);
    const start = st ? col(st.fromId, st.from) : end;
    const changed = d.changes.filter((c) => c.fieldId !== "status");
    const others = changed.map((c) => c.field);
    const only = changed.length === 1 && changed[0]!.kind === "scalar" ? changed[0]! : null;
    const short = (v: string | null): boolean => (v ?? "").length <= 20;
    const fields = only && short(only.from) && short(only.to) ? `${only.field} ${only.from ?? "(empty)"} → ${only.to ?? "(empty)"}` : `${others.slice(0, 3).join(", ")}${others.length > 3 ? ` +${others.length - 3}` : ""}`;
    const detail = join([
      others.length ? sanitize(fields, true) : null,
      d.comments.length ? plural(d.comments.length, "comment") : null,
    ]);
    const base = { key: d.key, summary: sanitize(d.summary, true), url: d.url, attention: d.attention.length, issue: i, back: false };
    if (d.leftScopeIds.includes(scopeId)) {
      place(start, { ...base, kind: "gone", note: join(["left the board", d.status ? `now ${d.status}` : null]) });
    } else if (d.isNew) {
      place(end, { ...base, kind: "added", note: join(["new", d.assignee]) });
    } else if (d.joinedScopeIds.includes(scopeId)) {
      place(end, { ...base, kind: "added", note: join(["joined", detail]) });
    } else if (start !== end) {
      const back = start !== null && end !== null && end < start;
      place(end, { ...base, kind: "moved", back, note: join([`from ${nameOf(start)}`, detail]) });
      place(start, { ...base, kind: "gone", back, attention: 0, note: `moved to ${nameOf(end)}` });
    } else {
      place(end, { ...base, kind: "changed", note: join([st ? `${st.from} → ${st.to}` : null, detail]) || "changed" });
    }
  }
  for (const c of plain) {
    const k = col(c.statusId, c.status);
    if (k === null && !byStatus) continue; // Not shown on the board in Jira either.
    place(k, { key: c.key, summary: sanitize(c.summary, true), url: c.url, kind: "same", back: false, note: c.assignee ?? "Unassigned", attention: 0, issue: null });
  }

  const counts = o.extras?.cards.has(scopeId) ? undefined : o.extras?.counts.get(scopeId);
  const allCards = Boolean(o.extras?.cards.has(scopeId));
  const column = (name: string, cards: Card[], total: number | null): BoardColumnView => {
    cards.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.attention - a.attention || (a.issue ?? 1e9) - (b.issue ?? 1e9));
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
    .map((n, k) => column(n, cols[k]!, byStatus ? null : counts?.[boardCols[k]!.k] ?? null))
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
      return { on: "add", mark: c.back ? ["←", "note"] : ["→", "addSign"], bar: "addSign", key: "bold", text: "add", note: "muted" };
    case "changed":
      return { on: "head", mark: ["~", "letterM"], bar: "letterM", key: "bold", text: "head", note: "muted" };
    case "gone":
      return { on: "del", mark: ["−", "delSign"], bar: "delSign", key: "delNo", text: "delNo", note: "muted" };
    default:
      return { on: undefined, mark: [" ", null], bar: null, key: p.on ? "muted" : "text", text: "muted", note: "muted" };
  }
}

function cardLines(p: Painter, c: Card, w: number, selected: boolean): string[] {
  const l = look(c, p);
  const on = l.on;
  const barChar = selected ? (p.on ? "▌" : ">") : c.kind === "same" ? " " : p.backgrounds ? "▌" : "│";
  const bar: Part = [barChar, selected ? "selBar" : l.bar, on];
  const attn = c.attention ? ` !${c.attention} ` : "";
  const keyW = Math.max(1, w - 3 - strWidth(attn));
  const first = compose(p, [bar, [l.mark[0], l.mark[1], on], [" ", null, on], selected ? [clip(c.key, keyW), "selKey"] : [clip(c.key, keyW), l.key, on], [" ".repeat(Math.max(0, keyW - strWidth(clip(c.key, keyW)))), null, on], [attn, "attn", on]], w, on ?? null);
  const textW = Math.max(1, w - 3);
  const wrapped = wrapSegs([{ text: c.summary || "(no summary)" }], textW).map((segs) => segs.map((s) => s.text).join(""));
  const summary = wrapped.length > 2 ? [wrapped[0]!, clip(`${wrapped[1]} ${wrapped[2]}`, textW)] : wrapped;
  const out = [first];
  for (const t of summary) out.push(compose(p, [bar, ["  ", null, on], [t, l.text, on]], w, on ?? null));
  if (c.note) out.push(compose(p, [bar, ["  ", null, on], [clip(c.note, textW), l.note, on]], w, on ?? null));
  return out;
}

function columnLines(p: Painter, c: BoardColumnView, w: number, allCards: boolean, isSelected: (card: Card) => boolean): { lines: string[]; cards: Array<{ card: Card; row: number; height: number }> } {
  const total = c.total === null ? "" : String(c.total);
  const lines = [compose(p, [[clip(c.name, Math.max(1, w - strWidth(total) - 1)), "bold"], [" ".repeat(Math.max(1, w - strWidth(clip(c.name, w - strWidth(total) - 1)) - strWidth(total))), null], [total, "muted"]], w)];
  const counts: Part[] = [];
  if (c.added) counts.push([`+${c.added} `, "after"]);
  if (c.removed) counts.push([`−${c.removed} `, "before"]);
  if (c.changed) counts.push([`~${c.changed} `, "note"]);
  lines.push(compose(p, counts.length ? counts : [["no changes", "muted"]], w));
  lines.push(compose(p, [["━".repeat(w), "muted"]], w));
  const cards: Array<{ card: Card; row: number; height: number }> = [];
  for (const card of c.cards) {
    lines.push(" ".repeat(w));
    const cl = cardLines(p, card, w, isSelected(card));
    cards.push({ card, row: lines.length, height: cl.length });
    lines.push(...cl);
  }
  const shown = c.cards.filter((x) => x.kind !== "gone").length;
  if (!allCards && c.total !== null && c.total > shown) {
    lines.push(" ".repeat(w), compose(p, [[`· ${c.total - shown} unchanged`, "muted"]], w));
  } else if (!c.cards.length) {
    lines.push(" ".repeat(w), compose(p, [["—", "muted"]], w));
  }
  return { lines, cards };
}

/**
 * Columns side by side, as many as fit at a readable width; the rest continue below in further
 * rows of columns ("bands").
 */
export function layoutBoard(p: Painter, b: BoardView, o: BoardLayoutOptions): { lines: string[]; cards: CardPos[] } {
  const n = b.columns.length;
  const lines: string[] = [];
  const cards: CardPos[] = [];
  if (!n) return { lines: [compose(p, [["  No cards changed on this board.", "muted"]], o.width)], cards };
  // The selected issue is highlighted on its card; on its ghost only when it has no other card here.
  const placed = new Set(b.columns.flatMap((c) => c.cards.filter((x) => x.kind !== "gone").map((x) => x.key)));
  const isSelected = (card: Card): boolean => card.key === o.selected && card.kind !== "same" && (card.kind !== "gone" || !placed.has(card.key));
  const perBand = Math.max(1, Math.min(n, Math.floor((o.width + 1) / (MIN_COLUMN + 1))));
  const colW = Math.max(8, Math.min(MAX_COLUMN, Math.floor((o.width - (perBand - 1)) / perBand)));
  for (let start = 0; start < n; start += perBand) {
    if (start) lines.push(" ".repeat(o.width));
    const band = b.columns.slice(start, start + perBand).map((c) => columnLines(p, c, colW, b.allCards, isSelected));
    const top = lines.length;
    band.forEach((col, k) => {
      for (const c of col.cards) {
        cards.push({ key: c.card.key, issue: c.card.issue, kind: c.card.kind, column: start + k, line: top + c.row, height: c.height, x: k * (colW + 1), width: colW });
      }
    });
    const h = Math.max(...band.map((c) => c.lines.length));
    const used = band.length * colW + (band.length - 1);
    for (let row = 0; row < h; row++) {
      lines.push(band.map((c) => c.lines[row] ?? " ".repeat(colW)).join(" ") + " ".repeat(Math.max(0, o.width - used)));
    }
  }
  return { lines, cards };
}

/** One line explaining the card marks. */
export function boardLegend(p: Painter, width: number): string {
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
      ["!n ", "attn"],
      ["needs attention", "muted"],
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
export function renderBoards(r: Report, p: Painter, o: BoardRenderOptions): string {
  const top = renderText(r, { color: p.on, brief: true, textLines: 0, width: o.width });
  if (o.brief) return top;
  const out = [top];
  for (const s of r.scopes) {
    out.push("", scopeRule(p, r, s.id, o.width), boardLegend(p, o.width));
    const board = buildBoard(r, s.id, { extras: o.extras });
    if (board.note) out.push(compose(p, [[` ${board.note}`, "muted"]], o.width));
    out.push("", ...layoutBoard(p, board, { width: o.width }).lines);
  }
  return out.map((l) => l.trimEnd()).join("\n");
}
