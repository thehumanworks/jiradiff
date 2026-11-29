import { describe, expect, test } from "bun:test";
import { HistoryCache, collect, collectHistory } from "../src/collect.ts";
import { credentialsFromEnv } from "../src/config.ts";
import { JiraClient, JiraError, parseJiraDate, type FetchLike } from "../src/jira.ts";
import { resolveScopes, stripOrderBy } from "../src/scope.ts";
import { renderJson } from "../src/render/json.ts";
import type { Report } from "../src/report.ts";
import { loadReport } from "../src/service.ts";
import { BOARD, T0, hist, issue, statusItem } from "./helpers.ts";

type Handler = (
  method: string,
  path: string,
  body: any,
) => { status?: number; json?: unknown; headers?: Record<string, string> };

function fakeJira(handler: Handler): { client: JiraClient; calls: Array<{ method: string; path: string; body: any }> } {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const fetchFn: FetchLike = async (url, init) => {
    const path = url.replace("https://x.atlassian.net", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: String(init.method), path, body });
    const r = handler(String(init.method), path, body);
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: r.headers });
  };
  const client = new JiraClient(
    { baseUrl: "https://x.atlassian.net/", email: "me@x.com", token: "t" },
    { fetch: fetchFn, sleep: async () => {} },
  );
  return { client, calls };
}

describe("JiraClient", () => {
  test("search follows nextPageToken", async () => {
    const { client, calls } = fakeJira((_m, _p, body) =>
      body.nextPageToken
        ? { json: { issues: [{ id: "2", key: "A-2", fields: {} }], isLast: true } }
        : { json: { issues: [{ id: "1", key: "A-1", fields: {} }], nextPageToken: "p2", isLast: false } },
    );
    const res = await client.search("project = A", ["summary"], 100);
    expect(res.issues.map((i) => i.key)).toEqual(["A-1", "A-2"]);
    expect(calls[1]!.body.nextPageToken).toBe("p2");
  });

  test("retries on 429 and reports 401 clearly", async () => {
    let n = 0;
    const { client } = fakeJira(() =>
      n++ === 0
        ? { status: 429, headers: { "retry-after": "1" } }
        : { json: { accountId: "a", displayName: "Me", timeZone: "UTC" } },
    );
    expect((await client.myself()).displayName).toBe("Me");
    const denied = fakeJira(() => ({ status: 401, json: {} })).client;
    await expect(denied.myself()).rejects.toThrow(/rejected the credentials/);
  });

  test("bulk changelog falls back to per-issue requests when unavailable", async () => {
    const { client, calls } = fakeJira((_m, p) => {
      if (p.startsWith("/rest/api/3/changelog/bulkfetch")) return { status: 404, json: { errorMessages: ["nope"] } };
      return {
        json: {
          values: [
            {
              id: "9",
              created: "2026-11-25T13:00:00.000+0000",
              author: { displayName: "Ann" },
              items: [
                {
                  field: "status",
                  fieldId: "status",
                  from: "1",
                  fromString: "To Do",
                  to: "2",
                  toString: "In Progress",
                },
              ],
            },
          ],
          isLast: true,
        },
      };
    });
    const logs = await client.changelogs(["100", "101"]);
    expect(logs.get("100")![0]!.at).toBe(Date.parse("2026-11-25T13:00:00Z"));
    expect(logs.get("101")![0]!.items[0]!.toText).toBe("In Progress");
    expect(calls.filter((c) => c.path.includes("/changelog?")).length).toBe(2);
  });

  test("errors carry Jira's messages", async () => {
    const { client } = fakeJira(() => ({ status: 400, json: { errorMessages: ["Field 'foo' does not exist."] } }));
    const err = await client.search("foo = 1", [], 10).catch((e) => e);
    expect(err).toBeInstanceOf(JiraError);
    expect(err.message).toContain("Field 'foo' does not exist.");
    // Jira's text on one line: it reaches stderr and MCP error texts.
    const forged = fakeJira(() => ({ status: 400, json: { errorMessages: ["Bad\x1b[2J\nNEEDS ATTENTION (9)"] } }));
    const e2 = await forged.client.search("foo = 1", [], 10).catch((e) => e);
    expect(e2.message).toContain("Bad NEEDS ATTENTION (9)");
    expect(e2.message).not.toMatch(/[\x1b\n]/);
  });
});

