import { describe, expect, test } from "bun:test";
import { JiraClient, type FetchLike } from "../src/jira.ts";
import { McpServer } from "../src/mcp.ts";
import { scopeTrend } from "../src/trend.ts";
import type { Author, ChangeItem, IssueRecord } from "../src/types.ts";
import { renderHtml } from "../src/render/html.ts";
import { flowLines, renderText } from "../src/render/text.ts";
import { reporterAtCreation, type ScopeUnplanned, scopeUnplanned } from "../src/unplanned.ts";
import { unplannedListing, unplannedToolText } from "../src/unplannedtool.ts";
import { clockOf, parseWorkingDays, parseWorkingHours } from "../src/workingtime.ts";
import { buildReport } from "../src/report.ts";
import { BOARD, context, H, hist, human, issue, item, STATUSES, statusItem, T0 } from "./helpers.ts";
import { sampleReport, trendCards, unplannedCards } from "./sample.ts";

const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const D = 24 * H;
const COLS = BOARD.columns!;
const ann = human("Ann");
const bob = human("Bob");

/** A card created at `created` by `reporter`, moved to In Progress at `start` by `by`. */
function card(key: string, created: number, start: number | null, over: Partial<IssueRecord> = {}, by: Author = bob) {
  return issue({
    id: key,
    key,
    url: `https://example.atlassian.net/browse/${key}`,
    created,
    reporter: ann,
    status: statuses.get(start === null ? "1" : "2")!,
    histories: start === null ? [] : [hist(start, [statusItem("1", "2")], by)],
    ...over,
  });
}

/** Unplanned work of the window (T0, T0 + D] over `cards`, with a 12-week history. */
function unplanned(
  cards: IssueRecord[],
  o: { clock?: ReturnType<typeof clockOf>; since?: number; truncated?: boolean } = {},
) {
  const since = o.since ?? T0;
  const trend = scopeTrend(cards, COLS, {
    since,
    until: T0 + D,
    historySince: T0 + D - 12 * 7 * D,
    truncated: o.truncated ?? false,
    statuses,
    ...(o.clock ? { clock: o.clock } : {}),
  });
  const byKey = new Map(cards.map((c) => [c.key, c]));
  return scopeUnplanned(cards, COLS, trend, {
    statuses,
    priorityOrder: ["1", "2", "3", "4", "5"],
    byKey,
    ...(o.clock ? { clock: o.clock } : {}),
  });
}
const keys = (u: ScopeUnplanned) => u.cards.map((c) => c.issueKey);
const one = (c: IssueRecord, extra: IssueRecord[] = []) =>
  unplanned([c, ...extra]).cards.find((x) => x.issueKey === c.key)!;

