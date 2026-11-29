import { describe, expect, test } from "bun:test";
import { diffIssue } from "../src/diff.ts";
import { describeChange } from "../src/render/common.ts";
import { stateFromFields } from "../src/jql.ts";
import { BOARD, H, T0, bot, context, hist, human, issue, item, statusItem } from "./helpers.ts";
import { parseWorkingDays } from "../src/workingtime.ts";

const inWindow = (h: number): number => T0 + h * H;

describe("net change per field", () => {
  test("multi-step status change reports start, end, path and board columns", () => {
    const d = diffIssue(
      issue({
        status: { id: "3", name: "Review", category: "indeterminate" },
        histories: [hist(inWindow(1), [statusItem("1", "2")]), hist(inWindow(5), [statusItem("2", "3")], human("Bob"))],
      }),
      context(),
    )!;
    const s = d.changes.find((c) => c.fieldId === "status")!;
    expect(s.from).toBe("To Do");
    expect(s.to).toBe("Review");
    expect(s.path).toEqual(["To Do", "In Progress", "Review"]);
    expect(s.authors).toEqual(["Ann", "Bob"]);
    expect(s.column).toEqual({ from: "To Do", to: "Review", fromIndex: 0, toIndex: 2 });
    expect(s.count).toBe(2);
  });

  test("changes outside the window are ignored; histories need not be sorted", () => {
    const d = diffIssue(
      issue({
        histories: [
          hist(inWindow(30), [item("duedate", "2026-12-01", "2026-12-09")]),
          hist(inWindow(2), [item("duedate", "2026-11-28", "2026-12-01")]),
          hist(inWindow(-5), [item("duedate", null, "2026-11-28")]),
        ],
      }),
      context(),
    )!;
    const due = d.changes.find((c) => c.fieldId === "duedate")!;
    expect([due.from, due.to, due.count]).toEqual(["2026-11-28", "2026-12-01", 1]);
  });

  test("a field that changes and goes back is hidden, unless showReverted", () => {
    const rec = issue({
      histories: [
        hist(inWindow(1), [item("assignee", "ann", "bob", { fromText: "Ann", toText: "Bob" })]),
        hist(inWindow(2), [item("assignee", "bob", "ann", { fromText: "Bob", toText: "Ann" })]),
      ],
    });
    expect(diffIssue(rec, context())).toBeNull();
    const shown = diffIssue(rec, context({ showReverted: true }))!;
    expect(shown.changes[0]!.reverted).toBe(true);
  });

  test("set fields cancel an add followed by a remove", () => {
    const d = diffIssue(
      issue({
        histories: [
          hist(inWindow(1), [
            { field: "Link", from: null, fromText: null, to: "ABC-9", toText: "This issue blocks ABC-9" },
          ]),
          hist(inWindow(2), [
            { field: "Link", from: null, fromText: null, to: "ABC-7", toText: "This issue relates to ABC-7" },
          ]),
          hist(inWindow(3), [
            { field: "Link", from: "ABC-9", fromText: "This issue blocks ABC-9", to: null, toText: null },
          ]),
          hist(inWindow(4), [
            { field: "Link", from: "ABC-3", fromText: "This issue relates to ABC-3", to: null, toText: null },
          ]),
        ],
      }),
      context(),
    )!;
    const link = d.changes[0]!;
    expect(link.kind).toBe("set");
    expect(link.added).toEqual(["This issue relates to ABC-7"]);
    expect(link.removed).toEqual(["This issue relates to ABC-3"]);
  });

  test("labels and sprints show added and removed values", () => {
    const d = diffIssue(
      issue({
        histories: [
          hist(inWindow(1), [item("labels", "a b", "a b c")]),
          hist(inWindow(2), [item("labels", "a b c", "b c")]),
          hist(inWindow(3), [
            {
              field: "Sprint",
              fieldId: "customfield_10020",
              from: "10",
              fromText: "Sprint 10",
              to: "10, 11",
              toText: "Sprint 10, Sprint 11",
            },
          ]),
        ],
      }),
      context(),
    )!;
    const labels = d.changes.find((c) => c.fieldId === "labels")!;
    expect(labels.added).toEqual(["c"]);
    expect(labels.removed).toEqual(["a"]);
    const sprint = d.changes.find((c) => c.fieldId === "customfield_10020")!;
    expect(sprint.added).toEqual(["Sprint 11"]);
  });

  test("long text fields get a line diff; short ones stay plain values", () => {
    const d = diffIssue(
      issue({
        histories: [
          hist(inWindow(1), [
            item("description", "Line one\nLine two\nLine three", "Line one\nLine 2\nLine three\nLine four"),
          ]),
          hist(inWindow(2), [item("Acceptance Criteria", null, "Works", { fieldId: "customfield_11229" })]),
        ],
      }),
      context(),
    )!;
    const desc = d.changes.find((c) => c.fieldId === "description")!;
    expect(desc.kind).toBe("text");
    expect(desc.text).toEqual({ added: ["Line 2", "Line four"], removed: ["Line two"] });
    const ac = d.changes.find((c) => c.fieldId === "customfield_11229")!;
    expect(ac.kind).toBe("scalar");
    expect(ac.to).toBe("Works");
  });

  test("datetime values with equal display are not a change", () => {
    const d = diffIssue(
      issue({
        histories: [
          hist(inWindow(1), [
            item("Date-InProgress", "2026-11-25T13:00:01+0000", "2026-11-25T13:00:40+0000", {
              fieldId: "customfield_11159",
            }),
          ]),
        ],
      }),
      context(),
    );
    expect(d).toBeNull();
  });

  test("default exclusions hide Rank unless named in --fields", () => {
    const rec = issue({
      histories: [hist(inWindow(1), [item("Rank", "", "", { fieldId: "customfield_10012", toText: "Ranked higher" })])],
    });
    expect(diffIssue(rec, context())).toBeNull();
    expect(diffIssue(rec, context({}, { include: ["rank"] }))!.changes).toHaveLength(1);
  });

  test("values at the end of the window undo later changes", () => {
    const d = diffIssue(
      issue({
        summary: "Renamed later",
        assignee: "Carol",
        status: { id: "4", name: "Done", category: "done" },
        histories: [
          hist(inWindow(2), [statusItem("1", "2")]),
          hist(inWindow(30), [
            statusItem("2", "4"),
            item("summary", "Make the thing", "Renamed later"),
            item("assignee", "ann", "carol", { fromText: "Ann", toText: "Carol" }),
          ]),
        ],
      }),
      context(),
    )!;
    expect(d.status).toBe("In Progress");
    expect(d.statusCategory).toBe("indeterminate");
    expect(d.summary).toBe("Make the thing");
    expect(d.assignee).toBe("Ann");
  });
});

