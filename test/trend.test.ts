import { describe, expect, test } from "bun:test";
import { buildReport } from "../src/report.ts";
import {
  cardEvents,
  countWindow,
  cycleChange,
  foldedTooFew,
  foldedUsual,
  judgeTrend,
  MIN_COUNT_CHANGE,
  scopeTrend,
  trendHeading,
  WEEK_MS,
} from "../src/trend.ts";
import type { IssueRecord, Scope } from "../src/types.ts";
import { clockOf, parseWorkingDays } from "../src/workingtime.ts";
import { BOARD, context, H, hist, issue, STATUSES, statusItem, T0 } from "./helpers.ts";

const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const D = 24 * H;

/** A card created 30 days before T0 in To Do, moved through `moves` of [ms, from, to]. */
function card(key: string, moves: [number, string, string][], over: Partial<IssueRecord> = {}): IssueRecord {
  return issue({
    id: key,
    key,
    created: T0 - 30 * D,
    status: statuses.get(moves.at(-1)?.[2] ?? "1")!,
    histories: moves.map(([at, from, to]) => hist(at, [statusItem(from, to)])),
    ...over,
  });
}
const events = (c: IssueRecord, until = T0 + D) => cardEvents(c, BOARD.columns, until, statuses);

describe("windows", () => {
  test("a card done exactly on a boundary counts once, in the window that ends there", () => {
    const c = card("A", [
      [T0 - 3 * D, "1", "2"],
      [T0, "2", "4"],
    ]);
    const e = [events(c)];
    expect(countWindow(e, T0 - D, T0).done).toBe(1);
    expect(countWindow(e, T0, T0 + D).done).toBe(0);
  });

  test("cycle time follows the cycle rule: from the start after the last lasting done that was reopened", () => {
    const c = card("A", [
      [T0 - 20 * D, "1", "2"],
      [T0 - 18 * D, "2", "4"], // done for 5 days: a cycle boundary
      [T0 - 13 * D, "4", "1"], // reopened
      [T0 - 4 * D, "1", "2"], // the new cycle starts here
      [T0 - 3 * D, "2", "4"], // done for 1 hour: no boundary, and no reopening
      [T0 - 3 * D + H, "4", "3"],
      [T0 + H, "3", "4"],
    ]);
    const e = events(c);
    expect(e.done.map((d) => [d.at, d.cycleSeconds])).toEqual([
      [T0 - 18 * D, 2 * 86_400],
      [T0 + H, (4 * D + H) / 1000],
    ]);
    expect(e.reopened).toEqual([T0 - 13 * D]); // the one-hour done's end is neither a reopening nor a move back
    expect(e.movedBack).toEqual([]);
    expect(e.started).toEqual([T0 - 20 * D, T0 - 4 * D]);
  });

  test("a gap in the changelog gives unknown, never a guess", () => {
    const c = card("A", [
      [T0 - 5 * D, "1", "2"],
      [T0 - 2 * D, "3", "4"], // left Review, which no change entered
    ]);
    const e = events(c);
    expect(e.done.map((d) => d.cycleSeconds)).toEqual([null]);
    expect(e.inProgressAt(T0 - 3 * D)).toBeNull();
    expect(e.inProgressAt(T0 - D)).toBe(false);
    expect(countWindow([e], T0 - 4 * D, T0 - 3 * D).wip).toBeNull();
  });
});

