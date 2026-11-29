import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { main } from "../src/cli.ts";
import { explainCard, explainJson, explainText, MAIN_SHARE } from "../src/explain.ts";
import { baseline } from "../src/flow.ts";
import type { ChangeItem, IssueRecord } from "../src/types.ts";
import { BOARD, H, hist, human, issue, item, STATUSES, statusItem } from "./helpers.ts";

const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const D = 24 * H;
const t = (iso: string): number => Date.parse(iso);
const UNTIL = t("2026-11-28T09:00:00Z");
const [sam, jo, alex] = [human("Sam Lee"), human("Jo Park"), human("Alex Kim")];
const flag = (on: boolean): ChangeItem =>
  item("Flagged", on ? null : "Impediment", on ? "Impediment" : null, { fieldId: "customfield_10003" });
const link = (key: string, added: boolean): ChangeItem => {
  const text = `This issue is blocked by ${key}`;
  return added
    ? { field: "Link", from: null, fromText: null, to: key, toText: text }
    : { field: "Link", from: key, fromText: text, to: null, toText: null };
};
const assign = (from: string | null, to: string | null): ChangeItem =>
  item("assignee", from?.toLowerCase() ?? null, to?.toLowerCase() ?? null, { fromText: from, toText: to });

/** 12 done cards in the history: In Progress 2d to 6d, Review 1d to 2d. */
function history(): IssueRecord[] {
  return Array.from({ length: 12 }, (_, i) => {
    const start = t("2026-11-01T09:00:00Z") + i * D;
    const ip = start + H;
    const rv = ip + (48 + i * 8) * H;
    const done = rv + (24 + i * 2) * H;
    return issue({
      id: `h${i}`,
      key: `APP-${200 + i}`,
      created: start,
      status: statuses.get("4")!,
      histories: [
        hist(ip, [statusItem("1", "2")]),
        hist(rv, [statusItem("2", "3")]),
        hist(done, [statusItem("3", "4")]),
      ],
    });
  });
}
const base = () => baseline(history(), BOARD, UNTIL, { statuses, since: UNTIL - 12 * 7 * D });

/**
 * The design's example card: started unassigned, flagged and then blocked by APP-290 in Review,
 * moved back once, and still in Review.
 */
function app311(): IssueRecord {
  return issue({
    id: "311",
    key: "APP-311",
    summary: "Checkout fails on retry",
    issueType: "Bug",
    priority: { id: "2", name: "High" },
    status: statuses.get("3")!,
    assignee: "Sam Lee",
    created: t("2026-11-13T09:10:00Z"),
    dueDate: "2026-12-01",
    histories: [
      hist(t("2026-11-13T12:00:00Z"), [statusItem("1", "2")], sam),
      hist(t("2026-11-14T01:00:00Z"), [assign(null, "Sam Lee")], jo),
      hist(t("2026-11-17T14:02:00Z"), [statusItem("2", "3")], sam),
      hist(t("2026-11-18T10:00:00Z"), [flag(true)], jo),
      hist(t("2026-11-21T16:30:00Z"), [statusItem("3", "2")], alex),
      hist(t("2026-11-22T09:00:00Z"), [link("APP-290", true)], sam),
      hist(t("2026-11-23T09:00:00Z"), [statusItem("2", "3")], sam),
      hist(t("2026-11-26T14:00:00Z"), [flag(false)], jo),
    ],
    comments: [
      {
        id: "c1",
        author: jo,
        created: t("2026-11-26T15:00:00Z"),
        updated: t("2026-11-26T15:00:00Z"),
        body: "Waiting on payments",
      },
    ],
  });
}

const explain = (card: IssueRecord, until = UNTIL) =>
  explainCard(card, base(), BOARD.columns, until, statuses, { scopeLabel: "Team board" });

