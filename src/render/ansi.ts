// Terminal styling for the visual views: colour depth, light and dark themes, display width,
// wrapping, and removal of control characters from Jira text.

import type { Seg } from "../textdiff.ts";

export type Depth = "none" | "basic" | "256" | "truecolor";
export type ThemeName = "dark" | "light";
export type ColorMode = "auto" | "always" | "never";

type Env = Record<string, string | undefined>;

/** Colour support of the terminal. `always` forces colour into pipes (for `less -R`). */
export function detectDepth(mode: ColorMode, isTTY: boolean, env: Env = process.env): Depth {
  if (mode === "never") return "none";
  if (mode === "auto" && (!isTTY || env.NO_COLOR || env.TERM === "dumb")) return "none";
  const ct = (env.COLORTERM ?? "").toLowerCase();
  if (ct === "truecolor" || ct === "24bit") return "truecolor";
  if (env.WT_SESSION || ["iTerm.app", "vscode", "WezTerm", "ghostty"].includes(env.TERM_PROGRAM ?? ""))
    return "truecolor";
  if ((env.TERM ?? "").includes("256") || env.TERM_PROGRAM === "Apple_Terminal") return "256";
  return mode === "always" ? "256" : "basic";
}

/** Light or dark background. COLORFGBG ("15;0") is set by some terminals; its last number is the background. */
export function detectTheme(flag: string | undefined, env: Env = process.env): ThemeName {
  const v = (flag ?? env.JIRADIFF_THEME ?? "").toLowerCase();
  if (v === "light" || v === "dark") return v;
  const bg = Number((env.COLORFGBG ?? "").split(";").pop());
  return bg === 7 || bg === 15 ? "light" : "dark";
}

export type Role =
  | "text"
  | "bold"
  | "muted"
  | "del"
  | "delEm"
  | "delSign"
  | "delNo"
  | "add"
  | "addEm"
  | "addSign"
  | "addNo"
  | "ctxNo"
  | "empty"
  | "filler"
  | "hunk"
  | "head"
  | "headKey"
  | "headMuted"
  | "letterN"
  | "letterM"
  | "letterJ"
  | "letterL"
  | "attn"
  | "note"
  | "noteTitle"
  | "scope"
  | "bar"
  | "barBold"
  | "sel"
  | "selBar"
  | "before"
  | "after"
  | "warn"
  | "selKey"
  | "heat0"
  | "heat1"
  | "heat2"
  | "heat3"
  | "heat4"
  | "cond";

interface Style {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  reverse?: boolean;
}

const DARK: Record<Role, Style> = {
  text: {},
  bold: { bold: true },
  muted: { fg: "#7d8590" },
  del: { fg: "#e6edf3", bg: "#3c1f23" },
  delEm: { fg: "#ffffff", bg: "#7a2a31", bold: true },
  delSign: { fg: "#f85149", bg: "#3c1f23", bold: true },
  delNo: { fg: "#d6818a", bg: "#3c1f23" },
  add: { fg: "#e6edf3", bg: "#1c3a28" },
  addEm: { fg: "#ffffff", bg: "#2b6b3e", bold: true },
  addSign: { fg: "#3fb950", bg: "#1c3a28", bold: true },
  addNo: { fg: "#7fc792", bg: "#1c3a28" },
  ctxNo: { fg: "#6e7681" },
  empty: { fg: "#6e7681" },
  filler: { bg: "#1a1e24" },
  hunk: { fg: "#79c0ff" },
  head: { fg: "#e6edf3", bg: "#262c36" },
  headKey: { fg: "#ffffff", bg: "#262c36", bold: true },
  headMuted: { fg: "#9198a1", bg: "#262c36" },
  letterN: { fg: "#3fb950", bold: true },
  letterM: { fg: "#d29922", bold: true },
  letterJ: { fg: "#58a6ff", bold: true },
  letterL: { fg: "#bc8cff", bold: true },
  attn: { fg: "#f0b429", bold: true },
  note: { fg: "#d29922" },
  noteTitle: { fg: "#f0b429", bold: true },
  scope: { fg: "#e6edf3", bold: true },
  bar: { fg: "#c9d1d9", bg: "#30363d" },
  barBold: { fg: "#ffffff", bg: "#30363d", bold: true },
  sel: { fg: "#ffffff", bg: "#30363d" },
  selBar: { fg: "#f0b429", bg: "#30363d" },
  before: { fg: "#f85149", bold: true },
  after: { fg: "#3fb950", bold: true },
  warn: { fg: "#d29922" },
  selKey: { fg: "#0d1117", bg: "#f0b429", bold: true },
  // Heat (explain timeline): grey for columns that are not in progress, then share of the elapsed time.
  heat0: { fg: "#545d68" },
  heat1: { fg: "#6b4423" },
  heat2: { fg: "#a85a24" },
  heat3: { fg: "#e8742c" },
  heat4: { fg: "#ffa657" },
  cond: { fg: "#bc8cff" },
};