describe("new issues, comments and bots", () => {
  test("an issue created in the window is new even without changes", () => {
    const d = diffIssue(issue({ created: inWindow(3) }), context())!;
    expect(d.isNew).toBe(true);
    expect(d.changes).toEqual([]);
    expect(diffIssue(issue({ created: inWindow(3) }), context({}, { include: ["status"] }))).toBeNull();
  });

  test("comments created or edited in the window are listed", () => {
    const d = diffIssue(
      issue({
        comments: [
          { id: "1", author: human("Bob"), created: inWindow(-50), updated: inWindow(-50), body: "old" },
          { id: "2", author: human("Bob"), created: inWindow(-50), updated: inWindow(4), body: "edited" },
          { id: "3", author: human("Ann"), created: inWindow(5), updated: inWindow(5), body: "new" },
        ],
      }),
      context(),
    )!;
    expect(d.comments.map((c) => [c.id, c.edited])).toEqual([
      ["2", true],
      ["3", false],
    ]);
  });

  test("--ignore-bots hides bot-only fields but keeps status, and keeps bot steps in the replay", () => {
    const d = diffIssue(
      issue({
        status: { id: "4", name: "Done", category: "done" },
        histories: [
          hist(inWindow(1), [statusItem("2", "3")], human()),
          hist(
            inWindow(2),
            [
              statusItem("3", "4"),
              item("Date-InProgress", null, "2026-11-25T14:00:00+0000", { fieldId: "customfield_11159" }),
            ],
            bot(),
          ),
          hist(inWindow(3), [item("labels", "", "triaged")], bot()),
        ],
      }),
      context({ ignoreBots: true }),
    )!;
    expect(d.changes.map((c) => c.fieldId)).toEqual(["status"]);
    expect(d.changes[0]!.to).toBe("Done");
    // The bot's step keeps its time in status, and the human step before it is where Review began.
    expect(d.changes[0]!.steps!.map((s) => [s.from, s.seconds])).toEqual([
      ["In Progress", 30 * 24 * 3600 + 3600],
      ["Review", 3600],
    ]);
  });
});

