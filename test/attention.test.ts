import { describe, expect, test } from "bun:test";
import { stalledFor } from "../src/attention.ts";
import { diffIssue } from "../src/diff.ts";
import { makeSelector, type FieldSelection } from "../src/fields.ts";
import { buildReport, trimStalled } from "../src/report.ts";
import { Painter } from "../src/render/ansi.ts";
import { renderBoards } from "../src/render/board.ts";
import { renderHtml } from "../src/render/html.ts";
import { renderMarkdown } from "../src/render/markdown.ts";
import { renderText } from "../src/render/text.ts";
import { renderVisual } from "../src/render/visual.ts";
import { stalledDaysToCheck } from "../src/service.ts";
import { stalledJql } from "../src/collect.ts";
import { clockOf, parseWorkingDays } from "../src/workingtime.ts";
import type { IssueRecord } from "../src/types.ts";
import { BOARD, H, STATUSES, T0, context, hist, human, issue, item, statusItem } from "./helpers.ts";
import { doneCards, sampleReport, slowIssue, stalledIssue } from "./sample.ts";

const at = (h: number): number => T0 + h * H;
const codes = (rec: ReturnType<typeof issue>, ctx = context()): string[] =>
  diffIssue(rec, ctx)!.attention.map((a) => a.code);

describe("attention rules", () => {
  test("due date moved later, and due date removed", () => {
    const slipped = diffIssue(
      issue({ histories: [hist(at(1), [item("duedate", "2026-12-01", "2026-12-08")])] }),
      context(),
    )!;
    expect(slipped.attention).toEqual([
      { code: "due_date_slipped", field: "Due date", message: "Due date slipped 2026-12-01 → 2026-12-08 (+7d)" },
    ]);
    expect(codes(issue({ histories: [hist(at(1), [item("duedate", "2026-12-01", null)])] }))).toEqual([
      "due_date_removed",
    ]);
    expect(codes(issue({ histories: [hist(at(1), [item("duedate", "2026-12-08", "2026-12-01")])] }))).toEqual([]);
  });

  test("a start date moving later is not a slip", () => {
    expect(
      codes(
        issue({
          histories: [hist(at(1), [item("Start date", "2026-12-01", "2026-12-08", { fieldId: "customfield_11113" })])],
        }),
      ),
    ).toEqual([]);
  });

  test("reopened: out of a done status", () => {
    expect(codes(issue({ histories: [hist(at(1), [statusItem("4", "2")])] }))).toEqual(["reopened"]);
  });

  test("moved back uses board columns when known, else status categories", () => {
    expect(codes(issue({ histories: [hist(at(1), [statusItem("3", "2")])] }))).toEqual(["moved_back"]);
    expect(codes(issue({ histories: [hist(at(1), [statusItem("2", "3")])] }))).toEqual([]);
    const noBoard = context({
      scopes: [
        {
          id: "project:ABC",
          kind: "project",
          label: "ABC",
          jql: "project = ABC",
          baseJql: "project = ABC",
          projectKeys: ["ABC"],
        },
      ],
    });
    const rec = issue({ inScopeIds: ["project:ABC"], histories: [hist(at(1), [statusItem("2", "1")])] });
    expect(codes(rec, noBoard)).toEqual(["moved_back"]);
  });

  test("blocked by status name or by a new 'is blocked by' link", () => {
    expect(codes(issue({ histories: [hist(at(1), [statusItem("2", "5")])] }))).toEqual(["blocked"]);
    const link = { field: "Link", from: null, fromText: null, to: "XYZ-1", toText: "This issue is blocked by XYZ-1" };
    expect(codes(issue({ histories: [hist(at(1), [link])] }))).toEqual(["blocked"]);
  });

  test("flagged, priority raised, unassigned", () => {
    expect(
      codes(
        issue({ histories: [hist(at(1), [item("Flagged", null, "Impediment", { fieldId: "customfield_10003" })])] }),
      ),
    ).toEqual(["flagged"]);
    const prio = item("priority", "3", "1", { fromText: "Medium", toText: "Highest" });
    expect(codes(issue({ histories: [hist(at(1), [prio])] }))).toEqual(["priority_raised"]);
    const unassign = item("assignee", "ann", null, { fromText: "Ann", toText: null });
    expect(codes(issue({ assignee: null, histories: [hist(at(1), [unassign])] }))).toEqual(["unassigned"]);
    expect(
      codes(
        issue({
          assignee: null,
          status: { id: "4", name: "Done", category: "done" },
          histories: [hist(at(1), [unassign])],
        }),
      ),
    ).toEqual([]);
  });

  test("new issue with a top-two priority", () => {
    expect(codes(issue({ created: at(2), priority: { id: "2", name: "High" } }))).toEqual(["new_high_priority"]);
    expect(codes(issue({ created: at(2), priority: { id: "3", name: "Medium" } }))).toEqual([]);
  });
});

