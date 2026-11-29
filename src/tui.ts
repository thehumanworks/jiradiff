// Interactive viewer for `jiradiff ui`: the issues on the left, grouped by scope, and one
// scrolling stream of their visual diffs on the right. Read-only: it never writes to Jira.

import { spawn } from "node:child_process";
import { release as osRelease } from "node:os";
import type { Report } from "./report.ts";
import { fit, sanitize, strWidth, wrapSegs, type Painter } from "./render/ansi.ts";
import { type FlowLine, flowLines } from "./render/text.ts";
import { workingShort } from "./workingtime.ts";
import { plural } from "./render/common.ts";
import type { BoardExtras } from "./collect.ts";
import { boardLegend, buildBoard, hasDueMark, layoutBoard, type CardPos } from "./render/board.ts";
import {
  LETTER_ROLE,
  columnHeader,
  compose,
  issueView,
  layoutIssue,
  scopeRule,
  type IssueView,
  type Part,
  type ViewOptions,
} from "./render/visual.ts";
import type { CardExplanation } from "./explain.ts";
import { explainView } from "./render/timeline.ts";
import { formatDateTime, formatDuration } from "./time.ts";
import { cleanReport } from "./render/clean.ts";

export type Key = { name: string } | { mouse: "wheelup" | "wheeldown" | "click"; x: number; y: number };

const SEQUENCES: Record<string, string> = {
  "\x1b[A": "up",
  "\x1b[B": "down",
  "\x1b[C": "right",
  "\x1b[D": "left",
  "\x1bOA": "up",
  "\x1bOB": "down",
  "\x1bOC": "right",
  "\x1bOD": "left",
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  "\x1b[H": "home",
  "\x1b[F": "end",
  "\x1bOH": "home",
  "\x1bOF": "end",
  "\x1b[1~": "home",
  "\x1b[4~": "end",
  "\x1b[Z": "backtab",
};

const CONTROL: Record<string, string> = {
  "\r": "enter",
  "\n": "enter",
  "\t": "tab",
  " ": "space",
  "\x03": "ctrl-c",
  "\x04": "ctrl-d",
  "\x15": "ctrl-u",
  "\x06": "ctrl-f",
  "\x02": "ctrl-b",
  "\x7f": "backspace",
};

/** Keys and mouse events in one chunk of terminal input. */
export function parseKeys(data: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  while (i < data.length) {
    const rest = data.slice(i);
    const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest);
    if (mouse) {
      const b = Number(mouse[1]);
      const x = Number(mouse[2]) - 1;
      const y = Number(mouse[3]) - 1;
      if (b === 64) keys.push({ mouse: "wheelup", x, y });
      else if (b === 65) keys.push({ mouse: "wheeldown", x, y });
      else if (b === 0 && mouse[4] === "M") keys.push({ mouse: "click", x, y });
      i += mouse[0].length;
      continue;
    }
    const seq = Object.keys(SEQUENCES).find((s) => rest.startsWith(s));
    if (seq) {
      keys.push({ name: SEQUENCES[seq]! });
      i += seq.length;
      continue;
    }
    if (rest[0] === "\x1b") {
      // A lone Escape, or an escape sequence this viewer does not use.
      const other = /^\x1b(\[[0-9;?]*[ -/]*[@-~]|O.)/.exec(rest);
      if (!other) keys.push({ name: "escape" });
      i += other ? other[0].length : 1;
      continue;
    }
    const ch = String.fromCodePoint(rest.codePointAt(0)!);
    keys.push({ name: CONTROL[ch] ?? ch });
    i += ch.length;
  }
  return keys;
}

const HELP: Array<[string, string]> = [
  ["↓ ↑  j k", "Scroll one line"],
  ["Space  PgDn  Ctrl-f", "Next page"],
  ["b  PgUp  Ctrl-b", "Previous page"],
  ["Ctrl-d  Ctrl-u", "Half a page down / up"],
  ["n  →  Tab  ]", "Next issue"],
  ["p  ←  Shift-Tab  [", "Previous issue"],
  ["g  Home / G  End", "First / last issue"],
  ["v", "Board view, or diff view"],
  ["s", "Side by side, or before above after"],
  ["a", "Only issues that need attention (again: all)"],
  ["o  Enter", "Open the issue in the browser"],
  ["e", "Where the selected issue's time went (e or Esc returns)"],
  ["Mouse", "Wheel scrolls; click an issue in the list (or a card) to go to it"],
  ["Board view:", ""],
  ["  ← → / ↑ ↓", "Previous / next column, previous / next card"],
  ["  Enter", "The selected card's changes in the diff view"],
  ["  j k  Space  b", "Scroll"],
  ["?", "This help (any key closes it)"],
  ["q  Esc", "Quit"],
];

