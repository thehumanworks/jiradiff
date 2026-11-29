import { describe, expect, test } from "bun:test";
import {
  EPICS_SHOWN,
  epicDue,
  epicRollup,
  type EpicsInput,
  epicsText,
  type EpicForecast,
  type OpenCard,
  findingsText,
  paceForecast,
  reportNotes,
  weeksToFinish,
} from "../src/epics.ts";
import { JiraClient, type FetchLike } from "../src/jira.ts";
import { McpServer } from "../src/mcp.ts";
import type { IssueDiff } from "../src/diff.ts";
import type { IssueRecord, StatusInfo } from "../src/types.ts";
import { renderHtml } from "../src/render/html.ts";
import { flowLines } from "../src/render/text.ts";
import { buildReport } from "../src/report.ts";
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
/** One done card per week for `n` weeks, the first started a little before. */
const weekly = (epic: string, n: number, prefix = epic): IssueRecord[] =>
  Array.from({ length: n }, (_, j) => rec(`${prefix}-${j}`, epic, U - (j + 1) * W + D, U - j * W - 2 * D));
function input(over: Partial<EpicsInput> = {}): EpicsInput {
  return {
    scopeId: "s",
    until: U,
    untilIsNow: true,
    timeZone: "UTC",
    statuses: new Map(STATUSES.map((s) => [s.id, s])),
    history: { since: U - 12 * W, issues: weekly("E-1", 4), truncated: false },
    open: [open("A-1", "E-1"), open("A-2", "E-1")],
    openTruncated: false,
    epics: new Map([
      [
        "E-1",
        { key: "E-1", summary: "Epic", url: "", status: "In Progress", statusCategory: "indeterminate", dueDate: null },
      ],
    ]),
    outside: new Map(),
    notes: new Map(),
    unchecked: [],
    ...over,
  };
}
const one = (over: Partial<EpicsInput> = {}) => epicRollup(input(over)).epics.find((e) => e.key === "E-1")!;