describe("time in status and column", () => {
  const S = (h: number): number => h * 3600;
  const steps = (d: ReturnType<typeof diffIssue>): Array<[string | null, number | null, number | null | undefined]> =>
    d!.changes.find((c) => c.fieldId === "status")!.steps!.map((s) => [s.from, s.seconds, s.columnSeconds]);

  test("each step counts from the previous status change, also before the window; columns span their statuses", () => {
    const rec = issue({
      created: inWindow(-100),
      status: { id: "4", name: "Done", category: "done" },
      histories: [
        hist(inWindow(-50), [statusItem("1", "2")]),
        hist(inWindow(2), [statusItem("2", "5")]),
        hist(inWindow(3), [statusItem("5", "3")]),
        hist(inWindow(9), [statusItem("3", "4")]),
        hist(inWindow(30), [statusItem("4", "2")]), // After --until: neither shown nor counted.
      ],
    });
    const d = diffIssue(rec, context());
    // In Progress and Blocked share a column: the column was left after 53h, not 52h or 1h.
    expect(steps(d)).toEqual([
      ["In Progress", S(52), undefined],
      ["Blocked", S(1), S(53)],
      ["Review", S(6), S(6)],
    ]);
    const s = d!.changes[0]!.steps!;
    expect(s[0]).toMatchObject({ at: inWindow(2), enteredAt: inWindow(-50), column: "In Progress" });
    expect(s[1]).toMatchObject({ columnEnteredAt: inWindow(-50) });
    // Working hours, 09:00 to 17:00 Mon to Fri: Monday 10:00 to Wednesday 14:00 is 7 + 8 + 5 hours.
    const working = { days: parseWorkingDays("mon-fri"), hours: { start: "09:00", end: "17:00" }, timezone: "UTC" };
    expect(steps(diffIssue(rec, context({ working })))).toEqual([
      ["In Progress", S(20), undefined],
      ["Blocked", S(1), S(21)],
      ["Review", S(2), S(2)],
    ]);
    // Without a board there are no column times.
    expect(steps(diffIssue(rec, context({ scopes: [{ ...BOARD, columns: undefined }] })))).toEqual([
      ["In Progress", S(52), undefined],
      ["Blocked", S(1), undefined],
      ["Review", S(6), undefined],
    ]);
  });

  test("the first status counts from creation, for old and new issues", () => {
    expect(
      steps(
        diffIssue(issue({ created: inWindow(-30), histories: [hist(inWindow(2), [statusItem("1", "2")])] }), context()),
      ),
    ).toEqual([["To Do", S(32), S(32)]]);
    expect(
      steps(
        diffIssue(
          issue({ created: inWindow(1), histories: [hist(inWindow(1.75), [statusItem("1", "2")])] }),
          context(),
        ),
      ),
    ).toEqual([["To Do", 45 * 60, 45 * 60]]);
  });

  test("a move back counts the time in the status it left; a reverted change keeps its steps", () => {
    const back = issue({
      histories: [hist(inWindow(-48), [statusItem("2", "3")]), hist(inWindow(4), [statusItem("3", "2")])],
    });
    expect(steps(diffIssue(back, context()))).toEqual([["Review", S(52), S(52)]]);
    const reverted = issue({
      created: inWindow(-10),
      histories: [hist(inWindow(1), [statusItem("2", "3")]), hist(inWindow(3), [statusItem("3", "2")])],
    });
    expect(diffIssue(reverted, context())).toBeNull();
    expect(steps(diffIssue(reverted, context({ showReverted: true })))).toEqual([
      ["In Progress", S(11), S(11)],
      ["Review", S(2), S(2)],
    ]);
  });

  test("an unknown creation time or a gap in the changelog gives no time, not a wrong one", () => {
    const noCreated = diffIssue(
      issue({
        created: Number.NaN,
        histories: [hist(inWindow(-5), [statusItem("1", "2")]), hist(inWindow(2), [statusItem("2", "3")])],
      }),
      context(),
    );
    const s = noCreated!.changes[0]!;
    expect(s.steps!.map((x) => [x.seconds, x.enteredAt])).toEqual([[S(7), inWindow(-5)]]);
    const first = diffIssue(
      issue({ created: Number.NaN, histories: [hist(inWindow(2), [statusItem("1", "2")])] }),
      context(),
    )!.changes[0]!;
    expect(first.steps!.map((x) => [x.seconds, x.enteredAt, x.columnSeconds])).toEqual([[null, null, null]]);
    expect(describeChange(first)).toBe("To Do → In Progress");
    // The second change leaves Review, but the first one entered In Progress: something is missing.
    const gap = diffIssue(
      issue({ histories: [hist(inWindow(-5), [statusItem("1", "2")]), hist(inWindow(2), [statusItem("3", "4")])] }),
      context(),
    );
    expect(steps(gap)).toEqual([["Review", null, null]]);
    // A creation time after the first change: that stay is unknown, and so is the column it began.
    const late = diffIssue(
      issue({
        created: inWindow(2),
        histories: [hist(inWindow(1), [statusItem("2", "5")]), hist(inWindow(3), [statusItem("5", "3")])],
      }),
      context(),
    );
    expect(steps(late)).toEqual([
      ["In Progress", null, undefined],
      ["Blocked", S(2), null],
    ]);
  });
});

