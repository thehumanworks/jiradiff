// The visual diff, in the style of side-by-side code diffs: each issue is shown like a file and
// each changed field like a hunk. The left side is the value at the start of the window (before),
// the right side the value at the end (after). Removed values are red, new values green, and the
// words that changed inside a value are highlighted. "Needs attention" notes sit next to the change
// that raised them.

import type { CommentChange, FieldChange, IssueDiff } from "../diff.ts";
import { fastPhrase } from "../flowreport.ts";
import { trimStalled, type Report } from "../report.ts";
import { lineOps, wordEmphasis, type Seg } from "../textdiff.ts";
import { formatDateTime, formatElapsed } from "../time.ts";
import { clip, fit, sanitize, strWidth, wrapSegs, type Painter, type Role } from "./ansi.ts";
import { columnTimes, compressPath, dayOf, plural, timedPath, when } from "./common.ts";
import { renderText, scopeExtras } from "./text.ts";
import { cleanReport } from "./clean.ts";

export type Tone = "ctx" | "del" | "add" | "empty";

export interface Cell {
  tone: Tone;
  segs: Seg[];
  /** Line number, for long text fields. */
  no?: number;
}

/** A pair of cells (before, after); null is a gap on that side. A meta row is a note across both sides. */
export type Row = { kind: "pair"; left: Cell | null; right: Cell | null } | { kind: "meta"; text: string };

export interface Hunk {
  title: string;
  byline: string;
  rows: Row[];
  notes: string[];
}

/**
 * N new issue, M modified, J joined a scope, L left a scope, S stalled (listed for no activity,
 * nothing changed), T slow (listed for its time in its column, nothing changed), D due date at
 * risk (listed for its forecast, nothing changed).
 */
export type Letter = "N" | "M" | "J" | "L" | "S" | "T" | "D";

export interface IssueView {
  diff: IssueDiff;
  letter: Letter;
  /** Attention notes not tied to one field. */
  notes: string[];
  /** A note that is not an attention item: the column the card passed quickly ("Passed quickly: Review in 3m; usual 1d to 2d"). */
  flowNote?: string;
  hunks: Hunk[];
}

export interface ViewOptions {
  /** Unchanged lines shown around each change in long text fields. */
  context: number;
  /** Most rows shown per long text field or comment. */
  maxRows: number;
}

const cell = (tone: Tone, text: string, no?: number): Cell => ({ tone, segs: [{ text }], no });
const isChange = (c: Cell | null): boolean => c !== null && c.tone !== "ctx";

function valueRows(from: string | null, to: string | null): Row[] {
  const a = from === null ? null : sanitize(from, true);
  const b = to === null ? null : sanitize(to, true);
  if (a !== null && b !== null) {
    const { left, right } = wordEmphasis(a, b);
    return [{ kind: "pair", left: { tone: "del", segs: left }, right: { tone: "add", segs: right } }];
  }
  return [
    {
      kind: "pair",
      left: a === null ? cell("empty", "(empty)") : cell("del", a),
      right: b === null ? cell("empty", "(empty)") : cell("add", b),
    },
  ];
}

function cap(rows: Row[], max: number): Row[] {
  if (rows.length <= max) return rows;
  const rest = rows.length - max;
  return [
    ...rows.slice(0, max),
    { kind: "meta", text: `⋯ ${plural(rest, "more line")} (raise --text-lines to see more)` },
  ];
}

