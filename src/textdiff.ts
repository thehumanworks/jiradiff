// Line-level diff for long text fields (description, acceptance criteria, ...), and word-level
// emphasis for the visual views.

export interface TextDiff {
  added: string[];
  removed: string[];
}

/** One line of a line diff. `a` and `b` are 1-based line numbers in the old and the new text. */
export type LineOp =
  | { op: "eq"; a: number; b: number; text: string }
  | { op: "del"; a: number; text: string }
  | { op: "add"; b: number; text: string };

const MAX_CELLS = 4_000_000;

function lines(s: string): string[] {
  if (s === "") return [];
  return s
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd());
}

/** Longest common subsequence of two sequences, as pairs of matching indexes. */
function lcs<T>(xs: T[], ys: T[]): Array<[number, number]> {
  const n = xs.length;
  const m = ys.length;
  const table: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    const row = table[i]!;
    const next = table[i + 1]!;
    for (let j = m - 1; j >= 0; j--) {
      row[j] = xs[i] === ys[j] ? next[j + 1]! + 1 : Math.max(next[j]!, row[j + 1]!);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (xs[i] === ys[j]) {
      pairs.push([i++, j++]);
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

/** Every line of `a` and `b`, marked as kept, removed or added, in reading order. */
export function lineOps(a: string, b: string): LineOp[] {
  const x = lines(a);
  const y = lines(b);
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let endX = x.length;
  let endY = y.length;
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
    endX--;
    endY--;
  }
  const ops: LineOp[] = [];
  for (let i = 0; i < start; i++) ops.push({ op: "eq", a: i + 1, b: i + 1, text: x[i]! });

  const xs = x.slice(start, endX);
  const ys = y.slice(start, endY);
  // Very large edits: no alignment, every old line removed and every new line added.
  const pairs = xs.length * ys.length > MAX_CELLS ? [] : lcs(xs, ys);
  let i = 0;
  let j = 0;
  for (const [pi, pj] of [...pairs, [xs.length, ys.length] as [number, number]]) {
    while (i < pi) ops.push({ op: "del", a: start + i + 1, text: xs[i++]! });
    while (j < pj) ops.push({ op: "add", b: start + j + 1, text: ys[j++]! });
    if (pi < xs.length) ops.push({ op: "eq", a: start + i + 1, b: start + j + 1, text: xs[i]! });
    i++;
    j++;
  }

  for (let k = 0; k < x.length - endX; k++)
    ops.push({ op: "eq", a: endX + k + 1, b: endY + k + 1, text: x[endX + k]! });
  return ops;
}

/** Lines added and removed between `a` and `b`, ignoring blank lines in the result. */
export function lineDiff(a: string, b: string): TextDiff {
  const keep = (l: string): boolean => l.trim() !== "";
  const ops = lineOps(a, b);
  return {
    added: ops.flatMap((o) => (o.op === "add" && keep(o.text) ? [o.text] : [])),
    removed: ops.flatMap((o) => (o.op === "del" && keep(o.text) ? [o.text] : [])),
  };
}

/** A piece of text; `em` marks the words that changed. */
export interface Seg {
  text: string;
  em?: boolean;
}

const TOKEN = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
const MAX_TOKEN_CELLS = 250_000;

function merge(segs: Seg[]): Seg[] {
  const out: Seg[] = [];
  for (const s of segs) {
    const last = out[out.length - 1];
    if (last && Boolean(last.em) === Boolean(s.em)) last.text += s.text;
    else out.push({ ...s });
  }
  return out;
}

/**
 * The words that differ between two versions of a line or value. Returns no emphasis when the
 * two share too little: then the whole value changed and highlighting single words is noise.
 */
export function wordEmphasis(a: string, b: string): { left: Seg[]; right: Seg[] } {
  const plain = { left: [{ text: a }], right: [{ text: b }] };
  const xs = a.match(TOKEN) ?? [];
  const ys = b.match(TOKEN) ?? [];
  if (!xs.length || !ys.length || xs.length * ys.length > MAX_TOKEN_CELLS) return plain;
  const pairs = lcs(xs, ys);
  const solid = (t: string): number => t.replace(/\s+/g, "").length;
  const common = pairs.reduce((n, [i]) => n + solid(xs[i]!), 0);
  if (common / Math.max(solid(a), solid(b), 1) < 0.3) return plain;
  const keptX = new Set(pairs.map(([i]) => i));
  const keptY = new Set(pairs.map(([, j]) => j));
  // A space between two changed words belongs to the change.
  const mark = (tokens: string[], kept: Set<number>): Seg[] => {
    const em = tokens.map((_, k) => !kept.has(k));
    tokens.forEach((t, k) => {
      if (/^\s+$/.test(t)) em[k] = Boolean(em[k - 1] && em[k + 1] && k > 0 && k < tokens.length - 1);
    });
    return merge(tokens.map((t, k) => ({ text: t, em: em[k] })));
  };
  return { left: mark(xs, keptX), right: mark(ys, keptY) };
}