describe("collect", () => {
  test("queries the scope and the issues that left it, then joins changelog and comments", async () => {
    const issueFields = (key: string, created: string) => ({
      summary: `Issue ${key}`,
      status: { id: "2", name: "In Progress", statusCategory: { key: "indeterminate" } },
      created,
      project: { key: "ABC" },
      comment: { comments: [], total: 2 },
    });
    const { client, calls } = fakeJira((_m, p, body) => {
      if (p === "/rest/api/3/search/jql" && body.jql.includes("NOT ("))
        return {
          json: {
            issues: [{ id: "2", key: "ABC-2", fields: issueFields("ABC-2", "2026-01-01T00:00:00.000+0000") }],
            isLast: true,
          },
        };
      if (p === "/rest/api/3/search/jql")
        return {
          json: {
            issues: [
              {
                id: "1",
                key: "ABC-1",
                fields: { ...issueFields("ABC-1", "2026-01-01T00:00:00.000+0000"), duedate: "2026-12-01" },
              },
              { id: "3", key: "ABC-3", fields: issueFields("ABC-3", "2030-01-01T00:00:00.000+0000") },
            ],
            isLast: true,
          },
        };
      if (p === "/rest/api/3/changelog/bulkfetch")
        return {
          json: {
            issueChangeLogs: [
              {
                issueId: "1",
                changeHistories: [{ id: "5", created: T0 + 1000, author: { displayName: "Ann" }, items: [] }],
              },
            ],
          },
        };
      if (p.includes("/comment"))
        return {
          json: {
            comments: [
              {
                id: "c1",
                created: "2026-11-25T13:00:00.000+0000",
                author: { displayName: "Bob", accountType: "app" },
                body: "hello",
              },
            ],
          },
        };
      return { status: 404 };
    });
    const res = await collect(client, [BOARD], {
      since: T0,
      until: T0 + 86_400_000,
      jiraTimeZone: "UTC",
      maxIssues: 100,
    });
    const byKey = Object.fromEntries(res.issues.map((i) => [i.key, i]));
    expect(Object.keys(byKey).sort()).toEqual(["ABC-1", "ABC-2"]); // ABC-3 was created after the window
    expect(byKey["ABC-1"]!.inScopeIds).toEqual([BOARD.id]);
    expect(byKey["ABC-2"]!.leftScopeCandidateIds).toEqual([BOARD.id]);
    expect(byKey["ABC-1"]!.histories).toHaveLength(1);
    expect([byKey["ABC-1"]!.dueDate, byKey["ABC-2"]!.dueDate]).toEqual(["2026-12-01", null]);
    expect(calls.find((c) => c.body?.jql)!.body.fields).toContain("duedate");
    expect(byKey["ABC-1"]!.comments[0]!.author.isBot).toBe(true);
    const outQuery = calls.find((c) => c.body?.jql?.includes("NOT ("))!.body.jql;
    expect(outQuery).toBe(
      '(project in ("ABC")) AND (updated >= "2026/11/25 11:59") AND (NOT (project = ABC AND status != Closed))',
    );
    expect(calls.some((c) => c.body?.jql?.includes("statusCategory"))).toBe(false); // The stalled rule is off: no extra read.
  });

  test("the stalled rule adds one capped read per scope, oldest update first, on the board's sub-filter", async () => {
    const raw = (id: string) => ({
      id,
      key: `ABC-${id}`,
      fields: {
        summary: "s",
        status: { id: "2", name: "In Progress", statusCategory: { key: "indeterminate" } },
        created: "2026-01-01T00:00:00.000+0000",
        comment: { comments: [], total: 0 },
      },
    });
    const { client, calls } = fakeJira((_m, p, body) => {
      if (p === "/rest/api/3/search/jql" && body.jql.includes("statusCategory"))
        return { json: { issues: [raw("7"), raw("8")], nextPageToken: "more", isLast: false } };
      if (p === "/rest/api/3/search/jql") return { json: { issues: [raw("7")], isLast: true } };
      if (p === "/rest/api/3/changelog/bulkfetch") return { json: { issueChangeLogs: [] } };
      return { status: 404 };
    });
    const kanban = { ...BOARD, subQuery: "fixVersion is EMPTY" };
    const res = await collect(client, [kanban], {
      since: T0,
      until: T0 + 86_400_000,
      jiraTimeZone: "UTC",
      maxIssues: 2,
      stalledDays: 5,
    });
    const jql = calls.filter((c) => c.body?.jql?.includes("statusCategory")).map((c) => c.body.jql);
    expect(jql).toEqual([
      '((project = ABC AND status != Closed) AND ((fixVersion is EMPTY))) AND (statusCategory = "In Progress") AND (updated <= "2026/11/21 12:01") ORDER BY updated ASC',
    ]);
    expect(res.issues.map((i) => [i.key, i.inScopeIds, i.stalledScopeIds]).sort()).toEqual([
      ["ABC-7", [BOARD.id], [BOARD.id]],
      ["ABC-8", [BOARD.id], [BOARD.id]],
    ]);
    expect(res.warnings.join(" ")).toContain("only the 2 with the oldest update were checked for stalled work");
    expect(res.reads).toEqual([{ scopeId: BOARD.id, stalled: "truncated" }]);
    // One changelog read for the changed and the stalled issues together.
    expect(calls.filter((c) => c.path.startsWith("/rest/api/3/changelog/bulkfetch"))).toHaveLength(1);
  });
});

