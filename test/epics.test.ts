import { describe, expect, spyOn, test } from "bun:test";
import { main } from "../src/cli.ts";
import { collectOutside } from "../src/collect.ts";
import type { IssueDiff } from "../src/diff.ts";
import {
  doneTime,
  EPICS_SHOWN,
  type EpicForecast,
  epicDue,
  epicHeadline,
  epicRollup,
  type EpicsInput,
  epicsText,
  findingsText,
  forecastText,
  moreEpics,
  type OpenCard,
  openBlockers,
  paceForecast,
  reportNotes,
  weeksToFinish,
} from "../src/epics.ts";
import { type FetchLike, JiraClient } from "../src/jira.ts";
import { McpServer } from "../src/mcp.ts";
import { renderEpicsPage } from "../src/render/epicshtml.ts";
import { renderHtml } from "../src/render/html.ts";
import { flowLines } from "../src/render/text.ts";
import { buildReport } from "../src/report.ts";
import type { IssueRecord, Scope, StatusInfo } from "../src/types.ts";
import { epicsSample } from "./epics-sample.ts";
import { context, hist, issue, item, T0 } from "./helpers.ts";

const H = 3_600_000;
const D = 24 * H;
const W = 7 * D;
const U = Date.parse("2026-11-26T17:00:00Z");
const STATUSES: StatusInfo[] = [
  { id: "1", name: "To Do", category: "new" },
  { id: "2", name: "In Progress", category: "indeterminate" },
  { id: "4", name: "Done", category: "done" },
  { id: "5", name: "Blocked", category: "indeterminate" },
];
const status = (id: string): StatusInfo => STATUSES.find((s) => s.id === id)!;
const move = (at: number, from: string, to: string) => ({
  id: String(at),
  at,
  author: { displayName: "Ann", isBot: false },
  items: [{ field: "status", fieldId: "status", from, fromText: status(from).name, to, toText: status(to).name }],
});
/** A history card of `epic`, started at `start`, done at `done` when given. */
function rec(key: string, epic: string | null, start: number, done?: number, level?: number): IssueRecord {
  return {
    id: key,
    key,
    url: "",
    projectKey: "ABC",
    summary: key,
    issueType: "Story",
    priority: null,
    status: status(done === undefined ? "2" : "4"),
    assignee: null,
    created: start - D,
    histories: [move(start, "1", "2"), ...(done === undefined ? [] : [move(done, "2", "4")])],
    comments: [],
    inScopeIds: ["s"],
    leftScopeCandidateIds: [],
    parentKey: epic,
    ...(level === undefined ? {} : { hierarchyLevel: level }),
  };
}
const open = (key: string, epic: string | null, over: Partial<OpenCard> = {}): OpenCard => ({
  key,
  summary: key,
  url: "",
  status: status("1"),
  parentKey: epic,
  level: 0,
  flagged: false,
  blockers: [],
  ...over,
});
/** One done card per week for `n` weeks, the first started a little before: n - 1 whole weeks, n - 1 done in them. */
const weekly = (epic: string, n: number, prefix = epic): IssueRecord[] =>
  Array.from({ length: n }, (_, j) => rec(`${prefix}-${j}`, epic, U - (j + 1) * W + D, U - j * W - 2 * D));
const epicInfo = (key: string, dueDate: string | null = null) => ({
  key,
  summary: "Epic",
  url: "",
  status: "In Progress",
  statusCategory: "indeterminate" as const,
  dueDate,
});
function input(over: Partial<EpicsInput> = {}): EpicsInput {
  return {
    scopeId: "s",
    until: U,
    timeZone: "UTC",
    statuses: new Map(STATUSES.map((s) => [s.id, s])),
    history: { since: U - 12 * W, issues: weekly("E-1", 9), truncated: false },
    open: [open("A-1", "E-1"), open("A-2", "E-1")],
    openTruncated: false,
    epics: new Map([["E-1", epicInfo("E-1")]]),
    outside: new Map(),
    notes: new Map(),
    unchecked: [],
    notJudged: { kinds: {}, cards: new Map() },
    ...over,
  };
}
const one = (over: Partial<EpicsInput> = {}) => epicRollup(input(over)).epics.find((e) => e.key === "E-1")!;