describe("stalled", () => {
  const until = at(24);
  const DAY = 24 * H;
  const opts = { until, days: 5, statuses: new Map(STATUSES.map((s) => [s.id, s])), columns: BOARD.columns };
  // In Progress for 8 days (entered from To Do), last activity at `lastAt`.
  const rec = (lastAt: number, over: Partial<IssueRecord> = {}): IssueRecord =>
    issue({
      created: until - 20 * DAY,
      histories: [hist(until - 8 * DAY, [statusItem("1", "2")]), hist(lastAt, [item("labels", null, "x")])],
      ...over,
    });

  test("in progress with no change or comment for at least N days; the boundary is exact", () => {
    expect(stalledFor(rec(until - 5 * DAY), opts)?.attention).toEqual({
      code: "stalled",
      message: "No activity for 5d · 8d in column In Progress",
    });
    expect(stalledFor(rec(until - 5 * DAY + 1000), opts)).toBeNull();
    const comment = { id: "c", author: human(), created: until - 6 * DAY, updated: until - 2 * DAY, body: "edited" };
    expect(stalledFor(rec(until - 6 * DAY, { comments: [comment] }), opts)).toBeNull(); // An edited comment is activity.
    expect(stalledFor(rec(until - 5 * DAY), { ...opts, days: 0 })).toBeNull();
    // A creation time of 0 is unknown, not 1970: no time at all shows nothing, else the changelog decides.
    expect(stalledFor(issue({ created: 0, histories: [] }), opts)).toBeNull();
    expect(stalledFor(rec(until - 6 * DAY, { created: 0 }), opts)?.attention.message).toBe(
      "No activity for 6d · 8d in column In Progress",
    );
  });

  test("to do and done issues are not stalled; the column time spans its statuses", () => {
    expect(stalledFor(rec(until - 9 * DAY, { status: STATUSES[0] }), opts)).toBeNull();
    expect(stalledFor(rec(until - 9 * DAY, { status: STATUSES[3] }), opts)).toBeNull();
    // In Progress → Blocked stays in the column In Progress: 8d in the column, 6d in Blocked.
    const blocked = rec(until - 6 * DAY, {
      status: STATUSES[4],
      histories: [hist(until - 8 * DAY, [statusItem("1", "2")]), hist(until - 6 * DAY, [statusItem("2", "5")])],
    });
    const s = stalledFor(blocked, opts)!;
    expect(s.info).toMatchObject({
      seconds: 6 * 24 * 3600,
      statusSeconds: 6 * 24 * 3600,
      column: "In Progress",
      columnSeconds: 8 * 24 * 3600,
    });
    expect(stalledFor(blocked, { ...opts, columns: undefined })!.attention.message).toBe(
      "No activity for 6d · 6d in Blocked",
    );
  });

  test("working time: 5 working days of 09:00 to 17:00 are 40 working hours, the week before Thursday noon", () => {
    const clock = clockOf({
      days: parseWorkingDays("mon-fri"),
      hours: { start: "09:00", end: "17:00" },
      timezone: "UTC",
    });
    const w = { ...opts, clock };
    // until is Thursday 26 Nov 12:00: 40 working hours back is Thursday 19 Nov 12:00, 7 calendar days.
    const s = stalledFor(rec(until - 7 * DAY), w)!;
    expect(s.info).toMatchObject({ seconds: 40 * 3600, columnSeconds: 48 * 3600 });
    expect(s.attention.message).toBe("No activity for 5d · 6d in column In Progress");
    expect(stalledFor(rec(until - 7 * DAY + 1000), w)).toBeNull();
    // The JQL reads every candidate: updated at most 5 working days (5 x 8h) before until, plus a minute.
    expect(stalledJql(BOARD, until, 5, "UTC", clock.dayMs)).toContain('updated <= "2026/11/24 20:01"');
  });

  test("checked only when on, selected and the window ends now", () => {
    const warnings: string[] = [];
    const sel = (s: Partial<FieldSelection>) => makeSelector({ include: null, exclude: [], defaultExclude: [], ...s });
    expect(stalledDaysToCheck(5, sel({}), true, warnings)).toBe(5);
    expect(stalledDaysToCheck(0, sel({}), true, warnings)).toBe(0);
    expect(stalledDaysToCheck(5, sel({ exclude: ["stalled"] }), true, warnings)).toBe(0);
    expect(stalledDaysToCheck(5, sel({ include: ["status"] }), true, warnings)).toBe(0);
    expect(stalledDaysToCheck(5, sel({ include: ["@workflow"] }), true, warnings)).toBe(5);
    expect(warnings).toEqual([]);
    expect(stalledDaysToCheck(5, sel({}), false, warnings)).toBe(0);
    expect(warnings[0]).toContain("checked only when the window ends now");
    expect(warnings[0]).toContain("(no activity for 5 days)");
    stalledDaysToCheck(5, sel({}), false, warnings, true);
    expect(warnings[1]).toContain("(no activity for 5 working days)");
  });

  test("the report lists unchanged stalled issues after the changes, not as changed", () => {
    const old = stalledIssue({
      id: "107",
      key: "ABC-107",
      histories: [hist(T0 - 30 * 24 * H, [statusItem("1", "2")])],
      comments: [],
    });
    const r = sampleReport([stalledIssue(), old], { stalledDays: 5 });
    expect(r.summary).toMatchObject({ issues: 4, stalled: 2, attention: 5 });
    expect(r.stalledDays).toBe(5);
    expect(r.attention.slice(-2).map((a) => [a.issueKey, a.code])).toEqual([
      ["ABC-107", "stalled"],
      ["ABC-106", "stalled"],
    ]);
    expect(r.issues.slice(-2).map((d) => [d.key, d.unchanged, d.changes.length])).toEqual([
      ["ABC-107", true, 0],
      ["ABC-106", true, 0],
    ]);
    // Without the rule (off, not selected or a past window) nothing is added.
    expect(sampleReport([stalledIssue()]).summary).toMatchObject({ issues: 4, stalled: 0, attention: 3 });
    // Display copies keep the longest stalled per scope and count the rest.
    const trimmed = trimStalled(r, 1);
    expect(trimmed.issues.map((d) => d.key)).not.toContain("ABC-106");
    expect(trimmed.stalledHidden).toEqual({ "board:1": 1 });
    expect(trimStalled(trimmed, 1)).toBe(trimmed);
  });
});