describe("the definition", () => {
  test("a first start in the window at most a day after creation; of the cards started in the window", () => {
    const u = unplanned([
      card("A", T0 + H, T0 + 3 * H), // created and started in the window
      card("B", T0 - 20 * H, T0 + 2 * H), // created the day before, started 22h later
      card("C", T0 - 2 * H, T0 + 23 * H), // 25h: not soon
      card("D", T0 + 2 * H, null), // not started
      card("E", T0 - 30 * D, T0 + 5 * H), // an old card started now: planned
      card("F", T0 + 3 * H, T0 + 3 * H, { histories: [], status: statuses.get("2")! }), // created in progress
    ]);
    expect(keys(u)).toEqual(["B", "A", "F"]);
    expect([u.count, u.of, u.share]).toEqual([3, 5, 0.6]);
    expect(u.cards.find((c) => c.issueKey === "F")).toMatchObject({ delaySeconds: 0, startedBy: "Ann" });
    expect(u.cards[0]).toMatchObject({
      delaySeconds: 22 * 3600,
      startedBy: "Bob",
      reporter: "Ann",
      status: "In Progress",
    });
  });

  test("window edges: a start at the window's start belongs to the window before, one at its end to this one", () => {
    expect(unplanned([card("A", T0 - H, T0)]).of).toBe(0);
    expect(keys(unplanned([card("A", T0 + D - H, T0 + D)]))).toEqual(["A"]);
    // Exactly a day after creation is soon; a minute more is not.
    expect(keys(unplanned([card("A", T0, T0 + D)]))).toEqual(["A"]);
    expect(keys(unplanned([card("A", T0 - 60_000, T0 + D)]))).toEqual([]);
  });

  test("a restart after a reopening counts as started, never as unplanned; a card counts once", () => {
    const c = card("A", T0 - 10 * D, null, {
      histories: [
        hist(T0 - 10 * D + H, [statusItem("1", "2")]),
        hist(T0 - 8 * D, [statusItem("2", "4")]),
        hist(T0 + H, [statusItem("4", "1")]),
        hist(T0 + 2 * H, [statusItem("1", "2")]),
        hist(T0 + 3 * H, [statusItem("2", "1")]),
        hist(T0 + 4 * H, [statusItem("1", "2")]),
      ],
    });
    expect(unplanned([c])).toMatchObject({ count: 0, of: 1 });
    // Two cycles started in one 7-day window, the first within a day of creation: one card of one.
    const twice = card("B", T0 - 5 * D, null, {
      histories: [
        hist(T0 - 5 * D + H, [statusItem("1", "2")]),
        hist(T0 - 4 * D, [statusItem("2", "4")]),
        hist(T0 - 2 * D, [statusItem("4", "2")]),
      ],
    });
    expect(unplanned([twice], { since: T0 + D - 7 * D })).toMatchObject({ count: 1, of: 1 });
  });

  test("under working time, a day is a working day: a card created on Friday evening and started on Monday is soon", () => {
    const clock = clockOf({ days: parseWorkingDays("mon-fri"), hours: parseWorkingHours("9-17"), timezone: "UTC" });
    // T0 is Wednesday 25 Nov 2026 12:00 UTC; a 7-day window ending T0 + D.
    const fri = Date.parse("2026-11-20T16:30:00Z");
    const mon = Date.parse("2026-11-23T10:00:00Z");
    const c = card("A", fri, mon);
    expect(unplanned([c], { since: T0 + D - 7 * D }).count).toBe(0);
    const u = unplanned([c], { since: T0 + D - 7 * D, clock });
    expect(u).toMatchObject({ count: 1, workingDay: true, withinSeconds: 8 * 3600 });
    expect(u.cards[0]!.delaySeconds).toBe(1.5 * 3600);
    expect(u.text).toStartWith("1 of 1 started within a working day of creation (100%): A");
    // Started, done and reopened over the weekend, restarted on Monday: started again, not new work.
    const again = card("B", fri, null, {
      histories: [
        hist(fri + 600_000, [statusItem("1", "2")]),
        hist(fri + 1_200_000, [statusItem("2", "4")]),
        hist(mon, [statusItem("4", "2")]),
      ],
    });
    expect(unplanned([again], { since: mon - H, clock })).toMatchObject({ count: 0, of: 1 });
  });

  test("a gap in a changelog that may hide a start makes the window unknown, and names the card", () => {
    const gap = card("G", T0 - 30 * D, null, {
      histories: [hist(T0 - 30 * D + H, [statusItem("1", "2")]), hist(T0 + 5 * H, [statusItem("3", "4")])],
    });
    const u = unplanned([gap, card("A", T0 + H, T0 + 2 * H)]);
    expect(u).toMatchObject({ gapCards: ["G"], share: null, verdict: "not_enough_history", count: 1 });
    expect(u.text).toBe("unknown in the last 24h: a gap in the changelog of G may hide a start");
  });

  test("a gap before the window that hides whether a start in it was the first: unknown, the card named", () => {
    // Created in To Do, done, a gap (it left done unseen), then into In Progress in the window.
    const g = card("G", T0 - 3 * H, null, {
      histories: [
        hist(T0 - 2 * H, [statusItem("1", "6")]),
        hist(T0 - H, [statusItem("1", "6")]),
        hist(T0 + H, [statusItem("6", "2")]),
      ],
    });
    expect(unplanned([g])).toMatchObject({ gapCards: ["G"], count: 0, share: null });
    // Created long before: not a candidate either way, so the window stays known.
    const old = { ...g, key: "O", id: "O", created: T0 - 5 * D };
    expect(unplanned([old]).gapCards).toBeUndefined();
  });

  test("changes at the same instant out of order (a zero-length gap) never drop a card", () => {
    // At the window's end, Jira's ids put To Do → Done, In Progress → Review, Done → In Progress in that order.
    const c = card("Z", T0 + D - 2 * H, null, {
      histories: [
        hist(T0 + D, [statusItem("1", "4")]),
        hist(T0 + D, [statusItem("2", "3")]),
        hist(T0 + D, [statusItem("4", "2")]),
      ],
    });
    const u = unplanned([c]);
    expect([...keys(u), ...(u.gapCards ?? [])]).toContain("Z");
  });
});

