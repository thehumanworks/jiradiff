import { describe, expect, test } from "bun:test";
import {
  countRework,
  judgedColumns,
  judgeShare,
  REWORK_CARDS_SHOWN,
  REWORK_COLUMNS_SHOWN,
  type ReworkRow,
  reworkEvents,
  reworkHeading,
  reworkKeys,
  reworkShown,
  type ScopeRework,
  scopeRework,
} from "../src/rework.ts";
import { MIN_WINDOWS, scopeTrend } from "../src/trend.ts";
import type { IssueRecord } from "../src/types.ts";
import { BOARD, H, hist, issue, STATUSES, statusItem, T0 } from "./helpers.ts";

const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const D = 24 * H;
const COLS = BOARD.columns!;
const JUDGED = ["In Progress", "Review"];

function card(key: string, moves: [number, string, string][]): IssueRecord {
  return issue({
    id: key,
    key,
    created: T0 - 60 * D,
    status: statuses.get(moves.at(-1)?.[2] ?? "1")!,
    histories: moves.map(([at, from, to]) => hist(at, [statusItem(from, to)])),
  });
}
const count = (cards: IssueRecord[], since = T0, until = T0 + D) =>
  countRework(
    cards.map((c) => reworkEvents(c, COLS, T0 + 2 * D, statuses)),
    since,
    until,
    JUDGED,
  );
const col = (w: ReturnType<typeof count>, name: string) => w.columns!.find((c) => c.column === name)!;

describe("what counts as back", () => {
  test("to-do and done columns are not judged; a column mixing kinds is", () => {
    expect([...judgedColumns(COLS, statuses)]).toEqual(JUDGED);
    const mixed = [{ name: "Doing", statusIds: ["1", "2"] }, ...COLS.slice(2)];
    expect([...judgedColumns(mixed, statuses)]).toEqual(["Doing", "Review"]);
    // A column with no status is left out, also of the JSON.
    const empty = [...COLS.slice(0, 2), { name: "Empty", statusIds: [] }, ...COLS.slice(2)];
    expect([...judgedColumns(empty, statuses)]).toEqual(JUDGED);
  });

  test("back and forward both leave the column; a status change within a column is no move", () => {
    const w = count([
      card("A", [[T0 + H, "3", "2"]]), // Review → In Progress: back
      card("B", [[T0 + H, "3", "4"]]), // Review → Done: forward
      card("C", [[T0 + H, "2", "5"]]), // In Progress → Blocked, same column
      card("D", [[T0 + H, "2", "1"]]), // In Progress → To Do: back
      card("E", [[T0 + H, "1", "2"]]), // out of To Do: not judged
      card("F", [[T0 + H, "2", "6"]]), // to Closed, on no column: no move out, but done
    ]);
    expect(col(w, "Review")).toEqual({ column: "Review", count: 1, of: 2 });
    expect(col(w, "In Progress")).toEqual({ column: "In Progress", count: 1, of: 1 });
    expect(w.reopened).toEqual({ count: 0, of: 2 }); // B and F
  });

  test("a card that bounces several times counts once, with its moves and where it went", () => {
    const c = card("A", [
      [T0 + H, "3", "2"],
      [T0 + 2 * H, "2", "3"],
      [T0 + 3 * H, "3", "1"],
      [T0 + 4 * H, "1", "3"],
      [T0 + 5 * H, "3", "4"],
    ]);
    expect(col(count([c]), "Review")).toEqual({ column: "Review", count: 1, of: 1 });
    const once = card("B", [[T0 + H, "3", "2"]]);
    const trend = scopeTrend([once, c], COLS, {
      since: T0,
      until: T0 + D,
      historySince: T0 - 12 * 7 * D,
      truncated: false,
      statuses,
    });
    const row = scopeRework([once, c], COLS, trend, statuses).columns.find((r) => r.column === "Review")!;
    // The most moves first.
    expect(row.cards).toEqual([
      { issueKey: "A", url: c.url, moves: 2, to: ["To Do", "In Progress"] },
      { issueKey: "B", url: once.url, moves: 1, to: ["In Progress"] },
    ]);
  });

  test("in a column that mixes done and other statuses, leaving done is a reopening, not a move back", () => {
    const mixed = [COLS[0]!, COLS[1]!, { name: "Review", statusIds: ["3", "4"] }];
    const c = card("A", [
      [T0 - 5 * D, "3", "4"],
      [T0 + H, "4", "2"],
    ]);
    expect(reworkEvents(c, mixed, T0 + D, statuses).out).toEqual([]);
  });

  test("window edges: a move at the start belongs to the window before, one at the end to this one", () => {
    expect(col(count([card("A", [[T0, "3", "2"]])]), "Review").of).toBe(0);
    expect(col(count([card("A", [[T0 + D, "3", "2"]])]), "Review").count).toBe(1);
  });

  test("without board columns there is no order: no column rows, reopened only", () => {
    const e = reworkEvents(card("A", [[T0 + H, "3", "2"]]), undefined, T0 + D, statuses);
    expect(e.out).toEqual([]);
    expect(countRework([e], T0, T0 + D, [])).toMatchObject({ columns: [], reopened: { count: 0, of: 0 } });
  });
});

