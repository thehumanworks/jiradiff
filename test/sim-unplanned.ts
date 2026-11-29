// The false-flag rate of the unplanned share's verdict on a steady simulated board, and how often
// a doubled share is caught. Not part of the suite (a few minutes): bun test/sim-unplanned.ts [boards]
// The numbers in README.md (Unplanned work, False flags) come from it with 1000 boards per case.

import { scopeTrend } from "../src/trend.ts";
import type { IssueRecord } from "../src/types.ts";
import { scopeUnplanned } from "../src/unplanned.ts";
import { BOARD, H, hist, issue, STATUSES, statusItem } from "./helpers.ts";

/** mulberry32: a small 32-bit generator with a sound distribution. */
function mulberry32(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function poisson(rnd: () => number, mean: number): number {
  const l = Math.exp(-mean);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rnd();
  } while (p > l);
  return k - 1;
}

const D = 24 * H;
const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const UNTIL = Date.parse("2026-11-26T12:00:00Z");

/**
 * `runs` boards with `rate` starts a day (Poisson), a share `p` of them new (created up to 20h
 * before the start; the rest 2 to 22 days before), `pNow` in the judged window. Percent of
 * judged windows flagged higher and lower.
 */
function run(rate: number, p: number, windowMs: number, runs: number, seed: number, pNow = p) {
  const rnd = mulberry32(seed);
  let [higher, lower, judged] = [0, 0, 0];
  for (let r = 0; r < runs; r++) {
    const cards: IssueRecord[] = [];
    for (let d = 0; d < 91; d++) {
      const n = poisson(rnd, rate);
      for (let j = 0; j < n; j++) {
        const start = UNTIL - (d + 1) * D + rnd() * D;
        const fresh = rnd() < (start > UNTIL - windowMs ? pNow : p);
        const created = fresh ? start - rnd() * 20 * H : start - 2 * D - rnd() * 20 * D;
        const done = start + (1 + 2 * rnd()) * D;
        const id = String(cards.length);
        cards.push(
          issue({
            id,
            key: `S-${id}`,
            created,
            status: statuses.get(done <= UNTIL ? "4" : "2")!,
            histories: [
              hist(start, [statusItem("1", "2")]),
              ...(done <= UNTIL ? [hist(done, [statusItem("2", "4")])] : []),
            ],
          }),
        );
      }
    }
    const trend = scopeTrend(cards, BOARD.columns, {
      since: UNTIL - windowMs,
      until: UNTIL,
      historySince: UNTIL - 12 * 7 * D,
      truncated: false,
      statuses,
    });
    const u = scopeUnplanned(cards, BOARD.columns, trend, { statuses, priorityOrder: [] });
    if (u.verdict === "not_enough_history") continue;
    judged++;
    if (u.verdict === "higher") higher++;
    if (u.verdict === "lower") lower++;
  }
  const pct = (n: number): string => ((100 * n) / judged).toFixed(1);
  return `judged ${judged}, higher ${pct(higher)}%, lower ${pct(lower)}%`;
}

const runs = Number(process.argv[2] ?? 1000);
for (const [rate, p] of [
  [3, 0.2],
  [5, 0.2],
  [5, 0.5],
  [15, 0.2],
  [15, 0.5],
] as const)
  for (const w of [D, 7 * D])
    console.log(
      `steady ${rate}/day, ${p * 100}% new, ${w / D}d window: ${run(rate, p, w, runs, 12345 + rate * 7 + p * 100 + w / D)}`,
    );
for (const rate of [5, 15])
  for (const w of [D, 7 * D])
    console.log(`doubled ${rate}/day, 20% to 40% new, ${w / D}d window: ${run(rate, 0.2, w, runs, 999 + rate, 0.4)}`);