interface Stream {
  key: string;
  lines: string[];
  /** First stream line of each visible issue; for a scope's first issue, its scope heading and flow lines when they fit. */
  starts: number[];
}

type SideEntry = { kind: "scope"; text: string } | { kind: "issue"; index: number };

/** A card that can be selected on the board view, at its place in the board stream. */
type NavCard = CardPos & { scopeId: string; col: number };

interface BoardStream {
  key: string;
  lines: string[];
  nav: NavCard[];
}

export type ViewMode = "diff" | "board";

export interface ViewerOptions extends ViewOptions {
  /** View to start in. Default: diff. */
  mode?: ViewMode;
  /** Card counts per column, or all cards, for the board view. */
  extras?: BoardExtras;
  /** Side by side (true), before above after (false), or chosen from the width (null). */
  split: boolean | null;
  /** Called to open an issue; may report failure later through `viewer.message`. */
  open?: (url: string) => void;
  /** Reads one card's explanation (the `e` key). Without it, `e` says it is not available. */
  explain?: (key: string) => Promise<{ explanation: CardExplanation; tz: string; asNow?: boolean }>;
  /** Called when something loaded in the background is ready to draw. */
  redraw?: () => void;
}

/** The explain screen of one issue: loading, then the picture or the error. */
interface ExplainScreen {
  key: string;
  state: "loading" | "ready" | "error";
  explanation?: CardExplanation;
  tz?: string;
  asNow?: boolean;
  error?: string;
  top: number;
  /** The view to return to. */
  back: ViewMode;
}

export class Viewer {
  index = 0;
  top = 0;
  split: boolean | null;
  attentionOnly = false;
  help = false;
  message = "";
  private sideTop = 0;
  private width = 100;
  private height = 30;
  private readonly all: IssueView[];
  private cache: Stream | null = null;
  mode: ViewMode;
  /** Selected card on the board view: "<scope id>|<issue key>". */
  cardId: string | null = null;
  boardTop = 0;
  private boardCache: BoardStream | null = null;
  /** The explain screen, while it is open. */
  explaining: ExplainScreen | null = null;
  /** Explanations read so far, by key, so that going back and forth does not ask Jira again. */
  private readonly explained = new Map<
    string,
    Promise<{ explanation: CardExplanation; tz: string; asNow?: boolean }>
  >();
  readonly report: Report;
  readonly p: Painter;
  readonly o: ViewerOptions;

  constructor(report: Report, p: Painter, o: ViewerOptions) {
    // Not trimmed for stalled work (see trimStalled): the viewer scrolls, and its counts match the summary.
    this.report = cleanReport(report);
    this.p = p;
    this.o = o;
    this.split = o.split;
    this.mode = o.mode ?? "diff";
    this.all = this.report.issues.map((d) => issueView(d, this.report, o));
  }

  // -------------------------------------------------------------------------------------------
  // Board view

  private boardStream(): BoardStream {
    const key = `${this.width}|${this.attentionOnly}|${this.cardId}`;
    if (this.boardCache?.key === key) return this.boardCache;
    const lines: string[] = [];
    const nav: NavCard[] = [];
    let colBase = 0;
    lines.push(...this.riskRows(this.width), "");
    for (const s of this.report.scopes) {
      const board = buildBoard(this.report, s.id, { extras: this.o.extras, attentionOnly: this.attentionOnly });
      lines.push(scopeRule(this.p, this.report, s.id, this.width));
      if (board.note) lines.push(compose(this.p, [[` ${board.note}`, "muted"]], this.width));
      lines.push("");
      const selected = this.cardId?.startsWith(`${s.id}|`) ? this.cardId.slice(s.id.length + 1) : null;
      const lay = layoutBoard(this.p, board, { width: this.width, selected });
      const offset = lines.length;
      const placed = new Set(lay.cards.filter((c) => c.kind !== "gone").map((c) => c.key));
      for (const c of lay.cards) {
        if (c.issue === null || (c.kind === "gone" && placed.has(c.key))) continue;
        nav.push({ ...c, line: c.line + offset, scopeId: s.id, col: colBase + c.column });
      }
      lines.push(...lay.lines, "");
      colBase += board.columns.length;
    }
    this.boardCache = { key, lines, nav };
    return this.boardCache;
  }

  private cardIndex(): number {
    return this.boardStream().nav.findIndex((c) => `${c.scopeId}|${c.key}` === this.cardId);
  }

  private boardStreamH(): number {
    return Math.max(1, this.height - 3);
  }