describe("the pace forecast", () => {
  test("weeks to finish: the negative binomial of the pace and its doubt, exact", () => {
    // One card left: P(done by week k) = 1 - (10 / (10 + k))^9.5, 0.60 at one week, 0.82 at two, 0.92 at three.
    expect(weeksToFinish(9, 10, 1, [0.5, 0.85])).toEqual([1, 3]);
    expect(weeksToFinish(3, 8, 1000, [0.15])).toEqual([null]);
    expect(weeksToFinish(3, 8, 0, [0.5])).toEqual([0]);
    // A long, fast history does not underflow: 2000 cards in 10 weeks, 2100 left, about 10.5 weeks.
    expect(weeksToFinish(2000, 10, 2100, [0.5])).toEqual([11]);
  });

  test("a range from the epic's own whole weeks, and each reason for none", () => {
    // Ten cards done a week apart; the first started 10 weeks and 3 days ago: 10 whole weeks.
    const done = Array.from({ length: 10 }, (_, j) => U - j * W - D);
    const f = paceForecast(done, U - 10 * W - 3 * D, U - 12 * W, U, 4);
    expect(f).toMatchObject({ method: "pace", weeks: 10, done: 10, p15Weeks: 2, p50Weeks: 4, p85Weeks: 7 });
    expect([f.p15At, f.p50At, f.p85At]).toEqual([U + 2 * W, U + 4 * W, U + 7 * W]);
    // A partial first week is left out with its cards: the pace is not lowered by it.
    const partial = paceForecast([...done, U - 10 * W - D], U - 10 * W - 3 * D, U - 12 * W, U, 4);
    expect([partial.weeks, partial.done]).toEqual([10, 10]);
    expect(paceForecast(done, U - 10 * W - 3 * D, U - 7 * W - 3 * D, U, 2).reason).toBe(
      "history too short: 7 whole weeks (needs 8)",
    );
    expect(paceForecast(done, U - 10 * W - 3 * D, U - 10 * D, U, 2).reason).toBe(
      "history too short: 1 whole week (needs 8)",
    );
    expect(paceForecast(done, U - 8 * W + D, U - 12 * W, U, 2).reason).toBe(
      "its first card started under 8 whole weeks ago",
    );
    expect(paceForecast([], null, U - 12 * W, U, 2).reason).toBe("none of its cards started in the history");
    expect(paceForecast(done.slice(0, 2), U - 9 * W, U - 12 * W, U, 2).reason).toBe(
      "only 2 of its cards done in its 9w in the history (needs 3)",
    );
    // Cards done before its weeks or after until do not count.
    expect(paceForecast([...done, U - 13 * W, U + D], U - 10 * W - 3 * D, U - 12 * W, U, 2).done).toBe(10);
  });

  test("the epic's due date: overdue, then before the 15% week, before the 50% week, or no finding", () => {
    // Until at midnight UTC, so that a due day ends on a week boundary.
    const u = Date.UTC(2026, 10, 27);
    const f: EpicForecast = {
      method: "pace",
      reason: null,
      weeks: 10,
      done: 10,
      open: 4,
      p15Weeks: 2,
      p50Weeks: 4,
      p85Weeks: 7,
      p15At: u + 2 * W,
      p50At: u + 4 * W,
      p85At: u + 7 * W,
    };
    const due = (d: string, ff = f, n = 4) => epicDue(d, ff, n, { until: u, timeZone: "UTC" });
    expect(due("2026-11-20")).toMatchObject({ risk: "overdue", text: "due 20 Nov; over with 4 open cards: overdue" });
    expect(due("2026-12-09")).toMatchObject({
      risk: "likely_late",
      text: "due 9 Dec; before the range (from 11 Dec): likely late",
    });
    // Its day ends exactly at the 15% week: not before the range.
    expect(due("2026-12-10")).toMatchObject({
      risk: "at_risk",
      text: "due 10 Dec; before the middle of the range (25 Dec): at risk",
    });
    expect(due("2026-12-23").risk).toBe("at_risk");
    // Its day ends exactly at the 50% week: no finding.
    expect(due("2026-12-24")).toMatchObject({
      risk: "none",
      text: "due 24 Dec; at or after the middle of the range (25 Dec): no finding",
    });
    // Under 8 done cards, no verdict from the range; overdue is still said.
    expect(due("2026-12-01", { ...f, done: 7 })).toMatchObject({
      risk: "unknown",
      text: "due 1 Dec; too few done cards for a verdict (7; needs 8)",
    });
    expect(due("2026-11-20", { ...f, done: 7 }).risk).toBe("overdue");
    expect(due("2027-02-01", { ...f, method: "none", reason: "x" }).text).toBe("due 1 Feb; no range: risk unknown");
    expect(due("2026-02-30").risk).toBe("unknown");
    expect(due("2026-11-20", { ...f, method: "none", reason: "no open card" }, 0).risk).toBe("none");
    expect(forecastText({ ...f, p85Weeks: 2, p85At: u + 2 * W }, "UTC", u)).toBe(
      "by 11 Dec (2w) at its pace of 10 cards done in 10w",
    );
  });

  test("cases the simulation shrank to: a steady epic on time is not called likely late", () => {
    const u = Date.UTC(2026, 10, 27);
    const at = (weeks: number[]): number[] => weeks.map((j) => u - (j + 0.5) * W);
    const due = (doneWeeks: number[], H: number, open: number, dueWeeks: number) =>
      epicDue(
        new Date(u + dueWeeks * W - D).toISOString().slice(0, 10),
        paceForecast(at(doneWeeks), u - H * W - 1000, u - 12 * W, u, open),
        open,
        { until: u, timeZone: "UTC" },
      );
    // 4 done in 8 steady weeks, 3 open, due in 8 weeks (the true 85% week at half a card a week is later): no verdict.
    expect(due([0, 2, 4, 6], 8, 3, 8)).toMatchObject({ risk: "unknown" });
    // 8 done in 8 weeks, 5 open, due at the true 85% week of a card a week (8 weeks): no finding.
    expect(due([0, 1, 2, 3, 4, 5, 6, 7], 8, 5, 8).risk).toBe("none");
    // The same epic with the lucky 4 cards in one week of 4 (bursty): still not likely late.
    expect(due([0, 0, 0, 0, 4, 4, 4, 4], 8, 5, 8).risk).not.toBe("likely_late");
    // 12 done in 12 weeks, 10 open, due at the true 50% week (10 weeks): no finding; two weeks earlier, at risk.
    const twelve = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    expect(due(twelve, 12, 10, 10).risk).toBe("none");
    expect(due(twelve, 12, 10, 8).risk).toBe("at_risk");
  });

  test("a done card whose status the site's list lacks is still done, from its own status", () => {
    const c = rec("A-1", "E-1", U - 9 * D, U - 3 * D);
    const statuses = new Map(STATUSES.filter((s) => s.id !== "4").map((s) => [s.id, s]));
    expect(doneTime(c, U, statuses)).toBe(U - 3 * D);
    expect(doneTime(rec("A-2", "E-1", U - 9 * D), U, statuses)).toBeNull();
  });
});

