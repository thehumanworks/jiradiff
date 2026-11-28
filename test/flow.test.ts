import { describe, expect, test } from "bun:test";
import { baseline, columnStats, judgeStay, percentile, type Stay, staysFor, usualPhrase } from "../src/flow.ts";
import type { IssueRecord, Scope } from "../src/types.ts";
import { BOARD, H, hist, issue, STATUSES, statusItem, T0 } from "./helpers.ts";

const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const created = T0 - 100 * H;

/** A card created at `created` in To Do, moved through `moves` of [hours after creation, from, to]. */
function card(key: string, moves: [number, string, string][], over: Partial<IssueRecord> = {}): IssueRecord {
  return issue({
    id: key,
    key,
    created,
    histories: moves.map(([h, from, to]) => hist(created + h * H, [statusItem(from, to)])),
    ...over,
  });
}

const brief = (s: Stay) => [s.column, s.seconds / 3600, s.leftAt === null ? "open" : "ended", s.visit, !!s.backTo];

describe("percentiles", () => {
  test("linear interpolation between closest ranks; the median of an even count is the mean of the middle two", () => {
    const xs = [10, 20, 30, 40];
    expect(percentile(xs, 50)).toBe(25);
    expect(percentile(xs, 25)).toBe(18); // rank 0.75: 10 + 0.75 * 10 = 17.5, rounded
    expect(percentile(xs, 85)).toBe(36); // rank 2.55: 30 + 0.55 * 10 = 35.5, rounded
    expect(percentile(xs, 0)).toBe(10);
    expect(percentile(xs, 100)).toBe(40);
    expect(percentile([7], 85)).toBe(7);
  });

  test("on skewed data the median and range ignore one very long stay; the mean does not", () => {
    const day = 86_400;
    const s = columnStats("Review", [...Array(9).fill(day), 30 * day])!;
    expect([s.n, s.medianSeconds, s.p25Seconds, s.p75Seconds, s.p85Seconds]).toEqual([10, day, day, day, day]);
    expect(s.meanSeconds).toBe(3.9 * day);
    expect(s.maxSeconds).toBe(30 * day);
    expect(usualPhrase(s)).toBe("usual 1d");
    expect(usualPhrase({ ...s, p75Seconds: 2 * day + 4 * 3600 })).toBe("usual 1d to 2d 4h");
  });
});

describe("staysFor", () => {
  test("moves back give a second visit; statuses of one column join; the last stay is open at until", () => {
    // To Do -> In Progress -> Blocked (same column) -> Review -> In Progress (back) -> Review, still there.
    const c = card("A-1", [
      [2, "1", "2"],
      [5, "2", "5"],
      [8, "5", "3"],
      [10, "3", "2"],
      [14, "2", "3"],
    ]);
    const stays = staysFor(c, BOARD.columns, created + 20 * H);
    expect(stays.map(brief)).toEqual([
      ["To Do", 2, "ended", 1, false],
      ["In Progress", 6, "ended", 1, false],
      ["Review", 2, "ended", 1, false],
      ["In Progress", 4, "ended", 2, true],
      ["Review", 6, "open", 2, false],
    ]);
    // A past `until` ignores later changes: the second In Progress visit is open then.
    expect(
      staysFor(c, BOARD.columns, created + 12 * H)
        .map(brief)
        .at(-1),
    ).toEqual(["In Progress", 2, "open", 2, true]);
  });

  test("a gap in the changelog drops the stays whose start it hides, and nothing is guessed", () => {
    // The second change leaves Review, which the first did not enter: a change is missing.
    const c = card("A-2", [
      [2, "1", "2"],
      [6, "3", "4"],
    ]);
    expect(staysFor(c, BOARD.columns, created + 10 * H).map(brief)).toEqual([
      ["To Do", 2, "ended", 1, false],
      ["Done", 4, "open", 1, false],
    ]);
    // An unknown creation time: no first stay.
    expect(staysFor({ ...c, created: 0 }, BOARD.columns, created + 10 * H).map((s) => s.column)).toEqual(["Done"]);
    // A creation time later than the changes (imported issues): the stays after the first change still count.
    const imported = { ...card("A-4", [[0, "1", "2"]]), created: created + 1 };
    expect(staysFor(imported, BOARD.columns, created).map(brief)).toEqual([["In Progress", 0, "open", 1, false]]);
  });

  test("without a board each status is a column, and a move back is one to an earlier category", () => {
    const c = card("A-3", [
      [1, "1", "2"],
      [3, "2", "5"],
      [4, "5", "1"],
    ]);
    expect(staysFor(c, undefined, created + 6 * H, statuses).map(brief)).toEqual([
      ["To Do", 1, "ended", 1, false],
      ["In Progress", 2, "ended", 1, false],
      ["Blocked", 1, "ended", 1, false],
      ["To Do", 2, "open", 2, true],
    ]);
  });
});

