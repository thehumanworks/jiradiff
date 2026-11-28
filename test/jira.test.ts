import { describe, expect, test } from "bun:test";
import { collect } from "../src/collect.ts";
import { credentialsFromEnv } from "../src/config.ts";
import { JiraClient, JiraError, parseJiraDate, type FetchLike } from "../src/jira.ts";
import { resolveScopes, stripOrderBy } from "../src/scope.ts";
import { BOARD, T0 } from "./helpers.ts";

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
              { id: "1", key: "ABC-1", fields: issueFields("ABC-1", "2026-01-01T00:00:00.000+0000") },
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
    // One changelog read for the changed and the stalled issues together.
    expect(calls.filter((c) => c.path.startsWith("/rest/api/3/changelog/bulkfetch"))).toHaveLength(1);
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
