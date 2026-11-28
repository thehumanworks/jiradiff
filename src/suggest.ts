// "Did you mean ...?" for names typed by the user: boards, filters, projects, views, fields.

/** Lower case, letters and digits only: "AI-Outreach" and "ai outreach" both become "aioutreach". */
export function squash(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

function score(token: string, name: string): number {
  const t = squash(token);
  const n = squash(name);
  if (!t || !n) return Infinity;
  if (n === t) return 0;
  if (n.includes(t) || t.includes(n)) return 1;
  const words = token
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);
  if (words.length > 1 && words.every((w) => name.toLowerCase().includes(w))) return 2;
  // Compare with the whole name and with each of its words ("outreech" is close to "Outreach").
  const parts = [
    n,
    ...name
      .split(/[^A-Za-z0-9]+/)
      .map(squash)
      .filter((w) => w.length > 2),
  ];
  const d = Math.min(...parts.map((p) => editDistance(t, p)));
  const allowed = t.length <= 4 ? 1 : Math.max(2, Math.floor(t.length / 4));
  return d <= allowed ? 3 + d : Infinity;
}

/** Items whose names are close to the token, best first. */
export function suggest<T>(token: string, items: T[], names: (item: T) => string[], limit = 5): T[] {
  return items
    .map((item) => ({ item, s: Math.min(...names(item).map((n) => score(token, n))) }))
    .filter((x) => Number.isFinite(x.s))
    .sort((a, b) => a.s - b.s)
    .slice(0, limit)
    .map((x) => x.item);
}

/** Items whose name equals the token once case, spaces and punctuation are ignored. */
export function sameName<T>(token: string, items: T[], names: (item: T) => string[]): T[] {
  const t = squash(token);
  return items.filter((item) => names(item).some((n) => squash(n) === t));
}

export function didYouMean(labels: string[]): string {
  return labels.length ? ` Did you mean: ${labels.join(", ")}?` : "";
}