describe("slow for its column", () => {
  /** A report of `issues` (the window read) with a history of `history` plus `issues`, on the sample board. */
  const report = (
    issues: IssueRecord[],
    history: IssueRecord[],
    sel: Partial<FieldSelection> = {},
    stalledDays = 5,
  ) => {
    const ctx = context({ stalledDays }, sel);
    return buildReport({
      site: "https://example.atlassian.net",
      mode: "net",
      ctx,
      now: ctx.until,
      warnings: [],
      fields: { include: null, exclude: [] },
      issues,
      history: [
        {
          scopeId: "board:1",
          since: ctx.until - 84 * 24 * H,
          until: ctx.until,
          issues: [...issues, ...history],
          truncated: false,
          issuesRead: 0,
          requests: 0,
        },
      ],
    });
  };
  const text = (r: ReturnType<typeof report>): string =>
    renderText(r, { color: false, brief: true, textLines: 0, width: 200 });

  test("a stalled card that is also slow gets one item, with its total time in the column over its visits", () => {
    const bounced = stalledIssue({
      created: T0 - 30 * 24 * H,
      histories: [
        hist(T0 - 20 * 24 * H, [statusItem("1", "2")]),
        hist(T0 - 14 * 24 * H, [statusItem("2", "3")]),
        hist(T0 - 12 * 24 * H, [statusItem("3", "2")]),
      ],
    });
    const r = report([bounced], doneCards());
    expect(r.attention.map((a) => [a.issueKey, a.code, a.message])).toEqual([
      ["ABC-106", "stalled", "No activity for 10d · 19d in column In Progress over 2 visits; usual 1d to 3d"],
    ]);
    expect(r.issues[0]!.flow).toMatchObject({ column: "In Progress", seconds: 19 * 86400, visits: 2, verdict: "slow" });
    expect(r.summary).toMatchObject({ stalled: 1, slow: 1, attention: 1 });
    // Without the stalled rule, the same card gets a slow_for_column item.
    expect(report([bounced], doneCards(), {}, 0).attention.map((a) => a.message)).toEqual([
      "19d in In Progress over 2 visits; usual 1d to 3d",
    ]);
  });

  test("a column with fewer than 10 done cards says not enough history and judges nobody", () => {
    const r = report([], [slowIssue(), ...doneCards().slice(0, 9)]);
    expect(r.attention).toEqual([]);
    expect(r.flow![0]!.columns.map((c) => [c.column, c.n, c.enough, c.medianSeconds])).toEqual([
      ["In Progress", 9, false, 108000],
      ["Review", 9, false, 129600],
    ]);
    expect(text(r)).toContain(
      "Flow  usual = the middle half of cards done in the last 12w: In Progress not enough history (9 of 10 done cards) · Review not enough history (9 of 10 done cards)",
    );
    // A board column no done card visited is listed too.
    expect(report([], []).flow![0]!.columns.map((c) => [c.column, c.n, c.medianSeconds])).toEqual([
      ["In Progress", 0, null],
      ["Review", 0, null],
    ]);
  });

  test("the pseudo-field slow selects the flow verdicts, as stalled does its rule", () => {
    const flowOf = (sel: Partial<FieldSelection>) => report([], [slowIssue(), ...doneCards()], sel).flow;
    expect(flowOf({})).toHaveLength(1);
    expect(flowOf({ include: ["@workflow"] })).toHaveLength(1);
    expect(flowOf({ include: ["slow"] })).toHaveLength(1);
    expect(flowOf({ exclude: ["slow"] })).toBeUndefined();
    expect(flowOf({ include: ["Status"] })).toBeUndefined();
  });

  test("a past window judges at its end: the card's later moves do not count", () => {
    const later = slowIssue();
    later.histories.push(hist(T0 + 72 * H, [statusItem("3", "4")]));
    later.status = STATUSES[3]!;
    const r = report([], [later, ...doneCards()]);
    expect(r.attention.map((a) => [a.issueKey, a.message])).toEqual([
      ["ABC-107", "6d 4h in Review over 2 visits; usual 1d to 2d"],
    ]);
    expect(r.issues[0]).toMatchObject({ key: "ABC-107", status: "Review", unchanged: true });
  });

  test("printed outputs list the 20 slowest per scope; JSON has all", () => {
    const many = Array.from({ length: 22 }, (_, k) =>
      issue({
        id: `${300 + k}`,
        key: `ABC-${300 + k}`,
        status: STATUSES[2]!,
        created: T0 - 60 * 24 * H,
        histories: [hist(T0 - (10 + k) * 24 * H, [statusItem("1", "3")])],
      }),
    );
    const r = report([], [...many, ...doneCards()]);
    expect(r.attention).toHaveLength(22);
    expect(r.attention[0]!.issueKey).toBe("ABC-321"); // slowest first
    const out = text(r);
    expect(out).toContain("ABC-321  32d in Review");
    expect(out).not.toContain("ABC-300 ");
    expect(out).toContain("and 2 more slow (the 20 slowest are listed; JSON has all)");
    expect(trimStalled(r).issues).toHaveLength(20);
  });

  test("each card against its primary scope's baseline; a card that left its column is not slow; --history sets the period", () => {
    // Board 2 is a JQL scope: no columns, one per status.
    const { columns: _, boardId: __, ...rest } = BOARD;
    const BOARD2 = { ...rest, id: "board:2", kind: "jql" as const, label: "Ops", jql: "project = ABC" };
    // Board 2's done cards spent four times as long in each column: Review usual 4d to 8d there.
    const slower = doneCards().map((c) => ({
      ...c,
      inScopeIds: ["board:2"],
      histories: c.histories.map((h, k) => ({
        ...h,
        at: k ? c.histories[0]!.at + (h.at - c.histories[0]!.at) * 4 : h.at,
      })),
    }));
    const inReview = (id: string, days: number, scope: string) =>
      issue({
        id,
        key: `ABC-${id}`,
        status: STATUSES[2]!,
        inScopeIds: [scope],
        histories: [
          hist(T0 - (days + 1) * 24 * H, [statusItem("1", "2")]),
          hist(T0 - days * 24 * H, [statusItem("2", "3")]),
        ],
      });
    const both = inReview("401", 6, "board:1"); // 7d at the end: slow on board 1, usual on board 2
    const onlyTwo = inReview("402", 30, "board:2"); // 31d at the end: slow on board 2
    // In the window on board 2 only (its primary scope), 6d in Review: usual there, though slow on board 1's baseline.
    const second = issue({
      id: "404",
      key: "ABC-404",
      status: STATUSES[2]!,
      inScopeIds: ["board:2"],
      histories: [
        hist(T0 - 6 * 24 * H, [statusItem("1", "2")]),
        hist(T0 - 5 * 24 * H, [statusItem("2", "3")]),
        hist(T0 + 2 * H, [item("priority", "3", "4", { fromText: "Medium", toText: "Low" })]),
      ],
    });
    // Done through Blocked after Review: board 2 lists Blocked after Review (first visits), not first (A to Z).
    const blocked = issue({
      id: "405",
      key: "ABC-405",
      status: STATUSES[3]!,
      histories: [
        hist(T0 - 9 * 24 * H, [statusItem("1", "2")]),
        hist(T0 - 4 * 24 * H, [statusItem("2", "3")]),
        hist(T0 - 2 * 24 * H, [statusItem("3", "5")]),
        hist(T0 - 1 * 24 * H, [statusItem("5", "4")]),
      ],
    });
    // Left Review forward (to Done) in the window after 8d 5h there: done, not slow now.
    const left = issue({
      id: "403",
      key: "ABC-403",
      status: STATUSES[3]!,
      histories: [
        hist(T0 - 300 * H, [statusItem("1", "2")]),
        hist(T0 - 200 * H, [statusItem("2", "3")]),
        hist(T0 + 5 * H, [statusItem("3", "4")]),
      ],
    });
    const ctx = context({ scopes: [BOARD, BOARD2], stalledDays: 0 });
    const scopeHistory = (scopeId: string, issues: IssueRecord[], days = 84) => ({
      scopeId,
      since: ctx.until - days * 24 * H,
      until: ctx.until,
      issues: issues.map((i) => ({ ...i, inScopeIds: [scopeId] })),
      truncated: false,
      issuesRead: 0,
      requests: 0,
    });
    const build = (days: number) =>
      buildReport({
        site: "https://example.atlassian.net",
        mode: "net",
        ctx,
        now: ctx.until,
        warnings: [],
        fields: { include: null, exclude: [] },
        issues: [left, second],
        history: [
          scopeHistory("board:1", [both, left, second, ...doneCards()], days),
          scopeHistory("board:2", [both, onlyTwo, second, blocked, ...slower], days),
        ],
      });
    const r = build(84);
    expect(r.attention.map((a) => [a.issueKey, a.scopeId, a.code, a.message])).toEqual([
      ["ABC-402", "board:2", "slow_for_column", "31d in Review; usual 4d to 8d"],
      ["ABC-401", "board:1", "slow_for_column", "7d in Review; usual 1d to 2d"],
    ]);
    expect(r.flow!.map((f) => f.slow.map((c) => c.issueKey))).toEqual([["ABC-401"], ["ABC-402"]]);
    expect(r.issues.find((d) => d.key === "ABC-403")!.flow).toBeUndefined();
    expect(r.issues.find((d) => d.key === "ABC-404")!.flow).toMatchObject({ verdict: "usual", column: "Review" });
    expect(r.flow![1]!.columns.map((c) => c.column)).toEqual(["In Progress", "Review", "Blocked"]);
    // --history 14d: only ABC-403 was done in the period, so no column has enough history and nobody is judged.
    const short = build(14);
    expect(short.flow![0]).toMatchObject({ since: ctx.until - 14 * 24 * H, historyDays: 14 });
    expect(short.flow![0]!.columns.map((c) => c.n)).toEqual([1, 1]);
    expect(short.attention).toEqual([]);
  });
});