describe("history read", () => {
  const H = 3_600_000;
  const raw = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    key: `ABC-${id}`,
    fields: {
      summary: "s",
      status: { id: "4", name: "Done", statusCategory: { key: "done" } },
      created: "2026-01-01T00:00:00.000+0000",
      updated: `2026-11-2${id.slice(-1)}T00:00:00.000+0000`,
      ...extra,
    },
  });
  /** A Jira whose history search answers with `pages` (100 cards each), and with changelogs for any id. */
  const jira = (ids: () => string[], bulk = true) =>
    fakeJira((_m, p, body) => {
      if (p === "/rest/api/3/search/jql") {
        const all = ids();
        const start = Number(body.nextPageToken ?? 0);
        const page = all.slice(start, start + 100).map((id) => raw(id, id === "7" ? { duedate: "2026-12-01" } : {}));
        const more = start + 100 < all.length;
        return { json: { issues: page, ...(more ? { nextPageToken: String(start + 100), isLast: false } : {}) } };
      }
      if (p === "/rest/api/3/changelog/bulkfetch")
        return bulk
          ? {
              json: {
                issueChangeLogs: body.issueIdsOrKeys.map((id: string) => ({
                  issueId: id,
                  changeHistories: [{ id: `h${id}`, created: T0 - H, author: {}, items: [] }],
                })),
              },
            }
          : { status: 404, json: {} };
      if (p.includes("/changelog?")) return { json: { values: [], isLast: true } };
      return { status: 404 };
    });
  const opts = { until: T0, historyMs: 12 * 7 * 24 * H, jiraTimeZone: "UTC", historyMax: 3000 };

  test("reads scope.jql (not the board's sub-filter) without comments, reuses the window's cards, and caps with a warning", async () => {
    const { client, calls } = jira(() => ["6", "7", "8"]);
    const kanban = { ...BOARD, subQuery: "fixVersion is EMPTY" };
    const window = issue({
      id: "6",
      key: "ABC-6",
      inScopeIds: ["board:9"],
      histories: [hist(T0 - 2 * H, [statusItem("1", "2")])],
    });
    const res = await collectHistory(client, [kanban], opts, [window]);
    const search = calls.find((c) => c.path === "/rest/api/3/search/jql")!.body;
    expect(search.jql).toBe(
      '(project = ABC AND status != Closed) AND (status CHANGED AFTER "2026/09/02 12:00" OR statusCategory = "In Progress" OR (duedate IS NOT EMPTY AND statusCategory != "Done")) ORDER BY updated DESC',
    );
    expect(search.fields).toContain("duedate");
    expect(search.fields).not.toContain("comment");
    // The window's card keeps its changelog; only the other two are read, in one bulk request.
    const bulk = calls.filter((c) => c.path === "/rest/api/3/changelog/bulkfetch");
    expect(bulk.map((c) => c.body.issueIdsOrKeys)).toEqual([["7", "8"]]);
    const h = res.histories[0]!;
    expect(h).toMatchObject({ scopeId: BOARD.id, since: T0 - opts.historyMs, until: T0, truncated: false });
    expect(h.issues.find((i) => i.id === "6")!.histories).toBe(window.histories);
    expect(h.issues.every((i) => i.inScopeIds.join() === BOARD.id)).toBe(true); // fetched and reused alike
    expect(h.issues.find((i) => i.id === "7")).toMatchObject({ dueDate: "2026-12-01", comments: [] });
    expect([h.issuesRead, h.requests]).toEqual([3, 2]); // one search page, one changelog page
    expect([res.warnings, res.reads]).toEqual([[], []]);

    // 250 cards and a cap of 120: two search pages, the newest 120 kept, and a warning.
    const many = jira(() => Array.from({ length: 250 }, (_, i) => String(100 + i)));
    const capped = await collectHistory(many.client, [BOARD], { ...opts, historyMax: 120 });
    expect(capped.histories[0]!.issues).toHaveLength(120);
    expect(capped.histories[0]!.truncated).toBe(true);
    expect(capped.warnings.join(" ")).toContain("the history uses the 120 updated most recently");
    expect(capped.reads).toEqual([{ scopeId: BOARD.id, history: "truncated" }]);
  });

  test("warns with the request count when only the per-issue changelog is available", async () => {
    const { client } = jira(() => ["1", "2", "3"], false);
    const res = await collectHistory(client, [BOARD], opts);
    expect(res.warnings.join(" ")).toContain("4 requests for 3 cards"); // the refused bulk request, then one per card
  });

  test("serve's cache: fresh for 6 hours, then only cards updated since the last read, at most maxScopes scopes", async () => {
    let now = T0;
    let ids = ["1", "2"];
    const { client, calls } = jira(() => ids);
    const cache = new HistoryCache({ now: () => now, maxScopes: 2 });
    const run = (scopes = [BOARD]) => collectHistory(client, scopes, { ...opts, cache, untilIsNow: true });
    const searches = () => calls.filter((c) => c.path === "/rest/api/3/search/jql").map((c) => c.body.jql as string);

    await run();
    now += 5 * H;
    const fresh = await run();
    expect(fresh.histories[0]).toMatchObject({ cached: "fresh", requests: 0 });
    expect(searches()).toHaveLength(1);

    now += 2 * H; // 7 h after the read: refresh
    ids = ["3"];
    const refreshed = await run();
    expect(searches()[1]).toContain('AND (updated >= "2026/11/25 11:50")');
    expect(refreshed.histories[0]!.cached).toBe("refreshed");
    expect(refreshed.histories[0]!.issues.map((i) => i.id)).toEqual(["3", "2", "1"]); // newest update first

    // A clock that went back makes the entry stale: a full read.
    now -= 3 * H;
    await run();
    expect(searches()[2]).not.toContain("updated >=");

    // Bounded: a third scope drops the one used longest ago.
    await run([{ ...BOARD, id: "board:2" }]);
    await run([{ ...BOARD, id: "board:3" }]);
    expect(cache.size).toBe(2);
  });

  test("a read that fails or is cut is kept on the report, and the risk summary is not clear over it", async () => {
    const raw = (id: string) => ({
      id,
      key: `ABC-${id}`,
      fields: { summary: "s", created: "2026-01-01T00:00:00.000+0000", comment: { comments: [], total: 0 } },
    });
    const cut = { json: { issues: [raw("1"), raw("2")], nextPageToken: "more", isLast: false } };
    const empty = { json: { issues: [] } };
    type Answer = { status?: number; json?: unknown };
    /** A Jira whose reads answer as given; every read whole by default (an empty board). */
    const run = async (a: { window?: Answer; left?: Answer; stalled?: Answer; history?: Answer }) => {
      const { client } = fakeJira((_m, p, body) => {
        if (p === "/rest/api/3/myself") return { json: { accountId: "me", timeZone: "UTC" } };
        if (p === "/rest/api/3/changelog/bulkfetch") return { json: { issueChangeLogs: [] } };
        if (p !== "/rest/api/3/search/jql") return { json: [] };
        if (body.jql.includes('statusCategory = "In Progress") AND (updated <=')) return a.stalled ?? empty;
        if (body.jql.includes("CHANGED AFTER")) return a.history ?? empty;
        if (body.jql.includes("NOT (")) return a.left ?? empty;
        return a.window ?? empty;
      });
      const { report } = await loadReport(
        { jql: ["project = ABC"], "stalled-days": "5", "max-issues": "1" },
        {},
        () => {},
        () => client,
      );
      return report;
    };
    const slow = (r: Report): string => r.summary.risk.find((l) => l.question === "slow")!.text;

    // The stalled read answers 400, the window read is cut at --max-issues 1, the history read fails.
    const report = await run({
      stalled: { status: 400, json: { errorMessages: ["Bad JQL"] } },
      window: cut,
      history: { status: 500, json: {} },
    });
    expect(report.reads).toEqual([{ scopeId: "jql:1", search: "truncated", stalled: "failed", history: "failed" }]);
    expect(report.warnings.join(" ")).toContain("could not look for stalled work");
    expect(report.summary.risk.map((l) => [l.level, l.text])).toEqual([
      ["unknown", "unknown (the history read failed)"],
      [
        "unknown",
        "slow for their column unknown (the history read failed); stalled unknown (the read failed); blocked or flagged in the window unknown (search cut at --max-issues; raise it)",
      ],
      ["unknown", "unknown (the history read failed)"],
    ]);

    // The read for cards that left the scope: failed, then cut.
    const leftFailed = await run({ left: { status: 500, json: {} } });
    expect(leftFailed.reads).toEqual([{ scopeId: "jql:1", left: "failed" }]);
    expect(slow(leftFailed)).toContain("unknown for cards that left the scope (the read failed)");
    const leftCut = await run({ left: cut });
    expect(leftCut.reads).toEqual([{ scopeId: "jql:1", left: "truncated" }]);
    expect(slow(leftCut)).toContain("unknown for cards that left the scope (search cut at --max-issues; raise it)");

    // Every read whole: no reads in the report, nor in its JSON.
    const whole = await run({});
    expect(whole.reads).toBeUndefined();
    expect(JSON.parse(renderJson(whole))).not.toHaveProperty("reads");
  });

  test("the diff reads the history by default, not with --history 0 or without the pseudo-field slow", async () => {
    const { client, calls } = fakeJira((_m, p) => {
      if (p === "/rest/api/3/myself") return { json: { accountId: "me", timeZone: "UTC" } };
      if (p === "/rest/api/3/search/jql") return { json: { issues: [] } };
      return { json: [] };
    });
    const history = () => calls.filter((c) => c.body?.jql?.includes("CHANGED AFTER")).length;
    const args = { jql: ["project = ABC"], "stalled-days": "0" };
    const run = (a: object, needsHistory?: boolean) =>
      loadReport(
        { ...args, ...a },
        {},
        () => {},
        () => client,
        { needsHistory },
      );
    const dflt = await run({});
    expect(history()).toBe(1); // one more search; an empty history reads no changelogs
    // myself, fields, statuses, priorities, the window's two searches, then the history's one.
    expect(calls).toHaveLength(7);
    expect(dflt.history![0]!.until - dflt.history![0]!.since).toBe(12 * 7 * 24 * H);
    expect(dflt.report.flow).toHaveLength(1);
    for (const off of [{ history: "0" }, { fields: ["Status"] }, { exclude: ["slow"] }]) {
      const r = await run(off);
      expect([history(), r.report.flow]).toEqual([1, undefined]);
    }
    await run({}, false);
    expect(history()).toBe(1);
    const on = await run({ history: "2w", fields: ["Status"] }, true);
    expect(history()).toBe(2);
    expect(on.history![0]!.until - on.history![0]!.since).toBe(14 * 24 * H);
    await expect(run({ history: "soon" }, true)).rejects.toThrow("--history");
    for (const bad of ["99999999w", "30m"]) await expect(run({ history: bad }, true)).rejects.toThrow("1h to 10 years");
  });
});