/** Long text: changed lines side by side with line numbers, and a few unchanged lines around them. */
export function textRows(from: string | null, to: string | null, o: ViewOptions): Row[] {
  const ops = lineOps(sanitize(from ?? ""), sanitize(to ?? ""));
  if (!ops.some((op) => op.op !== "eq")) return [{ kind: "meta", text: "Only the formatting changed" }];
  const show = ops.map(() => false);
  ops.forEach((op, i) => {
    if (op.op === "eq") return;
    for (let k = Math.max(0, i - o.context); k <= Math.min(ops.length - 1, i + o.context); k++) show[k] = true;
  });
  const rows: Row[] = [];
  let i = 0;
  while (i < ops.length) {
    if (!show[i]) {
      let n = 0;
      while (i < ops.length && !show[i]) {
        n++;
        i++;
      }
      rows.push({ kind: "meta", text: `⋯ ${plural(n, "unchanged line")}` });
      continue;
    }
    const op = ops[i]!;
    if (op.op === "eq") {
      rows.push({ kind: "pair", left: cell("ctx", op.text, op.a), right: cell("ctx", op.text, op.b) });
      i++;
      continue;
    }
    const dels: Array<{ a: number; text: string }> = [];
    const adds: Array<{ b: number; text: string }> = [];
    for (; i < ops.length && ops[i]!.op !== "eq"; i++) {
      const x = ops[i]!;
      if (x.op === "del") dels.push(x);
      else if (x.op === "add") adds.push(x);
    }
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
      const d = dels[k];
      const a = adds[k];
      if (d && a) {
        const { left, right } = wordEmphasis(d.text, a.text);
        rows.push({
          kind: "pair",
          left: { tone: "del", segs: left, no: d.a },
          right: { tone: "add", segs: right, no: a.b },
        });
      } else {
        rows.push({
          kind: "pair",
          left: d ? cell("del", d.text, d.a) : null,
          right: a ? cell("add", a.text, a.b) : null,
        });
      }
    }
  }
  // Make "there was nothing before" (or "nothing after") explicit instead of a blank side.
  const first = rows.find((r): r is Extract<Row, { kind: "pair" }> => r.kind === "pair");
  if (first && !first.left && !(from ?? "").trim()) first.left = cell("empty", "(empty)");
  if (first && !first.right && !(to ?? "").trim()) first.right = cell("empty", "(empty)");
  return cap(rows, o.maxRows);
}

function byline(authors: string[], at: number, r: Report, count = 1): string {
  const who = `${authors.slice(0, 2).join(", ")}${authors.length > 2 ? ` +${authors.length - 2}` : ""}`;
  return [who, when(at, r), count > 1 ? `${count} changes` : ""].filter(Boolean).join(" · ");
}

export function fieldHunk(c: FieldChange, r: Report, o: ViewOptions): Hunk {
  const rows: Row[] = [];
  if (c.kind === "set") {
    const rem = c.removed ?? [];
    const add = c.added ?? [];
    for (let k = 0; k < Math.max(rem.length, add.length); k++) {
      rows.push({
        kind: "pair",
        left: rem[k] !== undefined ? cell("del", sanitize(rem[k]!, true)) : null,
        right: add[k] !== undefined ? cell("add", sanitize(add[k]!, true)) : null,
      });
    }
    if (!rows.length) rows.push({ kind: "meta", text: "Changed, then changed back" });
  } else if (c.kind === "text") {
    rows.push(...textRows(c.from, c.to, o));
  } else {
    if (c.reverted) {
      rows.push({
        kind: "pair",
        left: cell("ctx", sanitize(c.from ?? "(empty)", true)),
        right: cell("ctx", sanitize(c.to ?? "(empty)", true)),
      });
      rows.push({ kind: "meta", text: "Changed, then changed back" });
    } else {
      rows.push(...valueRows(c.from, c.to));
    }
    const col = c.column;
    if (col && col.from !== col.to && (col.from !== c.from || col.to !== c.to)) {
      rows.push({
        kind: "pair",
        left: cell(col.from ? "del" : "empty", `column ${col.from ?? "(off the board)"}`),
        right: cell(col.to ? "add" : "empty", `column ${col.to ?? "(off the board)"}`),
      });
    }
    const day = dayOf(r);
    if (c.path)
      rows.push({ kind: "meta", text: `via ${sanitize(timedPath(c, 60, day) ?? compressPath(c.path), true)}` });
    // Time spent in the status and the board column left (with several steps, the path above has the statuses).
    const one = c.steps?.length === 1 && c.steps[0]!.seconds !== null ? c.steps[0]! : null;
    const times = [
      one ? `${formatElapsed(one.seconds!, day)} in ${one.from ?? "(empty)"}` : null,
      ...columnTimes(c, day),
    ].filter(Boolean);
    if (times.length) rows.push({ kind: "meta", text: sanitize(times.join(" · "), true) });
  }
  return { title: c.field, byline: byline(c.authors, c.lastAt, r, c.count), rows, notes: [] };
}

function commentHunk(c: CommentChange, r: Report, o: ViewOptions): Hunk {
  const lines = sanitize(c.body).split("\n");
  while (lines.length > 1 && lines[lines.length - 1]!.trim() === "") lines.pop();
  const rows: Row[] = lines.map((l, k) => ({
    kind: "pair",
    left: k === 0 && c.edited ? cell("empty", "(earlier text not shown)") : null,
    right: cell("add", l),
  }));
  return {
    title: c.edited ? "Comment edited" : "Comment",
    byline: byline([sanitize(c.author, true)], c.edited ? c.updated : c.created, r),
    rows: cap(rows, o.maxRows),
    notes: [],
  };
}