describe("verdict rule", () => {
  const six = [4, 5, 6, 6, 7, 8];
  const count = () => MIN_COUNT_CHANGE;
  test("beyond the range of the earlier windows by at least the minimum change", () => {
    expect(judgeTrend(11, six, count).verdict).toBe("higher"); // 11 - 8 = 3
    expect(judgeTrend(10, six, count).verdict).toBe("usual"); // 2 beyond the range is not enough
    expect(judgeTrend(8, six, count).verdict).toBe("usual"); // a tie at the high end
    expect(judgeTrend(1, six, count).verdict).toBe("lower"); // 4 - 1 = 3
    expect(judgeTrend(2, six, count).verdict).toBe("usual");
    expect(judgeTrend(4, six, count).verdict).toBe("usual"); // a tie at the low end
    expect(judgeTrend(3, [0, 0, 0, 0, 0, 10], count).verdict).toBe("usual"); // inside the range, far from the median
    expect(judgeTrend(3, [0, 0, 0, 0, 0, 0], count).verdict).toBe("higher");
    expect(judgeTrend(2, [0, 0, 0, 0, 0, 0], count).verdict).toBe("usual"); // small numbers raise no alarm
    expect(judgeTrend(20, six.slice(1), count).verdict).toBe("not_enough_history"); // 5 earlier windows
    expect(judgeTrend(20, [...six.slice(1), null], count).verdict).toBe("not_enough_history");
    expect(judgeTrend(null, six, count).verdict).toBe("not_enough_history");
    expect(judgeTrend(11, six, count).usual).toEqual({ low: 4, median: 6, high: 8, windows: 6 });
  });

  test("cycle time: at least a day and a quarter of the median beyond the range", () => {
    const days = (xs: number[]) => xs.map((x) => x * 86_400);
    // Median 8d: the minimum is 2d (a quarter), not 1d.
    const slow = days([6, 7, 8, 8, 8.5, 9]);
    expect(judgeTrend(9.5 * 86_400, slow, cycleChange).verdict).toBe("usual");
    expect(judgeTrend(10.5 * 86_400, slow, cycleChange).verdict).toBe("usual");
    expect(judgeTrend(11 * 86_400, slow, cycleChange).verdict).toBe("higher");
    // Median 2d: the minimum is 1d, not half a day.
    const quick = days([1.5, 2, 2, 2, 2.5, 3]);
    expect(judgeTrend(3.5 * 86_400, quick, cycleChange).verdict).toBe("usual");
    expect(judgeTrend(4 * 86_400, quick, cycleChange).verdict).toBe("higher");
    expect(judgeTrend(0.5 * 86_400, quick, cycleChange).verdict).toBe("lower");
  });
});