const LIGHT: Record<Role, Style> = {
  ...DARK,
  muted: { fg: "#59636e" },
  del: { fg: "#1f2328", bg: "#ffebe9" },
  delEm: { fg: "#1f2328", bg: "#ffb8b5", bold: true },
  delSign: { fg: "#cf222e", bg: "#ffebe9", bold: true },
  delNo: { fg: "#a4303a", bg: "#ffebe9" },
  add: { fg: "#1f2328", bg: "#dafbe1" },
  addEm: { fg: "#1f2328", bg: "#a6eebb", bold: true },
  addSign: { fg: "#1a7f37", bg: "#dafbe1", bold: true },
  addNo: { fg: "#2d6a3e", bg: "#dafbe1" },
  ctxNo: { fg: "#8c959f" },
  empty: { fg: "#8c959f" },
  filler: { bg: "#f3f4f6" },
  hunk: { fg: "#0969da" },
  head: { fg: "#1f2328", bg: "#e6eaef" },
  headKey: { fg: "#000000", bg: "#e6eaef", bold: true },
  headMuted: { fg: "#59636e", bg: "#e6eaef" },
  letterN: { fg: "#1a7f37", bold: true },
  letterM: { fg: "#9a6700", bold: true },
  letterJ: { fg: "#0969da", bold: true },
  letterL: { fg: "#8250df", bold: true },
  attn: { fg: "#bc4c00", bold: true },
  note: { fg: "#9a6700" },
  noteTitle: { fg: "#bc4c00", bold: true },
  scope: { fg: "#1f2328", bold: true },
  bar: { fg: "#1f2328", bg: "#d1d9e0" },
  barBold: { fg: "#000000", bg: "#d1d9e0", bold: true },
  sel: { fg: "#000000", bg: "#d1d9e0" },
  selBar: { fg: "#bc4c00", bg: "#d1d9e0" },
  before: { fg: "#cf222e", bold: true },
  after: { fg: "#1a7f37", bold: true },
  warn: { fg: "#9a6700" },
  selKey: { fg: "#ffffff", bg: "#bc4c00", bold: true },
  heat0: { fg: "#b8bfc7" },
  heat1: { fg: "#f8cfa6" },
  heat2: { fg: "#f0a060" },
  heat3: { fg: "#d9622b" },
  heat4: { fg: "#9c2f00" },
  cond: { fg: "#8250df" },
};

/** Terminals with 8/16 colours: no backgrounds except reverse video for changed words. */
const BASIC: Partial<Record<Role, string>> = {
  bold: "1",
  muted: "90",
  del: "31",
  delEm: "31;1;7",
  delSign: "31;1",
  delNo: "31",
  add: "32",
  addEm: "32;1;7",
  addSign: "32;1",
  addNo: "32",
  ctxNo: "90",
  empty: "90",
  hunk: "36",
  head: "1",
  headKey: "1",
  headMuted: "90",
  letterN: "32;1",
  letterM: "33;1",
  letterJ: "34;1",
  letterL: "35;1",
  attn: "33;1",
  note: "33",
  noteTitle: "33;1",
  scope: "1",
  bar: "7",
  barBold: "7;1",
  sel: "7",
  selBar: "33;7",
  before: "31;1",
  after: "32;1",
  warn: "33",
  selKey: "30;43;1",
  heat0: "90",
  heat1: "33",
  heat2: "33;1",
  heat3: "31",
  heat4: "31;1",
  cond: "35",
};

function rgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Nearest colour in the xterm 256-colour palette (6×6×6 cube or grey ramp). */
export function to256(hex: string): number {
  const [r, g, b] = rgb(hex);
  const level = (v: number): number => (v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40));
  const steps = [0, 95, 135, 175, 215, 255];
  const [cr, cg, cb] = [level(r), level(g), level(b)];
  const cube = 16 + 36 * cr + 6 * cg + cb;
  const cubeDist = (steps[cr]! - r) ** 2 + (steps[cg]! - g) ** 2 + (steps[cb]! - b) ** 2;
  const avg = Math.round((r + g + b) / 3);
  const gi = avg > 238 ? 23 : Math.max(0, Math.round((avg - 8) / 10));
  const gv = 8 + gi * 10;
  const greyDist = (gv - r) ** 2 + (gv - g) ** 2 + (gv - b) ** 2;
  return greyDist < cubeDist ? 232 + gi : cube;
}

function sgr(style: Style, depth: Depth): string {
  const codes: string[] = [];
  if (style.bold) codes.push("1");
  if (style.dim) codes.push("2");
  if (style.reverse) codes.push("7");
  const color = (hex: string, base: 38 | 48): string => {
    if (depth === "truecolor") return `${base};2;${rgb(hex).join(";")}`;
    return `${base};5;${to256(hex)}`;
  };
  if (style.fg) codes.push(color(style.fg, 38));
  if (style.bg) codes.push(color(style.bg, 48));
  return codes.join(";");
}

export class Painter {
  readonly depth: Depth;
  readonly theme: ThemeName;
  private readonly styles: Record<Role, Style>;
  private readonly codes = new Map<string, string>();

  constructor(depth: Depth, theme: ThemeName = "dark") {
    this.depth = depth;
    this.theme = theme;
    this.styles = theme === "light" ? LIGHT : DARK;
  }

  private code(role: Role, on: Role | undefined): string {
    const key = on ? `${role}/${on}` : role;
    let c = this.codes.get(key);
    if (c === undefined) {
      if (this.depth === "none") c = "";
      else if (this.depth === "basic") c = [BASIC[role], on ? BASIC[on] : undefined].filter(Boolean).join(";");
      else
        c = sgr(
          on ? { ...this.styles[role], bg: this.styles[on].bg ?? this.styles[role].bg } : this.styles[role],
          this.depth,
        );
      this.codes.set(key, c);
    }
    return c;
  }

  get on(): boolean {
    return this.depth !== "none";
  }

  /** True when this depth paints backgrounds (row colours), so signs and bars can be quieter. */
  get backgrounds(): boolean {
    return this.depth === "256" || this.depth === "truecolor";
  }

  /** `text` in the colours of `role`, on the background of `on` when given. */
  paint(text: string, role: Role, on?: Role): string {
    const code = this.code(role, on);
    if (!code || !text) return text;
    return `\x1b[${code}m${text}\x1b[0m`;
  }
}

// ---------------------------------------------------------------------------------------------
// Display width

/** Columns a code point takes in a terminal: 0 for combining marks, 2 for wide CJK and emoji. */
export function charWidth(cp: number): number {
  if (cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0x2060 || cp === 0xfeff) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  )
    return 0;
  if (cp >= 0xe0100 && cp <= 0xe01ef) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function strWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch.codePointAt(0)!);
  return w;
}

/** Cut `s` to at most `w` columns, ending with "…" when cut. */
export function clip(s: string, w: number): string {
  if (w <= 0) return "";
  if (strWidth(s) <= w) return s;
  let out = "";
  let used = 0;
  for (const ch of s) {
    const cw = charWidth(ch.codePointAt(0)!);
    if (used + cw > w - 1) break;
    out += ch;
    used += cw;
  }
  return `${out}…`;
}

