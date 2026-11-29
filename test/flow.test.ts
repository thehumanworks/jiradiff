import { describe, expect, test } from "bun:test";
import {
  baseline,
  cardColumnTimes,
  cycleStart,
  type ColumnTime,
  columnStats,
  columnTimes,
  judgeColumnTime,
  judgedInWindow,
  lookAlikes,
  percentile,
  type Stay,
  staysFor,
  usualPhrase,
} from "../src/flow.ts";
import { explainCard, explainText } from "../src/explain.ts";
import { renderJson } from "../src/render/json.ts";
import { Painter } from "../src/render/ansi.ts";
import { renderHtml } from "../src/render/html.ts";
import { renderMarkdown } from "../src/render/markdown.ts";
import { renderText } from "../src/render/text.ts";
import { cardTimeline, explainView } from "../src/render/timeline.ts";
import { Viewer } from "../src/tui.ts";
import { buildReport } from "../src/report.ts";
import type { IssueRecord, Scope } from "../src/types.ts";
import { clockOf, parseWorkingDays, type WorkingTime } from "../src/workingtime.ts";
import { BOARD, context, H, hist, issue, STATUSES, statusItem, T0 } from "./helpers.ts";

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
    // Per column, the total over the visits; In Progress was left forward (final), Review is open.
    expect(columnTimes(stays).map((t) => [t.column, t.seconds / 3600, t.visits, t.open, t.final])).toEqual([
      ["To Do", 2, 1, false, true],
      ["In Progress", 10, 2, false, true],
      ["Review", 8, 2, true, false],
    ]);
    // Left backwards: not final.
    expect(columnTimes(staysFor(c, BOARD.columns, created + 12 * H)).find((t) => t.column === "Review")?.final).toBe(
      false,
    );
  });

  test("a move forward is to a later column, or without a board only to a done status", () => {
    const c = card("A-6", [
      [1, "1", "3"],
      [2, "3", "2"],
      [3, "2", "4"],
    ]);
    const forward = (cols?: typeof BOARD.columns) =>
      staysFor(c, cols, created + 5 * H, statuses).map((s) => [s.column, s.leftForward ?? "open"]);
    expect(forward(BOARD.columns)).toEqual([
      ["To Do", true],
      ["Review", false],
      ["In Progress", true],
      ["Done", "open"],
    ]);
    expect(forward(undefined)).toEqual([
      ["To Do", false],
      ["Review", false],
      ["In Progress", true],
      ["Done", "open"],
    ]);
    // A move to a status on no column is no move forward.
    const off = card("A-7", [
      [1, "1", "2"],
      [2, "2", "6"],
    ]);
    expect(columnTimes(staysFor(off, BOARD.columns, created + 5 * H)).map((t) => [t.column, t.final])).toEqual([
      ["To Do", true],
      ["In Progress", false],
    ]);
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
    // A gap hides when the card came back to In Progress: no open stay there.
    const back = card("A-5", [
      [2, "1", "3"],
      [6, "2", "5"],
    ]);
    expect(staysFor(back, BOARD.columns, created + 10 * H).map(brief)).toEqual([["To Do", 2, "ended", 1, false]]);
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
  const opts = { statuses, since: created };
  // Cards that each spend 1 hour in In Progress and `h` hours in Review, then go to Done.
  const reviewed = (n: number, h: (i: number) => number): IssueRecord[] =>
    Array.from({ length: n }, (_, i) =>
      card(`R-${i}`, [
        [1, "1", "2"],
        [2, "2", "3"],
        [2 + h(i), "3", "4"],
      ]),
    );
  const time = (column: string, seconds: number, over: Partial<ColumnTime> = {}): ColumnTime => ({
    column,
    seconds,
    visits: 1,
    complete: true,
    open: true,
    firstEnteredAt: until - seconds * 1000,
    enteredAt: until - seconds * 1000,
    leftAt: null,
    final: false,
    ...over,
  });
  const at = (b: ReturnType<typeof baseline>, column: string) => b.columns.find((c) => c.column === column)!;

  test("one sample per done card and column, its total over all visits; open cards only in toDone", () => {
    // Review 10h, back to In Progress for 1h, Review 10h again, then done: one Review sample of 20h.
    const bounced = card("B-1", [
      [1, "1", "2"],
      [2, "2", "3"],
      [12, "3", "2"],
      [13, "2", "3"],
      [23, "3", "4"],
    ]);
    // Bounces too, and is still in Review: the forecast clock runs from its first entry.
    const stillInReview = card("O-1", [
      [1, "1", "2"],
      [2, "2", "3"],
      [4, "3", "2"],
      [5, "2", "3"],
    ]);
    const done = [...reviewed(3, () => 10), bounced];
    const b = baseline([...done, stillInReview], BOARD, until, opts);
    expect(b.columns.map((c) => [c.column, c.n, c.maxSeconds / 3600])).toEqual([
      ["In Progress", 4, 2],
      ["Review", 4, 20],
    ]);
    expect(baseline(done, BOARD, until, opts).columns).toEqual(b.columns);
    expect(b.toDone.get("Review")).toEqual([
      ...[0, 1, 2].map((i) => ({ issueId: `R-${i}`, staySeconds: 10 * 3600, toDoneSeconds: 10 * 3600 })),
      { issueId: "B-1", staySeconds: 20 * 3600, toDoneSeconds: 21 * 3600 },
      { issueId: "O-1", staySeconds: 997 * 3600, toDoneSeconds: null, openSeconds: 998 * 3600 },
    ]);
    // From the start of work (In Progress at 1h): 11h for the plain ones, 22h for the bounced one.
    expect(b.startToDone.map((e) => [e.issueId, e.toDoneSeconds, e.openSeconds, e.staySeconds])).toEqual([
      ["R-0", 11 * 3600, undefined, 11 * 3600],
      ["R-1", 11 * 3600, undefined, 11 * 3600],
      ["R-2", 11 * 3600, undefined, 11 * 3600],
      ["B-1", 22 * 3600, undefined, 22 * 3600],
      ["O-1", null, 999 * 3600, 999 * 3600],
    ]);
    expect(b.toDone.has("To Do")).toBe(false);
    // Cards of other scopes do not count; a card done exactly at `since` is out, one a millisecond later is in.
    const other = done.map((c) => ({ ...c, inScopeIds: ["board:2"] }));
    expect(baseline(other, BOARD, until, opts).columns).toEqual([]);
    const three = reviewed(3, () => 10); // done at 12h
    expect(baseline(three, BOARD, until, { statuses, since: created + 12 * H }).columns).toEqual([]);
    expect(at(baseline(three, BOARD, until, { statuses, since: created + 12 * H - 1 }), "Review").n).toBe(3);
  });

  test("reopened cards: only the current cycle counts, from the done before the reopening", () => {
    // In Progress 1h, done at 2h; reopened at 30h: In Progress 2h, Review 3h (first entered after the done), done at 35h.
    const reopened = card("D-1", [
      [1, "1", "2"],
      [2, "2", "4"],
      [30, "4", "2"],
      [32, "2", "3"],
      [35, "3", "4"],
    ]);
    const b = baseline([reopened], BOARD, until, opts); // first done in the window: 2h
    expect(b.columns.map((c) => [c.column, c.maxSeconds / 3600])).toEqual([["In Progress", 1]]);
    expect(b.toDone.get("In Progress")).toEqual([{ issueId: "D-1", staySeconds: 3600, toDoneSeconds: 3600 }]);
    // Done before `since`, reopened, done again in the window: the second cycle.
    const late = baseline([reopened], BOARD, until, { statuses, since: created + 2.5 * H });
    expect(late.columns.map((c) => [c.column, c.maxSeconds / 3600])).toEqual([
      ["In Progress", 2],
      ["Review", 3],
    ]);
    expect([late.toDone.get("In Progress"), late.toDone.get("Review")]).toEqual([
      [{ issueId: "D-1", staySeconds: 2 * 3600, toDoneSeconds: 5 * 3600 }],
      [{ issueId: "D-1", staySeconds: 3 * 3600, toDoneSeconds: 3 * 3600 }],
    ]);
    // Reopened and open again: the done cycle, and the open one from the reopening.
    const open = card("D-2", [
      [1, "1", "2"],
      [2, "2", "4"],
      [30, "4", "2"],
      [32, "2", "3"],
    ]);
    expect(baseline([open], BOARD, until, opts).toDone.get("In Progress")).toEqual([
      { issueId: "D-2", staySeconds: 3600, toDoneSeconds: 3600 },
      { issueId: "D-2", staySeconds: 2 * 3600, toDoneSeconds: null, openSeconds: 970 * 3600 },
    ]);
    // Done, reopened, done, reopened: the cycle starts at the second done.
    const twice = card("D-4", [
      [1, "1", "2"],
      [2, "2", "4"],
      [30, "4", "2"],
      [31, "2", "4"],
      [60, "4", "2"],
    ]);
    expect(cycleStart(twice, until, statuses)).toBe(created + 31 * H);
    // A done counts from 24h on: 23h59m then reopened is no cycle start, exactly 24h is.
    const M = 1 / 60;
    const doneFor = (hours: number) =>
      card("D-5", [
        [1, "1", "2"],
        [10, "2", "4"],
        [10 + hours, "4", "2"],
      ]);
    expect(cycleStart(doneFor(24 - M), until, statuses)).toBeUndefined();
    expect(cycleStart(doneFor(24), until, statuses)).toBe(created + 10 * H);
    // Still done at until, for only an hour: a completion all the same.
    const justDone = card("D-6", [
      [1, "1", "2"],
      [999, "2", "4"],
    ]);
    expect(at(baseline([justDone], BOARD, until, opts), "In Progress").maxSeconds).toBe(998 * 3600);
    // Each done pairs with the next reopening: the done at 10h lasted a minute, so the sample ends at the done at 20h.
    const flicker = card("D-7", [
      [1, "1", "2"],
      [10, "2", "4"],
      [10 + M, "4", "2"],
      [20, "2", "4"],
      [100, "4", "2"],
    ]);
    expect(at(baseline([flicker], BOARD, until, opts), "In Progress").maxSeconds).toBe(19 * 3600 - 60);
    // 100h in Review, done, reopened into Review an hour ago: judged on that hour.
    const back = card("D-3", [
      [1, "1", "3"],
      [101, "3", "4"],
      [999, "4", "3"],
    ]);
    expect(cardColumnTimes(back, BOARD.columns, until, statuses).find((t) => t.column === "Review")).toMatchObject({
      seconds: 3600,
      visits: 1,
      complete: true,
    });

    // 228h in Review, dragged to Done for a minute and back: no new cycle, and no completion.
    const ref = baseline(
      reviewed(10, (i) => (i < 7 ? 10 : 40)),
      BOARD,
      until,
      opts,
    );
    const moves: [number, string, string][] = [
      [1, "1", "3"],
      [229, "3", "4"],
      [229 + 1 / 60, "4", "3"],
    ];
    const slip = card("S-1", moves);
    expect(cycleStart(slip, created + 239 * H, statuses)).toBeUndefined();
    const review = cardColumnTimes(slip, BOARD.columns, created + 239 * H, statuses).find(
      (t) => t.column === "Review",
    )!;
    expect([review.seconds, review.visits, judgeColumnTime(review, ref).kind]).toEqual([238 * 3600 - 60, 2, "slow"]);
    const doneLater = baseline([card("S-2", [...moves, [239, "3", "4"]])], BOARD, until, opts);
    expect(doneLater.toDone.get("Review")).toEqual([
      { issueId: "S-2", staySeconds: 238 * 3600 - 60, toDoneSeconds: 238 * 3600 },
    ]);
  });

  test("gaps: no samples from a cycle with a gap, nor from a first visit of unknown start", () => {
    // In Progress -> Review, then a change that leaves In Progress for Done: a change is missing.
    const gap = card("G-1", [
      [1, "1", "2"],
      [2, "2", "3"],
      [5, "2", "4"],
    ]);
    expect(baseline([gap], BOARD, until, opts).columns).toEqual([]);
    expect(cardColumnTimes(gap, BOARD.columns, until, statuses).every((t) => !t.complete)).toBe(true);
    // Created in In Progress at an unknown time: Review counts, In Progress does not.
    const unknownStart = card("G-2", [
      [3, "2", "3"],
      [13, "3", "4"],
    ]);
    const b = baseline([{ ...unknownStart, created: 0 }], BOARD, until, opts);
    expect(b.columns.map((c) => [c.column, c.n])).toEqual([["Review", 1]]);
    // ... and when it comes back to In Progress, that time is incomplete.
    const revisit = {
      ...card("G-3", [
        [3, "2", "3"],
        [5, "3", "2"],
      ]),
      created: 0,
    };
    expect(cardColumnTimes(revisit, BOARD.columns, until, statuses).map((t) => [t.column, t.complete])).toEqual([
      ["Review", true],
      ["In Progress", false],
    ]);
    // A gap before the current cycle leaves it judgeable.
    const before = card("G-4", [
      [1, "1", "2"],
      [2, "3", "4"],
      [30, "4", "3"],
    ]);
    expect(cardColumnTimes(before, BOARD.columns, until, statuses).find((t) => t.column === "Review")?.complete).toBe(
      true,
    );
  });

  test("slow: 10 cards, above p85 (not equal), at least twice the median and 4h; fast: final and below p15", () => {
    // Review: seven cards 10h, three 40h. Median and p15 10h, p85 40h.
    const b = baseline(
      reviewed(10, (i) => (i < 7 ? 10 : 40)),
      BOARD,
      until,
      opts,
    );
    expect([at(b, "Review").medianSeconds, at(b, "Review").p15Seconds, at(b, "Review").p85Seconds]).toEqual([
      10 * 3600,
      10 * 3600,
      40 * 3600,
    ]);
    expect(judgeColumnTime(time("Review", 40 * 3600), b).kind).toBe("usual");
    const slow = judgeColumnTime(time("Review", 40 * 3600 + 1), b);
    expect([slow.kind, slow.ratio]).toEqual(["slow", (40 * 3600 + 1) / (10 * 3600)]);
    expect(judgeColumnTime(time("Review", 100 * 3600, { complete: false }), b).kind).toBe("unknown");
    const nine = baseline(
      reviewed(9, (i) => (i < 7 ? 10 : 40)),
      BOARD,
      until,
      opts,
    );
    expect(judgeColumnTime(time("Review", 100 * 3600), nine).kind).toBe("unknown");
    // Fast needs a final time below p15: not while open, not after a move back, not at p15 itself.
    const left = { open: false, leftAt: until, final: true };
    expect(judgeColumnTime(time("Review", 10 * 3600 - 1, left), b).kind).toBe("fast");
    expect(judgeColumnTime(time("Review", 10 * 3600, left), b).kind).toBe("usual");
    expect(judgeColumnTime(time("Review", 3600), b).kind).toBe("usual");
    expect(judgeColumnTime(time("Review", 3600, { ...left, final: false }), b).kind).toBe("usual");
    expect(judgeColumnTime(time("To Do", 900 * 3600), b)).toEqual({ kind: "unknown", ratio: null, stats: null });

    // Two Review visits of 25h each: each alone is usual, the 50h total is slow.
    const bouncing = card("B-2", [
      [1, "1", "2"],
      [2, "2", "3"],
      [27, "3", "2"],
      [28, "2", "3"],
    ]);
    const review = cardColumnTimes(bouncing, BOARD.columns, created + 53 * H, statuses).find(
      (t) => t.column === "Review",
    )!;
    expect([review.seconds / 3600, review.visits, review.open]).toEqual([50, 2, true]);
    expect(judgeColumnTime(review, b).kind).toBe("slow");
    expect([judgedInWindow(review, until), judgedInWindow(time("Review", 1, left), until - 1)]).toEqual([true, true]);
    expect(judgedInWindow(time("Review", 1, left), until)).toBe(false);

    // A column automation passes in no time (median 0): slow only from 4h on, with no ratio.
    const instant = baseline(
      reviewed(10, () => 0),
      BOARD,
      until,
      opts,
    );
    expect(judgeColumnTime(time("Review", 4 * 3600 - 1), instant).kind).toBe("usual");
    expect(judgeColumnTime(time("Review", 4 * 3600), instant)).toMatchObject({ kind: "slow", ratio: null });
  });

  test("a scope without a board judges per status; slow needs twice the median when p85 is under it", () => {
    const jql: Scope = { ...BOARD, id: "jql:1", kind: "jql", columns: undefined };
    const cards = reviewed(10, (i) => 10 + i).map((c) => ({ ...c, inScopeIds: ["jql:1"] }));
    const b = baseline(cards, jql, until, opts); // Review 10h..19h: median 14.5h, p85 17.65h
    expect(b.columns.map((c) => c.column)).toEqual(["In Progress", "Review"]);
    expect(judgeColumnTime(time("Review", 28 * 3600), b).kind).toBe("usual");
    expect(judgeColumnTime(time("Review", 29 * 3600), b).kind).toBe("slow");
  });

  test("look-alikes: of the cards not done after the elapsed time, how much longer they took", () => {
    const entries = [30, 10, 15, 20].map((h) => ({ issueId: "", staySeconds: 0, toDoneSeconds: h * 3600 }));
    const open = [25, 5, 15].map((h) => ({ issueId: "", staySeconds: 0, toDoneSeconds: null, openSeconds: h * 3600 }));
    // At exactly the elapsed time: done with 0 remaining, or still open.
    expect(lookAlikes([...entries, ...open], 15 * 3600)).toEqual({
      remaining: [0, 5 * 3600, 15 * 3600],
      stillOpen: 2,
      censored: 1,
    });
  });
});