describe("the verdict, against the earlier windows", () => {
  /** In each of the 11 earlier same-weekday windows, 4 old cards started; in the window, 4 cards of which `n` are new. */
  const board = (n: number, weeks = 11): IssueRecord[] => {
    const out: IssueRecord[] = [];
    for (let w = 1; w <= weeks; w++)
      for (let j = 0; j < 4; j++) out.push(card(`W${w}-${j}`, T0 - w * 7 * D - 20 * D, T0 - w * 7 * D + (j + 1) * H));
    for (let j = 0; j < 4; j++)
      out.push(j < n ? card(`N-${j}`, T0 + j * H, T0 + (j + 1) * H) : card(`O-${j}`, T0 - 20 * D, T0 + (j + 1) * H));
    return out;
  };

  test("3 cards beyond the earlier range: more than usual, in the attention tone; 2: no notable change", () => {
    expect(unplanned(board(3))).toMatchObject({ verdict: "higher", attention: true, count: 3, of: 4 });
    expect(unplanned(board(3)).text).toBe(
      "3 of 4 started within a day of creation (75%): N-0, N-1, N-2; usual 0%: more than usual",
    );
    expect(unplanned(board(2))).toMatchObject({ verdict: "usual", attention: false });
  });

  test("fewer than 6 earlier windows with a start: not enough history, with the reason", () => {
    const u = unplanned(board(3, 5));
    expect(u.verdict).toBe("not_enough_history");
    expect(u.text).toEndWith("; not enough history (5 earlier windows with a card started; 6 needed)");
  });

  test("a comparison Compared with before cannot make: not enough history, with its reason", () => {
    const u = unplanned(board(3), { truncated: true });
    expect(u).toMatchObject({
      verdict: "not_enough_history",
      limit: "the history was cut at --history-max after the window began",
      reason: "the history was cut at --history-max after the window began",
    });
    // A window shorter than a day: earlier windows exist, but Compared with before judges nothing.
    expect(unplanned(board(3), { since: T0 + H / 2 })).toMatchObject({
      count: 3,
      verdict: "not_enough_history",
      reason: "the window is shorter than a day",
    });
  });

  test("more than usual: the attention tone in text, class attn in HTML", () => {
    const base = sampleReport([], {}, true);
    const r = { ...base, flow: [{ ...base.flow![0]!, unplanned: unplanned(board(3)) }] };
    expect(flowLines(r).find((l) => l.label === "Unplanned")?.tone).toBe("attention");
    expect(renderHtml(r, { context: 2, maxRows: 60, brief: false })).toContain(
      `<li class="attn"><span><b>Unplanned</b> 3 of 4 started within a day of creation (75%): `,
    );
  });
});