describe("parsing and scopes", () => {
  test("a changelog item without a toString key reads as null, not as Object.prototype.toString", async () => {
    const { client } = fakeJira(() => ({
      json: {
        issueChangeLogs: [
          {
            issueId: "1",
            changeHistories: [
              {
                id: "1",
                created: 1,
                author: {},
                items: [{ field: "Fix Version", fieldId: "fixVersions", from: "7", fromString: "API2" }],
              },
            ],
          },
        ],
      },
    }));
    const logs = await client.changelogs(["1"]);
    expect(logs.get("1")![0]!.items[0]).toMatchObject({ from: "7", fromText: "API2", to: null, toText: null });
  });

  test("--filter resolves a saved filter by name and finds its projects in the JQL", async () => {
    const { client } = fakeJira((_m, p) => {
      if (p.startsWith("/rest/api/3/filter/search"))
        return {
          json: {
            values: [
              { id: "16112", name: "AIOUT", jql: "project in (SQUAD) AND fixVersion = AIOUT ORDER BY Rank ASC" },
              { id: "16113", name: "AIOUT old" },
            ],
            isLast: true,
          },
        };
      return { status: 404 };
    });
    const [scope] = await resolveScopes(client, {
      boards: [],
      filters: ["aiout"],
      projects: [],
      jqls: [],
      where: "assignee = currentUser()",
    });
    expect(scope).toMatchObject({
      id: "filter:16112",
      kind: "filter",
      label: "AIOUT",
      baseJql: "project in (SQUAD) AND fixVersion = AIOUT",
      jql: "(project in (SQUAD) AND fixVersion = AIOUT) AND (assignee = currentUser())",
      projectKeys: ["SQUAD"],
    });
  });

  test("an ambiguous filter name lists the candidates", async () => {
    const { client } = fakeJira(() => ({
      json: {
        values: [
          { id: "1", name: "Team A" },
          { id: "2", name: "Team AB" },
        ],
        isLast: true,
      },
    }));
    await expect(resolveScopes(client, { boards: [], filters: ["team"], projects: [], jqls: [] })).rejects.toThrow(
      /More than one saved filter/,
    );
  });
});

describe("helpers", () => {
  test("parseJiraDate reads +0000 offsets", () => {
    expect(parseJiraDate("2026-11-26T15:25:39.123+0000")).toBe(Date.parse("2026-11-26T15:25:39.123Z"));
    expect(parseJiraDate(1795618409129)).toBe(1795618409129);
  });

  test("stripOrderBy", () => {
    expect(stripOrderBy("project = A order BY Rank ASC")).toBe("project = A");
    expect(stripOrderBy("ORDER BY created")).toBe("");
  });

  test("credentials from the ATLASSIAN_* or TWG_* names", () => {
    expect(credentialsFromEnv({ TWG_SITE: "x.atlassian.net", TWG_USER: "u", TWG_TOKEN: "t" })).toEqual({
      baseUrl: "https://x.atlassian.net",
      email: "u",
      token: "t",
    });
    expect(
      credentialsFromEnv({
        ATLASSIAN_BASE_URL: "https://y.atlassian.net/",
        ATLASSIAN_API_USERNAME: "u",
        ATLASSIAN_API_TOKEN: "t",
        TWG_SITE: "x",
      }).baseUrl,
    ).toBe("https://y.atlassian.net");
    expect(() => credentialsFromEnv({})).toThrow(/doppler run/);
  });
});