describe("explainCard", () => {
  test("the design's example: columns against the baseline, conditions with who and when, a move back", () => {
    const e = explain(app311());
    expect(e.cycle).toMatchObject({
      from: t("2026-11-13T09:10:00Z"),
      startedAt: t("2026-11-13T12:00:00Z"),
      startedBy: "Sam Lee",
      doneAt: null,
      elapsedSeconds: 357 * 3600,
    });
    expect(e.columns.map((c) => [c.column, c.visits, c.seconds / 3600, c.verdict])).toEqual([
      ["To Do", 1, 170 / 60, null],
      ["In Progress", 2, 138 + 32 / 60, "usual"],
      ["Review", 2, 218 + 28 / 60, "slow"],
    ]);
    // Column spans are the visits; shares are of the time since the start, so To Do has none.
    expect(e.columns[2]!.spans).toEqual([
      [t("2026-11-17T14:02:00Z"), t("2026-11-21T16:30:00Z")],
      [t("2026-11-23T09:00:00Z"), UNTIL],
    ]);
    expect(e.columns[0]!.share).toBeNull();
    expect(e.columns[1]!.share! + e.columns[2]!.share!).toBeCloseTo(1, 9);
    expect(e.conditions.map((c) => [c.kind, c.blocker, c.seconds / 3600])).toEqual([
      ["flagged", undefined, 196],
      ["blocked_link", "APP-290", 144],
      ["unassigned", undefined, 13],
    ]);
    expect(e.conditions[0]!.periods).toEqual([
      {
        setAt: t("2026-11-18T10:00:00Z"),
        clearedAt: t("2026-11-26T14:00:00Z"),
        setBy: "Jo Park",
        clearedBy: "Jo Park",
        span: [t("2026-11-18T10:00:00Z"), t("2026-11-26T14:00:00Z")],
        seconds: 196 * 3600,
      },
    ]);
    // Unassigned since creation: its span starts with the cycle, its time counts from the start.
    expect(e.conditions[2]!.periods[0]).toMatchObject({ setAt: null, setBy: null, clearedBy: "Jo Park" });
    expect(e.main).toMatchObject({ kind: "condition", condition: "flagged", seconds: 196 * 3600 });
    expect(e.verdict).toEqual({ column: "Review", kind: "slow" });
    expect(e.movesBack).toEqual([{ at: t("2026-11-21T16:30:00Z"), from: "Review", to: "In Progress", by: "Alex Kim" }]);
    expect(e.lastActivity).toMatchObject({ kind: "comment", by: "Jo Park", secondsAgo: (42 * 3600) as number });
    expect(e.now).toEqual({
      statusSince: t("2026-11-23T09:00:00Z"),
      statusSeconds: 5 * 24 * 3600,
      statusBy: "Sam Lee",
      columnSince: t("2026-11-23T09:00:00Z"),
      columnSeconds: 5 * 24 * 3600,
      columnBy: "Sam Lee",
      status: "Review",
      column: "Review",
    });
    expect(e.unknown).toEqual(["blocker APP-290 status not read", "reasons outside Jira not recorded"]);
  });

  test("golden: the text format for agents", () => {
    expect(explainText(explain(app311()))).toBe(GOLDEN);
  });

  test("the main condition needs 40% of the elapsed time; below it, the column with most time", () => {
    const start = UNTIL - 10 * H;
    const card = (flagHours: number) =>
      issue({
        key: "APP-1",
        created: start - H,
        status: statuses.get("2")!,
        histories: [hist(start, [statusItem("1", "2")]), hist(UNTIL - flagHours * 3600_000, [flag(true)], jo)],
      });
    expect(MAIN_SHARE).toBe(0.4);
    const at = explain(card(4));
    expect(at.main).toEqual({ kind: "condition", condition: "flagged", seconds: 4 * 3600, share: 0.4 });
    const below = explain(card(4 - 1 / 60));
    expect(below.main).toEqual({ kind: "column", column: "In Progress", seconds: 10 * 3600, share: 1 });
    // Printed shares are rounded down, so the text never shows 40% for a share below the rule.
    expect(explainText(below)).toContain(
      "main none | no single condition; most time in In Progress (0d 10h = 100% of elapsed)",
    );
    expect(explainText(below)).toContain("  flagged | 0d 3h | 39% |");
    expect(explainText(at)).toContain("main flagged 0d 4h = 40% of elapsed");
  });

  test("overlapping conditions: shares add up to more than 100%, and the text says so", () => {
    // Moved to Blocked, flagged and unassigned at once, for the whole time since the start.
    const start = UNTIL - 10 * H;
    const e = explain(
      issue({
        key: "APP-2",
        created: start - H,
        assignee: null,
        status: statuses.get("5")!,
        histories: [hist(start, [statusItem("1", "5"), flag(true)], jo)],
      }),
    );
    expect(e.conditions.map((c) => [c.kind, c.share])).toEqual([
      ["flagged", 1],
      ["blocked_status", 1],
      ["unassigned", 1],
    ]);
    expect(e.conditions[1]!.periods[0]).toMatchObject({ status: "Blocked", setBy: "Jo Park" });
    const text = explainText(e);
    expect(text).toContain("main flagged 0d 10h = 100% of elapsed (conditions overlap; shares can exceed 100%)");
    expect(text).toContain(
      "conditions: kind | total | share | from-to | who (conditions overlap; shares can exceed 100%)",
    );
  });

  test("a reopened card: only the current cycle counts", () => {
    const c0 = UNTIL - 30 * D;
    const reopened = UNTIL - 5 * D;
    const e = explain(
      issue({
        key: "APP-3",
        created: c0,
        status: statuses.get("2")!,
        histories: [
          hist(c0 + D, [statusItem("1", "2")]),
          hist(c0 + 2 * D, [flag(true)], jo),
          hist(c0 + 3 * D, [flag(false)], jo),
          hist(c0 + 4 * D, [statusItem("2", "4")]),
          hist(reopened, [statusItem("4", "2")], alex),
        ],
      }),
    );
    expect(e.cycle).toMatchObject({
      from: c0 + 4 * D,
      reopenedAt: reopened,
      reopenedBy: "Alex Kim",
      startedAt: reopened,
      elapsedSeconds: 5 * 24 * 3600,
    });
    expect(e.conditions).toEqual([]); // the flag was in the earlier cycle
    // The stay in Done before the reopening belongs to the earlier cycle.
    expect(e.columns.map((c) => [c.column, c.visits, c.seconds / 3600])).toEqual([["In Progress", 1, 120]]);
    expect(e.movesBack.map((m) => [m.from, m.to])).toEqual([["Done", "In Progress"]]);
    expect(explainText(e)).toContain(`| reopened ${new Date(reopened).toISOString().slice(0, 16)}Z by Alex Kim`);
  });

  test("a changelog gap: times are lower bounds and the gap is listed as unknown", () => {
    const c0 = UNTIL - 10 * D;
    const e = explain(
      issue({
        key: "APP-4",
        created: c0,
        status: statuses.get("3")!,
        histories: [hist(c0 + D, [statusItem("1", "2")]), hist(c0 + 3 * D, [statusItem("5", "3")])],
      }),
    );
    expect(e.columns.every((c) => !c.complete)).toBe(true);
    expect(e.columns.find((c) => c.column === "Review")!.verdict).toBe("unknown");
    expect(e.unknown).toContain(
      `changelog gap before ${new Date(c0 + 3 * D).toISOString().slice(0, 16)}Z: some column times unknown`,
    );
    expect(explainText(e)).toContain("  Review | 1 | >=7d 0h | 77% | 1d 5h-1d 16h | unknown");
  });

  test("without a creation time, the cycle starts at the first change, never after the start", () => {
    // Found by the property test: a gap hid the In Progress stay, so the cycle began after the start.
    const e = explain(
      issue({
        key: "APP-5",
        created: 0,
        status: statuses.get("2")!,
        histories: [hist(UNTIL - 2 * H, [statusItem("1", "2")]), hist(UNTIL - H, [statusItem("1", "2")])],
      }),
    );
    expect(e.cycle).toMatchObject({ from: UNTIL - 2 * H, startedAt: UNTIL - 2 * H, elapsedSeconds: 2 * 3600 });
    expect(e.unknown).toContain("creation time unknown");
  });

  test("a past --until: the status then, not now", () => {
    // Before the first move the card was in To Do, though it is in Review now.
    const e = explain(app311(), t("2026-11-13T11:00:00Z"));
    expect(e.now).toMatchObject({ status: "To Do", column: "To Do", statusSince: t("2026-11-13T09:10:00Z") });
    expect(e.cycle).toMatchObject({ startedAt: null, doneAt: null });
    expect(e.assignee).toBeNull();
  });

  test("status and column since apart: both are printed", () => {
    const e = explain(
      issue({
        key: "APP-6",
        created: UNTIL - 6 * D,
        status: statuses.get("5")!,
        histories: [
          hist(UNTIL - 5 * D, [statusItem("1", "2")], sam),
          hist(UNTIL - D, [statusItem("2", "5")], jo), // Blocked is in the In Progress column
        ],
      }),
    );
    expect(explainText(e)).toContain(
      "now Blocked since 2026-11-27T09:00Z (1d 0h) moved by Jo Park | column In Progress since 2026-11-23T09:00Z (5d 0h) moved by Sam Lee\n",
    );
  });

  test("several blockers: a union row, which the main-condition rule uses", () => {
    const start = UNTIL - 10 * H;
    const e = explain(
      issue({
        key: "APP-7",
        created: start - H,
        status: statuses.get("2")!,
        histories: [
          hist(start, [statusItem("1", "2"), link("APP-8", true)], sam),
          hist(start + 4 * H, [link("APP-9", true)], jo),
          hist(start + 6 * H, [link("APP-8", false)], jo),
          hist(start + 8 * H, [link("APP-9", false)], alex),
        ],
      }),
    );
    expect(e.conditions.map((c) => [c.blocker ?? (c.any ? "any" : ""), c.seconds / 3600])).toEqual([
      ["any", 8],
      ["APP-8", 6],
      ["APP-9", 4],
    ]);
    expect(e.main).toMatchObject({ kind: "condition", condition: "blocked_link", any: true, seconds: 8 * 3600 });
    const text = explainText(e);
    expect(text).toContain("main blocked_link (any) 0d 8h = 80% of elapsed");
    expect(text).toContain(
      "  blocked_link (any) | 0d 8h | 80% | 2026-11-27T23:00Z-2026-11-28T07:00Z | added by Sam Lee; removed by Alex Kim\n",
    );
    expect(text).toContain("unknown blocker APP-8 status not read; blocker APP-9 status not read;");
  });

  test("--history 0: the verdict says no history was read; a condition with no time is not listed", () => {
    const start = UNTIL - 10 * H;
    const card = issue({
      key: "APP-10",
      created: start - H,
      assignee: "Ann",
      status: statuses.get("2")!,
      // Unassigned only before the start: no time in the elapsed time, so no row.
      histories: [hist(start, [statusItem("1", "2"), assign(null, "Ann")])],
    });
    const e = explainCard(card, baseline([], BOARD, UNTIL, { statuses, since: UNTIL }), BOARD.columns, UNTIL, statuses);
    const text = explainText(e);
    expect(text).toContain("verdict unknown | In Progress 0d 10h; no history read\n");
    expect(text).toContain("baseline none");
    expect(text).toContain("conditions none\n");
  });

  test("Jira text cannot break the format: no escapes, no control characters, no extra lines", () => {
    const evil = "a\x1b[2Jb\x07c\u2028d\u0085e|f\x0bg\x0ch\ri\nj\u2029k\x1b]0;title\x07";
    const bad = human(`Eve\u2028unknown forged\x1b[31m`);
    const card = app311();
    const e = explain({
      ...card,
      summary: evil,
      histories: [...card.histories, hist(t("2026-11-27T09:00:00Z"), [flag(true)], bad)],
    });
    const text = explainText(e);
    expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    const lines = text.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/);
    expect(lines).toHaveLength(GOLDEN.split("\n").length);
    expect(lines[0]).toBe("card APP-311 | abc d e f g h i j k | Bug | High | assignee Sam Lee");
    expect(text).toContain("set by Eve unknown forged");
  });

  test("JSON: ISO times in the zone, spans as pairs, shares rounded", () => {
    const j = JSON.parse(explainJson(explain(app311()), "UTC", ["w"]));
    expect(j).toMatchObject({ schemaVersion: 1, timezone: "UTC", key: "APP-311", warnings: ["w"] });
    expect(j.cycle.startedAt).toBe("2026-11-13T12:00:00+00:00");
    expect(j.columns[2].spans[1]).toEqual(["2026-11-23T09:00:00+00:00", "2026-11-28T09:00:00+00:00"]);
    expect(j.conditions[0].share).toBe(0.549);
    expect(j.conditions[0].periods[0].span[0]).toBe("2026-11-18T10:00:00+00:00");
    expect(j.forecast).toBeUndefined();
  });
});