describe("clear or ambiguous", () => {
  const start = T0 + 3 * H;
  test("no sign of planned work: clear, with signs of unplanned work as evidence only", () => {
    const bug = card("A", T0 + H, start, {
      issueType: "Bug",
      priority: { id: "1", name: "Highest" },
      labels: ["prod"],
    });
    expect(one(bug)).toMatchObject({
      judgement: "clear",
      planned: [],
      unplanned: [
        { code: "bug", text: "issue type Bug" },
        { code: "top_priority", text: "priority Highest at the start, one of the two highest" },
      ],
      labels: ["prod"],
      reason:
        "started 2h after creation; no sign of planned work in the changelog; for unplanned: issue type Bug, priority Highest at the start, one of the two highest",
    });
    const raised = card("B", T0 + H, start, {
      priority: { id: "2", name: "High" },
      histories: [
        hist(T0 + 2 * H, [item("priority", "4", "2", { fromText: "Low", toText: "High" })]),
        hist(start, [statusItem("1", "2")], bob),
      ],
    });
    expect(one(raised).unplanned).toEqual([
      { code: "priority_raised", text: "priority raised to High before the start" },
    ]);
    expect(one(card("C", T0 + H, start)).unplanned).toEqual([]);
    // Raised after the start, or lowered before it: no sign.
    const late = card("E", T0 + H, start, {
      histories: [
        hist(start, [statusItem("1", "2")], bob),
        hist(start + H, [item("priority", "4", "3", { fromText: "Low", toText: "Medium" })]),
      ],
    });
    expect(one(late).unplanned).toEqual([]);
    const lowered = card("F", T0 + H, start, {
      histories: [
        hist(T0 + 2 * H, [item("priority", "3", "4", { fromText: "Medium", toText: "Low" })]),
        hist(start, [statusItem("1", "2")], bob),
      ],
    });
    expect(one(lowered).unplanned).toEqual([]);
  });

  test("created and started by one person within 15 minutes; not by another person, nor after 16 minutes", () => {
    const quick = (key: string, ms: number, by: Author) => card(key, T0 + H, T0 + H + ms, {}, by);
    expect(one(quick("A", 15 * 60_000, ann))).toMatchObject({
      judgement: "ambiguous",
      planned: [
        {
          code: "same_person",
          text: "created and started by Ann within 15m: may be planned work written down as it began",
        },
      ],
    });
    expect(one(quick("B", 15 * 60_000, bob)).judgement).toBe("clear");
    expect(one(quick("C", 16 * 60_000, ann)).judgement).toBe("clear");
    // The reporter at creation, from the changelog: Bob reported it, Ann took it over later.
    const handed = quick("D", 5 * 60_000, bob);
    handed.histories.push(hist(T0 + 5 * H, [item("reporter", "bob", "ann", { fromText: "Bob", toText: "Ann" })]));
    expect(reporterAtCreation(handed)).toMatchObject({ accountId: "bob", displayName: "Bob" });
    expect(one(handed)).toMatchObject({ judgement: "ambiguous", reporter: "Bob" });
    // The same display name with another account id is another person.
    const twin: Author = { accountId: "ann-2", displayName: "Ann", isBot: false };
    expect(one(quick("E", 5 * 60_000, twin)).judgement).toBe("clear");
  });

  test("a rule that could not run: ambiguous, not_checked with the reason", () => {
    const quick = card("A", T0 + H, T0 + H + 5 * 60_000, { reporter: null });
    expect(one(quick).planned).toEqual([
      { code: "not_checked", text: "same person and batch not checked: reporter unknown" },
    ]);
    const noId = card("B", T0 + H, T0 + H + 5 * 60_000, { reporter: { displayName: "Ann", isBot: false } });
    expect(one(noId)).toMatchObject({
      judgement: "ambiguous",
      planned: [{ code: "not_checked", text: "same person not checked: no account id" }],
    });
    // No account id, but started after 15 minutes: the rule does not apply, so nothing is unchecked.
    expect(one(card("C", T0 + H, T0 + 3 * H, { reporter: { displayName: "Ann", isBot: false } })).judgement).toBe(
      "clear",
    );
    expect(one(card("D", T0 + H, T0 + 3 * H, { parentKey: "PARENT-1" })).planned).toEqual([
      { code: "not_checked", text: "parent not checked: PARENT-1 is not in the history read" },
    ]);
    // Outside the history, the card's own parent field tells an epic (level 1, or by name without a level).
    const under = (parentType: IssueRecord["parentType"]) =>
      one(card("E", T0 + H, T0 + 3 * H, { parentKey: "EPIC-1", parentType }));
    expect(under({ name: "Epic", level: 1 }).judgement).toBe("clear");
    expect(under({ name: "Initiative", level: 2 }).judgement).toBe("clear");
    expect(under({ name: "Epic", level: null }).judgement).toBe("clear");
    expect(under({ name: "Story", level: 0 }).planned.map((x) => x.code)).toEqual(["not_checked"]);
    expect(under({ name: null, level: null }).planned.map((x) => x.code)).toEqual(["not_checked"]);
  });

  test("a sub-task; a child of a card in progress at its creation, but not of an epic or of a card not started", () => {
    const parent = card("P", T0 - 5 * D, T0 - 4 * D);
    const sub = card("S", T0 + H, start, { subtask: true, parentKey: "P", issueType: "Sub-task" });
    expect(one(sub, [parent]).planned).toEqual([
      {
        code: "sub_task",
        text: "a sub-task of P, which was in In Progress when this was created: may be planned work split up",
      },
    ]);
    expect(one({ ...sub, parentKey: "X" }).planned[0]!.text).toBe(
      "a sub-task of X (the parent is not in the history read): may be planned work split up",
    );
    const child = card("K", T0 + H, start, { parentKey: "P" });
    expect(one(child, [parent]).planned.map((s) => s.code)).toEqual(["parent_in_progress"]);
    expect(one(child, [{ ...parent, issueType: "Epic" }]).judgement).toBe("clear");
    expect(one(child, [card("P", T0 - 5 * D, null)]).judgement).toBe("clear");
  });

  test("moved from another project", () => {
    const moved = card("A", T0 + H, start);
    const k: ChangeItem = item("Key", "OPS-7", "A", { fieldId: undefined });
    moved.histories.push(hist(T0 + 2 * H, [k]));
    expect(one(moved).planned).toEqual([
      {
        code: "moved_in",
        text: "moved from OPS-7 on 2026-11-25: its creation may be in another project's backlog",
      },
    ]);
  });

  test("created in a batch: 5 cards by one reporter within a minute; 4 are not a batch", () => {
    const batch = (n: number) =>
      Array.from({ length: n }, (_, i) => card(`B${i}`, T0 + H + i * 10_000, i === 0 ? start : null));
    expect(unplanned(batch(5)).cards[0]!.planned).toEqual([
      {
        code: "batch",
        text: "created within a minute of 4 other cards by the same reporter: may be a bulk create or an import",
      },
    ]);
    expect(unplanned(batch(4)).cards[0]!.judgement).toBe("clear");
  });
});