describe("due date at risk", () => {
  /** Open cards with a due date, against the sample's done cards; the window ends now. */
  const card = (id: string, dueDate: string | null, startedHoursAgo?: number, over: Partial<IssueRecord> = {}) =>
    issue({
      id,
      key: `ABC-${id}`,
      summary: `Card ${id}`,
      status: STATUSES[startedHoursAgo === undefined ? 0 : 1]!,
      dueDate,
      created: T0 - 20 * 24 * H,
      histories: startedHoursAgo === undefined ? [] : [hist(T0 - startedHoursAgo * H, [statusItem("1", "2")])],
      ...over,
    });
  /** `issues`: the window read (by default none); pass them in `history` too. */
  const report = (
    history: IssueRecord[],
    over: Partial<Parameters<typeof context>[0]> = {},
    sel = {},
    issues: IssueRecord[] = [],
  ) => {
    const ctx = context({ untilIsNow: true, jiraTimeZone: "UTC", ...over }, sel);
    return buildReport({
      site: "https://example.atlassian.net",
      mode: "net",
      ctx,
      now: ctx.until,
      warnings: [],
      fields: { include: null, exclude: [] },
      issues,
      history: [
        {
          scopeId: "board:1",
          since: ctx.until - 84 * 24 * H,
          until: ctx.until,
          issues: [...history, ...doneCards()],
          truncated: false,
          issuesRead: 0,
          requests: 0,
        },
      ],
    });
  };
  // Each alone against the done cards, so that no open card is a look-alike of another.
  const cases: Array<[IssueRecord, string | null, string | null]> = [
    // In Review for 2h, due in five weeks.
    [
      card("501", "2026-12-31", 48, {
        status: STATUSES[2]!,
        histories: [hist(T0 - 48 * H, [statusItem("1", "2")]), hist(at(22), [statusItem("2", "3")])],
      }),
      "on_track",
      null,
    ],
    // Half-hours keep the percentiles off midnight, where a due day ends.
    [card("502", "2026-11-28", 20.5), "at_risk", "due 28 Nov; likely done 28 Nov to 29 Nov: at risk"],
    [card("503", "2026-11-27", 20), "likely_late", "due 27 Nov; likely done 28 Nov to 30 Nov: likely late"],
    // The due day ended before the window did.
    [card("504", "2026-11-25", 24), "overdue", "due 25 Nov; overdue"],
    [card("506", "2026-02-30", 24), "unknown", null], // not a calendar day
    [
      card("507", "2026-11-20", 24, { status: STATUSES[3]!, histories: [hist(T0 - 48 * H, [statusItem("2", "4")])] }),
      null,
      null,
    ], // done
    [card("508", null, 24), null, null], // no due date
  ];
  const cards = cases.map(([c]) => c);

  test("an item for overdue, likely late and at risk; none for on track, unknown, a done card or no due date", () => {
    for (const [c, risk, message] of cases) {
      const r = report([c]);
      expect<unknown>([c.key, r.flow![0]!.due!.map((x) => x.risk)]).toEqual([c.key, risk ? [risk] : []]);
      expect<unknown>([c.key, r.attention.map((a) => [a.code, a.risk, a.message])]).toEqual([
        c.key,
        message ? [["due_date_at_risk", risk, message]] : [],
      ]);
      // Listed though nothing changed in the window, with the risk on the issue.
      expect<unknown>(r.issues.map((d) => [d.key, d.unchanged, d.due?.risk])).toEqual(
        message ? [[c.key, true, risk]] : [],
      );
      expect(r.summary.dueAtRisk).toBe(message ? 1 : 0);
    }
  });

  test("working time: the forecast skips the weekend, and the due day stays a calendar day", () => {
    // Started Thursday 00:30. On the calendar about 85% of the look-alikes were done by Tuesday
    // 06:06, before 1 Dec ends: on track. Mon to Fri, the weekend does not count: at risk.
    const c = card("510", "2026-12-01", -12.5);
    expect(report([c]).attention).toEqual([]);
    const r = report([c], { working: { days: parseWorkingDays("mon-fri"), hours: null, timezone: "UTC" } });
    expect(r.attention.map((a) => [a.code, a.risk, a.message])).toEqual([
      ["due_date_at_risk", "at_risk", "due 1 Dec; likely done 30 Nov to 2 Dec: at risk"],
    ]);
    expect(r.flow![0]!.due![0]).toMatchObject({ dueAt: Date.parse("2026-12-02T00:00:00Z"), lookAlikes: 12 });
  });

  test("most at risk first: overdue, likely late, at risk, then unknown and on track; the earliest due first", () => {
    const r = report([...cards, card("505", "2026-11-24", 24)]);
    const due = r.flow![0]!.due!;
    const rank = { overdue: 0, likely_late: 1, at_risk: 2, unknown: 3, on_track: 4 };
    for (let k = 1; k < due.length; k++) {
      const [a, b] = [due[k - 1]!, due[k]!];
      expect(
        rank[a.risk] < rank[b.risk] ||
          (rank[a.risk] === rank[b.risk] && (a.dueAt ?? Infinity) <= (b.dueAt ?? Infinity)),
      ).toBe(true);
    }
    expect(due.slice(0, 2).map((c) => c.issueKey)).toEqual(["ABC-505", "ABC-504"]);
    expect(r.attention.map((a) => a.issueKey)).toEqual(
      due.filter((c) => c.risk in { overdue: 1, likely_late: 1, at_risk: 1 }).map((c) => c.issueKey),
    );
  });

  test("before the change items, slow cards and stalled work; a changed card keeps its changes", () => {
    const slipped = card("509", "2026-11-27", 20, {
      histories: [
        hist(T0 - 20 * H, [statusItem("1", "2")]),
        hist(at(3), [item("duedate", "2026-11-26", "2026-11-27")]),
      ],
    });
    // Changed in the window (priority lowered: no item), on track: in Review for 2h, due in five weeks.
    const onTrack = card("512", "2026-12-31", 3, {
      status: STATUSES[2]!,
      histories: [
        hist(at(21), [statusItem("1", "2")]),
        hist(at(22), [statusItem("2", "3")]),
        hist(at(23), [item("priority", "3", "4", { fromText: "Medium", toText: "Low" })]),
      ],
    });
    const changed = [slipped, stalledIssue(), onTrack];
    const r = report([...changed, card("505", "2026-11-24", 24)], { stalledDays: 5 }, {}, changed);
    expect(r.attention.map((a) => [a.issueKey, a.code, a.risk ?? null])).toEqual([
      ["ABC-505", "due_date_at_risk", "overdue"],
      ["ABC-509", "due_date_at_risk", "likely_late"],
      ["ABC-509", "due_date_slipped", null],
      ["ABC-106", "stalled", null],
    ]);
    const d = r.issues.find((x) => x.key === "ABC-509")!;
    expect([d.unchanged, d.due?.risk, d.changes.map((c) => c.fieldId)]).toEqual([
      undefined,
      "likely_late",
      ["duedate"],
    ]);
    // Counted: the issues with an item, not every issue with a due risk (ABC-512 changed and is on track).
    expect(r.issues.find((x) => x.key === "ABC-512")!.due?.risk).toBe("on_track");
    expect([r.summary.dueAtRisk, r.summary.byScope[0]!.dueAtRisk]).toEqual([2, 2]);
  });

  test("judged by the primary scope only, from that scope's baseline", () => {
    const BOARD2 = { ...BOARD, id: "board:2", label: "Ops" };
    const ctx = context({ untilIsNow: true, jiraTimeZone: "UTC", scopes: [BOARD, BOARD2] });
    const scopeHistory = (scopeId: string, issues: IssueRecord[]) => ({
      scopeId,
      since: ctx.until - 84 * 24 * H,
      until: ctx.until,
      issues: issues.map((i) => ({ ...i, inScopeIds: [scopeId] })),
      truncated: false,
      issuesRead: 0,
      requests: 0,
    });
    // In both histories: board 1 lists it first, so only board 1 judges it.
    const both = card("510", "2026-11-25", 24);
    // In the window on board 2 only (its primary scope), though board 1's history has it too.
    const second = card("511", "2026-11-24", 24, {
      inScopeIds: ["board:2"],
      histories: [
        hist(T0 - 24 * H, [statusItem("1", "2")]),
        hist(at(2), [item("priority", "3", "4", { fromText: "Medium", toText: "Low" })]),
      ],
    });
    const r = buildReport({
      site: "https://example.atlassian.net",
      mode: "net",
      ctx,
      now: ctx.until,
      warnings: [],
      fields: { include: null, exclude: [] },
      issues: [second],
      history: [
        scopeHistory("board:1", [both, second, ...doneCards()]),
        scopeHistory("board:2", [both, second, ...doneCards()]),
      ],
    });
    expect(r.flow!.map((f) => f.due!.map((c) => c.issueKey))).toEqual([["ABC-510"], ["ABC-511"]]);
    expect(r.attention.map((a) => [a.issueKey, a.scopeId, a.code])).toEqual([
      ["ABC-511", "board:2", "due_date_at_risk"],
      ["ABC-510", "board:1", "due_date_at_risk"],
    ]);
    expect(r.summary.byScope.map((s) => s.dueAtRisk)).toEqual([1, 1]);
  });

  test("not judged for a past window, without the profile zone, or with forecast left out", () => {
    for (const r of [
      report(cards, { untilIsNow: false }),
      report(cards, { jiraTimeZone: undefined }),
      report(cards, {}, { exclude: ["forecast"] }),
    ]) {
      expect(r.attention).toEqual([]);
      expect(r.flow![0]).not.toHaveProperty("due");
      expect(r.summary).not.toHaveProperty("dueAtRisk");
    }
    // A past window says so, where an open card has a due date; one without such cards says nothing.
    const past = report(cards, { untilIsNow: false });
    expect(past.flow![0]!.dueJudged).toBe(false);
    expect(renderText(past, { color: false, brief: true, textLines: 0, width: 200 })).toContain(
      "\nDue dates  judged only for a window that ends now\n",
    );
    expect(report([card("508", null, 24)], { untilIsNow: false }).flow![0]).not.toHaveProperty("dueJudged");
    expect(report(cards, { untilIsNow: false }, { exclude: ["forecast"] }).flow![0]).not.toHaveProperty("dueJudged");
    // A done card with a due date does not count.
    const done = cases.find(([c]) => c.key === "ABC-507")![0];
    expect(report([done], { untilIsNow: false }).flow![0]).not.toHaveProperty("dueJudged");
  });

  test("printed outputs show the 20 most at risk per scope; brief ones fold them to a line per risk", () => {
    // 25 overdue cards, due 1 to 25 Nov, in progress since a day before the window.
    const late = Array.from({ length: 25 }, (_, i) =>
      card(String(600 + i), `2026-11-${String(i + 1).padStart(2, "0")}`, 24),
    );
    // Changed in the window, so first in issue order, but the least at risk: trimmed, though its changes stay.
    const changed = card("650", "2026-11-25", 24, {
      histories: [hist(T0 - 24 * H, [statusItem("1", "2")]), hist(at(2), [item("labels", null, "x")])],
    });
    const r = report([...late, changed], {}, {}, [changed]);
    expect(r.issues[0]!.key).toBe("ABC-650");
    expect(r.attention).toHaveLength(26);
    const shown = trimStalled(r);
    expect(shown.attention.map((a) => a.issueKey)).toEqual(late.slice(0, 20).map((c) => c.key)); // the earliest due first
    expect(shown.issues.map((d) => d.key)).toEqual(["ABC-650", ...late.slice(0, 20).map((c) => c.key)]);
    expect(shown.issues[0]!.attention).toEqual([]);
    expect(shown.dueHidden).toEqual({ "board:1": 6 });
    const plain = new Painter("none");
    const out = renderText(r, { color: false, brief: false, textLines: 0, width: 200 });
    // The header counts every item, in every view; the "and N more" line says what is not listed.
    expect(out).toContain("NEEDS ATTENTION (26)");
    expect(out).toContain("  and 6 more overdue or at risk (the 20 most at risk are listed; JSON has all)\n");
    const folded =
      "NEEDS ATTENTION (26)\n  Overdue (26)  ABC-600, ABC-601, ABC-602, ABC-603, ABC-604, and 21 more (JSON has all)\n\n";
    const brief = renderText(r, { color: false, brief: true, textLines: 0, width: 200 });
    expect(brief).toContain(folded);
    expect(brief).not.toContain("more overdue or at risk");
    // The split, unified and compact views and the board fold from the untrimmed report too.
    expect(renderVisual(r, plain, { width: 200, split: true, brief: false, context: 2, maxRows: 30 })).toContain(
      folded,
    );
    expect(renderBoards(r, plain, { width: 200, brief: false })).toContain(folded);
    expect(renderHtml(r, { context: 2, maxRows: 60, brief: false })).toContain(
      `<h2 id="needs-attention">Needs attention <span class="muted">26</span></h2>`,
    );
    expect(renderMarkdown(r, { brief: true, textLines: 0 })).toContain(
      "## Needs attention\n\n- **Overdue (26):** ABC-600, ABC-601, ABC-602, ABC-603, ABC-604, and 21 more (JSON has all)\n\n",
    );
  });

  test("a stalled card beyond the 20 shown stays listed for its due date", () => {
    // 21 stalled cards, quiet for 10d to 30d; the least quiet (7d) is also overdue, so the stalled trim drops its stalled item only.
    const quiet = (id: string, days: number, dueDate: string | null = null) =>
      stalledIssue({
        id,
        key: `ABC-${id}`,
        dueDate,
        comments: [
          { id: `c${id}`, author: human(), created: T0 - days * 24 * H, updated: T0 - days * 24 * H, body: "x" },
        ],
      });
    const stalled = [
      ...Array.from({ length: 20 }, (_, i) => quiet(String(700 + i), 9 + i)),
      quiet("799", 6, "2026-11-24"),
    ];
    const shown = trimStalled(report(stalled, { stalledDays: 5 }, {}, stalled));
    expect(shown.stalledHidden).toEqual({ "board:1": 1 });
    expect(shown.issues.find((d) => d.key === "ABC-799")?.attention.map((a) => a.code)).toEqual(["due_date_at_risk"]);
    expect(shown.attention.filter((a) => a.issueKey === "ABC-799").map((a) => a.code)).toEqual(["due_date_at_risk"]);
  });

  test("a card beyond both the slow and the due caps loses both items and is not listed", () => {
    // 21 cards in In Progress for 10d to 30d, all overdue; ABC-800 is the least slow and the least overdue.
    const cards = Array.from({ length: 21 }, (_, i) =>
      card(String(800 + i), `2026-10-${String(30 - i).padStart(2, "0")}`, (10 + i) * 24),
    );
    const full = report(cards, {}, {}, cards);
    expect(full.issues.filter((d) => d.attention.some((a) => a.code === "slow_for_column"))).toHaveLength(21);
    expect(full.attention.filter((a) => a.code === "due_date_at_risk")).toHaveLength(21);
    const shown = trimStalled(full);
    expect(shown.slowHidden).toEqual({ "board:1": 1 });
    expect(shown.dueHidden).toEqual({ "board:1": 1 });
    expect(shown.issues.map((d) => d.key)).not.toContain("ABC-800");
    expect(shown.attention.filter((a) => a.issueKey === "ABC-800")).toEqual([]);
    expect(shown.issues).toHaveLength(20);
  });
});