/** Exactly `w` columns: cut with "…" or padded with spaces. */
export function fit(s: string, w: number): string {
  const c = clip(s, w);
  return c + " ".repeat(Math.max(0, w - strWidth(c)));
}

/**
 * Characters that reorder or hide text without showing: bidi controls (U+061C, U+200E/F,
 * U+202A–E, U+2066–9), zero-width space, word joiner and invisible operators (U+200B,
 * U+2060–4), U+180E, U+FEFF and interlinear annotation (U+FFF9–B). Zero-width joiner and
 * non-joiner (U+200C/D) stay: emoji and some scripts need them, and they hide nothing.
 */
const INVISIBLE = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\u180e\ufeff\ufff9-\ufffb]/gu;
// Tag characters (U+E0000–7F), which can spell text no one sees, except in the three RGI
// subdivision flags (England, Scotland, Wales).
const TAGS =
  /(\u{1f3f4}\u{e0067}\u{e0062}(?:\u{e0065}\u{e006e}\u{e0067}|\u{e0073}\u{e0063}\u{e0074}|\u{e0077}\u{e006c}\u{e0073})\u{e007f})|[\u{e0000}-\u{e007f}]/gu;

/**
 * Remove what could break or take over the terminal: escape sequences, control characters and
 * characters that reorder or hide text (INVISIBLE, TAGS). An escape string that is not ended
 * stops at the line break, so it cannot take the lines after it. Tabs become two spaces; CR, CR LF, NEL
 * (U+0085) and U+2028/9 become line breaks. With `oneLine`, line breaks become spaces too.
 */
export function sanitize(s: string, oneLine = false): string {
  let t = s
    // OSC, DCS, SOS, PM and APC strings, to BEL or ST (or the end of the line).
    .replace(/\x1b[\]PX^_][^\x07\x1b\n\r\x85\u2028\u2029]*(?:\x07|\x1b\\)?/g, "")
    .replace(/\x1b\[[0-9;?<=>]*[ -/]*[@-~]/g, "")
    // Other escape sequences: ESC, intermediates, a final byte.
    .replace(/\x1b[ -/]*[0-~]/g, "")
    .replace(/\r\n?|[\x85\u2028\u2029]/g, "\n")
    .replace(/\t/g, "  ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(INVISIBLE, "")
    .replace(TAGS, (_m, flag: string | undefined) => flag ?? "");
  if (oneLine) t = t.replace(/\s*\n\s*/g, " ");
  return t;
}

/** Break styled text into lines of at most `width` columns, at spaces where possible. */
export function wrapSegs(segs: Seg[], width: number): Seg[][] {
  const w = Math.max(1, width);
  const lines: Seg[][] = [[]];
  let used = 0;
  const push = (text: string, em: boolean | undefined): void => {
    const line = lines[lines.length - 1]!;
    const last = line[line.length - 1];
    if (last && Boolean(last.em) === Boolean(em)) last.text += text;
    else line.push({ text, em });
    used += strWidth(text);
  };
  const newLine = (): void => {
    // Spaces at a line break are not shown.
    const line = lines[lines.length - 1]!;
    const last = line[line.length - 1];
    if (last && /\s$/.test(last.text)) {
      last.text = last.text.trimEnd();
      if (!last.text) line.pop();
    }
    lines.push([]);
    used = 0;
  };
  for (const seg of segs) {
    for (const part of seg.text.split("\n").flatMap((p, i) => (i ? ["\n", p] : [p]))) {
      if (part === "\n") {
        newLine();
        continue;
      }
      for (const token of part.match(/\s+|\S+/g) ?? []) {
        const tw = strWidth(token);
        if (used + tw <= w) {
          push(token, seg.em);
          continue;
        }
        if (/^\s+$/.test(token)) {
          newLine();
          continue;
        }
        if (tw <= w && used > 0) {
          newLine();
          push(token, seg.em);
          continue;
        }
        // A word longer than the line: break it.
        for (const ch of token) {
          const cw = charWidth(ch.codePointAt(0)!);
          if (used + cw > w) newLine();
          push(ch, seg.em);
        }
      }
    }
  }
  return lines;
}
