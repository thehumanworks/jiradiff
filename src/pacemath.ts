// The pace model that risk per epic (`jiradiff epics`) and the scope's pace (`jiradiff pace`)
// share: cards done per whole 7-day week, counted back from `until`; weekly counts taken as
// Poisson with a rate drawn from Gamma(done + 0.5, weeks) (the pace `done` cards in `weeks` weeks
// gives with Jeffreys' prior), so the cards done in the next t weeks follow a negative binomial
// NB(done + 0.5, weeks / (weeks + t)). Computed exactly, in logs, with no sampling. Pure.

/** Done cards a range needs, and whole weeks of work in the history. */
export const MIN_DONE = 3;
export const MIN_WEEKS = 8;
/** A date range is looked for up to two years ahead; later is "later than that". */
export const MAX_WEEKS = 104;
export const WEEK = 7 * 86_400_000;
const EPS = 1e-9;

/**
 * The whole weeks a pace is taken over and the cards done in them: 7-day weeks counted back from
 * `until`, from the first whole week after work started (`workSince`, or the history's start if
 * later); a partial first week is left out with its cards. `historyWeeks`: the history's whole weeks.
 */
export function paceWeeks(
  doneAt: number[],
  workSince: number | null,
  historySince: number,
  until: number,
): { historyWeeks: number; weeks: number; done: number } {
  const historyWeeks = Math.floor((until - historySince) / WEEK);
  const workWeeks = workSince === null ? 0 : Math.floor((until - Math.max(workSince, historySince)) / WEEK);
  const weeks = Math.max(0, Math.min(historyWeeks, workWeeks));
  const done = doneAt.filter((t) => t <= until && t > until - weeks * WEEK).length;
  return { historyWeeks, weeks, done };
}

/** log P(S = s) for s = 0, 1, 2, ...: the negative binomial NB(r, p), term by term (no underflow at P(0)). */
function* nbLogTerms(r: number, p: number): Generator<number> {
  let l = r * Math.log(p);
  for (let s = 0; ; s++) {
    yield l;
    l += Math.log((s + r) / (s + 1)) + Math.log(1 - p);
  }
}

/**
 * For each probability q: the fewest weeks k (at most MAX_WEEKS, else null) with P(S_k >= n) >= q,
 * where S_k, the cards done in the next k weeks, is NB(done + 0.5, weeks / (weeks + k)). 0 weeks
 * when n is 0.
 */
export function weeksToFinish(done: number, weeks: number, n: number, qs: number[]): Array<number | null> {
  if (n <= 0) return qs.map(() => 0);
  const r = done + 0.5;
  const out: Array<number | null> = qs.map(() => null);
  for (let k = 1; k <= MAX_WEEKS && out.some((x) => x === null); k++) {
    // P(S_k < n), term by term in logs: P(0) = p^r underflows to 0 on a long, fast history,
    // and the ratio P(s+1)/P(s) would then keep every term at 0.
    let below = 0;
    const terms = nbLogTerms(r, weeks / (weeks + k));
    for (let s = 0; s < n; s++) below += Math.exp(terms.next().value as number);
    const reached = 1 - below;
    qs.forEach((q, i) => {
      if (out[i] === null && reached >= q - EPS) out[i] = k;
    });
  }
  return out;
}

/**
 * For each probability q: the fewest cards c with P(S_t <= c) >= q, where S_t, the cards done in
 * the next `t` weeks (any t > 0, not only whole weeks), is NB(done + 0.5, weeks / (weeks + t)).
 */