describe("working time, end to end", () => {
  // Monday 30 Nov 2026, 10:00 UTC. Twelve cards done in the four weeks before, each in Review
  // from a Tuesday 09:00 for 20 to 31 hours (no weekend in between): median 25h 30m.
  const until = Date.parse("2026-11-30T10:00:00Z");
  const tuesday = Date.parse("2026-11-03T09:00:00Z");
  const doneCards = Array.from({ length: 12 }, (_, i) => {
    const start = tuesday + (i % 4) * 7 * 24 * H;
    return issue({
      id: `d${i}`,
      key: `ABC-${300 + i}`,
      status: statuses.get("4")!,
      created: start - 2 * H,
      histories: [
        hist(start - H, [statusItem("1", "2")]),
        hist(start, [statusItem("2", "3")]),
        hist(start + (20 + i) * H, [statusItem("3", "4")]),
      ],
    });
  });
  // In Review from Friday 15:00: 67 hours on the calendar, 19 on working days (9 on Friday, 10 on Monday).
  const friday = issue({
    id: "f",
    key: "ABC-399",
    status: statuses.get("3")!,
    created: Date.parse("2026-11-26T09:00:00Z"),
    histories: [
      hist(Date.parse("2026-11-27T09:00:00Z"), [statusItem("1", "2")]),
      hist(Date.parse("2026-11-27T15:00:00Z"), [statusItem("2", "3")]),
    ],
  });
  const report = (working?: WorkingTime, extra: IssueRecord[] = []) =>
    buildReport({
      site: "https://example.atlassian.net",
      mode: "net",
      ctx: context({ since: until - 24 * H, until, ...(working ? { working } : {}) }),
      now: until,
      warnings: [],
      fields: { include: null, exclude: [] },
      issues: [],
      history: [
        {
          scopeId: BOARD.id,
          since: until - 12 * 7 * 24 * H,
          until,
          issues: [...doneCards, friday, ...extra],
          truncated: false,
          issuesRead: 13 + extra.length,
          requests: 1,
        },
      ],
    });
  const monFri: WorkingTime = { days: parseWorkingDays("mon-fri"), hours: null, timezone: "UTC" };

  test("a Friday-to-Monday stay in Review is slow on the calendar, and not in working time", () => {
    const calendar = report();
    expect(calendar.attention.map((a) => [a.issueKey, a.message])).toEqual([
      ["ABC-399", "2d 19h in Review; usual 22h 45m to 1d 4h"],
    ]);
    expect(renderJson(calendar)).not.toContain('"clock"');
    expect(renderText(calendar, { color: false, brief: true, textLines: 4, width: 120 })).not.toContain("working");

    const working = report(monFri);
    expect(working.attention).toEqual([]);
    expect(working.issues).toEqual([]); // not slow, so not listed
    expect(working.flow![0]!.columns.find((c) => c.column === "Review")).toMatchObject({
      n: 12,
      medianSeconds: 91_800,
    });
    expect(working.clock).toMatchObject({ kind: "working", days: monFri.days, hours: null, daySeconds: 86_400 });
    expect(JSON.parse(renderJson(working)).clock.text).toBe(
      "working time: Mon to Fri, whole days, UTC; 1d = 24h of working time; holidays not known",
    );
    expect(renderText(working, { color: false, brief: true, textLines: 4, width: 120 })).toContain(
      "\nDurations  working time: Mon to Fri, whole days, UTC;",
    );
  });

  test("working hours: a day is a working day of 8 hours, in the verdicts and in explain", () => {
    const nine = { ...monFri, hours: { start: "09:00", end: "17:00" } };
    // The done cards' Review stays cross a night: 8 to 15 working hours. Three more cross a weekend,
    // Friday 15:00 to Monday 11:00: 4 working hours (68 on the calendar). Median 8h, one working day.
    const weekend = [6, 13, 20].map((day, i) => {
      const fri = Date.parse(`2026-11-${String(day).padStart(2, "0")}T15:00:00Z`);
      return issue({
        id: `w${i}`,
        key: `ABC-${380 + i}`,
        status: statuses.get("4")!,
        created: fri - 2 * H,
        histories: [
          hist(fri - H, [statusItem("1", "2")]),
          hist(fri, [statusItem("2", "3")]),
          hist(fri + 68 * H, [statusItem("3", "4")]),
        ],
      });
    });
    // In Review from Monday 16 Nov 09:00: 81 working hours, slow; the Friday card's 3 is not.
    const slow = issue({
      id: "s",
      key: "ABC-390",
      status: statuses.get("3")!,
      created: Date.parse("2026-11-12T09:00:00Z"),
      histories: [
        hist(Date.parse("2026-11-13T09:00:00Z"), [statusItem("1", "2")]),
        hist(Date.parse("2026-11-16T09:00:00Z"), [statusItem("2", "3")]),
      ],
    });
    const r = report(nine, [...weekend, slow]);
    expect(r.flow![0]!.columns.find((c) => c.column === "Review")).toMatchObject({ n: 15, medianSeconds: 8 * 3600 });
    // Durations and the usual range in days of 8 working hours.
    expect(r.attention.map((a) => [a.issueKey, a.message])).toEqual([
      ["ABC-390", "10d 1h in Review; usual 1d to 1d 3h"],
    ]);
    expect(r.clock?.daySeconds).toBe(8 * 3600);
    const b = baseline([...doneCards, friday], BOARD, until, {
      statuses,
      since: until - 12 * 7 * 24 * H,
      clock: clockOf(nine),
    });
    const e = explainCard(friday, b, BOARD.columns, until, statuses);
    const text = explainText(e);
    expect(text).toContain(
      "\nclock working mon,tue,wed,thu,fri 09:00-17:00 UTC | 1d = 8h (durations and shares in working time",
    );
    // Started Friday 09:00: 8 working hours on Friday and 1 on Monday, so 1d 1h of 8-hour days.
    expect(text).toContain("| elapsed 1d 1h");
    expect(text).toContain("now Review since 2026-11-27T15:00Z (0d 3h)");
    // The pictures: the visit's time is working time, and every output names the clock.
    expect(cardTimeline(e)!.visits.find((v) => v.column === "Review")!.seconds).toBe(3 * 3600);
    const label = "working time: Mon to Fri, 09:00 to 17:00 UTC; 1d = 8h of working time; holidays not known";
    const none = new Painter("none", "dark");
    expect(explainView(e, none, { width: 160, tz: "UTC" }).join("\n")).toContain(
      `Durations in ${label}; the axis shows calendar time.`,
    );
    expect(renderMarkdown(r, { brief: false, textLines: 4 })).toContain(`\n_Durations in ${label}_\n`);
    expect(renderHtml(r, { context: 2, maxRows: 60, brief: false })).toContain(
      `<p class="win muted">Durations in ${label}</p>`,
    );
    const extras = { counts: new Map(), cards: new Map(), warnings: [] };
    const bar = new Viewer(r, none, { split: null, context: 3, maxRows: 400, mode: "diff", extras }).frame(160, 30)[0]!;
    expect(bar).toContain("(24h calendar; durations in working time, 1d = 8h)");
  });
});
