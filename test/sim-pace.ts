// How often the pace's ranges (`jiradiff pace`) hold on simulated boards: for "how many cards
// finish by a day", how often the true count falls below, inside or above the 15% to 85% range;
// for "when are N cards done", how often the true week falls before, inside or after the date
// range. Against the real code (`cardsByQuantiles`, `weeksToFinish`, and the rule of 3 done
// cards). Not part of the suite (about a minute): bun test/sim-pace.ts [runs]
// The numbers in README.md (Pace, How often it is wrong) come from it with 4000 runs per case.
//
// Paces: steady (each week Poisson with the rate) and bursty (one week in three does three weeks'
// work, the others none; the phase is random). Rates 1, 2, 5, 10 and 20 cards a week; history 8
// and 12 weeks; horizons 2, 4 and 8 weeks; N = 4 and 8 weeks' worth of cards.

import { cardsByQuantiles, MIN_DONE, MAX_WEEKS, weeksToFinish } from "../src/pacemath.ts";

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
  if (mean <= 0) return 0;
  const l = Math.exp(-mean);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= rnd();
  } while (p > l);
  return k - 1;
}

export const SEED = 20261129;
const RATES = [1, 2, 5, 10, 20];
const HISTORIES = [8, 12];
const HORIZONS = [2, 4, 8];
const WORTH = [4, 8];
const QS = [0.15, 0.5, 0.85];

type Tally = { given: number; below: number; inside: number; above: number };
const tally = (): Tally => ({ given: 0, below: 0, inside: 0, above: 0 });

/** One case: `runs` boards of `pace` at `rate` with `weeks` of history. */
function run(pace: "steady" | "bursty", rate: number, weeks: number, runs: number, seed: number) {
  const rnd = mulberry32(seed);
  const counts = new Map(HORIZONS.map((t) => [t, tally()]));
  const dates = new Map(WORTH.map((w) => [w, tally()]));
  for (let r = 0; r < runs; r++) {
    const phase = Math.floor(rnd() * 3);
    const week = (i: number): number =>
      pace === "steady" ? poisson(rnd, rate) : (i + phase) % 3 === 0 ? poisson(rnd, 3 * rate) : 0;
    let done = 0;
    for (let i = 0; i < weeks; i++) done += week(i);
    // The future, week by week, far enough for the largest N.
    const cum: number[] = [];
    for (let i = 0; i < MAX_WEEKS; i++) cum.push((cum[i - 1] ?? 0) + week(weeks + i));
    const known = done >= MIN_DONE;
    for (const t of HORIZONS) {
      const c = counts.get(t)!;
      if (!known) continue;
      c.given++;
      const [lo, , hi] = cardsByQuantiles(done, weeks, t, QS);
      const truth = cum[t - 1]!;
      if (truth < lo!) c.below++;
      else if (truth > hi!) c.above++;
      else c.inside++;
    }
    for (const w of WORTH) {
      const d = dates.get(w)!;
      if (!known) continue;
      const n = Math.round(w * rate);
      const [lo = null, , hi = null] = weeksToFinish(done, weeks, n, QS);
      const k = cum.findIndex((x) => x >= n);
      const truth = k < 0 ? Number.POSITIVE_INFINITY : k + 1;
      d.given++;
      if (lo === null || truth < lo) d.below++;
      else if (hi === null || truth <= hi) d.inside++;
      else d.above++;
    }
  }
  return { counts, dates };
}

const pct = (x: number, of: number): number => (of ? Math.round((100 * x) / of) : 0);
const span = (xs: number[]): string => {
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  return lo === hi ? `${lo}%` : `${lo}–${hi}%`;
};

if (import.meta.main) {
  const runs = Number(process.argv[2] ?? 4000);
  console.log(`runs ${runs} per case, seed ${SEED} plus a per-case offset`);
  const rowsC: string[] = [];
  const rowsD: string[] = [];
  const detail: string[] = [];
  let offset = 0;
  for (const pace of ["steady", "bursty"] as const)
    for (const weeks of HISTORIES) {
      const c = { given: [] as number[], below: [] as number[], inside: [] as number[], above: [] as number[] };
      const d = { below: [] as number[], inside: [] as number[], above: [] as number[] };
      for (const rate of RATES) {
        const res = run(pace, rate, weeks, runs, SEED + offset++);
        for (const [t, x] of res.counts) {
          c.given.push(pct(x.given, runs));
          c.below.push(pct(x.below, x.given));
          c.inside.push(pct(x.inside, x.given));
          c.above.push(pct(x.above, x.given));
          detail.push(
            `${pace} ${weeks}w rate ${rate} by ${t}w: given ${pct(x.given, runs)}% below ${pct(x.below, x.given)}% inside ${pct(x.inside, x.given)}% above ${pct(x.above, x.given)}%`,
          );
        }
        for (const [w, x] of res.dates) {
          d.below.push(pct(x.below, x.given));
          d.inside.push(pct(x.inside, x.given));
          d.above.push(pct(x.above, x.given));
          detail.push(
            `${pace} ${weeks}w rate ${rate} N=${w}w's worth: before ${pct(x.below, x.given)}% inside ${pct(x.inside, x.given)}% after ${pct(x.above, x.given)}%`,
          );
        }
      }
      rowsC.push(
        `| ${pace}, ${weeks} weeks | ${span(c.given)} | ${span(c.below)} | ${span(c.inside)} | ${span(c.above)} |`,
      );
      rowsD.push(`| ${pace}, ${weeks} weeks | ${span(d.below)} | ${span(d.inside)} | ${span(d.above)} |`);
    }
  console.log("| Pace, history | Range given | True count below the range | Inside | Above |");
  console.log("|---|---|---|---|---|");
  for (const r of rowsC) console.log(r);
  console.log("\n| Pace, history | N done before the range | Inside | After |");
  console.log("|---|---|---|---|");
  for (const r of rowsD) console.log(r);
  console.log(`\n${detail.join("\n")}`);
}
