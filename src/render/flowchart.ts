// Cards per column per day drawn for a terminal (`jiradiff flow`): small multiples, one row of
// bars per in-progress column on one shared scale, two lines high (16 steps), a cell per day or
// per few days to fit the width; then a row of arrivals per cell for the columns whose counts are
// not kept (To Do, Done); then the findings. It reads without colour (the glyphs carry it), and the
// light theme only changes the colours. Drawn for 60 to 160 columns.

import { type ColumnFlow, chartNotes, unknownWords } from "../columnflow.ts";
import { formatDateTime } from "../time.ts";
import { fit, type Painter, type Role, sanitize, strWidth } from "./ansi.ts";

export interface FlowViewOptions {
  /** Line width; drawn for 60 to 160 columns (narrower clips, wider stays at 160). */
  width: number;
  /** `until` is now (default); false names the time instead. */
  asNow?: boolean;
}

const BARS = "▁▂▃▄▅▆▇█";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

type Piece = [text: string, role: Role | null];
const line = (p: Painter, pieces: Piece[]): string =>
  pieces
    .map(([t, r]) => (r ? p.paint(t, r) : t))
    .join("")
    .replace(/ +$/, "");

/** Cells of `size` days counted back from the last day: [from, to] day indexes; the first may be shorter. */
export function chartCells(n: number, size: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let to = n - 1; to >= 0; to -= size) out.unshift([Math.max(0, to - size + 1), to]);
  return out;
}

/** "4 Sep" from YYYY-MM-DD. */
export function shortDate(date: string): string {
  const [, m, d] = date.split("-");
  return `${Number(d)} ${MONTHS[Number(m) - 1]}`;
}

/** Two lines of a count bar of `level` 0 to 16: top, bottom. */
function bar(level: number): [string, string] {
  if (level <= 0) return [" ", " "];
  if (level <= 8) return [" ", BARS[level - 1]!];
  return [BARS[Math.min(8, level - 8) - 1]!, "█"];
}

/** Word wrap to `w` columns; later lines start with `indent`. */
function wrap(s: string, w: number, indent = ""): string[] {
  const out: string[] = [];
  let cur = "";
  for (const word of s.split(/ +/)) {
    const cand = cur ? `${cur} ${word}` : word;
    if (cur && strWidth(cand) > w) {
      out.push(cur);
      cur = `${indent}${word}`;
    } else cur = cand;
  }
  if (cur) out.push(cur);
  return out;
}

/** The charts of all scopes, as lines without trailing spaces. */
export function flowView(flows: ColumnFlow[], p: Painter, o: FlowViewOptions): string[] {
  const out: string[] = [];
  flows.forEach((f, i) => {
    if (i) out.push("");
    out.push(...scopeView(f, p, o, flows.length > 1));
  });
  return out;
}