describe("the roll-up", () => {
  test("membership: the parent; sub-tasks and epics apart; cards with no epic counted", () => {
    const s = epicRollup(
      input({
        history: {
          since: U - 12 * W,
          issues: [...weekly("E-1", 4), rec("N-1", null, U - 9 * D, U - 3 * D), rec("E-9", null, U - 9 * D, U - D, 1)],
          truncated: false,
        },
        open: [
          open("A-1", "E-1"),
          open("A-2", "E-1"),
          open("A-3", "E-2"),
          open("S-1", "A-1", { level: -1 }),
          open("E-1", "I-1", { level: 1 }),
          open("N-2", null),
        ],
      }),
    );
    expect(s.epics.map((e) => [e.key, e.open, e.done])).toEqual([
      ["E-1", ["A-1", "A-2"], 4],
      ["E-2", ["A-3"], 0],
    ]);
    expect([s.noEpic, s.subtasks, s.openCards]).toEqual([{ open: 1, done: 1 }, 1, 6]);
    // E-2 was not read: its own due date is unknown, and the outputs say so.
    expect(s.epics[1]!.read).toBe(false);
    expect(s.unknown).toEqual(["1 epic could not be read, so their own due date is unknown: E-2"]);
    expect(epicsText([s], "UTC")).toMatch(/\n {2}E-2 \| 1 \| 0 \| 0 \| 0: none \| [^|]+ \| unknown \| not read \| -\n/);
  });

  test("each kind of finding on open cards; a done blocker does not count, one not known does", () => {
    const e = one({
      open: [
        open("A-1", "E-1", { status: status("5") }),
        open("A-2", "E-1", { blockers: [{ key: "X-1", done: false }] }),
        open("A-3", "E-1", { blockers: [{ key: "X-2", done: true }] }),
        open("A-4", "E-1", { flagged: true }),
        open("A-5", "E-1"),
        open("A-6", "E-1", { blockers: [{ key: "X-3", done: null }] }),
      ],
      notes: new Map([
        [
          "A-5",
          [
            { kind: "slow", text: "9d in Review; usual 1d to 3d" },
            { kind: "stalled", text: "No activity for 6d" },
            { kind: "due", text: "due 1 Dec; likely late", risk: "likely_late" },
          ],
        ],
      ]),
    });
    expect(e.findings.map((f) => [f.kind, f.issueKey, f.text])).toEqual([
      ["due", "A-5", "due 1 Dec; likely late"],
      ["blocked", "A-1", "in Blocked"],
      ["blocked", "A-2", "linked as blocked by X-1, not done"],
      ["blocked", "A-6", "linked as blocked by X-3"],
      ["flagged", "A-4", "flagged"],
      ["stalled", "A-5", "No activity for 6d"],
      ["slow", "A-5", "9d in Review; usual 1d to 3d"],
    ]);
    expect(e.cardsWithFindings).toEqual(["A-1", "A-2", "A-4", "A-5", "A-6"]);
    // Jira's links: "is blocked by" on either side, the blocker's done state from its status.
    const link = (side: "inwardIssue" | "outwardIssue", inward: string, outward: string, cat?: string) => ({
      type: { name: "Blocks", inward, outward },
      [side]: { key: "x-9", ...(cat ? { fields: { status: { statusCategory: { key: cat } } } } : {}) },
    });
    expect(openBlockers([link("inwardIssue", "is blocked by", "blocks", "indeterminate")])).toEqual([
      { key: "X-9", done: false },
    ]);
    expect(openBlockers([link("outwardIssue", "blocks", "is blocked by", "done")])).toEqual([
      { key: "X-9", done: true },
    ]);
    expect(openBlockers([link("outwardIssue", "is blocked by", "blocks")])).toEqual([]);
    expect(openBlockers([link("inwardIssue", "is blocked by", "blocks")])).toEqual([{ key: "X-9", done: null }]);
  });

  test("the report's findings: stalled, slow (also folded into stalled), due date at risk; done cards left out", () => {
    const usual = { p25Seconds: 86_400, p75Seconds: 172_800 };
    const flow = { column: "Review", seconds: 777_600, visits: 1, verdict: "slow", ratio: 6, usual };
    const d = (key: string, over: object) =>
      ({ key, statusCategory: "indeterminate", attention: [], ...over }) as unknown as IssueDiff;
    const notes = reportNotes(
      [
        d("A-1", { attention: [{ code: "slow_for_column", message: "9d in Review; usual 1d to 2d" }] }),
        d("A-2", { attention: [{ code: "stalled", message: "No activity for 6d; usual 1d to 2d" }], flow }),
        d("A-3", { attention: [{ code: "due_date_at_risk", message: "due 1 Dec; overdue", risk: "overdue" }] }),
        d("A-4", { statusCategory: "done", attention: [{ code: "stalled", message: "x" }] }),
        d("A-5", { attention: [{ code: "flagged", message: "Flagged: Impediment" }] }),
      ],
      86_400,
    );
    expect([...notes]).toEqual([
      ["A-1", [{ kind: "slow", text: "9d in Review; usual 1d to 2d" }]],
      [
        "A-2",
        [
          { kind: "stalled", text: "No activity for 6d; usual 1d to 2d" },
          { kind: "slow", text: "9d in Review; usual 1d to 2d" },
        ],
      ],
      ["A-3", [{ kind: "due", text: "due 1 Dec; overdue", risk: "overdue" }]],
    ]);
  });

  test("ranking: more cards with a finding, then an unknown range; done at or before the history's start not counted", () => {
    const s = epicRollup(
      input({
        history: {
          since: U - 12 * W,
          issues: [rec("OLD-1", "E-1", U - 14 * W, U - 13 * W), rec("OLD-2", "E-1", U - 13 * W, U - 12 * W)],
          truncated: false,
        },
        open: [
          ...[1, 2, 3, 4, 5, 6, 7].map((i) => open(`A-${i}`, "E-1")),
          ...["B-1", "B-2", "B-3", "B-4", "B-5", "B-6"].map((k) => open(k, "E-2", { flagged: true })),
          open("C-1", "E-3"),
        ],
      }),
    );
    expect(s.epics.map((e) => [e.key, e.done])).toEqual([
      ["E-2", 0],
      ["E-1", 0],
      ["E-3", 0],
    ]);
    expect(findingsText(s.epics[0]!)).toBe("flagged B-1, B-2, B-3, B-4, B-5 and 1 more");
    // Same due risk, findings and open cards: the one whose range is unknown first, before the key.
    const t = epicRollup(
      input({
        history: { since: U - 12 * W, issues: weekly("E-2", 9), truncated: false },
        open: [open("A-1", "E-1"), open("A-2", "E-1"), open("B-1", "E-2"), open("B-2", "E-2")],
      }),
    );
    expect(t.epics.map((e) => [e.key, e.forecast.method])).toEqual([
      ["E-1", "none"],
      ["E-2", "pace"],
    ]);
    const u = epicRollup(
      input({
        history: { since: U - 12 * W, issues: weekly("E-1", 9), truncated: false },
        open: [open("A-1", "E-1"), open("A-2", "E-1"), open("B-1", "E-2"), open("B-2", "E-2")],
      }),
    );
    expect(u.epics.map((e) => e.key)).toEqual(["E-2", "E-1"]);
  });

  test("no range over a failed, cut or incomplete read, or open cards outside the scope", () => {
    expect(one().forecast).toMatchObject({ method: "pace", weeks: 8, done: 8, open: 2 });
    const reason = (over: Partial<EpicsInput>) => one(over).forecast.reason;
    expect(reason({ outside: new Map([["E-1", { open: ["W-1"], done: 1 }]]) })).toBe(
      "1 open card outside the scope, not read",
    );
    expect(one({ outside: new Map([["E-1", { open: [], done: 2 }]]) }).forecast.method).toBe("pace");
    expect(reason({ outside: null, outsideRead: "truncated" })).toBe(
      "cards outside the scope not known (read truncated)",
    );
    expect(reason({ openTruncated: true })).toBe("open-card read cut");
    expect(reason({ history: { since: U - 12 * W, issues: weekly("E-1", 9), truncated: true } })).toBe(
      "history read cut",
    );
    expect(reason({ history: null })).toBe("no history read");
    // Each is said once for the scope too, never an all-clear.
    const s = epicRollup(input({ outside: null, outsideRead: "failed", unchecked: ["stalled not checked"] }));
    expect(s.unknown).toEqual([
      "stalled not checked",
      "the read of the epics' cards outside the scope failed: epics may have more cards than the scope shows, so no range",
    ]);
    // A cut history: done counts are at least those shown.
    const cut = epicRollup(input({ history: { since: U - 12 * W, issues: weekly("E-1", 9), truncated: true } }));
    expect(cut.doneAtLeast).toBe(true);
    expect(epicsText([cut], "UTC")).toContain("\n  E-1 | 2 | at least 9 | 0 |");
    expect(epicsText([cut], "UTC")).toContain("\nno-epic | 0 open, at least 0 done in 12w\n");
  });

  test("the open cards not read: epics and the no-epic line unknown, never none", () => {
    const s = epicRollup(input({ open: null }));
    expect(s).toMatchObject({ epics: [], noEpic: null, openCards: null });
    const text = epicsText([s], "UTC");
    expect(text).toContain("\nepics: unknown | the open cards could not be read\n");
    expect(text).toContain("\nno-epic | unknown: the open cards could not be read\n");
    expect(text).not.toContain("epics: none");
    expect(text).not.toContain("0 open");
    expect(renderEpicsPage([s])).toContain("Epics unknown: the open cards could not be read.");
    expect(renderEpicsPage([s])).not.toContain("No epic has open cards");
  });

  test("what was not judged, per epic: never '0: none' or 'no finding' over it", () => {
    const notJudged = {
      kinds: { stalled: "read failed" },
      cards: new Map([
        ["A-1", ["slow in QA", "stalled"]],
        ["B-1", ["slow in QA"]],
      ]),
    };
    const s = epicRollup(
      input({
        history: { since: U - 12 * W, issues: [...weekly("E-1", 9), ...weekly("E-3", 9)], truncated: false },
        open: [open("A-1", "E-1"), open("B-1", "E-2", { flagged: true }), open("C-1", "E-3")],
        notJudged,
      }),
    );
    const by = (k: string) => s.epics.find((e) => e.key === k)!;
    expect(by("E-1").notJudged).toEqual(["stalled", "slow in QA"]);
    expect(findingsText(by("E-1"))).toBe("none found; not judged: stalled, slow in QA");
    expect(epicHeadline(by("E-3"))).toBe("none found; not judged: stalled");
    expect(findingsText(by("E-2"))).toBe("flagged B-1; not judged: stalled, slow in QA");
    // An epic with no open card has nothing to judge.
    const done = epicRollup(input({ open: [], notJudged }));
    expect(done.epics[0]!.notJudged).toEqual([]);
    expect(epicHeadline(done.epics[0]!)).toBe("no finding");
    const text = epicsText([s], "UTC");
    expect(text).not.toContain("0: none");
    expect(text).toContain("| none found; not judged: stalled |");
  });

  test("most serious first, capped in the text for agents; Jira text keeps the columns", () => {
    const s = epicsSample();
    expect(s.epics.slice(0, 6).map((e) => [e.key, e.due?.risk ?? null, e.cardsWithFindings.length])).toEqual([
      ["PAY-2", "overdue", 1],
      ["PAY-1", "likely_late", 4],
      ["PAY-60", "at_risk", 0],
      ["PAY-3", "unknown", 0],
      ["PAY-80", "unknown", 0],
      ["PAY-4", null, 0], // range unknown before the quiet epics
    ]);
    const text = epicsText([s], "UTC");
    const rows = text.split("\n").filter((l) => /^ {2}PAY-/.test(l));
    expect(rows).toHaveLength(EPICS_SHOWN);
    expect(text).toContain("\n  and 1 more epic (0 with a finding; JSON has all)\n");
    // An epic at risk folded away still counts as one with a finding.
    expect(moreEpics(s, 2)).toBe("and 9 more epics (1 with a finding; JSON has all)");
    expect(text).toContain(
      "\n  PAY-1 | 6 | 10 | 0 | 4: due PAY-12; blocked PAY-13, PAY-14; flagged PAY-14; stalled PAY-12; slow PAY-11 | 17 Dec to 21 Jan 2027 (3w to 8w) at its pace of 10 cards done in 8w | due 10 Dec; before the range (from 17 Dec): likely late | In Progress | Payments rework\n",
    );
    expect(text).toContain(
      "\n  PAY-80 | 2 | 6 | 0 | 0: none | 3 Dec to 14 Jan 2027 (1w to 7w) at its pace of 5 cards done in 8w | due 8 Jan; too few done cards for a verdict (5; needs 8) |",
    );
    expect(text).toContain("\n  PAY-70 | 2 | 5 | 0 | none found; not judged: slow in QA |");
    expect(text).toContain("\nno-epic | 4 open, 3 done in 12w; 1 open sub-task not rolled up\n");
    expect(text).not.toContain("\x1b");
    // A summary with the column separator and a line break stays in its column.
    const evil = epicsSample();
    evil.epics[0]!.summary = "Login | SSO\nunknown none";
    const row = epicsText([evil], "UTC")
      .split("\n")
      .find((l) => l.startsWith("  PAY-2 "))!;
    expect(row.split(" | ")).toHaveLength(9);
    expect(epicsText([evil], "UTC")).not.toContain("\nunknown none");
    evil.epics[0]!.summary = "<img src=x>";
    expect(renderEpicsPage([evil])).toContain("&lt;img src=x&gt;");
  });

  test("the outside read: one search per 100 epics, none over a cut", async () => {
    const scope = { id: "jql:1", label: "jql:1", jql: "project = ABC" } as Scope;
    const searches: string[] = [];
    const client = (truncated: boolean, n = 0) =>
      ({
        search: async (jql: string) => {
          searches.push(jql);
          return { issues: Array.from({ length: n }, (_, i) => ({ key: `W-${i}`, fields: {} })), truncated };
        },
      }) as unknown as JiraClient;
    const epics = Array.from({ length: 101 }, (_, i) => `E-${i}`);
    expect(await collectOutside(client(false), scope, epics, 3000)).toEqual(new Map());
    expect(searches).toHaveLength(2);
    expect(searches[1]).toBe('(parent in ("E-100")) AND (NOT (project = ABC))');
    expect(await collectOutside(client(true), scope, ["E-1"], 3000)).toBeNull();
    // The cap reached before the second search: not read whole.
    expect(await collectOutside(client(false, 5), scope, epics, 5)).toBeNull();
  });
});