  private boardScroll(n: number): void {
    const max = Math.max(0, this.boardStream().lines.length - this.boardStreamH());
    this.boardTop = Math.min(max, Math.max(0, this.boardTop + n));
  }

  /** Select a card and scroll so that it, and the column header above a first card, are visible. */
  selectCard(index: number): void {
    const nav = this.boardStream().nav;
    if (!nav.length) {
      this.cardId = null;
      return;
    }
    const c = nav[Math.min(nav.length - 1, Math.max(0, index))]!;
    this.cardId = `${c.scopeId}|${c.key}`;
    const h = this.boardStreamH();
    if (c.line - 4 < this.boardTop) this.boardTop = Math.max(0, c.line - 4);
    else if (c.line + c.height > this.boardTop + h) this.boardTop = Math.max(0, c.line + c.height - h);
  }

  private showDetails(c: NavCard | undefined): void {
    this.mode = "diff";
    if (!c) return;
    const i = this.visible().findIndex((v) => v.diff.key === c.key);
    if (i >= 0) this.jump(i);
  }

  private toggleMode(): void {
    if (this.mode === "board") {
      this.showDetails(this.boardStream().nav[this.cardIndex()]);
      this.message = "Diff view";
      return;
    }
    this.mode = "board";
    const key = this.visible()[this.index]?.diff.key;
    const i = this.boardStream().nav.findIndex((c) => c.key === key);
    this.selectCard(Math.max(0, i));
    this.message = "Board view";
  }

  /** Keys with a meaning of their own on the board view; undefined for the shared ones. */
  private handleBoard(key: Key): "quit" | null | undefined {
    const nav = this.boardStream().nav;
    const i = this.cardIndex();
    const cur = nav[i];
    const page = Math.max(1, this.boardStreamH() - 2);
    if ("mouse" in key) {
      if (key.mouse === "wheelup") this.boardScroll(-3);
      else if (key.mouse === "wheeldown") this.boardScroll(3);
      else {
        const line = this.boardTop + key.y - 2;
        const hit = nav.findIndex(
          (c) => line >= c.line && line < c.line + c.height && key.x >= c.x && key.x < c.x + c.width,
        );
        if (hit >= 0 && hit === i) this.showDetails(cur);
        else if (hit >= 0) this.selectCard(hit);
      }
      return null;
    }
    switch (key.name) {
      case "down":
      case "n":
      case "tab":
      case "]":
        this.selectCard(i + 1);
        return null;
      case "up":
      case "p":
      case "backtab":
      case "[":
        this.selectCard(i < 0 ? 0 : i - 1);
        return null;
      case "right": {
        const next = nav.findIndex((c) => c.col > (cur?.col ?? -1));
        if (next >= 0) this.selectCard(next);
        return null;
      }
      case "left": {
        const before = nav.filter((c) => c.col < (cur?.col ?? 0));
        if (before.length) this.selectCard(nav.findIndex((c) => c.col === before[before.length - 1]!.col));
        return null;
      }
      case "j":
        this.boardScroll(1);
        return null;
      case "k":
        this.boardScroll(-1);
        return null;
      case "space":
      case "pagedown":
      case "ctrl-f":
        this.boardScroll(page);
        return null;
      case "b":
      case "pageup":
      case "ctrl-b":
        this.boardScroll(-page);
        return null;
      case "ctrl-d":
        this.boardScroll(Math.ceil(page / 2));
        return null;
      case "ctrl-u":
        this.boardScroll(-Math.ceil(page / 2));
        return null;
      case "g":
      case "home":
        this.selectCard(0);
        this.boardTop = 0;
        return null;
      case "G":
      case "end":
        this.selectCard(nav.length - 1);
        return null;
      case "enter":
        this.showDetails(cur);
        return null;
      case "o": {
        const d = cur?.issue !== undefined && cur.issue !== null ? this.report.issues[cur.issue] : undefined;
        if (d && this.o.open) {
          this.o.open(d.url);
          this.message = `Opening ${d.key} in the browser`;
        } else if (d) {
          this.message = d.url;
        }
        return null;
      }
      default:
        return undefined;
    }
  }

  /** Open the explain screen for `key`; it shows a loading line until the explanation is read. */
  openExplain(key: string | undefined): void {
    if (!key) return;
    if (!this.o.explain) {
      this.message = "Explain is not available here";
      return;
    }
    const screen: ExplainScreen = { key, state: "loading", top: 0, back: this.mode };
    this.explaining = screen;
    let job = this.explained.get(key);
    if (!job) {
      job = this.o.explain(key);
      this.explained.set(key, job);
      // A failed read is tried again the next time.
      job.catch(() => this.explained.delete(key));
    }
    job.then(
      (x) => {
        screen.state = "ready";
        screen.explanation = x.explanation;
        screen.tz = x.tz;
        screen.asNow = x.asNow;
        if (this.explaining === screen) this.o.redraw?.();
      },
      (err: unknown) => {
        screen.state = "error";
        screen.error = sanitize(String((err as Error)?.message ?? err), true);
        if (this.explaining === screen) this.o.redraw?.();
      },
    );
  }