function scopeTitle(id: string, r: Report): string {
  return r.scopes.find((s) => s.id === id)?.title ?? id;
}

export function issueView(d: IssueDiff, r: Report, o: ViewOptions): IssueView {
  const hunks: Hunk[] = [];
  if (d.isNew) {
    hunks.push({
      title: "Created",
      byline: when(d.created, r),
      rows: [{ kind: "pair", left: cell("empty", "(did not exist)"), right: cell("add", "Created") }],
      notes: [],
    });
  }
  const scopeRows: Row[] = [
    ...d.joinedScopeIds.map(
      (id): Row => ({
        kind: "pair",
        left: cell("empty", "(not in scope)"),
        right: cell("add", `in ${scopeTitle(id, r)}`),
      }),
    ),
    ...d.leftScopeIds.map(
      (id): Row => ({
        kind: "pair",
        left: cell("del", `in ${scopeTitle(id, r)}`),
        right: cell("empty", "(not in scope)"),
      }),
    ),
  ];
  if (scopeRows.length) hunks.push({ title: "Scope", byline: "", rows: scopeRows, notes: [] });
  const fieldHunks = d.changes.map((c) => fieldHunk(c, r, o));
  hunks.push(...fieldHunks, ...d.comments.map((c) => commentHunk(c, r, o)));

  const notes: string[] = [];
  for (const a of d.attention) {
    const h = a.field ? fieldHunks.find((x) => x.title === a.field) : undefined;
    (h ? h.notes : notes).push(sanitize(a.message, true));
  }
  const letter: Letter = d.unchanged
    ? d.stalled
      ? "S"
      : d.flow?.verdict === "slow"
        ? "T"
        : "D"
    : d.isNew
      ? "N"
      : d.leftScopeIds.length
        ? "L"
        : d.joinedScopeIds.length
          ? "J"
          : "M";
  const flowNote =
    d.flow?.verdict === "fast" ? sanitize(`Passed quickly: ${fastPhrase(d.flow, dayOf(r))}`, true) : undefined;
  return { diff: d, letter, notes, hunks, ...(flowNote ? { flowNote } : {}) };
}

// ---------------------------------------------------------------------------------------------
// Layout: every line returned is exactly `width` columns wide.

export interface LayoutOptions {
  width: number;
  /** Side by side (true) or before above after (false). */
  split: boolean;
}

/** Text, its role, and optionally the role whose background it sits on. */
export type Part = [text: string, role: Role | null, on?: Role];

/** Join styled parts into one line of exactly `width` columns, filled with `fill`. */
export function compose(p: Painter, parts: Part[], width: number, fill: Role | null = null): string {
  let out = "";
  let used = 0;
  for (const [text, role, on] of parts) {
    if (used >= width) break;
    const t = clip(text, width - used);
    out += role ? p.paint(t, role, on) : t;
    used += strWidth(t);
  }
  const pad = " ".repeat(Math.max(0, width - used));
  return out + (fill ? p.paint(pad, fill) : pad);
}

const ROLES: Record<Tone, { text: Role; em: Role; sign: Role; no: Role; mark: string }> = {
  del: { text: "del", em: "delEm", sign: "delSign", no: "delNo", mark: "-" },
  add: { text: "add", em: "addEm", sign: "addSign", no: "addNo", mark: "+" },
  ctx: { text: "text", em: "text", sign: "text", no: "ctxNo", mark: " " },
  empty: { text: "empty", em: "empty", sign: "empty", no: "ctxNo", mark: " " },
};

/** The lines of one cell: a bar, the line number, the +/- sign and the wrapped text. */
function cellLines(p: Painter, c: Cell | null, width: number, numW: number): { lines: string[]; blank: string } {
  if (!c) {
    const blank = p.paint(" ".repeat(width), "filler");
    return { lines: [blank], blank };
  }
  const roles = ROLES[c.tone];
  const bar = p.backgrounds && (c.tone === "del" || c.tone === "add") ? "▌" : " ";
  const textW = Math.max(1, width - 1 - numW - 2);
  const wrapped = wrapSegs(c.segs, textW);
  const lines = wrapped.map((segs, k) => {
    const no = numW ? `${k === 0 && c.no !== undefined ? String(c.no) : ""}`.padStart(numW - 1) + " " : "";
    const parts: Part[] = [
      [bar, roles.sign],
      [no, roles.no],
      [k === 0 ? `${roles.mark} ` : "  ", roles.sign],
      ...segs.map((s): Part => [s.text, s.em ? roles.em : roles.text]),
    ];
    return compose(p, parts, width, roles.text);
  });
  const blank = compose(p, [[bar, roles.sign]], width, roles.text);
  return { lines, blank };
}