/** A fake Jira for jira_epics: an epic with eight weeks of done cards, its open cards, and failures on request. */
function fakeJira(o: { fail?: string; noFlagged?: boolean; done?: number; odd?: boolean } = {}) {
  const now = Date.now();
  const iso = (t: number): string => new Date(t).toISOString().replace("Z", "+0000");
  const st = (id: string) =>
    ({
      "1": { id: "1", name: "To Do", statusCategory: { key: "new" } },
      "2": { id: "2", name: "In Progress", statusCategory: { key: "indeterminate" } },
      "3": { id: "3", name: "Done", statusCategory: { key: "done" } },
    })[id]!;
  const mv = (at: number, from: string, to: string) => ({
    id: `h${at}`,
    created: iso(at),
    author: { accountId: "a", displayName: "Ann" },
    items: [{ field: "status", fieldId: "status", from, fromString: st(from).name, to, toString: st(to).name }],
  });
  const story = { name: "Story", hierarchyLevel: 0 };
  const day = (t: number): string => new Date(t).toISOString().slice(0, 10);
  // ABC-1 (an epic on the board, due in a week): nine cards done a week apart (eight in its whole
  // weeks), ABC-20 in progress.
  type Fake = {
    id: string;
    key: string;
    parent: string | null;
    status: string;
    logs: unknown[];
    epic?: boolean;
    due?: string;
  };
  const history: Fake[] = [
    ...Array.from({ length: o.done ?? 9 }, (_, k) => {
      const done = now - (k * 7 + 2) * D;
      return {
        id: `1${k}`,
        key: `ABC-1${k}`,
        parent: "ABC-1",
        status: "3",
        logs: [mv(done - 3 * D, "1", "2"), mv(done, "2", "3")],
      };
    }),
    { id: "20", key: "ABC-20", parent: "ABC-1", status: "2", logs: [mv(now - 3 * D, "1", "2")] },
    { id: "40", key: "ABC-40", parent: "ABC-2", status: "2", logs: [mv(now - 2 * D, "1", "2")] },
    {
      id: "50",
      key: "ABC-50",
      parent: null,
      status: "3",
      logs: [mv(now - 8 * D, "1", "2"), mv(now - 5 * D, "2", "3")],
    },
    { id: "1", key: "ABC-1", parent: null, status: "2", logs: [mv(now - 70 * D, "1", "2")], epic: true },
    // With `odd`, the epic ABC-3: ABC-23 in progress behind a gap in its changelog (it leaves To Do
    // twice), and ABC-24 not started with a due date that no forecast covers.
    ...(o.odd
      ? [
          {
            id: "23",
            key: "ABC-23",
            parent: "ABC-3",
            status: "2",
            logs: [mv(now - 9 * D, "1", "2"), mv(now - 4 * D, "1", "2")],
          },
          { id: "24", key: "ABC-24", parent: "ABC-3", status: "1", logs: [], due: day(now + 20 * D) },
        ]
      : []),
  ];
  const raw = (c: Fake) => ({
    id: c.id,
    key: c.key,
    fields: {
      summary: c.epic ? "Payments" : `Card ${c.key}`,
      status: st(c.status),
      created: iso(now - 80 * D),
      issuetype: c.epic ? { name: "Epic", hierarchyLevel: 1 } : story,
      ...(c.parent ? { parent: { key: c.parent } } : {}),
      ...(c.epic ? { duedate: day(now + 7 * D) } : {}),
      ...(c.due ? { duedate: c.due } : {}),
    },
  });
  const openCards = [
    ...history.filter((c) => c.parent === "ABC-3").map(raw),
    raw(history.find((c) => c.key === "ABC-1")!),
    raw(history.find((c) => c.key === "ABC-20")!),
    raw(history.find((c) => c.key === "ABC-40")!),
    {
      id: "21",
      key: "ABC-21",
      fields: {
        summary: "Flagged one",
        status: st("1"),
        issuetype: story,
        parent: { key: "ABC-1" },
        customfield_10003: [{ value: "Impediment" }],
      },
    },
    {
      id: "22",
      key: "ABC-22",
      fields: {
        summary: "Linked one",
        status: st("1"),
        issuetype: story,
        parent: { key: "ABC-1" },
        issuelinks: [
          {
            type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
            inwardIssue: { key: "ABC-99", fields: { status: st("2") } },
          },
        ],
      },
    },
    { id: "30", key: "ABC-30", fields: { summary: "No epic", status: st("1"), issuetype: story } },
    {
      id: "60",
      key: "ABC-60",
      fields: {
        summary: "Sub",
        status: st("1"),
        issuetype: { name: "Sub-task", subtask: true },
        parent: { key: "ABC-20" },
      },
    },
  ];
  const calls: string[] = [];
  const jqls: string[] = [];
  const fetched: string[][] = [];
  const boom = () => new Response("boom", { status: 500 });
  const fetchFn: FetchLike = async (url, init) => {
    const path = url.replace("https://x.atlassian.net", "");
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push(path);
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (path === "/rest/api/3/myself") return json({ accountId: "me", timeZone: "UTC" });
    if (path === "/rest/api/3/status") return json(["1", "2", "3"].map(st));
    if (path === "/rest/api/3/field")
      return json(o.noFlagged ? [] : [{ id: "customfield_10003", name: "Flagged", custom: true }]);
    if (path === "/rest/api/3/search/jql") {
      const jql = String(body.jql);
      jqls.push(jql);
      // With "bulk-none", the epic ABC-1 is found by the open-card read only, and the bulk read returns nothing.
      const read = history.filter((c) => !(o.fail === "bulk-none" && c.epic));
      if (jql.includes("CHANGED AFTER")) return o.fail === "history" ? boom() : json({ issues: read.map(raw) });
      if (jql.includes("updated <=") && o.fail === "stalled") return boom();
      if (jql.includes('statusCategory != "Done"') && !jql.includes("CHANGED"))
        return o.fail === "open" ? boom() : json({ issues: openCards });
      if (jql.startsWith("(parent in"))
        return json({ issues: [{ id: "900", key: "WEB-1", fields: { parent: { key: "ABC-2" }, status: st("1") } }] });
      return json({ issues: [] });
    }
    if (path === "/rest/api/3/changelog/bulkfetch")
      return json({
        issueChangeLogs: history
          .filter((c) => body.issueIdsOrKeys.includes(c.id))
          .map((c) => ({ issueId: c.id, changeHistories: c.logs })),
      });
    if (path === "/rest/api/3/issue/bulkfetch") {
      if (o.fail === "bulk") return boom();
      fetched.push(body.issueIdsOrKeys);
      const abc2 = {
        id: "2",
        key: "ABC-2",
        fields: {
          summary: "Search",
          status: st("2"),
          duedate: day(now + 30 * D),
          issuetype: { name: "Epic", hierarchyLevel: 1 },
        },
      };
      const epics = o.fail === "bulk-none" ? [] : [abc2, raw(history.find((c) => c.key === "ABC-1")!)];
      return json({ issues: epics.filter((e) => body.issueIdsOrKeys.includes(e.key)) });
    }
    return json([]);
  };
  // A new server per call: serve keeps the history in memory, which would hide its requests.
  const call = async (name: string, args: Record<string, unknown>) =>
    (
      (await new McpServer({
        config: {},
        configPath: null,
        makeClient: () =>
          new JiraClient(
            { baseUrl: "https://x.atlassian.net/", email: "me@x.com", token: "t" },
            { fetch: fetchFn, sleep: async () => {} },
          ),
        log: () => {},
      }).handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: { jql: ["project = ABC"], ...args } },
      })) as any
    ).result;
  return { call, calls, jqls, fetched, now };
}