  /** The explain screen's lines at the current width. */
  private explainLines(): string[] {
    const x = this.explaining!;
    if (x.state === "loading")
      return [
        "",
        compose(
          this.p,
          [[`  Reading ${sanitize(x.key, true)} from Jira: its changelog and the scope's history…`, "muted"]],
          this.width,
        ),
      ];
    if (x.state === "error")
      return [
        "",
        compose(this.p, [[`  Could not explain ${sanitize(x.key, true)}: ${x.error}`, "warn"]], this.width),
        "",
        compose(this.p, [["  Press e or Esc to go back, or e again later to retry.", "muted"]], this.width),
      ];
    return explainView(x.explanation!, this.p, { width: this.width - 2, tz: x.tz!, asNow: x.asNow }).map(
      (l) => ` ${l}`,
    );
  }

  private handleExplain(key: Key): void {
    const x = this.explaining!;
    const h = Math.max(1, this.height - 2);
    const max = Math.max(0, this.explainLines().length - h);
    const scroll = (n: number): void => {
      x.top = Math.min(max, Math.max(0, x.top + n));
    };
    if ("mouse" in key) {
      if (key.mouse === "wheelup") scroll(-3);
      else if (key.mouse === "wheeldown") scroll(3);
      return;
    }
    switch (key.name) {
      case "e":
      case "escape":
      case "q":
      case "backspace":
      case "left":
        this.explaining = null;
        this.mode = x.back;
        return;
      case "down":
      case "j":
        scroll(1);
        return;
      case "up":
      case "k":
        scroll(-1);
        return;
      case "space":
      case "pagedown":
      case "ctrl-f":
        scroll(h - 2);
        return;
      case "b":
      case "pageup":
      case "ctrl-b":
        scroll(-(h - 2));
        return;
      case "g":
      case "home":
        x.top = 0;
        return;
      case "G":
      case "end":
        x.top = max;
        return;
      case "o":
      case "enter": {
        const url = this.report.issues.find((d) => d.key === x.key)?.url ?? x.explanation?.url;
        if (url && this.o.open) {
          this.o.open(url);
          this.message = `Opening ${sanitize(x.key, true)} in the browser`;
        } else if (url) this.message = url;
        return;
      }
      default:
        return;
    }
  }

  visible(): IssueView[] {
    return this.attentionOnly ? this.all.filter((v) => v.diff.attention.length) : this.all;
  }

  private geometry(): { sideW: number; mainW: number; streamH: number; bodyH: number; split: boolean } {
    const w = this.width;
    const sideW = w >= 100 ? Math.min(46, Math.max(28, Math.round(w * 0.26))) : 0;
    const mainW = w - (sideW ? sideW + 1 : 0);
    const bodyH = Math.max(1, this.height - 2);
    return { sideW, mainW, bodyH, streamH: Math.max(1, bodyH - 1), split: this.split ?? mainW >= 96 };
  }

  private stream(): Stream {
    const g = this.geometry();
    const key = `${g.mainW}|${g.streamH}|${g.split}|${this.attentionOnly}`;
    if (this.cache?.key === key) return this.cache;
    const lines: string[] = [];
    const starts: number[] = [];
    const views = this.visible();
    const o = { width: g.mainW, split: g.split };
    lines.push(...this.riskRows(g.mainW), "");
    for (const s of this.report.summary.byScope) {
      const own = views.filter((v) => v.diff.primaryScopeId === s.scopeId);
      if (!own.length) continue;
      // The first issue starts at the top, with the risk summary, when that fits on the screen.
      const head = starts.length ? lines.length : 0;
      lines.push(scopeRule(this.p, this.report, s.scopeId, g.mainW), ...this.flowRows(s.scopeId, g.mainW), "");
      for (const v of own) {
        // Show the heading too when it and the issue's first 2 lines fit on the screen.
        starts.push(v === own[0] && lines.length - head + 2 <= g.streamH ? head : lines.length);
        lines.push(...layoutIssue(this.p, v, o), "");
      }
    }
    if (!views.length) {
      lines.push(
        "",
        this.attentionOnly ? "  No issue needs attention. Press a to show all issues." : "  No changes in this window.",
      );
    }
    this.cache = { key, lines, starts };
    return this.cache;
  }