describe("jira_unplanned text", () => {
  test("capped per scope with N more; Jira text cleaned; no history and a failed read said in words", () => {
    const base = sampleReport([], {}, true);
    const flow = base.flow![0]!;
    const u = unplanned(
      Array.from({ length: 4 }, (_, i) =>
        card(`N-${i}`, T0 + i * H, T0 + (i + 1) * H, { summary: `Fix | it\u001b[31m ${i}` }),
      ),
    );
    const r = { ...base, flow: [{ ...flow, unplanned: u }] };
    const text = unplannedToolText(r, 3);
    expect(text).toContain(
      "\nshare | Team board (board 1) | 4 of 4 started within a day of creation (100%); not enough history (0 earlier windows with a card started; 6 needed)\n",
    );
    expect(text).toContain("\ncards | Team board (board 1) | 4 candidates, 0 ambiguous, oldest start first\n");
    expect(text).toContain(
      "\n1 | N-0 | clear | Story | Medium | Ann | 2026-11-25T12:00Z | 2026-11-25T13:00Z by Bob | 1h | In Progress | - | Fix it 0 | started 1h after creation; no sign of planned work in the changelog\n",
    );
    expect(text).toContain("\nand 1 more | limit 3; raise it, or format=json has all\n");
    expect(text).not.toContain("\n4 | N-3");
    expect(text).not.toContain("\u001b");
    // Jira text with "|" and line breaks stays in its column: 13 columns.
    const odd = unplanned([
      card("Q-1", T0 + H, T0 + 2 * H, {
        issueType: "Bug | Fix\nnow",
        reporter: { accountId: "x", displayName: "Ann | Lee\nX", isBot: false },
      }),
    ]);
    const row = unplannedToolText({ ...base, flow: [{ ...flow, unplanned: odd }] })
      .split("\n")
      .find((l) => l.startsWith("1 | Q-1"))!;
    expect(row.split(" | ")).toHaveLength(13);
    expect(unplannedListing(r).unplanned[0]!.cards).toHaveLength(4);
    const none = unplannedToolText(sampleReport());
    expect(none).toContain(
      "\nunknown | Team board (board 1) | unknown: no history read (--history 0, or the pseudo-field slow left out)\n",
    );
    const failed = unplannedToolText({ ...sampleReport(), reads: [{ scopeId: "board:1", history: "failed" }] });
    expect(failed).toContain("\nunknown | Team board (board 1) | unknown: the history read failed\n");
    expect(failed).toContain("\nread | Team board (board 1) | the history read failed\n");
  });
});

