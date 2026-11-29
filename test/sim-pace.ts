// How often the pace's ranges (`jiradiff pace`) hold on simulated boards: for "how many cards
// finish by a day", how often the true count falls below, inside or above the 15% to 85% range;
// for "when are N cards done", how often the true week falls before, inside or after the date
// range; each without and with the over-dispersion guard (`dispersion`, `widenedCards`,
// `widenedWeeks`), and how often the guard triggers. Against the real code, with the rule of 3
// done cards. Not part of the suite (under a minute): bun test/sim-pace.ts [runs]
// The numbers in README.md (Pace, How often it is wrong) come from it with 4000 runs per case.
//
// Paces: steady (each week Poisson with the rate), mild (each week Poisson with the rate times a
// Gamma(2, 1/2) draw: mean 1, so the counts' variance is rate + rate² / 2) and bursty (one week in
// three does three weeks' work, the others none; the phase is random). Rates 1, 2, 5, 10 and 20
// cards a week; history 8 and 12 weeks; horizons 2, 4 and 8 weeks; N = 4 and 8 weeks' worth.

import { dispersion, MAX_WEEKS, MIN_DONE, widenedCards, widenedWeeks } from "../src/pacemath.ts";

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
const PACES = ["steady", "mild", "bursty"] as const;
type Pace = (typeof PACES)[number];
const RATES = [1, 2, 5, 10, 20];
const HISTORIES = [8, 12];
const HORIZONS = [2, 4, 8];
const WORTH = [4, 8];

type Side = { below: number; inside: number; above: number };
type Tally = { given: number; before: Side; after: Side };
const side = (): Side => ({ below: 0, inside: 0, above: 0 });
const tally = (): Tally => ({ given: 0, before: side(), after: side() });

/** One case: `runs` boards of `pace` at `rate` with `weeks` of history. */
function run(pace: Pace, rate: number, weeks: number, runs: number, seed: number) {
  const rnd = mulberry32(seed);
  const counts = new Map(HORIZONS.map((t) => [t, tally()]));
  const dates = new Map(WORTH.map((w) => [w, tally()]));
  let given = 0;
  let triggered = 0;
  for (let r = 0; r < runs; r++) {
    const phase = Math.floor(rnd() * 3);
    const week = (i: number): number => {
      if (pace === "steady") return poisson(rnd, rate);
      if (pace === "mild") return poisson(rnd, (rate * (-Math.log(1 - rnd()) - Math.log(1 - rnd()))) / 2);
      return (i + phase) % 3 === 0 ? poisson(rnd, 3 * rate) : 0;
    };
    const weekly = Array.from({ length: weeks }, (_, i) => week(i));
    const done = weekly.reduce((s, x) => s + x, 0);
    const cum: number[] = [];
    for (let i = 0; i < MAX_WEEKS; i++) cum.push((cum[i - 1] ?? 0) + week(weeks + i));
    if (done < MIN_DONE) continue;
    given++;
    const phi = dispersion(weekly)?.phi ?? 1;
    if (phi !== 1) triggered++;
    for (const t of HORIZONS) {
      const c = counts.get(t)!;
      c.given++;
      const truth = cum[t - 1]!;
      for (const [s, f] of [
        [c.before, 1],
        [c.after, phi],
      ] as const) {
        const [lo, , hi] = widenedCards(done, weeks, t, f);
        if (truth < lo) s.below++;
        else if (truth > hi) s.above++;
        else s.inside++;
      }
    }
    for (const w of WORTH) {
      const d = dates.get(w)!;
      d.given++;
      const n = Math.round(w * rate);
      const k = cum.findIndex((x) => x >= n);
      const truth = k < 0 ? Number.POSITIVE_INFINITY : k + 1;
      for (const [s, f] of [
        [d.before, 1],
        [d.after, phi],
      ] as const) {
        const [lo = null, , hi = null] = widenedWeeks(done, weeks, n, f);
        if (lo === null || truth < lo) s.below++;
        else if (hi === null || truth <= hi) s.inside++;
        else s.above++;
      }
    }
  }
  return { counts, dates, given, triggered };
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
  for (const pace of PACES)
    for (const weeks of HISTORIES) {
      const c = {
        given: [] as number[],
        trig: [] as number[],
        b: [[], [], []] as number[][],
        a: [[], [], []] as number[][],
      };
      const d = { b: [[], [], []] as number[][], a: [[], [], []] as number[][] };
      const push = (into: number[][], s: Side, of: number): void => {
        into[0]!.push(pct(s.below, of));
        into[1]!.push(pct(s.inside, of));
        into[2]!.push(pct(s.above, of));
      };
      for (const rate of RATES) {
        const res = run(pace, rate, weeks, runs, SEED + offset++);
        c.given.push(pct(res.given, runs));
        c.trig.push(pct(res.triggered, res.given));
        for (const [t, x] of res.counts) {
          push(c.b, x.before, x.given);
          push(c.a, x.after, x.given);
          detail.push(
            `${pace} ${weeks}w rate ${rate} by ${t}w: guard ${pct(res.triggered, res.given)}% | before ${pct(x.before.below, x.given)}/${pct(x.before.inside, x.given)}/${pct(x.before.above, x.given)} | after ${pct(x.after.below, x.given)}/${pct(x.after.inside, x.given)}/${pct(x.after.above, x.given)}`,
          );
        }
        for (const [, x] of res.dates) {
          push(d.b, x.before, x.given);
          push(d.a, x.after, x.given);
        }
      }
      const cells = (xs: number[][]): string => xs.map(span).join(" | ");
      rowsC.push(`| ${pace}, ${weeks} weeks | ${span(c.given)} | ${span(c.trig)} | ${cells(c.b)} | ${cells(c.a)} |`);
      rowsD.push(`| ${pace}, ${weeks} weeks | ${cells(d.b)} | ${cells(d.a)} |`);
    }
  console.log(
    "| Pace, history | Range given | Guard triggers | Without the guard: below | inside | above | With it: below | inside | above |",
  );
  console.log("|---|---|---|---|---|---|---|---|---|");
  for (const r of rowsC) console.log(r);
  console.log("\n| Pace, history | Without the guard: before | inside | after | With it: before | inside | after |");
  console.log("|---|---|---|---|---|---|---|");
  for (const r of rowsD) console.log(r);
  console.log(`\n${detail.join("\n")}`);
}