function noteBox(p: Painter, notes: string[], width: number): string[] {
  const w = Math.max(12, width);
  const inner = w - 4;
  const title = " ! Needs attention ";
  const out = [
    compose(
      p,
      [
        ["╭─", "note"],
        [title, "noteTitle"],
        ["─".repeat(Math.max(0, w - 3 - strWidth(title))), "note"],
        ["╮", "note"],
      ],
      w,
    ),
  ];
  for (const n of notes) {
    for (const segs of wrapSegs([{ text: n }], inner)) {
      out.push(
        compose(
          p,
          [
            ["│ ", "note"],
            [fit(segs.map((s) => s.text).join(""), inner), null],
            [" │", "note"],
          ],
          w,
        ),
      );
    }
  }
  out.push(compose(p, [[`╰${"─".repeat(w - 2)}╯`, "note"]], w));
  return out;
}

function placeNotes(p: Painter, notes: string[], o: LayoutOptions): string[] {
  if (!notes.length) return [];
  if (o.split) {
    const leftW = Math.floor((o.width - 1) / 2) + 1;
    const boxW = Math.min(o.width - leftW, 72);
    return noteBox(p, notes, boxW).map((l) => " ".repeat(leftW) + l + " ".repeat(o.width - leftW - boxW));
  }
  const boxW = Math.min(o.width - 2, 72);
  return noteBox(p, notes, boxW).map((l) => `  ${l}${" ".repeat(o.width - 2 - boxW)}`);
}

function numWidth(h: Hunk): number {
  let max = 0;
  for (const r of h.rows) if (r.kind === "pair") max = Math.max(max, r.left?.no ?? 0, r.right?.no ?? 0);
  return max ? Math.max(2, String(max).length) + 1 : 0;
}

function hunkLines(p: Painter, h: Hunk, o: LayoutOptions): string[] {
  const width = o.width;
  const by = h.byline ? ` ${h.byline} ──` : "";
  const ruleW = Math.max(1, width - 4 - strWidth(h.title) - strWidth(by));
  const out = [
    compose(
      p,
      [
        ["── ", "muted"],
        [h.title, "hunk"],
        [" ", null],
        ["─".repeat(ruleW), "muted"],
        [by, "muted"],
      ],
      width,
    ),
  ];
  const numW = numWidth(h);
  const leftW = Math.floor((width - 1) / 2);
  const rightW = width - 1 - leftW;
  const gap = p.backgrounds ? " " : p.paint("│", "muted");
  const meta = (text: string): string => compose(p, [[`   ${text}`, "muted"]], width);

  if (o.split) {
    for (const row of h.rows) {
      if (row.kind === "meta") {
        out.push(meta(row.text));
        continue;
      }
      const l = cellLines(p, row.left, leftW, numW);
      const r = cellLines(p, row.right, rightW, numW);
      const n = Math.max(l.lines.length, r.lines.length);
      for (let k = 0; k < n; k++) out.push(`${l.lines[k] ?? l.blank}${gap}${r.lines[k] ?? r.blank}`);
    }
  } else {
    // Before above after, like a unified diff: removed lines of a block first, then added lines.
    let dels: Cell[] = [];
    let adds: Cell[] = [];
    const flush = (): void => {
      for (const c of [...dels, ...adds]) out.push(...cellLines(p, c, width, numW).lines);
      dels = [];
      adds = [];
    };
    for (const row of h.rows) {
      if (row.kind === "meta") {
        flush();
        out.push(meta(row.text));
      } else if (!isChange(row.left) && !isChange(row.right)) {
        flush();
        out.push(...cellLines(p, row.left ?? row.right, width, numW).lines);
      } else {
        if (row.left && row.left.tone !== "empty") dels.push(row.left);
        if (row.right && row.right.tone !== "empty") adds.push(row.right);
      }
    }
    flush();
  }
  out.push(...placeNotes(p, h.notes, o));
  return out;
}

