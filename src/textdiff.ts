// Line-level diff for long text fields (description, acceptance criteria, ...).

export interface TextDiff {
  added: string[];
  removed: string[];
}

const MAX_CELLS = 4_000_000;

function lines(s: string): string[] {
  return s.replace(/\r\n?/g, "\n").split("\n").map((l) => l.trimEnd());
}

/** Lines added and removed between `a` and `b`, ignoring blank lines in the result. */
export function lineDiff(a: string, b: string): TextDiff {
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
  const xs = x.slice(start, endX);
  const ys = y.slice(start, endY);
  const keep = (l: string): boolean => l.trim() !== "";

  if (xs.length * ys.length > MAX_CELLS) {
    const inX = new Set(xs);
    const inY = new Set(ys);
    return { added: ys.filter((l) => !inX.has(l) && keep(l)), removed: xs.filter((l) => !inY.has(l) && keep(l)) };
  }

  // Longest common subsequence table, filled from the end.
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
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (xs[i] === ys[j]) {
      i++;
      j++;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      removed.push(xs[i++]!);
    } else {
      added.push(ys[j++]!);
    }
  }
  while (i < n) removed.push(xs[i++]!);
  while (j < m) added.push(ys[j++]!);
  return { added: added.filter(keep), removed: removed.filter(keep) };
}