describe("jira_epics on a fake Jira", () => {
  test("the roll-up end to end, at three requests beyond the report's, which are unchanged", async () => {
    const f = fakeJira();
    // The daily report: as before this view existed.
    await f.call("jira_diff", { format: "json" });
    const report = [...f.calls];
    expect(report).toEqual([
      "/rest/api/3/myself",
      "/rest/api/3/field",
      "/rest/api/3/status",
      "/rest/api/3/priority",
      "/rest/api/3/search/jql", // the window
      "/rest/api/3/search/jql", // issues that left the scope
      "/rest/api/3/search/jql", // stalled
      "/rest/api/3/search/jql", // the history
      "/rest/api/3/changelog/bulkfetch",
    ]);
    f.calls.length = 0;
    f.jqls.length = 0;
    const j = JSON.parse((await f.call("jira_epics", { format: "json" })).content[0].text);
    // The report's requests, then the open cards, the epic no read holds, the cards outside the scope.
    expect(f.calls).toEqual([
      ...report,
      "/rest/api/3/search/jql",
      "/rest/api/3/issue/bulkfetch",
      "/rest/api/3/search/jql",
    ]);
    expect(f.jqls.slice(-2)).toEqual([
      '(project = ABC) AND (statusCategory != "Done")',
      '(parent in ("ABC-1", "ABC-2")) AND (NOT (project = ABC))',
    ]);
    expect(f.fetched).toEqual([["ABC-2"]]);
    const [e1, e2] = j.scopes[0].epics;
    const words = (t: number) => {
      const d = new Date(t);
      return `${d.getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]}`;
    };
    // Due in 7 days; 8 cards in 8 weeks put the range's start, its 15% week, two weeks out.
    const dueDay = words(f.now + 7 * D);
    const fromDay = words(Date.parse(e1.forecast.p15At));
    expect(e1).toMatchObject({
      key: "ABC-1",
      summary: "Payments",
      open: ["ABC-20", "ABC-21", "ABC-22"],
      done: 9,
      outside: { open: [], done: 0 },
      cardsWithFindings: ["ABC-21", "ABC-22"],
      notJudged: [],
      forecast: { method: "pace", weeks: 8, done: 8, p15Weeks: 2, p50Weeks: 3, p85Weeks: 6 },
      due: { risk: "likely_late", text: `due ${dueDay}; before the range (from ${fromDay}): likely late` },
    });
    expect(e1.findings.map((x: any) => [x.kind, x.issueKey])).toEqual([
      ["blocked", "ABC-22"],
      ["flagged", "ABC-21"],
    ]);
    expect(e2).toMatchObject({
      key: "ABC-2",
      summary: "Search",
      open: ["ABC-40"],
      outside: { open: ["WEB-1"], done: 0 },
      forecast: { method: "none", reason: "1 open card outside the scope, not read" },
      due: { risk: "unknown" },
    });
    expect(j.scopes[0]).toMatchObject({ noEpic: { open: 1, done: 1 }, subtasks: 1, doneAtLeast: false });
    const text = (await f.call("jira_epics", {})).content[0].text as string;
    expect(text).toStartWith("epics jql:1 project = ABC | asof ");
    expect(text).toContain("\nfinding ABC-1 | blocked | ABC-22 | linked as blocked by ABC-99, not done\n");
    expect((await f.call("jira_epics", { history: "0" })).isError).toBe(true);
  });

  test("two scopes over the same cards: each open card in the first only", async () => {
    const f = fakeJira();
    const j = JSON.parse(
      (await f.call("jira_epics", { format: "json", jql: ["project = ABC", "project = ABC AND x = 1"] })).content[0]
        .text,
    );
    expect(j.scopes.map((s: any) => [s.openCards, s.epics.length])).toEqual([
      [7, 2],
      [0, 0],
    ]);
  });

  test("a read that failed: unknown, never none or an all-clear", async () => {
    // The history: done counts, ranges, slow and card due dates not judged.
    const h = (await fakeJira({ fail: "history" }).call("jira_epics", {})).content[0].text as string;
    expect(h).not.toContain("0: none");
    expect(h).not.toContain("no finding");
    expect(h).toContain("| none found; not judged: card due, slow |");
    expect(h).toContain("\nunknown no history was read: done counts, ranges, slow and card due dates not judged\n");
    // The open cards: epics unknown, the no-epic counts null.
    const o = fakeJira({ fail: "open" });
    const oj = JSON.parse((await o.call("jira_epics", { format: "json" })).content[0].text);
    expect(oj.scopes[0]).toMatchObject({ epics: null, noEpic: null, openCards: null });
    const ot = (await o.call("jira_epics", {})).content[0].text as string;
    expect(ot).toContain("\nepics: unknown | the open cards could not be read\n");
    expect(ot).not.toContain("epics: none");
    // The epic's own due date is not a card's.
    expect(ot).not.toContain("on the open card ABC-1:");
    expect(ot).not.toMatch(/due date risk unknown on [^\n]*ABC-1\b/);
    // The epics' own fields: the epic due column unknown for the epic not read, or not returned.
    for (const fail of ["bulk", "bulk-none"]) {
      const b = (await fakeJira({ fail }).call("jira_epics", {})).content[0].text as string;
      expect(b).toMatch(/\n {2}ABC-2 \| 1 \| 0 \| 1 \(1 open\) \| [^|]+ \| [^|]+ \| unknown \| not read \| -\n/);
      if (fail === "bulk-none") expect(b).toMatch(/\n {2}ABC-1 \| [^\n]+ \| unknown \| not read \| -\n/);
    }
    // The stalled read: stalled not judged on any open card.
    const s = (await fakeJira({ fail: "stalled" }).call("jira_epics", {})).content[0].text as string;
    expect(s).toContain("| 2: blocked ABC-22; flagged ABC-21; not judged: stalled |");
    expect(s).toContain("\nunknown stalled read failed: stalled not judged, stalled cards may be missing\n");
    // A card behind a changelog gap: slow not judged on it; a due date no forecast covers: not judged either.
    const odd = (await fakeJira({ done: 12, odd: true }).call("jira_epics", {})).content[0].text as string;
    const row = odd.split("\n").find((l) => l.startsWith("  ABC-3 "))!;
    expect(row).toContain("| none found; not judged: slow on ABC-23, card due on ABC-24 |");
    expect(row).not.toContain("0: none");
    // Too few done cards in In Progress: slow not judged on the epic's card there (ABC-20), only.
    const c = (await fakeJira({ done: 8 }).call("jira_epics", {})).content[0].text as string;
    expect(c).toContain("| 2: blocked ABC-22; flagged ABC-21; not judged: slow in In Progress |");
    expect(c).toContain("\nunknown slow not judged in In Progress: fewer than 10 done cards\n");
    // No Flagged field on the site: flagged not judged, on the scope and the epics.
    const n = (await fakeJira({ noFlagged: true }).call("jira_epics", {})).content[0].text as string;
    expect(n).toContain("\nunknown the site has no Flagged field: flagged not checked\n");
    expect(n).toMatch(/\n {2}ABC-2 \| [^\n]*none found; not judged: flagged \|/);
  });

  test("a past --until is refused, before Jira: MCP, the command line and the API", async () => {
    const f = fakeJira();
    const r = await f.call("jira_epics", { until: "2026-01-01" });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain("it takes no --until");
    expect(f.calls).toEqual([]);
    const err = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await main(["epics", "-b", "42", "--until", "2026-01-01"])).toBe(2);
      expect(String(err.mock.calls.at(-2)![0])).toContain("it takes no --until");
    } finally {
      err.mockRestore();
    }
  });
});

