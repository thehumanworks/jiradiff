// Interactive viewer for `jiradiff ui`: the issues on the left, grouped by scope, and one
// scrolling stream of their visual diffs on the right. Read-only: it never writes to Jira.

import { spawn } from "node:child_process";
import type { Report } from "./report.ts";
import { fit, sanitize, strWidth, type Painter } from "./render/ansi.ts";
import { plural } from "./render/common.ts";
import { LETTER_ROLE, columnHeader, compose, issueView, layoutIssue, scopeRule, type IssueView, type Part, type ViewOptions } from "./render/visual.ts";
import { formatDateTime, formatDuration } from "./time.ts";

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
  ["s", "Side by side, or before above after"],
  ["a", "Only issues that need attention (again: all)"],
  ["o  Enter", "Open the issue in the browser"],
  ["Mouse", "Wheel scrolls; click an issue in the list to go to it"],
  ["?", "This help (any key closes it)"],
  ["q  Esc", "Quit"],
];

interface Stream {
  key: string;
  lines: string[];
  /** First stream line of each visible issue. */
  starts: number[];
}

type SideEntry = { kind: "scope"; text: string } | { kind: "issue"; index: number };

export interface ViewerOptions extends ViewOptions {
  /** Side by side (true), before above after (false), or chosen from the width (null). */
  split: boolean | null;
  /** Called to open an issue; may report failure later through `viewer.message`. */
  open?: (url: string) => void;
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
  readonly report: Report;
  readonly p: Painter;
  readonly o: ViewerOptions;

  constructor(report: Report, p: Painter, o: ViewerOptions) {
    this.report = report;
    this.p = p;
    this.o = o;
    this.split = o.split;
    this.all = report.issues.map((d) => issueView(d, report, o));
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
    const key = `${g.mainW}|${g.split}|${this.attentionOnly}`;
    if (this.cache?.key === key) return this.cache;
    const lines: string[] = [];
    const starts: number[] = [];
    const views = this.visible();
    const o = { width: g.mainW, split: g.split };
    for (const s of this.report.summary.byScope) {
      const own = views.filter((v) => v.diff.primaryScopeId === s.scopeId);
      if (!own.length) continue;
      lines.push(scopeRule(this.p, this.report, s.scopeId, g.mainW), "");
      for (const v of own) {
        starts.push(lines.length);
        lines.push(...layoutIssue(this.p, v, o), "");
      }
    }
    if (!views.length) {
      lines.push("", this.attentionOnly ? "  No issue needs attention. Press a to show all issues." : "  No changes in this window.");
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
        const n = this.visible().length;
        this.index = 0;
        this.top = 0;
        this.message = this.attentionOnly ? `${plural(n, "issue")} need${n === 1 ? "s" : ""} attention` : "All issues";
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
    const window = `${formatDateTime(r.window.since, tz)} → ${formatDateTime(r.window.until, tz)} (${formatDuration(r.window.until - r.window.since)})`;
    const right = ` ${plural(r.summary.issues, "issue")} · ${r.summary.attention} need attention `;
    const left: Part[] = [[" jiradiff ", "barBold"], [" ", "bar"], [window, "bar"], ["  ", "bar"], [sanitize(scopes, true), "bar"]];
    const leftW = left.reduce((n, [t]) => n + strWidth(t), 0);
    const room = this.width - strWidth(right);
    if (leftW > room) return compose(this.p, [...left.slice(0, 3), ["", "bar"]], room, "bar") + this.p.paint(right, "bar");
    return compose(this.p, left, room, "bar") + this.p.paint(right, "bar");
  }

  private footer(): string {
    const views = this.visible();
    const v = views[this.index];
    const s = this.stream();
    const g = this.geometry();
    const pct = s.lines.length <= g.streamH ? 100 : Math.min(100, Math.round(((this.top + g.streamH) / s.lines.length) * 100));
    const pos = v ? ` ${v.diff.key}  ${this.index + 1}/${views.length}  ${pct}% ` : " ";
    const hint = " ↓↑ scroll  n/p issue  s layout  a attention  o open  ? help  q quit";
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

  private helpLines(rows: number, width: number): string[] {
    const keyW = Math.max(...HELP.map(([k]) => strWidth(k))) + 3;
    const lines = [
      compose(this.p, [["  Keys", "bold"]], width),
      "",
      ...HELP.map(([k, d]) => compose(this.p, [[`  ${k}`.padEnd(keyW), "hunk"], [d, null]], width)),
      "",
      compose(this.p, [["  Letters in the list: N new issue · M changed · J joined a scope · L left a scope · !n needs attention", "muted"]], width),
      compose(this.p, [["  Left side: value at the start of the window (before). Right side: value at the end (after).", "muted"]], width),
    ];
    return Array.from({ length: rows }, (_, k) => lines[k] ?? " ".repeat(width));
  }

  /** The whole screen: `height` lines of exactly `width` columns. */
  frame(width: number, height: number): string[] {
    this.resize(width, height);
    const g = this.geometry();
    const s = this.stream();
    this.top = Math.min(this.top, this.maxTop());
    const main = this.help
      ? this.helpLines(g.bodyH, g.mainW)
      : [columnHeader(this.p, this.report, { width: g.mainW, split: g.split }), ...Array.from({ length: g.streamH }, (_, k) => s.lines[this.top + k] ?? " ".repeat(g.mainW))].map(
          (l) => (l === "" ? " ".repeat(g.mainW) : l),
        );
    const side = g.sideW ? this.sideLines(g.bodyH, g.sideW) : [];
    const divider = this.p.paint("│", "muted");
    const body = main.map((l, k) => (g.sideW ? `${side[k]}${divider}${l}` : l));
    return [this.topBar(), ...body, this.footer()];
  }
}

/** Open a link with the system's browser opener; `onError` runs if there is none. */
export function openUrl(url: string, onError: () => void): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true });
    child.on("error", onError);
    child.unref();
  } catch {
    onError();
  }
}

/** Run the viewer until the user quits. Restores the terminal on exit, also after an error. */
export async function runViewer(report: Report, p: Painter, o: Omit<ViewerOptions, "open">): Promise<void> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  let viewer: Viewer;
  const draw = (): void => {
    const lines = viewer.frame(stdout.columns || 100, stdout.rows || 30);
    stdout.write(`\x1b[?2026h${lines.map((l, k) => `\x1b[${k + 1};1H${l}\x1b[0m`).join("")}\x1b[?2026l`);
  };
  viewer = new Viewer(report, p, {
    ...o,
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