describe("leaving a scope", () => {
  test("an issue that no longer matches the board and changed a filter field has left it", () => {
    const d = diffIssue(
      issue({
        status: { id: "6", name: "Closed", category: "done" },
        inScopeIds: [],
        leftScopeCandidateIds: [BOARD.id],
        histories: [hist(inWindow(1), [statusItem("3", "6")])],
      }),
      context(),
    )!;
    expect(d.leftScopeIds).toEqual([BOARD.id]);
    expect(d.primaryScopeId).toBe(BOARD.id);
    expect(d.changes[0]!.column).toEqual({ from: "Review", to: null, fromIndex: 2, toIndex: null });
  });

  test("an out-of-scope issue whose filter fields did not change is dropped", () => {
    const d = diffIssue(
      issue({
        inScopeIds: [],
        leftScopeCandidateIds: [BOARD.id],
        histories: [hist(inWindow(1), [item("duedate", null, "2026-12-01")])],
      }),
      context(),
    );
    expect(d).toBeNull();
  });

  test("an issue whose start status was not on a board column did not leave the board", () => {
    const d = diffIssue(
      issue({
        inScopeIds: [],
        leftScopeCandidateIds: [BOARD.id],
        histories: [hist(inWindow(1), [statusItem("5", "6"), statusItem("6", "6")])],
      }),
      context({ scopes: [{ ...BOARD, columns: [{ name: "Doing", statusIds: ["2"] }] }] }),
    );
    expect(d).toBeNull();
  });
});