describe("the report's Epics line", () => {
  test("open cards with a finding, by epic, from the report's reads; three named, the rest counted", () => {
    const flagged = (id: string, parentKey: string | null, extra: Partial<IssueRecord> = {}) =>
      issue({
        id,
        key: `ABC-${id}`,
        parentKey,
        hierarchyLevel: 0,
        histories: [hist(T0 + H, [item("Flagged", null, "Impediment")])],
        ...extra,
      });
    const issues = [
      flagged("1", "E-1"),
      flagged("2", "E-1"),
      flagged("3", "E-2"),
      flagged("4", "E-3"),
      flagged("5", "E-4"),
      flagged("6", null), // no epic
      flagged("7", "ABC-1", { hierarchyLevel: -1 }), // a sub-task
      flagged("8", "E-9", { status: { id: "4", name: "Done", category: "done" } }), // done
    ];
    const r = buildReport({
      site: "https://example.atlassian.net",
      mode: "net",
      ctx: context(),
      issues,
      warnings: [],
      fields: { include: null, exclude: [] },
      now: T0 + 24 * H,
      history: [
        {
          scopeId: "board:1",
          since: T0 - 84 * D,
          until: T0 + 24 * H,
          issues: [],
          truncated: false,
          issuesRead: 0,
          requests: 0,
        },
      ],
    });
    expect(r.flow![0]!.epics).toEqual([
      { key: "E-1", cards: 2 },
      { key: "E-2", cards: 1 },
      { key: "E-3", cards: 1 },
      { key: "E-4", cards: 1 },
    ]);
    const line = "open cards with a finding: E-1 2, E-2 1, E-3 1 and 1 more";
    expect(flowLines(r)).toContainEqual({ label: "Epics", text: `${line} · jiradiff epics` });
    expect(renderHtml(r, { context: 2, maxRows: 60, brief: false, epicsHref: "/epics?board=1" })).toContain(
      `<p class="muted">Epics: ${line}. <a href="/epics?board=1">Risk per epic</a></p>`,
    );
  });
});