describe("jiradiff explain", () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  /** A fake Jira on the global fetch: APP-311 and the history behind its baseline, in project APP. */
  function fakeJira() {
    const calls: string[] = [];
    const rawStatus = (id: string) => {
      const s = statuses.get(id)!;
      return { id, name: s.name, statusCategory: { key: s.category } };
    };
    const rawIssue = (i: IssueRecord) => ({
      id: i.id,
      key: i.key,
      fields: {
        summary: i.summary,
        created: new Date(i.created).toISOString(),
        updated: new Date(i.histories.at(-1)?.at ?? i.created).toISOString(),
        status: rawStatus(i.status!.id),
        issuetype: { name: i.issueType },
        priority: i.priority,
        assignee: i.assignee ? { displayName: i.assignee } : null,
        ...(i.dueDate ? { duedate: i.dueDate } : {}),
        comment: {
          total: i.comments.length,
          comments: i.comments.map((c) => ({
            id: c.id,
            author: { displayName: c.author.displayName },
            created: new Date(c.created).toISOString(),
          })),
        },
      },
    });
    // APP-400 is in the scope but not in the history read: a new card, not started.
    const fresh = issue({
      id: "400",
      key: "APP-400",
      created: t("2026-11-27T09:00:00Z"),
      status: statuses.get("1")!,
      histories: [hist(t("2026-11-27T10:00:00Z"), [item("summary", "a", "b")], sam)],
    });
    const all = [...history(), app311(), fresh];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const path = String(url).replace("https://x.atlassian.net", "");
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push(body?.jql ? `search ${body.jql}` : `${init.method} ${path.split("?")[0]}`);
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (path === "/rest/api/3/myself") return json({ accountId: "me", timeZone: "UTC" });
      if (path === "/rest/api/3/status") return json(STATUSES.map((s) => rawStatus(s.id)));
      if (path === "/rest/api/3/field" || path === "/rest/api/3/priority") return json([]);
      if (path === "/rest/agile/1.0/board/1/configuration")
        return json({
          id: 1,
          name: "Team board",
          type: "kanban",
          filter: { id: "10" },
          columnConfig: {
            columns: BOARD.columns!.map((c) => ({ name: c.name, statuses: c.statusIds.map((id) => ({ id })) })),
          },
        });
      if (path.startsWith("/rest/agile/1.0/board/1/project")) return json({ values: [{ key: "APP" }] });
      if (path === "/rest/api/3/filter/10") return json({ name: "Team", jql: "project = APP ORDER BY Rank" });
      if (path === "/rest/api/3/search/jql") {
        const jql: string = body.jql;
        if (jql.includes("CHANGED AFTER")) return json({ issues: all.filter((i) => i !== fresh).map(rawIssue) });
        const key = jql.match(/key = "([^"]+)"/)?.[1];
        if (key) {
          if (key === "APP-999")
            return json({ errorMessages: ["An issue with key 'APP-999' does not exist for field 'key'."] }, 400);
          if (key === "APP-998") return json({ errorMessages: ["Field 'cf[1]' does not exist."] }, 400);
          return json({ issues: all.filter((i) => i.key === key && jql.includes("project = APP")).map(rawIssue) });
        }
        return json({ issues: [] }); // the window read: nothing changed in the last 24 hours
      }
      if (path === "/rest/api/3/changelog/bulkfetch")
        return json({
          issueChangeLogs: body.issueIdsOrKeys.map((id: string) => ({
            issueId: id,
            changeHistories: all
              .find((i) => i.id === id)!
              .histories.map((h) => ({
                id: h.id,
                created: new Date(h.at).toISOString(),
                author: { displayName: h.author.displayName },
                items: h.items.map((it) => ({
                  field: it.field,
                  fieldId: it.fieldId,
                  from: it.from,
                  fromString: it.fromText,
                  to: it.to,
                  toString: it.toText,
                })),
              })),
          })),
        });
      if (path.startsWith("/rest/api/3/issue/APP-999")) return json({ errorMessages: ["Issue does not exist"] }, 404);
      if (path.startsWith("/rest/api/3/issue/")) return json({ id: "1", key: "OPS-1", fields: {} });
      return json({}, 404);
    }) as typeof fetch;
    process.env.ATLASSIAN_BASE_URL = "https://x.atlassian.net";
    process.env.ATLASSIAN_API_USERNAME = "me@x.com";
    process.env.ATLASSIAN_API_TOKEN = "t";
    return calls;
  }

  async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
    let out = "";
    let err = "";
    const o = spyOn(process.stdout, "write").mockImplementation((s) => {
      out += String(s);
      return true;
    });
    const e = spyOn(process.stderr, "write").mockImplementation((s) => {
      err += String(s);
      return true;
    });
    try {
      const code = await main(args);
      return { code, out, err };
    } finally {
      o.mockRestore();
      e.mockRestore();
    }
  }

  test("finds the card in the history, reads its comments with one search, and prints text or JSON", async () => {
    const fetch0 = globalThis.fetch;
    try {
      const calls = fakeJira();
      const until = ["--until", "2026-11-28T09:00:00Z", "-b", "1"];
      // A display zone other than the profile's (UTC): the due day is still read in the profile's zone.
      const text = await run(["explain", "app-311", ...until, "--tz", "America/New_York"]);
      expect(text.err).toBe("");
      expect(text.code).toBe(0);
      // The history holds the card too; its forecast: 10d in Review, past the usual time there.
      expect(text.out).toBe(
        GOLDEN.replace("12 cards", "13 cards").replace(
          "\nunknown ",
          "\nforecast none | already past the usual time in Review; too few look-alike cards to forecast" +
            "\ndue_risk unknown (no forecast) | due 2026-12-01 ends 2026-12-02T00:00Z\nunknown ",
        ),
      );
      // Profile, fields, statuses, priorities and the board; the window read (in and out of the
      // scope); the history search and its changelogs; one search for the card's comments, which
      // also checks the scope. The stalled read is skipped.
      expect(calls).toEqual([
        "GET /rest/api/3/myself",
        "GET /rest/api/3/field",
        "GET /rest/api/3/status",
        "GET /rest/api/3/priority",
        "GET /rest/agile/1.0/board/1/configuration",
        "GET /rest/agile/1.0/board/1/project",
        "GET /rest/api/3/filter/10",
        expect.stringMatching(/^search \(project = APP\) AND \(updated >= /),
        expect.stringMatching(/^search \(project in \("APP"\)\) AND \(updated >= .*\) AND \(NOT/),
        expect.stringContaining("status CHANGED AFTER"),
        "POST /rest/api/3/changelog/bulkfetch",
        'search (project = APP) AND (key = "APP-311")',
      ]);
      const json = await run(["explain", "APP-311", ...until, "-o", "json"]);
      expect(JSON.parse(json.out)).toMatchObject({ key: "APP-311", main: { condition: "flagged" }, warnings: [] });

      // A card outside the history read: one search, and its changelog.
      calls.length = 0;
      const other = await run(["explain", "APP-400", ...until]);
      expect(other.out).toContain("started - (not started) | elapsed 1d 0h since created 2026-11-27T09:00Z");
      expect(calls.slice(-2)).toEqual([
        'search (project = APP) AND (key = "APP-400")',
        "POST /rest/api/3/changelog/bulkfetch",
      ]);

      const missing = await run(["explain", "APP-999", ...until]);
      expect([missing.code, missing.err]).toEqual([
        1,
        "jiradiff: APP-999 does not exist, or the API user cannot see it.\n",
      ]);
      const otherError = await run(["explain", "APP-998", ...until]);
      expect(otherError.code).toBe(1);
      expect(otherError.err).toContain("Jira returned 400");
      const outside = await run(["explain", "OPS-1", ...until]);
      expect(outside.code).toBe(2);
      expect(outside.err).toContain(
        "OPS-1 is not in Team board (board 1). Give the board, filter or project that holds it",
      );
      expect((await run(["explain", "APP-311", ...until, "-o", "md"])).code).toBe(2);
      expect((await run(["explain", "not a key", ...until])).err).toContain("explain needs an issue key");
    } finally {
      globalThis.fetch = fetch0;
    }
  });
});