describe("scope membership from the JQL at the start and the end", () => {
  const aiout = {
    ...BOARD,
    id: "board:2",
    label: "AI Outreach",
    jql: "project = ABC AND fixVersion = AIOUT",
    baseJql: "project = ABC AND fixVersion = AIOUT",
  };
  const stateNow = (versions: string[]) =>
    stateFromFields("1001", "ABC-1", {
      project: { id: "1", key: "ABC", name: "Alpha" },
      issuetype: { id: "7", name: "Story" },
      status: { id: "2", name: "In Progress" },
      fixVersions: versions.map((v, i) => ({ id: String(100 + i), name: v })),
    });
  const addVersion = (at: number, v: string) =>
    hist(at, [{ field: "Fix Version", fieldId: "fixVersions", from: null, fromText: null, to: "100", toText: v }]);
  const removeVersion = (at: number, v: string) =>
    hist(at, [{ field: "Fix Version", fieldId: "fixVersions", from: "100", fromText: v, to: null, toText: null }]);

  test("an old issue that got the fix version joined the board", () => {
    const d = diffIssue(
      issue({ stateNow: stateNow(["AIOUT"]), inScopeIds: [aiout.id], histories: [addVersion(inWindow(2), "AIOUT")] }),
      context({ scopes: [aiout], untilIsNow: true }),
    )!;
    expect(d.joinedScopeIds).toEqual([aiout.id]);
    expect(d.leftScopeIds).toEqual([]);
    const fv = d.changes.find((c) => c.fieldId === "fixVersions")!;
    expect([fv.kind, fv.added, fv.removed]).toEqual(["set", ["AIOUT"], []]);
  });

  test("an issue whose fix version was removed left the board", () => {
    const d = diffIssue(
      issue({
        stateNow: stateNow([]),
        inScopeIds: [],
        leftScopeCandidateIds: [aiout.id],
        histories: [removeVersion(inWindow(2), "AIOUT")],
      }),
      context({ scopes: [aiout], untilIsNow: true }),
    )!;
    expect(d.leftScopeIds).toEqual([aiout.id]);
    expect(d.scopeIds).toEqual([]);
  });

  test("an issue that never had the version did not leave, even when a filter field changed", () => {
    const d = diffIssue(
      issue({
        stateNow: stateNow(["OTHER"]),
        inScopeIds: [],
        leftScopeCandidateIds: [aiout.id],
        histories: [hist(inWindow(2), [item("issuetype", "Story", "Task", { from: "7", to: "8" })])],
      }),
      context({ scopes: [aiout], untilIsNow: true }),
    );
    expect(d).toBeNull();
  });

  test("a past window uses the state at its end, not now", () => {
    // Joined during the window, left after it: a member at the end of the window, and it joined.
    const d = diffIssue(
      issue({
        stateNow: stateNow([]),
        inScopeIds: [],
        leftScopeCandidateIds: [aiout.id],
        histories: [addVersion(inWindow(2), "AIOUT"), removeVersion(inWindow(40), "AIOUT")],
      }),
      context({ scopes: [aiout], untilIsNow: false }),
    )!;
    expect(d.scopeIds).toEqual([aiout.id]);
    expect(d.joinedScopeIds).toEqual([aiout.id]);
  });

  test("new issues are new, not joined; scope changes need the scope pseudo-field", () => {
    const d = diffIssue(
      issue({
        created: inWindow(1),
        stateNow: stateNow(["AIOUT"]),
        inScopeIds: [aiout.id],
        histories: [addVersion(inWindow(1), "AIOUT")],
      }),
      context({ scopes: [aiout], untilIsNow: true }),
    )!;
    expect(d.isNew).toBe(true);
    expect(d.joinedScopeIds).toEqual([]);
    const onlyStatus = diffIssue(
      issue({ stateNow: stateNow(["AIOUT"]), inScopeIds: [aiout.id], histories: [addVersion(inWindow(2), "AIOUT")] }),
      context({ scopes: [aiout], untilIsNow: true }, { include: ["status"] }),
    );
    expect(onlyStatus).toBeNull();
  });

  test("when the evaluator disagrees with Jira about now, the heuristic decides", () => {
    // Jira says the issue matches now, the evaluator says it does not (e.g. an unknown alias): trust Jira, claim no join.
    const d = diffIssue(
      issue({ stateNow: stateNow(["OTHER"]), inScopeIds: [aiout.id], histories: [addVersion(inWindow(2), "OTHER")] }),
      context({ scopes: [aiout], untilIsNow: true }),
    )!;
    expect(d.scopeIds).toEqual([aiout.id]);
    expect(d.joinedScopeIds).toEqual([]);
  });
});