describe("reopened", () => {
  test("cards reopened in the window, of the cards done or reopened in it; a done shorter than a day is neither", () => {
    // At a 24h window: done two days before, reopened in it.
    expect(
      count([
        card("A", [
          [T0 - 2 * D, "3", "4"],
          [T0 + H, "4", "2"],
        ]),
      ]).reopened,
    ).toEqual({ count: 1, of: 1 });
    const w = count([
      card("A", [
        [T0 + H, "3", "4"],
        [T0 + 2 * D - H, "4", "2"], // done in the window, reopened after it ends
      ]),
      card("B", [
        [T0 - 2 * D, "3", "4"],
        [T0 + H, "4", "2"],
      ]),
      card("C", [
        [T0 + H, "3", "4"],
        [T0 + 2 * H, "4", "3"], // done for an hour: no done, no reopening, no move back
      ]),
    ]);
    expect(w.reopened).toEqual({ count: 1, of: 2 });
    expect(col(w, "Review").count).toBe(0);
    const re = count(
      [
        card("A", [
          [T0 - 2 * D, "3", "4"],
          [T0 + H, "4", "2"],
          [T0 + 2 * H, "2", "4"],
          [T0 + 3 * D, "4", "2"],
        ]),
      ],
      T0 - 3 * D,
      T0 + 2 * D,
    );
    expect(re.reopened).toEqual({ count: 1, of: 1 }); // done twice and reopened: once in each
  });
});

describe("gaps", () => {
  // A change that leaves Review, which no change entered: moves between are hidden.
  const gap = card("G", [
    [T0 - 5 * D, "1", "2"],
    [T0 + H, "3", "4"],
  ]);
  test("a gap that may hide a move makes the window unknown, and only that window", () => {
    expect(count([gap]).columns).toBeNull();
    expect(count([gap], T0 + D, T0 + 2 * D).columns).not.toBeNull();
    expect(count([gap], T0 - 4 * D, T0 - 3 * D).columns).toBeNull();
    expect(count([gap], T0 - 6 * D, T0 - 5 * D).columns).not.toBeNull(); // ends at the last known change
    expect(count([gap], T0 + H, T0 + H + D).columns).not.toBeNull(); // starts at the change after the gap
  });
  test("the heading names at most 5 cards", () => {
    const w = { windowMs: D, gapCards: ["A", "B", "C", "D", "E", "F", "G"] } as ScopeRework;
    expect(reworkHeading(w)).toBe(
      "unknown in the last 24h: a gap in the changelog of A, B, C, D, E, and 2 more may hide moves",
    );
  });
  test("the report names the cards and shows no rows", () => {
    const trend = scopeTrend([gap], COLS, {
      since: T0,
      until: T0 + D,
      historySince: T0 - 12 * 7 * D,
      truncated: false,
      statuses,
    });
    const r = scopeRework([gap], COLS, trend, statuses);
    expect(r).toMatchObject({
      gapCards: ["G"],
      columns: [],
      reopened: null,
      limit: "a gap in a card's changelog may hide moves in the window",
    });
    expect(reworkHeading(r)).toBe("unknown in the last 24h: a gap in the changelog of G may hide moves");
  });
});