  private maxTop(): number {
    const s = this.stream();
    const g = this.geometry();
    return Math.max(0, s.lines.length - g.streamH, s.starts[s.starts.length - 1] ?? 0);
  }

  /** The issue at the top of the screen becomes the selected one. */
  private follow(): void {
    const s = this.stream();
    let i = 0;
    while (i + 1 < s.starts.length && s.starts[i + 1]! <= this.top) i++;
    this.index = i;
  }

  scroll(n: number): void {
    this.top = Math.min(this.maxTop(), Math.max(0, this.top + n));
    this.follow();
  }

  jump(index: number): void {
    const s = this.stream();
    if (!s.starts.length) return;
    this.index = Math.min(s.starts.length - 1, Math.max(0, index));
    this.top = Math.min(this.maxTop(), s.starts[this.index]!);
  }

  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    const before = this.index;
    this.width = width;
    this.height = height;
    this.jump(before);
  }

  private sideEntries(): SideEntry[] {
    const views = this.visible();
    const entries: SideEntry[] = [];
    let index = 0;
    for (const s of this.report.summary.byScope) {
      const own = views.filter((v) => v.diff.primaryScopeId === s.scopeId);
      if (!own.length) continue;
      entries.push({ kind: "scope", text: sanitize(s.title, true) });
      for (let k = 0; k < own.length; k++) entries.push({ kind: "issue", index: index++ });
    }
    return entries;
  }

  /** Handle one key or mouse event. Returns "quit" when the viewer should close. */
  handle(key: Key): "quit" | null {
    const g = this.geometry();
    const page = Math.max(1, g.streamH - 2);
    if (this.help) {
      this.help = false;
      return null;
    }
    this.message = "";
    if (this.explaining) {
      if ("name" in key && key.name === "ctrl-c") return "quit";
      this.handleExplain(key);
      return null;
    }
    if ("name" in key && key.name === "e") {
      if (this.mode === "board") {
        const c = this.boardStream().nav[this.cardIndex()];
        this.openExplain(c?.key);
      } else this.openExplain(this.visible()[this.index]?.diff.key);
      return null;
    }
    if ("name" in key && key.name === "v") {
      this.toggleMode();
      return null;
    }
    if (this.mode === "board") {
      const r = this.handleBoard(key);
      if (r !== undefined) return r;
    }
    if ("mouse" in key) {
      if (key.mouse === "wheelup") this.scroll(-3);
      else if (key.mouse === "wheeldown") this.scroll(3);
      else if (key.x < g.sideW && key.y >= 1 && key.y <= g.bodyH) {
        const entry = this.sideEntries()[this.sideTop + key.y - 1];
        if (entry?.kind === "issue") this.jump(entry.index);
      }
      return null;
    }
    switch (key.name) {
      case "q":
      case "Q":
      case "escape":
      case "ctrl-c":
        return "quit";
      case "?":
        this.help = true;
        break;
      case "down":
      case "j":
        this.scroll(1);
        break;
      case "up":
      case "k":
        this.scroll(-1);
        break;
      case "space":
      case "pagedown":
      case "ctrl-f":
        this.scroll(page);
        break;
      case "b":
      case "pageup":
      case "ctrl-b":
        this.scroll(-page);
        break;
      case "ctrl-d":
        this.scroll(Math.ceil(page / 2));
        break;
      case "ctrl-u":
        this.scroll(-Math.ceil(page / 2));
        break;
      case "n":
      case "right":
      case "tab":
      case "]":
        this.jump(this.index + 1);
        break;
      case "p":
      case "left":
      case "backtab":
      case "[":
        this.jump(this.index - 1);
        break;
      case "g":
      case "home":
        this.jump(0);
        break;
      case "G":
      case "end":
        this.jump(Number.MAX_SAFE_INTEGER);
        break;
      case "s":
        this.split = !g.split;
        this.jump(this.index);
        this.message = this.split ? "Side by side" : "Before above after";
        break;
      case "a": {
        this.attentionOnly = !this.attentionOnly;
        this.index = 0;
        this.top = 0;
        this.cardId = null;
        this.boardTop = 0;
        if (this.mode === "board") this.selectCard(0);
        this.message = this.attentionOnly
          ? `${plural(this.report.summary.attention, "issue")} need${this.report.summary.attention === 1 ? "s" : ""} attention`
          : "All issues";
        break;
      }
      case "o":
      case "enter": {
        const v = this.visible()[this.index];
        if (v && this.o.open) {
          this.o.open(v.diff.url);
          this.message = `Opening ${v.diff.key} in the browser`;
        } else if (v) {
          this.message = v.diff.url;
        }
        break;
      }
      default:
        break;
    }
    return null;
  }

  private topBar(): string {
    const r = this.report;
    const tz = r.window.timezone;
    const scopes = r.scopes.map((s) => s.title).join(", ");
    const window = `${formatDateTime(r.window.since, tz)} → ${formatDateTime(r.window.until, tz)} (${formatDuration(r.window.until - r.window.since)}${r.clock ? ` calendar; ${workingShort(r.clock)}` : ""})`;
    const right = ` ${plural(r.summary.issues, "issue")} · ${r.summary.attention} need attention `;
    const tab = (name: string, mode: ViewMode): Part =>
      this.mode === mode ? [`[${name}]`, "selKey"] : [` ${name} `, "bar"];
    const left: Part[] = [
      [" jiradiff ", "barBold"],
      tab("Diff", "diff"),
      tab("Board", "board"),
      ["  ", "bar"],
      [window, "bar"],
      ["  ", "bar"],
      [sanitize(scopes, true), "bar"],
    ];
    const leftW = left.reduce((n, [t]) => n + strWidth(t), 0);
    const room = this.width - strWidth(right);
    if (leftW > room)
      return compose(this.p, [...left.slice(0, 5), ["", "bar"]], room, "bar") + this.p.paint(right, "bar");
    return compose(this.p, left, room, "bar") + this.p.paint(right, "bar");
  }

  private footer(): string {
    if (this.mode === "board") {
      const nav = this.boardStream().nav;
      const i = this.cardIndex();
      const pos = i >= 0 ? ` ${nav[i]!.key}  ${i + 1}/${nav.length} ` : " ";
      const hint =
        " ←→ column  ↑↓ card  Enter changes  e explain  v diff view  j/k scroll  a attention  o open  ? help  q quit";
      const left: Part = this.message ? [` ${this.message}`, "warn"] : [hint, "muted"];
      return compose(this.p, [left], this.width - strWidth(pos)) + this.p.paint(pos, "bar");
    }
    const views = this.visible();
    const v = views[this.index];
    const s = this.stream();
    const g = this.geometry();
    const pct =
      s.lines.length <= g.streamH ? 100 : Math.min(100, Math.round(((this.top + g.streamH) / s.lines.length) * 100));
    const pos = v ? ` ${v.diff.key}  ${this.index + 1}/${views.length}  ${pct}% ` : " ";
    const hint = " ↓↑ scroll  n/p issue  e explain  s layout  a attention  o open  ? help  q quit";
    const left: Part = this.message ? [` ${this.message}`, "warn"] : [hint, "muted"];
    return compose(this.p, [left], this.width - strWidth(pos)) + this.p.paint(pos, "bar");
  }

  private sideLines(rows: number, width: number): string[] {
    const entries = this.sideEntries();
    const sel = entries.findIndex((e) => e.kind === "issue" && e.index === this.index);
    if (sel >= 0) {
      if (sel < this.sideTop + 1) this.sideTop = Math.max(0, sel - 1);
      if (sel >= this.sideTop + rows) this.sideTop = sel - rows + 1;
    }
    this.sideTop = Math.max(0, Math.min(this.sideTop, Math.max(0, entries.length - rows)));
    const views = this.visible();
    const out: string[] = [];
    for (let k = 0; k < rows; k++) {
      const e = entries[this.sideTop + k];
      if (!e) {
        out.push(" ".repeat(width));
      } else if (e.kind === "scope") {
        out.push(compose(this.p, [[` ${e.text}`, "muted"]], width));
      } else {
        const v = views[e.index]!;
        const on = e.index === this.index ? "sel" : undefined;
        const attn = v.diff.attention.length ? ` !${v.diff.attention.length}` : "";
        const head = `${v.letter} ${v.diff.key} `;
        const summaryW = Math.max(0, width - 2 - strWidth(head) - strWidth(attn));
        out.push(
          compose(
            this.p,
            [
              [on ? (this.p.on ? "▌" : ">") : " ", on ? "selBar" : null],
              [" ", null, on],
              [`${v.letter} `, LETTER_ROLE[v.letter], on],
              [`${v.diff.key} `, on ? "sel" : "bold", on],
              [fit(sanitize(v.diff.summary, true), summaryW), on ? "sel" : "muted", on],
              [attn, "attn", on],
            ],
            width,
            on ?? null,
          ),
        );
      }
    }
    return out;
  }

  /** The risk summary (see risksummary.ts), each line wrapped beside its label, wrapped parts behind a bar. */
  private riskRows(width: number): string[] {
    const lines = this.report.summary.risk;
    const w = Math.max(0, ...lines.map((l) => l.label.length));
    return lines.flatMap((l) => {
      const role = l.level === "attention" ? "warn" : l.level === "unknown" ? "muted" : "text";
      return wrapSegs([{ text: sanitize(l.text, true) }], Math.max(1, width - w - 4)).map((segs, k) =>
        compose(
          this.p,
          [
            // A wrapped line starts at a bar, so that Jira text cannot start a line of its own.
            k ? [`  ${"".padEnd(w)}│ `, "muted"] : [`  ${sanitize(l.label, true).padEnd(w)}  `, "bold"],
            [segs.map((x) => x.text).join(""), role],
          ],
          width,
        ),
      );
    });
  }

  /** The flow lines of a scope (usual time per column, quick passes), wrapped and dimmed. */
  private flowRows(scopeId: string | undefined, width: number): string[] {
    const clock = this.report.clock ? [{ label: "Durations", text: this.report.clock.text }] : [];
    return [...clock, ...flowLines(this.report, scopeId)].flatMap((l: FlowLine) =>
      wrapSegs([{ text: sanitize(`${l.label}  ${l.text}`, true) }], Math.max(1, width - 2)).map((segs) =>
        compose(
          this.p,
          [[`  ${segs.map((x) => x.text).join("")}`, l.tone === "attention" ? "warn" : l.tone ? "text" : "muted"]],
          width,
        ),
      ),
    );
  }

  private helpLines(rows: number, width: number): string[] {
    const keyW = Math.max(...HELP.map(([k]) => strWidth(k))) + 4;
    const lines = [
      compose(this.p, [["  Keys", "bold"]], width),
      "",
      ...HELP.map(([k, d]) =>
        compose(
          this.p,
          [
            [`  ${k}`.padEnd(keyW), "hunk"],
            [d, null],
          ],
          width,
        ),
      ),
      "",
      compose(
        this.p,
        [
          [
            "  Letters in the list: N new issue · M changed · J joined a scope · L left a scope · S stalled, no change · T slow for its column, no change · D due date at risk, no change · !n needs attention",
            "muted",
          ],
        ],
        width,
      ),
      compose(
        this.p,
        [["  Left side: value at the start of the window (before). Right side: value at the end (after).", "muted"]],
        width,
      ),
      ...(this.report.flow?.length ? ["", ...this.flowRows(undefined, width)] : []),
    ];
    return Array.from({ length: rows }, (_, k) => lines[k] ?? " ".repeat(width));
  }

  /** The whole screen: `height` lines of exactly `width` columns. */
  frame(width: number, height: number): string[] {
    this.resize(width, height);
    if (this.explaining) {
      const x = this.explaining;
      const lines = this.explainLines();
      const h = Math.max(1, height - 2);
      x.top = Math.min(x.top, Math.max(0, lines.length - h));
      const body = Array.from({ length: h }, (_, k) => fitPainted(lines[x.top + k] ?? "", width));
      const title = compose(
        this.p,
        [
          [" jiradiff ", "barBold"],
          [`[Explain ${sanitize(x.key, true)}]`, "selKey"],
          ["  where the time went in the current cycle", "bar"],
        ],
        width,
        "bar",
      );
      const pct = lines.length <= h ? 100 : Math.min(100, Math.round(((x.top + h) / lines.length) * 100));
      const pos = ` ${sanitize(x.key, true)}  ${pct}% `;
      const left: Part = this.message
        ? [` ${this.message}`, "warn"]
        : [" e/Esc back  ↓↑ j/k scroll  Space/b page  o open  Ctrl-c quit", "muted"];
      const foot = compose(this.p, [left], width - strWidth(pos)) + this.p.paint(pos, "bar");
      return [title, ...body, foot];
    }
    if (this.mode === "board") {
      if (this.cardIndex() < 0) this.selectCard(0);
      const s = this.boardStream();
      const h = this.boardStreamH();
      this.boardScroll(0);
      const body = this.help
        ? this.helpLines(h + 1, width)
        : [
            boardLegend(this.p, width, hasDueMark(this.report)),
            ...Array.from({ length: h }, (_, k) => s.lines[this.boardTop + k] || " ".repeat(width)),
          ];
      return [this.topBar(), ...body, this.footer()];
    }
    const g = this.geometry();
    const s = this.stream();
    this.top = Math.min(this.top, this.maxTop());
    const main = this.help
      ? this.helpLines(g.bodyH, g.mainW)
      : [
          columnHeader(this.p, this.report, { width: g.mainW, split: g.split }),
          ...Array.from({ length: g.streamH }, (_, k) => s.lines[this.top + k] ?? " ".repeat(g.mainW)),
        ].map((l) => (l === "" ? " ".repeat(g.mainW) : l));
    const side = g.sideW ? this.sideLines(g.bodyH, g.sideW) : [];
    const divider = this.p.paint("│", "muted");
    const body = main.map((l, k) => (g.sideW ? `${side[k]}${divider}${l}` : l));
    return [this.topBar(), ...body, this.footer()];
  }
}