export function cardsByQuantiles(done: number, weeks: number, t: number, qs: number[]): number[] {
  if (t <= 0) return qs.map(() => 0);
  if (!(weeks > 0)) throw new RangeError("cardsByQuantiles needs at least one week of pace");
  // The cost grows with the count's mean, (done + 0.5) t / weeks: refused beyond MAX_MEAN, never a hang.
  const mean = ((done + 0.5) * t) / weeks;
  if (!(mean <= MAX_MEAN)) throw new RangeError(`more than ${MAX_MEAN} cards expected at this pace: too many to count`);
  const out: Array<number | null> = qs.map(() => null);
  const terms = nbLogTerms(done + 0.5, weeks / (weeks + t));
  let cdf = 0;
  // The loop ends long before this bound (the 85% value is a few standard deviations above the mean).
  const bound = 1000 + 100 * Math.ceil(mean);
  for (let c = 0; c <= bound && out.some((x) => x === null); c++) {
    cdf += Math.exp(terms.next().value as number);
    qs.forEach((q, i) => {
      if (out[i] === null && cdf >= q - EPS) out[i] = c;
    });
  }
  return out.map((x) => x ?? bound);
}

/** The largest mean count `cardsByQuantiles` takes. */
export const MAX_MEAN = 1_000_000;

/**
 * The 99% value of χ²(k), by the Wilson–Hilferty approximation (within 0.2% of the exact value
 * for k ≥ 3: 18.51 at 7, exactly 18.48; 24.75 at 11, exactly 24.72). NaN for k < 1.
 */
export function chi2Quantile99(k: number): number {
  if (!(k >= 1)) return Number.NaN;
  const z = 2.3263478740408408; // the standard normal's 99% value
  const a = 2 / (9 * k);
  return k * (1 - a + z * Math.sqrt(a)) ** 3;
}

/**
 * Whether weekly done counts vary more than Poisson allows: D = Σ(x − m)² / m (m their mean), about
 * χ²(W − 1) under Poisson; over its 99% value the counts are over-dispersed and φ = D / (W − 1) is
 * the factor a range is widened by (1 otherwise). Null with fewer than 2 weeks or no card done.
 */
export function dispersion(weekly: number[]): { d: number; limit: number; phi: number; widened: boolean } | null {
  const w = weekly.length;
  const m = weekly.reduce((s, x) => s + x, 0) / Math.max(1, w);
  if (w < 2 || !(m > 0)) return null;
  const d = weekly.reduce((s, x) => s + (x - m) ** 2, 0) / m;
  const limit = chi2Quantile99(w - 1);
  const widened = d > limit;
  return { d, limit, phi: widened ? d / (w - 1) : 1, widened };
}

/** A widening factor is 1 or more and finite: anything else would loop without end. */
function checkPhi(phi: number): void {
  if (!(phi >= 1 && Number.isFinite(phi))) throw new RangeError(`a range is widened by 1 or more, not ${phi}`);
}

/**
 * cardsByQuantiles for over-dispersed weeks: φ × the counts at done / φ, low values floored, high
 * ones ceiled; the range also takes in the unwidened one, so widening never narrows a side.
 */
export function widenedCards(done: number, weeks: number, t: number, phi: number): [number, number, number] {
  checkPhi(phi);
  const plain = cardsByQuantiles(done, weeks, t, [0.15, 0.5, 0.85]) as [number, number, number];
  if (phi === 1) return plain;
  const [a, b, c] = cardsByQuantiles(done / phi, weeks, t, [0.15, 0.5, 0.85]);
  return [Math.min(plain[0], Math.floor(phi * a!)), Math.round(phi * b!), Math.max(plain[2], Math.ceil(phi * c!))];
}

/**
 * weeksToFinish for over-dispersed weeks: the weeks to finish ⌈n / φ⌉ cards at done / φ; the range
 * also takes in the unwidened one (null, later than MAX_WEEKS, is the latest).
 */
export function widenedWeeks(done: number, weeks: number, n: number, phi: number): Array<number | null> {
  checkPhi(phi);
  const plain = weeksToFinish(done, weeks, n, [0.15, 0.5, 0.85]);
  if (phi === 1) return plain;
  const [a = null, b = null, c = null] = weeksToFinish(done / phi, weeks, Math.ceil(n / phi), [0.15, 0.5, 0.85]);
  const [lo = null, , hi = null] = plain;
  return [lo === null ? a : a === null ? lo : Math.min(lo, a), b, hi === null || c === null ? null : Math.max(hi, c)];
}