describe("the flag rule", () => {
  const six = (count: number, of: number) => Array.from({ length: MIN_WINDOWS }, () => ({ count, of }));
  test("higher only 3 cards beyond the highest share on this window's cards", () => {
    const earlier = [...six(1, 10), { count: 2, of: 10 }]; // highest 20%
    expect(judgeShare({ count: 5, of: 10 }, earlier)).toMatchObject({ verdict: "higher" }); // 5 − 2 = 3
    expect(judgeShare({ count: 4, of: 10 }, earlier)).toMatchObject({ verdict: "usual" });
    expect(judgeShare({ count: 7, of: 20 }, earlier)).toMatchObject({ verdict: "higher" }); // 7 − 4 = 3
    expect(judgeShare({ count: 6, of: 15 }, earlier)).toMatchObject({ verdict: "higher" }); // 6 − 3 = 3
    expect(judgeShare({ count: 6, of: 20 }, earlier)).toMatchObject({ verdict: "usual" });
  });
  test("lower only 3 cards under the lowest share", () => {
    const earlier = [...six(5, 10), { count: 4, of: 10 }]; // lowest 40%
    expect(judgeShare({ count: 1, of: 10 }, earlier)).toMatchObject({ verdict: "lower" }); // 4 − 1 = 3
    expect(judgeShare({ count: 2, of: 10 }, earlier)).toMatchObject({ verdict: "usual" });
  });
  test("the usual range: shares rounded to 4 places", () => {
    const thirds = [
      { count: 1, of: 3 },
      { count: 1, of: 3 },
      { count: 2, of: 3 },
    ];
    expect(judgeShare({ count: 1, of: 3 }, thirds).usual).toEqual({
      low: 0.3333,
      median: 0.3333,
      high: 0.6667,
      windows: 3,
    });
    // An even number of windows: the mean of the two middle shares (1/3 and 1/2).
    expect(judgeShare({ count: 1, of: 3 }, [...thirds, { count: 1, of: 2 }]).usual!.median).toBe(0.4167);
  });
  test("needs 6 earlier windows with a card, and a card now", () => {
    const five = six(1, 10).slice(1);
    expect(judgeShare({ count: 9, of: 10 }, five).verdict).toBe("not_enough_history");
    expect(judgeShare({ count: 9, of: 10 }, [...five, { count: 0, of: 0 }, null]).verdict).toBe("not_enough_history");
    expect(judgeShare({ count: 9, of: 10 }, [...five, { count: 1, of: 10 }]).verdict).toBe("higher");
    expect(judgeShare({ count: 0, of: 0 }, six(5, 10)).verdict).toBe("not_enough_history");
    expect(judgeShare({ count: 1, of: 10 }, six(1, 10)).usual).toEqual({
      low: 0.1,
      median: 0.1,
      high: 0.1,
      windows: 6,
    });
  });
});