function scopeView(f: ColumnFlow, p: Painter, o: FlowViewOptions, named: boolean): string[] {
  const W = Math.max(40, Math.min(160, Math.floor(o.width)));
  const L: string[] = [];
  const n = f.days.length;
  const clean = (s: string): string => sanitize(s, true);
  const title = `Cards per column${named ? ` · ${clean(f.scopeLabel ?? f.scopeId)}` : ""}`;
  if (!n) {
    L.push(p.paint(title, "bold"), p.paint("The history is shorter than a day: nothing to draw.", "muted"));
    return L;
  }
  const end = o.asNow === false ? formatDateTime(f.until, f.timezone, false) : "now";
  const period = `${shortDate(f.days[0]!.date)} → ${end} · ${n} days · day ends at midnight ${f.timezone}`;
  if (strWidth(title) + 2 + strWidth(period) <= W)
    L.push(
      line(p, [
        [title, "bold"],
        [`  ${period}`, "muted"],
      ]),
    );
  else L.push(p.paint(title, "bold"), ...wrap(period, W).map((l) => p.paint(l, "muted")));
  for (const note of chartNotes(f))
    for (const l of wrap(`${clean(note.charAt(0).toUpperCase() + note.slice(1))}.`, W, "  "))
      L.push(p.paint(l, "muted"));

  const counted = f.columns.filter((c) => c.counted);
  const others = f.columns.filter((c) => !c.counted);
  const labelW = Math.min(18, Math.max(6, ...f.columns.map((c) => strWidth(clean(c.column)) + (c.counted ? 0 : 3))));
  const rightW = 16;
  const room = Math.max(10, W - labelW - 1 - rightW);
  const size = Math.max(1, Math.ceil(n / room));
  const cells = chartCells(n, size);
  const last = f.days.length - 1;
  const finding = (col: string, kind: string) => f.findings.find((x) => x.column === col && x.kind === kind);

  L.push("");
  if (counted.length) {
    const max = Math.max(1, ...counted.flatMap((c) => c.counts.filter((x): x is number => x !== null)));
    for (const l of wrap(
      `Cards in the column at the end of the ${size === 1 ? "day" : `cell's last day (1 cell = ${size} days)`}; a full bar is ${max} ${max === 1 ? "card" : "cards"}`,
      W,
    ))
      L.push(p.paint(l, "muted"));
    counted.forEach((c, k) => {
      if (k) L.push(""); // a blank line between rows, so that two bars never touch
      const top: Piece[] = [];
      const bottom: Piece[] = [];
      for (const [, to] of cells) {
        const v = c.counts[to];
        if (v === null || v === undefined) {
          top.push([" ", null]);
          bottom.push(["?", "muted"]);
        } else if (v === 0) {
          top.push([" ", null]);
          bottom.push(["·", "muted"]);
        } else {
          const [t, b] = bar(Math.max(1, Math.round((v / max) * 16)));
          top.push([t, "heat3"]);
          bottom.push([b, "heat3"]);
        }
      }
      const now = c.counts[last];
      const above = finding(c.column, "above_usual");
      const usual = above ?? finding(c.column, "usual") ?? finding(c.column, "below_usual");
      const range =
        usual?.low === undefined
          ? ""
          : usual.low === usual.high
            ? `usual ${usual.low}`
            : `usual ${usual.low}–${usual.high}`;
      const name = fit(clean(c.column), labelW);
      L.push(
        line(p, [
          [`${name} `, null],
          ...join(top),
          [` ${`now ${now ?? "?"}`.padStart(8)}`, "bold"],
          ...(above
            ? ([
                [" ", null],
                ["▲ above", "attn"],
              ] as Piece[])
            : []),
        ]),
        line(p, [[" ".repeat(labelW + 1), null], ...join(bottom), [` ${range.padStart(8)}`, "muted"]]),
      );
    });
    L.push(axis(f, cells, labelW, p));
  }

  if (others.length) {
    L.push("");
    for (const l of wrap(
      `Arrived per ${size === 1 ? "day" : "cell"}, for columns whose counts are not kept; each row on its own scale`,
      W,
    ))
      L.push(p.paint(l, "muted"));
    for (const c of others) {
      const sums = cells.map(([a, b]) => {
        let s = 0;
        for (let d = a; d <= b; d++) {
          const x = c.arrived[d];
          if (x === null || x === undefined) return null;
          s += x;
        }
        return s;
      });
      const max = Math.max(1, ...sums.filter((x): x is number => x !== null));
      const row: Piece[] = sums.map((v) =>
        v === null
          ? ["?", "muted"]
          : v === 0
            ? ["·", "muted"]
            : [BARS[Math.max(0, Math.round((v / max) * 8) - 1)]!, "cond"],
      );
      const week = (xs: Array<number | null>): string => {
        let s = 0;
        for (let d = Math.max(0, n - 7); d < n; d++) {
          const x = xs[d];
          if (x === null || x === undefined) return "?";
          s += x;
        }
        return String(s);
      };
      L.push(
        line(p, [
          [`${fit(`${clean(c.column)} in`, labelW)} `, null],
          ...join(row),
          [` ${week(c.arrived)} in, ${week(c.left)} out`, "muted"],
        ]),
      );
    }
    L.push(p.paint(`${" ".repeat(labelW + 1 + cells.length)} last 7 days`, "muted"));
  }
  L.push(p.paint("· none   ? unknown (see below)", "muted"));

  if (f.unknown.length) {
    L.push("", p.paint("Unknown", "bold"));
    for (const u of f.unknown) for (const l of wrap(`  ${clean(unknownWords(u, f.days))}`, W, "    ")) L.push(l);
  }
  L.push("", p.paint("Findings", "bold"));
  if (!f.findings.length) L.push("  none");
  for (const x of f.findings) {
    const lines = wrap(`${clean(x.column)}: ${clean(x.text)}`, W - 4, "");
    lines.forEach((l, k) => {
      L.push(
        line(p, [
          [k ? "    " : x.attention ? "  ▲ " : "  · ", x.attention ? "attn" : "muted"],
          [l, null],
        ]),
      );
    });
  }
  L.push(p.paint("Says what Jira recorded, not why.", "muted"));
  return L;
}

/** Runs of one role joined into one piece. */
function join(cells: Piece[]): Piece[] {
  const out: Piece[] = [];
  for (const c of cells) {
    const last = out[out.length - 1];
    if (last && last[1] === c[1]) last[0] += c[0];
    else out.push([c[0], c[1]]);
  }
  return out;
}

/** The date axis under the bars: a tick at the first cell and then about every 12 columns. */
function axis(f: ColumnFlow, cells: Array<[number, number]>, labelW: number, p: Painter): string {
  const chars = Array.from({ length: cells.length + 8 }, () => " ");
  let next = 0;
  cells.forEach(([from], k) => {
    if (k < next) return;
    const label = `└${shortDate(f.days[from]!.date)}`;
    if (k + label.length > cells.length + 6) return;
    for (let j = 0; j < label.length; j++) chars[k + j] = label[j]!;
    next = k + Math.max(label.length + 2, 12);
  });
  return p.paint(`${" ".repeat(labelW + 1)}${chars.join("")}`.replace(/ +$/, ""), "muted");
}