describe("scope comparison", () => {
  /** n cards done at `at`, each in progress for `cycle` before. */
  const doneAt = (prefix: string, at: number, n: number, cycle = 2 * D): IssueRecord[] =>
    Array.from({ length: n }, (_, i) =>
      card(`${prefix}-${i}`, [
        [at - cycle, "1", "2"],
        [at - H * i, "2", "4"],
      ]),
    );
  /** 6 done in each of the 11 same weekdays before, `now` in the window (T0, T0 + 1d]. */
  const history = (now: number): IssueRecord[] => [
    ...Array.from({ length: 11 }, (_, k) => doneAt(`W${k}`, T0 + D / 2 - (k + 1) * WEEK_MS, 6)).flat(),
    ...doneAt("NOW", T0 + D / 2, now),
  ];
  const opts = { since: T0, until: T0 + D, historySince: T0 + D - 12 * WEEK_MS, truncated: false, statuses };
  const done = (t: ReturnType<typeof scopeTrend>) => t.measures.find((m) => m.measure === "done")!;

  test("working time: cycle times on the working clock, a change of one working day, windows on the calendar", () => {
    // Done around Thursday 00:00 each week. Before: started Wednesday 09:00, 8 working hours of
    // 09:00 to 17:00 (15h on the calendar). Now: started Tuesday 09:00, 16 working hours (39h).
    const nine = clockOf({
      days: parseWorkingDays("mon-fri"),
      hours: { start: "09:00", end: "17:00" },
      timezone: "UTC",
    });
    const cards = [
      ...Array.from({ length: 11 }, (_, k) => doneAt(`W${k}`, T0 + D / 2 - (k + 1) * WEEK_MS, 6, 15 * H)).flat(),
      ...doneAt("NOW", T0 + D / 2, 6, 39 * H),
    ];
    const t = scopeTrend(cards, BOARD.columns, { ...opts, clock: nine });
    const cycle = t.measures.find((m) => m.measure === "cycle_time")!;
    // 8 working hours more is a working day beyond the range: higher (a calendar day would not be).
    expect(cycle).toMatchObject({ value: 16 * 3600, usual: { low: 8 * 3600, high: 8 * 3600 }, verdict: "higher" });
    expect(cycle.text).toContain("2d");
    expect(t.daySeconds).toBe(8 * 3600);
    expect(t.earlier.map((w) => w.until - w.since)).toEqual(Array(11).fill(D));
    expect(trendHeading(t)).toMatch(
      /^the last 24h of calendar time against 11 earlier 24h windows at the same time of the week; cycle times in working time;/,
    );
    // Across a weekend: started Friday 00:00, done Wednesday 19:00 to Thursday 00:00 is 3d 19h to
    // 4d of Mon to Fri (median 3d 21h 30m), not 5d 19h to 6d.
    const monFri = clockOf({ days: parseWorkingDays("mon-fri"), hours: null, timezone: "UTC" });
    const weekend = scopeTrend(doneAt("NOW", T0 + D / 2, 6, 6 * D), BOARD.columns, { ...opts, clock: monFri });
    expect(weekend.current.cycleMedianSeconds).toBe(93.5 * 3600);
    expect(scopeTrend(doneAt("NOW", T0 + D / 2, 6, 6 * D), BOARD.columns, opts).current.cycleMedianSeconds).toBe(
      141.5 * 3600,
    );
  });

  test("same time of the week for a day; fewer done is attention; text says what changed", () => {
    const t = scopeTrend(history(2), BOARD.columns, opts);
    expect(t.strideMs).toBe(WEEK_MS);
    expect(t.earlier.map((w) => w.done)).toEqual(Array(11).fill(6));
    expect(done(t)).toMatchObject({ value: 2, previous: 0, verdict: "lower", attention: true });
    expect(done(t).text).toBe("Done: 2 cards; previous 24h: 0; usual 6: fewer than usual; the previous 24h was usual");
    expect(t.measures[0]!.measure).toBe("done"); // attention first
    const four = done(scopeTrend(history(4), BOARD.columns, opts));
    expect(four.verdict).toBe("usual");
    expect(four).not.toHaveProperty("tooFewToShowDrop"); // 6 - 3 >= 0: a drop could show
  });

  test("too few cards to show a drop: said so, not folded in as no notable change", () => {
    const thin = scopeTrend(
      Array.from({ length: 11 }, (_, k) => doneAt(`T${k}`, T0 + D / 2 - (k + 1) * WEEK_MS, 2)).flat(),
      BOARD.columns,
      opts,
    );
    expect(done(thin)).toMatchObject({ value: 0, verdict: "usual", tooFewToShowDrop: true });
    expect(done(thin).text).toBe(
      "Done: 0 cards; previous 24h: 0; usual 2: no notable change; too few cards per 24h to show a drop",
    );
    expect(foldedTooFew(thin)).toBe(
      "done 0 (usual 2) · started 0 (usual 0): too few cards per 24h to show a drop; compare 7d for a trend",
    );
    expect(foldedUsual(thin)).not.toMatch(/done|started/);
    expect(thin.measures.find((m) => m.measure === "reopened")).not.toHaveProperty("tooFewToShowDrop");
    // Exactly 3 earlier: 3 - 3 = 0 could still be flagged lower, so no note.
    const three = scopeTrend(
      [
        ...Array.from({ length: 11 }, (_, k) => doneAt(`T${k}`, T0 + D / 2 - (k + 1) * WEEK_MS, 3)).flat(),
        ...doneAt("N", T0 + D / 2, 3),
      ],
      BOARD.columns,
      opts,
    );
    expect(done(three)).toMatchObject({ verdict: "usual" });
    expect(done(three)).not.toHaveProperty("tooFewToShowDrop");
    // Started higher, with its lowest earlier window under 3: a flag, no note.
    const busy = ["P1", "P2", "P3"].map((k) => card(k, [[T0 + H, "1", "2"]]));
    const up = scopeTrend(
      [...Array.from({ length: 11 }, (_, k) => doneAt(`T${k}`, T0 + D / 2 - (k + 1) * WEEK_MS, 2)).flat(), ...busy],
      BOARD.columns,
      opts,
    );
    const started = up.measures.find((m) => m.measure === "started")!;
    expect(started).toMatchObject({ value: 3, verdict: "higher" });
    expect(started).not.toHaveProperty("tooFewToShowDrop");
    expect(foldedTooFew(up)).toMatch(/^done 0 \(usual 2\): too few/);
  });

  test("a window shorter than a day, or a short or cut history, gives no verdict", () => {
    const short = scopeTrend(history(2), BOARD.columns, { ...opts, since: T0 + D - 6 * H });
    expect(short.limit).toBe("the window is shorter than a day");
    expect(short.measures.every((m) => m.verdict === "not_enough_history")).toBe(true);
    const few = scopeTrend(history(2), BOARD.columns, { ...opts, historySince: T0 + D - 6 * WEEK_MS });
    expect(few.earlier).toHaveLength(5);
    expect(few.limit).toContain(
      "5 earlier 24h windows at the same time of the week; 6 needed; use --history 7w or more",
    );
    // Cut at --history-max: windows before the oldest kept update are left out, and work in progress is unknown.
    const cut = scopeTrend(history(2), BOARD.columns, {
      ...opts,
      truncated: true,
      completeSince: T0 + D - 8 * WEEK_MS,
    });
    expect(cut.earlier).toHaveLength(7);
    expect(done(cut).verdict).toBe("lower");
    expect(cut.measures.find((m) => m.measure === "wip")).toMatchObject({ value: null, verdict: "not_enough_history" });
    const before = scopeTrend(history(2), BOARD.columns, { ...opts, historySince: T0 + H });
    expect(before.limit).toBe("the history does not reach back to the start of the window");
  });

  test("a window of a week or more: earlier windows end to end; the history it needs", () => {
    const two = { ...opts, since: T0 + D - 14 * D, historySince: T0 + D - 20 * WEEK_MS };
    const t = scopeTrend(history(2), BOARD.columns, two);
    expect(t.strideMs).toBe(14 * D);
    expect(t.earlier).toHaveLength(9);
    expect(t.earlier.map((w) => w.until - w.since)).toEqual(Array(9).fill(14 * D));
    expect(t.earlier.slice(1).map((w, i) => w.since - t.earlier[i]!.since)).toEqual(Array(8).fill(14 * D));
    expect(t.earlier.at(-1)!.until).toBe(two.since);
    expect(trendHeading(t)).toMatch(/^the last 14d against the 9 14d windows before it;/);
    const short = scopeTrend(history(2), BOARD.columns, { ...two, historySince: T0 + D - 12 * WEEK_MS });
    expect(short.limit).toBe("the history holds 5 earlier 14d windows; 6 needed; use --history 14w or more");
    expect(short.measures[0]!.text).not.toContain("usual "); // no usual range without a verdict
    expect(
      scopeTrend(history(2), BOARD.columns, { ...two, historySince: T0 + D - 14 * WEEK_MS }).limit,
    ).toBeUndefined();
  });

  test("a card done, reopened and done again in one window counts twice; more in progress is attention", () => {
    const week = { ...opts, since: T0 + D - 7 * D };
    const again = card("AGAIN", [
      [T0 - 5 * D, "1", "2"],
      [T0 - 4 * D, "2", "4"],
      [T0 - 2 * D, "4", "2"], // reopened after 2 days
      [T0, "2", "4"],
    ]);
    expect(countWindow([events(again)], week.since, week.until)).toMatchObject({ done: 2, reopened: 1, started: 2 });
    const busy = ["P1", "P2", "P3"].map((k) => card(k, [[T0 + H, "1", "2"]]));
    const t = scopeTrend([...history(6), ...busy], BOARD.columns, opts);
    expect(t.measures.find((m) => m.measure === "wip")).toMatchObject({ value: 3, verdict: "higher", attention: true });
    expect(t.measures.find((m) => m.measure === "started")).toMatchObject({ verdict: "higher", attention: false });
    expect(t.measures.map((m) => m.measure).slice(0, 2)).toEqual(["wip", "started"]);
  });

  test("a card in two scopes counts in its primary scope only; --history 0 has no comparison", () => {
    const other: Scope = { ...BOARD, id: "board:2", label: "Other board", boardId: 2 };
    const cards = history(2).map((c) => ({ ...c, inScopeIds: ["board:1", "board:2"] }));
    const ctx = context({ scopes: [BOARD, other] });
    const h = (scopeId: string) => ({
      scopeId,
      since: opts.historySince,
      until: ctx.until,
      issues: cards.map((c) => ({ ...c, inScopeIds: [scopeId] })),
      truncated: false,
      issuesRead: 0,
      requests: 0,
    });
    const input = {
      site: "https://example.atlassian.net",
      mode: "net" as const,
      ctx,
      now: ctx.until,
      warnings: [],
      fields: { include: null, exclude: [] },
      issues: [],
    };
    const r = buildReport({ ...input, history: [h("board:1"), h("board:2")] });
    expect(r.flow!.map((f) => done(f.compare!).value)).toEqual([2, 0]);
    expect(buildReport(input)).not.toHaveProperty("flow");
  });
});