describe("the report", () => {
  /** In each of `n` weeks before T0, 10 cards leave Review on the same weekday, one of them back to In Progress. */
  function weeks(backNow: number, leftNow: number, n = 8): IssueRecord[] {
    const out: IssueRecord[] = [];
    const add = (at: number, back: boolean) => out.push(card(`ABC-${out.length + 1}`, [[at, "3", back ? "2" : "4"]]));
    for (let w = 1; w <= n; w++) for (let i = 0; i < 10; i++) add(T0 - w * 7 * D + H + i, i === 0);
    for (let i = 0; i < leftNow; i++) add(T0 + H + i, i < backNow);
    return out;
  }
  const report = (cards: IssueRecord[], historyWeeks = 12, since = T0, columns: typeof COLS | null = COLS) => {
    const trend = scopeTrend(cards, columns ?? undefined, {
      since,
      until: T0 + D,
      historySince: T0 + D - historyWeeks * 7 * D,
      truncated: false,
      statuses,
    });
    return scopeRework(cards, columns ?? undefined, trend, statuses);
  };
  test("more rework is flagged for attention, and the line says so", () => {
    const r = report(weeks(4, 10));
    const review = r.columns[0]!;
    expect(review).toMatchObject({
      column: "Review",
      count: 4,
      of: 10,
      share: 0.4,
      verdict: "higher",
      attention: true,
    });
    expect(review.text).toBe("4 of 10 that left (40%): ABC-81, ABC-82, ABC-83, ABC-84; usual 10%: more than usual");
    expect(report(weeks(3, 10)).columns[0]!.verdict).toBe("usual");
  });
  test("with too little history, says so", () => {
    const r = report(weeks(4, 10), 3);
    expect(r.limit).toBeDefined();
    expect(r.columns[0]!.text).toContain("; not enough history (the history holds 2 earlier 24h windows");
    expect(reworkHeading(r)).toContain("not compared (not enough history)");
    expect(report(weeks(4, 10, 5)).columns[0]!.reason).toBe("5 earlier windows with a card leaving Review; 6 needed");
    // Reopened twice in a 7d window: one card, two moves; 2 earlier windows with a card done.
    const twice = report(
      [
        card("A", [
          [T0 - 5 * D, "3", "4"],
          [T0 - 3 * D, "4", "2"],
          [T0 - 2 * D, "2", "4"],
          [T0, "4", "2"],
        ]),
        card("B", [[T0 - 8 * D, "3", "4"]]),
        card("C", [[T0 - 15 * D, "3", "4"]]),
      ],
      12,
      T0 - 6 * D,
    );
    expect(twice.reopened!.cards[0]!.moves).toBe(2);
    expect(twice.reopened!.text).toBe(
      "1 of 1 done or reopened (100%): A ×2; not enough history (2 earlier windows with a card done or reopened; 6 needed)",
    );
    expect(report(weeks(4, 10, 1)).columns[0]!.reason).toBe("1 earlier window with a card leaving Review; 6 needed");
    const nothing = report(weeks(0, 0));
    expect(nothing.columns.map((c) => c.reason)).toEqual([
      "no card left In Progress in the 24h",
      "no card left Review in the 24h",
    ]);
    expect(nothing.reopened!.reason).toBe("no card done or reopened in the 24h");
    expect(nothing.columns[0]!.share).toBeNull();
    expect(reworkHeading(nothing)).toEndWith(": none (no card moved back; 0 of 0 done cards reopened)");
    // Without a board: no column part; one done card in the singular.
    const one = report([card("A", [[T0 + H, "3", "4"]])], 12, T0, null);
    expect(one.columns).toEqual([]);
    expect(reworkHeading(one)).toEndWith(
      ", in the last 24h, against 11 earlier windows; usual = lowest to highest share: none (0 of 1 done card reopened)",
    );
    // A window shorter than a day: no verdict, though 8 earlier windows have cards.
    const short = report(weeks(4, 10), 12, T0 + H / 2);
    expect(short.columns[0]).toMatchObject({
      verdict: "not_enough_history",
      reason: "the window is shorter than a day",
    });
    expect(short.columns[0]!.usual!.windows).toBe(8);
  });
  test("the heading counts the earlier windows judged, and says how many gaps made unknown", () => {
    const gap = card("G", [
      [T0 - 7 * D - 5 * H, "1", "2"],
      [T0 - 7 * D + 3 * H, "3", "4"],
    ]);
    expect(reworkHeading(report([...weeks(4, 10), gap]))).toContain(
      "in the last 24h, against 10 earlier windows (1 more unknown: changelog gaps); usual",
    );
  });
  test("printed rows: flagged first, columns capped, then how many more; keys capped", () => {
    const row = (column: string, count: number, verdict: ReworkRow["verdict"] = "usual"): ReworkRow =>
      ({ column, count, of: 10, verdict, cards: [] }) as unknown as ReworkRow;
    const w = {
      columns: [row("A", 0), row("B", 1), row("C", 2), row("D", 0, "lower"), row("E", 3), row("F", 1)],
      reopened: row(null as unknown as string, 0, "higher"),
    } as unknown as ScopeRework;
    const { rows, more } = reworkShown(w);
    expect(rows.map((r) => r.column)).toEqual(["B", "C", "D", null]);
    expect(rows.length).toBe(REWORK_COLUMNS_SHOWN + 1);
    expect(more).toBe(2);
    expect(reworkShown({ ...w, reopened: row(null as unknown as string, 0) }).rows).toHaveLength(3);
    const cards = Array.from({ length: REWORK_CARDS_SHOWN + 2 }, (_, i) => ({
      issueKey: `K-${i}`,
      url: "",
      moves: i ? 1 : 3,
    }));
    expect(reworkKeys(cards)).toBe("K-0 ×3, K-1, K-2, K-3, K-4, and 2 more");
  });
  test("ordering in the JSON: attention, fewer, any rework, then none; board order within", () => {
    const cards = [...weeks(4, 10), card("X", [[T0 + H, "2", "1"]])];
    expect(report(cards).columns.map((c) => c.column)).toEqual(["Review", "In Progress"]);
    // Without verdicts: the larger share first (Review 2 of 2 before In Progress 1 of 2).
    const two = [
      card("X", [[T0 + H, "2", "1"]]),
      card("W", [[T0 + H, "2", "3"]]),
      card("Y", [[T0 + H, "3", "2"]]),
      card("Z", [[T0 + 2 * H, "3", "1"]]),
    ];
    expect(report(two).columns.map((c) => [c.column, c.share])).toEqual([
      ["Review", 1],
      ["In Progress", 0.5],
    ]);
    // Fewer than usual comes before a usual row with rework, and is no attention.
    const fewer: IssueRecord[] = [];
    const add = (at: number, back: boolean) => fewer.push(card(`F-${fewer.length}`, [[at, "3", back ? "2" : "4"]]));
    for (let w = 1; w <= 8; w++) for (let i = 0; i < 10; i++) add(T0 - w * 7 * D + H + i, i < 6);
    for (let i = 0; i < 10; i++) add(T0 + H + i, i < 1);
    const lower = report([...fewer, card("X", [[T0 + H, "2", "1"]])]);
    expect(lower.columns.map((c) => c.column)).toEqual(["Review", "In Progress"]);
    expect(lower.columns[0]).toMatchObject({ verdict: "lower", attention: false });
    expect(lower.columns[0]!.text).toBe("1 of 10 that left (10%): F-80; usual 60%: fewer than usual");
  });
});