const GOLDEN = `card APP-311 | Checkout fails on retry | Bug | High | assignee Sam Lee
scope board:1 Team board | asof 2026-11-28T09:00Z | baseline 12w, 12 cards
now Review since 2026-11-23T09:00Z (5d 0h) moved by Sam Lee
started 2026-11-13T12:00Z by Sam Lee | elapsed 14d 21h | due 2026-12-01
verdict slow | Review 9d 2h over 2 visits vs usual 1d 5h-1d 16h, p85 1d 18h, n=12
main flagged 8d 4h = 54% of elapsed (conditions overlap; shares can exceed 100%)
stays: column | visits | total | share | usual p25-p75 | verdict
  To Do | 1 | 0d 2h | - | - | -
  In Progress | 2 | 5d 18h | 38% | 2d 22h-4d 18h | usual
  Review | 2 | 9d 2h | 61% | 1d 5h-1d 16h | slow
conditions: kind | total | share | from-to | who (conditions overlap; shares can exceed 100%)
  flagged | 8d 4h | 54% | 2026-11-18T10:00Z-2026-11-26T14:00Z | set by Jo Park; cleared by Jo Park
  blocked_link APP-290 | 6d 0h | 40% | 2026-11-22T09:00Z-now | added by Sam Lee
  unassigned | 0d 13h | 3% | created-2026-11-14T01:00Z | assigned by Jo Park
moves_back 1: at | from->to | who
  2026-11-21T16:30Z | Review->In Progress | moved by Alex Kim
last_activity 2026-11-26T15:00Z comment by Jo Park (1d 18h ago)
unknown blocker APP-290 status not read; reasons outside Jira not recorded
`;