describe("the pace forecast", () => {
  test("weeks to finish: exact over the weekly counts", () => {
    expect(weeksToFinish([1, 1, 1], 3, [0.5, 0.85])).toEqual([3, 3]);
    // Weeks of 0 or 2: one week finishes 2 half the time; two weeks 75%; three 87.5%.
    expect(weeksToFinish([0, 2], 2, [0.5, 0.85])).toEqual([1, 3]);
    expect(weeksToFinish([0, 0, 1], 1000, [0.5])).toEqual([null]);
    expect(weeksToFinish([1], 0, [0.5])).toEqual([0]);
  });

  test("a range from the epic's own weeks, and each reason for none", () => {
    const done = [U - 2 * D, U - 9 * D, U - 16 * D, U - 23 * D];
    expect(paceForecast(done, U - 26 * D, U - 12 * W, U, 2)).toMatchObject({
      method: "pace",
      weeks: 4,
      done: 4,
      p50Weeks: 2,
      p85Weeks: 2,
      p50At: U + 2 * W,
    });
    // Weeks from the first card's start, not the whole history: 4 done in 4 weeks, not 12.
    expect(paceForecast(done, U - 26 * D, U - 12 * W, U, 2).weeks).toBe(4);
    expect(paceForecast(done, U - 26 * D, U - 10 * D, U, 2).reason).toBe("history too short: 1 whole week (needs 4)");
    expect(paceForecast(done, U - 5 * D, U - 12 * W, U, 2).reason).toBe("its first card started under 4 weeks ago");
    expect(paceForecast([], null, U - 12 * W, U, 2).reason).toBe("none of its cards started in the history");
    expect(paceForecast(done.slice(0, 2), U - 26 * D, U - 12 * W, U, 2).reason).toBe(
      "only 2 of its cards done in its 4w in the history (needs 3)",
    );
    // Cards done before the history or after until do not count.
    expect(paceForecast([...done, U - 13 * W, U + D], U - 26 * D, U - 12 * W, U, 2).done).toBe(4);
  });

  test("the epic's due date against the range", () => {
    const f: EpicForecast = paceForecast([U - D, U - 8 * D, U - 15 * D, U - 22 * D], U - 27 * D, U - 12 * W, U, 6);
    // Four weeks of one card each: six open cards take six weeks exactly.
    expect([f.p50At, f.p85At]).toEqual([U + 6 * W, U + 6 * W]);
    const due = (d: string, ff = f, n = 6) => epicDue(d, ff, n, { until: U, timeZone: "UTC", untilIsNow: true });
    expect(due("2026-11-20")).toMatchObject({ risk: "overdue", text: "due 20 Nov; over with 6 open cards: overdue" });
    expect(due("2026-12-20")).toMatchObject({
      risk: "likely_late",
      text: "due 20 Dec; before the range (from 7 Jan 2027): likely late",
    });
    const wide: EpicForecast = { ...f, p50At: U + 2 * W, p85At: U + 6 * W };
    expect(due("2026-12-20", wide).risk).toBe("at_risk");
    expect(due("2027-01-06", wide).risk).toBe("at_risk"); // its day ends before the range ends, at 17:00 on 7 Jan
    expect(due("2027-01-07", wide).risk).toBe("none");

    expect(due("2027-02-01").text).toBe("due 1 Feb; after the range (to 7 Jan 2027): no finding");
    expect(due("2027-02-01", { ...f, method: "none", reason: "x" }).text).toBe("due 1 Feb; no range: risk unknown");
    expect(due("2026-02-30").risk).toBe("unknown");
    // Overdue needs open cards; none left, no finding.
    expect(due("2026-11-20", { ...f, method: "none", reason: "no open card" }, 0).risk).toBe("none");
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
      ["E-2", ["A-3"], 0],
      ["E-1", ["A-1", "A-2"], 4],
    ]);
    expect([s.noEpic, s.subtasks, s.openCards]).toEqual([{ open: 1, done: 1 }, 1, 6]);
    // E-2 was not read: its own due date is unknown, and the outputs say so.
    expect(s.epics[0]!.read).toBe(false);
    expect(s.unknown).toEqual(["1 epic could not be read, so their own due date is unknown: E-2"]);
  });

  test("each kind of finding on open cards; a done blocker does not count", () => {
    const e = one({
      open: [
        open("A-1", "E-1", { status: status("5") }),
        open("A-2", "E-1", { blockers: [{ key: "X-1", done: false }] }),
        open("A-3", "E-1", { blockers: [{ key: "X-2", done: true }] }),
        open("A-4", "E-1", { flagged: true }),
        open("A-5", "E-1"),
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
      ["flagged", "A-4", "flagged"],
      ["stalled", "A-5", "No activity for 6d"],
      ["slow", "A-5", "9d in Review; usual 1d to 3d"],
    ]);
    expect(e.cardsWithFindings).toEqual(["A-1", "A-2", "A-4", "A-5"]);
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

  test("more open cards with a finding rank first; done before the history is not counted", () => {
    const s = epicRollup(
      input({
        history: { since: U - 12 * W, issues: [rec("OLD-1", "E-1", U - 14 * W, U - 13 * W)], truncated: false },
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
  });

  test("no range over a failed, cut or incomplete read, or open cards outside the scope", () => {
    expect(one().forecast).toMatchObject({ method: "pace", done: 4, open: 2, p50Weeks: 2 });
    const reason = (over: Partial<EpicsInput>) => one(over).forecast.reason;
    expect(reason({ outside: new Map([["E-1", { open: ["W-1"], done: 1 }]]) })).toBe(
      "1 open card outside the scope, not read",
    );
    expect(one({ outside: new Map([["E-1", { open: [], done: 2 }]]) }).forecast.method).toBe("pace");
    expect(reason({ outside: null, outsideRead: "truncated" })).toBe(
      "cards outside the scope not known (read truncated)",
    );
    expect(reason({ openTruncated: true })).toBe("open-card read cut");
    expect(reason({ history: { since: U - 12 * W, issues: weekly("E-1", 4), truncated: true } })).toBe(
      "history read cut",
    );
    expect(reason({ history: null })).toBe("no history read");
    expect(reason({ untilIsNow: false })).toBe("the period ends in the past");
    // Each is said once for the scope too, never an all-clear.
    const s = epicRollup(input({ outside: null, outsideRead: "failed", unchecked: ["stalled not checked"] }));
    expect(s.unknown).toEqual([
      "stalled not checked",
      "the read of the epics' cards outside the scope failed: epics may have more cards than the scope shows, so no range",
    ]);
    expect(epicRollup(input({ open: null }))).toMatchObject({
      epics: [],
      unknown: ["the open cards could not be read: no epic is listed"],
    });
  });

  test("most serious first, capped in the text for agents", () => {
    const s = epicsSample();
    expect(s.epics.slice(0, 5).map((e) => [e.key, e.due?.risk ?? null, e.cardsWithFindings.length])).toEqual([
      ["PAY-2", "overdue", 1],
      ["PAY-1", "likely_late", 4],
      ["PAY-60", "at_risk", 0],
      ["PAY-3", "unknown", 0],
      ["PAY-4", null, 0], // range unknown before the quiet epics
    ]);
    const text = epicsText([s], "UTC");
    const rows = text.split("\n").filter((l) => /^ {2}PAY-/.test(l));
    expect(rows).toHaveLength(EPICS_SHOWN);
    expect(text).toContain("\n  and 1 more epic (0 with a finding; JSON has all)\n");
    expect(text).toContain(
      "\n  PAY-1 | 6 | 9 | 0 | 4: due PAY-12; blocked PAY-13, PAY-14; flagged PAY-14; stalled PAY-12; slow PAY-11 | by 7 Jan 2027 (6w) at its pace of 9 cards done in 8w | due 18 Dec; before the range (from 7 Jan 2027): likely late | In Progress | Payments rework\n",
    );
    expect(text).toContain(
      "\n  PAY-3 | 2 | 6 | 3 (1 open) | 0: none | unknown: 1 open card outside the scope, not read |",
    );
    expect(text).toContain("\nno-epic | 4 open, 3 done in 12w; 1 open sub-task not rolled up\n");
    expect(text).not.toContain("\x1b");
  });
});

describe("jira_epics on a fake Jira", () => {
  test("the roll-up end to end, at three requests beyond the report's, which are unchanged", async () => {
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
    // ABC-1 (an epic on the board, due in a week): five cards done a week apart, ABC-20 in progress.
    type Fake = { id: string; key: string; parent: string | null; status: string; logs: unknown[]; epic?: boolean };
    const history: Fake[] = [
      ...Array.from({ length: 5 }, (_, k) => {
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
      { id: "1", key: "ABC-1", parent: null, status: "2", logs: [mv(now - 40 * D, "1", "2")], epic: true },
    ];
    const raw = (c: Fake) => ({
      id: c.id,
      key: c.key,
      fields: {
        summary: c.epic ? "Payments" : `Card ${c.key}`,
        status: st(c.status),
        created: iso(now - 60 * D),
        issuetype: c.epic ? { name: "Epic", hierarchyLevel: 1 } : story,
        ...(c.parent ? { parent: { key: c.parent } } : {}),
        ...(c.epic ? { duedate: day(now + 7 * D) } : {}),
      },
    });
    const openCards = [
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
    const fetchFn: FetchLike = async (url, init) => {
      const path = url.replace("https://x.atlassian.net", "");
      const body = init.body ? JSON.parse(String(init.body)) : {};
      calls.push(path);
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (path === "/rest/api/3/myself") return json({ accountId: "me", timeZone: "UTC" });
      if (path === "/rest/api/3/status") return json(["1", "2", "3"].map(st));
      if (path === "/rest/api/3/field") return json([{ id: "customfield_10003", name: "Flagged", custom: true }]);
      if (path === "/rest/api/3/search/jql") {
        const jql = String(body.jql);
        jqls.push(jql);
        if (jql.includes("CHANGED AFTER")) return json({ issues: history.map(raw) });
        if (jql.includes('statusCategory != "Done"') && !jql.includes("CHANGED")) return json({ issues: openCards });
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
        fetched.push(body.issueIdsOrKeys);
        return json({
          issues: [
            {
              id: "2",
              key: "ABC-2",
              fields: {
                summary: "Search",
                status: st("2"),
                duedate: day(now + 30 * D),
                issuetype: { name: "Epic", hierarchyLevel: 1 },
              },
            },
          ],
        });
      }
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
    // A new server per call: serve keeps the history in memory, which would hide its requests.
    const call = async (name: string, args: Record<string, unknown>, s = server()) =>
      (
        (await s.handle({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: { jql: ["project = ABC"], ...args } },
        })) as any
      ).result;
    // The daily report: as before this view existed.
    await call("jira_diff", { format: "json" });
    const report = [...calls];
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
    calls.length = 0;
    jqls.length = 0;
    const j = JSON.parse((await call("jira_epics", { format: "json" })).content[0].text);
    // The report's requests, then the open cards, the epic no read holds, the cards outside the scope.
    expect(calls).toEqual([
      ...report,
      "/rest/api/3/search/jql",
      "/rest/api/3/issue/bulkfetch",
      "/rest/api/3/search/jql",
    ]);
    expect(jqls.slice(-2)).toEqual([
      '(project = ABC) AND (statusCategory != "Done")',
      '(parent in ("ABC-1", "ABC-2")) AND (NOT (project = ABC))',
    ]);
    expect(fetched).toEqual([["ABC-2"]]);
    const [e1, e2] = j.scopes[0].epics;
    expect(e1).toMatchObject({
      key: "ABC-1",
      summary: "Payments",
      open: ["ABC-20", "ABC-21", "ABC-22"],
      done: 5,
      outside: { open: [], done: 0 },
      cardsWithFindings: ["ABC-21", "ABC-22"],
      forecast: { method: "pace", weeks: 5, done: 5, p50Weeks: 3, p85Weeks: 3 },
      due: { risk: "likely_late" },
    });
    expect(e1.findings.map((f: any) => [f.kind, f.issueKey])).toEqual([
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
    expect(j.scopes[0]).toMatchObject({ noEpic: { open: 1, done: 1 }, subtasks: 1 });
    const text = (await call("jira_epics", {})).content[0].text as string;
    expect(text).toStartWith("epics jql:1 project = ABC | asof ");
    expect(text).toContain("\nfinding ABC-1 | blocked | ABC-22 | linked as blocked by ABC-99, not done\n");
    expect((await call("jira_epics", { history: "0" })).isError).toBe(true);
  });
});

describe("the report's Epics line", () => {
  test("open cards needing attention, by epic, from the report's reads; three named, the rest counted", () => {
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
    const line = "open cards needing attention, by epic: E-1 2, E-2 1, E-3 1 and 1 more";
    expect(flowLines(r)).toContainEqual({
      label: "Epics",
      text: `${line} · risk per epic: jiradiff epics (MCP jira_epics)`,
    });
    expect(renderHtml(r, { context: 2, maxRows: 60, brief: false, epicsHref: "/epics?board=1" })).toContain(
      `<p class="muted">Epics: ${line}. <a href="/epics?board=1">Risk per epic</a></p>`,
    );
  });
});