describe("in the report", () => {
  test("the report's clock, and parents among the history's cards", () => {
    const working = { days: parseWorkingDays("mon-fri"), hours: parseWorkingHours("9-17"), timezone: "UTC" };
    const r = sampleReport([], { working }, true, [...trendCards(), ...unplannedCards()]);
    const u = r.flow![0]!.unplanned!;
    expect(u.cards.map((c) => c.issueKey)).toEqual(["ABC-3001", "ABC-3002", "ABC-3003"]);
    expect(u.text).toStartWith("3 of 6 started within a working day of creation (50%)");
    // A story in progress in the history, and a card made under it in the window.
    const parent = card("ABC-3100", T0 - 5 * D, T0 - 4 * D);
    const child = card("ABC-3101", T0 + H, T0 + 2 * H, { parentKey: "ABC-3100" });
    const p = sampleReport([], {}, true, [parent, child]).flow![0]!.unplanned!;
    expect(p.cards.find((c) => c.issueKey === "ABC-3101")!.planned[0]!.code).toBe("parent_in_progress");
  });

  test("a batch counts the scope's whole history, also cards another scope judges", () => {
    // X is judged by board 2; the four cards made with it belong to board 1 first, but board 2 holds them too.
    const other = { ...BOARD, id: "board:2", label: "Other board", boardId: 2 };
    const ctx = context({ scopes: [BOARD, other] });
    const x = card("X-1", T0 + H, T0 + 2 * H, { inScopeIds: ["board:2"] });
    const mates = [1, 2, 3, 4].map((i) =>
      card(`M-${i}`, T0 + H + i * 1000, null, { inScopeIds: ["board:1", "board:2"] }),
    );
    const h = (scopeId: string, issues: IssueRecord[]) => ({
      scopeId,
      since: ctx.until - 12 * 7 * D,
      until: ctx.until,
      issues,
      truncated: false,
      issuesRead: 0,
      requests: 0,
    });
    const r = buildReport({
      site: "https://example.atlassian.net",
      mode: "net",
      ctx,
      now: ctx.until,
      warnings: [],
      fields: { include: null, exclude: [] },
      issues: [],
      history: [h("board:1", mates), h("board:2", [...mates, x])],
    });
    const u = r.flow!.find((f) => f.scopeId === "board:2")!.unplanned!;
    expect(u.cards.map((c) => [c.issueKey, c.planned.map((s) => s.code)])).toEqual([["X-1", ["batch"]]]);
  });

  test("a gap in the window with no start: the unknown line in text and HTML", () => {
    const gap = card("ABC-3200", T0 - 30 * D, null, {
      histories: [hist(T0 - 30 * D + H, [statusItem("1", "2")]), hist(T0 + 5 * H, [statusItem("3", "4")])],
    });
    const r = sampleReport([], {}, true, [gap]);
    const line = "unknown in the last 24h: a gap in the changelog of ABC-3200 may hide a start";
    expect(renderText(r, { color: false, brief: true, textLines: 4, width: 300 })).toContain(`\nUnplanned  ${line}\n`);
    expect(renderHtml(r, { context: 2, maxRows: 60, brief: false })).toContain(`<b>Unplanned</b> ${line}</span>`);
  });
});