describe("baseline and verdicts", () => {
  const until = created + 1000 * H;
  // Cards that each spend `h` hours in Review, then go to Done.
  const reviewed = (n: number, h: (i: number) => number): IssueRecord[] =>
    Array.from({ length: n }, (_, i) =>
      card(`R-${i}`, [
        [1, "1", "2"],
        [2, "2", "3"],
        [2 + h(i), "3", "4"],
      ]),
    );
  const open = (hours: number): Stay => ({
    issueId: "x",
    key: "X-1",
    type: "Story",
    column: "Review",
    enteredAt: until - hours * H,
    leftAt: null,
    seconds: hours * 3600,
    visit: 1,
  });

  test("only in-progress columns, each visit counted; time to done per column", () => {
    const b = baseline(
      reviewed(3, () => 10),
      BOARD,
      until,
      { statuses },
    );
    expect(b.columns.map((c) => [c.column, c.n])).toEqual([
      ["In Progress", 3],
      ["Review", 3],
    ]);
    expect(b.toDone.get("In Progress")).toEqual(Array(3).fill({ staySeconds: 3600, toDoneSeconds: 11 * 3600 }));
    expect(b.toDone.has("To Do")).toBe(false);
    // Cards of other scopes, and stays that ended before `since`, do not count.
    const other = reviewed(2, () => 10).map((c) => ({ ...c, inScopeIds: ["board:2"] }));
    expect(baseline(other, BOARD, until, { statuses }).columns).toEqual([]);
    expect(
      baseline(
        reviewed(3, () => 10),
        BOARD,
        until,
        { statuses, since: created + 50 * H },
      ).columns,
    ).toEqual([]);
  });

  test("slow needs 10 completed stays, above p85 and at least twice the median; fast only for ended stays", () => {
    const nine = baseline(
      reviewed(9, (i) => 10 + i),
      BOARD,
      until,
      { statuses },
    );
    expect(judgeStay(open(100), nine).kind).toBe("unknown");
    const b = baseline(
      reviewed(10, (i) => 10 + i),
      BOARD,
      until,
      { statuses },
    ); // 10h..19h, median 14.5h, p85 17.65h
    const review = b.columns.find((c) => c.column === "Review")!;
    expect([review.medianSeconds, review.p85Seconds]).toEqual([52_200, 63_540]);
    expect(judgeStay(open(28), b).kind).toBe("usual"); // above p85, but under twice the median
    const slow = judgeStay(open(29), b);
    expect([slow.kind, slow.ratio]).toEqual(["slow", 2]);
    expect(judgeStay(open(1), b).kind).toBe("usual"); // still open: not "passed quickly"
    expect(judgeStay({ ...open(1), leftAt: until }, b).kind).toBe("fast");
    expect(judgeStay({ ...open(50), column: "To Do" }, b)).toEqual({ kind: "unknown", ratio: null, stats: null });
  });

  test("a scope without a board judges per status", () => {
    const jql: Scope = { ...BOARD, id: "jql:1", kind: "jql", columns: undefined };
    const cards = reviewed(10, (i) => 10 + i).map((c) => ({ ...c, inScopeIds: ["jql:1"] }));
    const b = baseline(cards, jql, until, { statuses });
    expect(b.columns.map((c) => c.column)).toEqual(["In Progress", "Review"]);
    expect(judgeStay(open(29), b).kind).toBe("slow");
  });
});