export const LETTER_ROLE: Record<Letter, Role> = {
  N: "letterN",
  M: "letterM",
  J: "letterJ",
  L: "letterL",
  S: "attn",
  T: "attn",
  D: "attn",
};

/** The issue header (key, summary, attention count) and one hunk per changed field. */
export function layoutIssue(p: Painter, v: IssueView, o: LayoutOptions): string[] {
  const d = v.diff;
  const attn = d.attention.length ? `! ${d.attention.length}  ` : "";
  const count = d.unchanged ? "no change" : plural(v.hunks.length, "change");
  const right = `${attn}${count} `;
  const leftParts: Part[] = [
    [` ${v.letter} `, LETTER_ROLE[v.letter], "head"],
    [d.key, "headKey"],
    ["  ", "head"],
  ];
  const leftW = strWidth(` ${v.letter} ${d.key}  `);
  const summaryW = Math.max(0, o.width - leftW - strWidth(right) - 1);
  const head = compose(
    p,
    [
      ...leftParts,
      [fit(sanitize(d.summary, true), summaryW), "head"],
      [" ", "head"],
      [attn, "attn", "head"],
      [`${count} `, "headMuted"],
    ],
    o.width,
    "head",
  );
  const facts = [d.issueType, d.priority, d.status, d.assignee ?? "Unassigned"]
    .filter(Boolean)
    .map((s) => sanitize(s!, true));
  const out = [
    head,
    compose(
      p,
      [
        [`   ${facts.join(" · ")} · `, "muted"],
        [d.url, "muted"],
      ],
      o.width,
    ),
  ];
  if (v.flowNote) out.push(compose(p, [[`   ${v.flowNote}`, "muted"]], o.width));
  out.push(...placeNotes(p, v.notes, o));
  for (const h of v.hunks) out.push(...hunkLines(p, h, o));
  return out;
}

/** "BEFORE · Tue 25 Nov 12:00" over the left side and "AFTER · Wed 26 Nov 12:00" over the right. */
export function columnHeader(p: Painter, r: Report, o: LayoutOptions): string {
  const tz = r.window.timezone;
  const before = `BEFORE · ${formatDateTime(r.window.since, tz)}`;
  const after = `AFTER · ${formatDateTime(r.window.until, tz)}`;
  if (!o.split)
    return compose(
      p,
      [
        ["- ", "before"],
        [before, "before"],
        ["    ", null],
        ["+ ", "after"],
        [after, "after"],
      ],
      o.width,
    );
  const leftW = Math.floor((o.width - 1) / 2);
  return compose(
    p,
    [
      [fit(`  ${before}`, leftW + 1), "before"],
      [`  ${after}`, "after"],
    ],
    o.width,
  );
}

export function scopeRule(p: Painter, r: Report, scopeId: string, width: number): string {
  const s = r.summary.byScope.find((x) => x.scopeId === scopeId);
  if (!s) return "";
  const label = `━━ ${[sanitize(s.title, true), plural(s.issues, "issue"), ...scopeExtras(s)].join(" · ")} `;
  return compose(
    p,
    [
      [label, "scope"],
      ["━".repeat(Math.max(0, width - strWidth(label))), "scope"],
    ],
    width,
  );
}

export interface VisualOptions extends ViewOptions, LayoutOptions {
  brief: boolean;
}

/** The whole report as a visual diff, for printing (the interactive viewer is in ../tui.ts). */
export function renderVisual(raw: Report, p: Painter, o: VisualOptions): string {
  const report = cleanReport(raw);
  const r = trimStalled(report);
  // The untrimmed report, as in renderBoards: renderText trims it the same way, and folds and counts from all items.
  if (r.mode === "log")
    return renderText(report, { color: p.on, brief: o.brief, textLines: 0, width: o.width, wrapRisk: true });
  const top = renderText(report, { color: p.on, brief: true, textLines: 0, width: o.width, wrapRisk: true });
  if (o.brief) return top;
  const out = [top];
  for (const s of r.summary.byScope) {
    const own = r.issues.filter((d) => d.primaryScopeId === s.scopeId);
    out.push("", scopeRule(p, r, s.scopeId, o.width));
    if (!own.length) {
      out.push(p.paint("  No changes in this window.", "muted"));
      continue;
    }
    out.push(columnHeader(p, r, o), "");
    for (const d of own) out.push(...layoutIssue(p, issueView(d, r, o), o), "");
  }
  while (out[out.length - 1] === "") out.pop();
  return out.map((l) => l.trimEnd()).join("\n");
}
