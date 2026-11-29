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
  if (!(weeks > 0)) throw new Error("cardsByQuantiles needs at least one week of pace");
  const out: Array<number | null> = qs.map(() => null);
  const terms = nbLogTerms(done + 0.5, weeks / (weeks + t));
  let cdf = 0;
  // The count's mean is (done + 0.5) t / weeks; the loop ends long before this bound.
  const bound = 1000 + 100 * Math.ceil(((done + 0.5) * t) / weeks);
  for (let c = 0; c <= bound && out.some((x) => x === null); c++) {
    cdf += Math.exp(terms.next().value as number);
    qs.forEach((q, i) => {
      if (out[i] === null && cdf >= q - EPS) out[i] = c;
    });
  }
  return out.map((x) => x ?? bound);
}