/** A painted line cut or padded to exactly `width` columns, keeping its colour codes. */
export function fitPainted(line: string, width: number): string {
  let out = "";
  let used = 0;
  for (const m of line.matchAll(/\x1b\[[0-9;]*m|[^\x1b]/gu)) {
    const t = m[0];
    if (t.startsWith("\x1b")) {
      out += t;
      continue;
    }
    const w = strWidth(t);
    if (used + w > width) break;
    out += t;
    used += w;
  }
  // A reset only after colour, so a plain line stays plain.
  return `${out}${out.includes("\x1b[") ? "\x1b[0m" : ""}${" ".repeat(Math.max(0, width - used))}`;
}

/** True on Windows Subsystem for Linux: its kernel names Microsoft, and WSL sets WSL_DISTRO_NAME. */
export function isWsl(release: string = osRelease(), env: NodeJS.ProcessEnv = process.env): boolean {
  return /microsoft/i.test(release) || Boolean(env.WSL_DISTRO_NAME);
}

/**
 * The commands that can open a link, best first. On WSL, xdg-open is often not installed and a Linux
 * browser is rarely set up, so the link goes to the Windows browser: through wslview (wslu) if present,
 * else through explorer.exe, also by its full path for when the Windows PATH is not appended.
 */
export function browserCommands(
  url: string,
  platform: NodeJS.Platform = process.platform,
  wsl: boolean = isWsl(),
): [string, string[]][] {
  if (platform === "darwin") return [["open", [url]]];
  if (platform === "win32") return [["cmd", ["/c", "start", "", url]]];
  const xdg: [string, string[]] = ["xdg-open", [url]];
  if (!wsl) return [xdg];
  return [["wslview", [url]], ["explorer.exe", [url]], ["/mnt/c/Windows/explorer.exe", [url]], xdg];
}

/** Open a link with the first browser opener that starts; `onError` runs if none does. */
export function openUrl(url: string, onError: () => void, commands: [string, string[]][] = browserCommands(url)): void {
  const [first, ...rest] = commands;
  if (!first) {
    onError();
    return;
  }
  const next = (): void => openUrl(url, onError, rest);
  try {
    const child = spawn(first[0], first[1], { stdio: "ignore", detached: true });
    child.once("error", next);
    child.unref();
  } catch {
    next();
  }
}

/** Run the viewer until the user quits. Restores the terminal on exit, also after an error. */
export async function runViewer(report: Report, p: Painter, o: Omit<ViewerOptions, "open" | "redraw">): Promise<void> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  let viewer: Viewer;
  const draw = (): void => {
    const lines = viewer.frame(stdout.columns || 100, stdout.rows || 30);
    stdout.write(`\x1b[?2026h${lines.map((l, k) => `\x1b[${k + 1};1H${l}\x1b[0m`).join("")}\x1b[?2026l`);
  };
  viewer = new Viewer(report, p, {
    ...o,
    redraw: () => draw(),
    open: (url) =>
      openUrl(url, () => {
        viewer.message = `No browser here. Link: ${url}`;
        draw();
      }),
  });

  const restore = (): void => {
    stdout.write("\x1b[?1000l\x1b[?1006l\x1b[0m\x1b[?25h\x1b[?1049l");
    if (stdin.isTTY) stdin.setRawMode(false);
  };
  process.once("exit", restore);
  stdout.write("\x1b[?1049h\x1b[?25l\x1b[?1000h\x1b[?1006h\x1b[2J");
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();

  await new Promise<void>((resolve, reject) => {
    const done = (err?: unknown): void => {
      stdin.off("data", onData);
      stdout.off("resize", draw);
      process.off("SIGWINCH", draw);
      process.off("SIGTERM", onTerm);
      stdin.pause();
      restore();
      process.off("exit", restore);
      if (err) reject(err);
      else resolve();
    };
    const onData = (data: string | Buffer): void => {
      try {
        for (const key of parseKeys(String(data))) {
          if (viewer.handle(key) === "quit") {
            done();
            return;
          }
        }
        draw();
      } catch (err) {
        done(err);
      }
    };
    const onTerm = (): void => done();
    stdin.on("data", onData);
    stdout.on("resize", draw);
    process.on("SIGWINCH", draw);
    process.on("SIGTERM", onTerm);
    try {
      draw();
    } catch (err) {
      done(err);
    }
  });
}