describe("against the fake Jira", () => {
  test("jira_unplanned: the count from the changelog, at the requests of a diff with history and no more", async () => {
    const now = Date.now();
    const iso = (t: number): string => new Date(t).toISOString().replace("Z", "+0000");
    const st = (id: string) =>
      ({
        "1": { id: "1", name: "To Do", statusCategory: { key: "new" } },
        "2": { id: "2", name: "In Progress", statusCategory: { key: "indeterminate" } },
        "3": { id: "3", name: "Done", statusCategory: { key: "done" } },
      })[id]!;
    const who = (id: string) => ({ accountId: id, displayName: id.toUpperCase() });
    const move = (at: number, from: string, to: string, by = "b") => ({
      id: `h${at}${to}`,
      created: iso(at),
      author: who(by),
      items: [{ field: "status", fieldId: "status", from, fromString: st(from).name, to, toString: st(to).name }],
    });
    // A: new and started by someone else (clear); B: created and started by its reporter at once (ambiguous);
    // C: an old card started now; D: new, not started.
    const cards = [
      { id: "1", created: now - 5 * H, status: "2", logs: [move(now - 4 * H, "1", "2")] },
      { id: "2", created: now - 3 * H, status: "2", logs: [move(now - 3 * H + 60_000, "1", "2", "a")] },
      { id: "3", created: now - 30 * D, status: "2", logs: [move(now - 2 * H, "1", "2")] },
      { id: "4", created: now - H, status: "1", logs: [] },
      // E: a new sub-task of ABC-9, started by someone else.
      { id: "5", created: now - 2 * H, status: "2", logs: [move(now - H, "1", "2")], subtask: true },
      // F: a new story under an epic-level "Feature" the history does not hold: the parent field says level 1.
      { id: "6", created: now - 2 * H, status: "2", logs: [move(now - H + 60_000, "1", "2")], epic: true },
    ];
    const calls: string[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      const path = url.replace("https://x.atlassian.net", "");
      const body = init.body ? JSON.parse(String(init.body)) : {};
      calls.push(path);
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (path === "/rest/api/3/myself") return json({ accountId: "me", timeZone: "UTC" });
      if (path === "/rest/api/3/status") return json(["1", "2", "3"].map(st));
      if (path === "/rest/api/3/search/jql") {
        if (!String(body.jql).includes("CHANGED AFTER")) return json({ issues: [] });
        return json({
          issues: cards.map((c) => ({
            id: c.id,
            key: `ABC-${c.id}`,
            fields: {
              summary: `Card ${c.id}`,
              status: st(c.status),
              created: iso(c.created),
              reporter: who("a"),
              labels: ["ops"],
              issuetype: c.subtask ? { name: "Sub-task", subtask: true } : { name: "Task", subtask: false },
              ...(c.subtask ? { parent: { id: "9", key: "ABC-9" } } : {}),
              ...(c.epic
                ? {
                    parent: {
                      id: "8",
                      key: "ABC-8",
                      fields: { issuetype: { name: "Feature", hierarchyLevel: 1 }, status: st("2") },
                    },
                  }
                : {}),
            },
          })),
        });
      }
      if (path === "/rest/api/3/changelog/bulkfetch")
        return json({ issueChangeLogs: cards.map((c) => ({ issueId: c.id, changeHistories: c.logs })) });
      return json([]);
    };
    const server = () =>
      new McpServer({
        config: {},
        configPath: null,
        makeClient: () =>
          new JiraClient(
            { baseUrl: "https://x.atlassian.net/", email: "me@x.com", token: "t" },
            { fetch: fetchFn, sleep: async () => {} },
          ),
        log: () => {},
      });
    const args = { jql: ["project = ABC"] };
    const run = async (name: string, a: Record<string, unknown> = {}) =>
      ((await server().call(name, { ...args, ...a })) as any).content[0].text as string;
    await run("jira_diff");
    const diffCalls = calls.length;
    calls.length = 0;
    const text = await run("jira_unplanned");
    expect(calls).toHaveLength(diffCalls);
    expect(text).toContain(
      "\nshare | JQL: project = ABC | 4 of 5 started within a day of creation (80%); not enough history",
    );
    expect(text).toContain(" | ABC-1 | clear | Task | - | A | ");
    expect(text).toContain(" | ABC-2 | ambiguous | Task | - | A | ");
    const j = JSON.parse(await run("jira_unplanned", { format: "json" }));
    expect(j.unplanned[0]).toMatchObject({ count: 4, of: 5, ambiguous: 2 });
    expect(j.unplanned[0].cards[3]).toMatchObject({ issueKey: "ABC-6", parentKey: "ABC-8", judgement: "clear" });
    expect(j.unplanned[0].cards[2]).toMatchObject({
      issueKey: "ABC-5",
      parentKey: "ABC-9",
      planned: [{ code: "sub_task" }],
    });
    expect(await run("jira_unplanned", { limit: 1 })).toContain(
      "\nand 3 more | limit 1; raise it, or format=json has all\n",
    );
    expect(j.unplanned[0].cards[0]).toMatchObject({ issueKey: "ABC-1", labels: ["ops"], startedBy: "B" });
    expect(j.unplanned[0].cards[0].startedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(JSON.parse(await run("jira_diff")).flow[0].unplanned).toMatchObject({ count: 4, of: 5 });
    expect(((await server().call("jira_unplanned", { ...args, format: "pdf" })) as any).isError).toBe(true);
  });
});
