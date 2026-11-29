import { describe, expect, test } from "bun:test";
import { readOnlyFetch, renderDoctorJson, renderDoctorText, runDoctor, type DoctorReport } from "../src/doctor.ts";
import { JiraClient, RequestRefused, type FetchLike } from "../src/jira.ts";
import { Painter } from "../src/render/ansi.ts";

const NOW = Date.parse("2026-11-28T12:00:00Z");
const CREDS = { baseUrl: "https://x.atlassian.net", email: "me@x.com", token: "tok-SECRET-123" };
const SUMMARY = "Confidential customer migration";
/** Values from the site's data that must never reach the output. */
const SECRETS = [
  CREDS.token,
  CREDS.email,
  btoa(`${CREDS.email}:${CREDS.token}`),
  "x.atlassian.net",
  SUMMARY,
  "Team filter",
  "SecretLabel",
  "SecretProject",
  "Secret flag text",
  "Alice Owner",
  "O'Brien",
  "SecretUnquoted",
  "n'existe",
  "ABC-9",
];

const st = (id: string, name: string, key: string, cat: string) => ({
  id,
  name,
  statusCategory: { key, name: cat },
});
const TODO = st("1", "To Do", "new", "To Do");
const DOING = st("2", "In Progress", "indeterminate", "In Progress");
const DONE = st("3", "Done", "done", "Done");
const iso = (t: number): string => new Date(t).toISOString().replace("Z", "+0000");

const issues = [1, 2, 3].map((n) => ({
  id: String(100 + n),
  key: `ABC-${n}`,
  fields: {
    summary: SUMMARY,
    project: { key: "ABC" },
    status: n === 3 ? DONE : DOING,
    created: iso(NOW - 30 * 86_400_000),
    updated: iso(NOW - n * 3_600_000),
    duedate: n === 1 ? "2026-12-01" : null,
    comment: {
      comments: [{ id: "c1", created: iso(NOW - 5 * 3_600_000), author: { displayName: "Ann" }, body: SUMMARY }],
      total: 1,
    },
  },
}));

const entry = (id: string, at: number, items: object[]) => ({
  id,
  created: iso(at),
  author: { displayName: "Ann" },
  items,
});
const changelog = (n: number) => [
  entry(`${n}1`, NOW - 10 * 86_400_000, [
    { field: "status", fieldId: "status", from: "1", fromString: "To Do", to: "2", toString: "In Progress" },
  ]),
  entry(`${n}2`, NOW - 8 * 86_400_000, [
    {
      field: "Flagged",
      fieldId: "customfield_10021",
      from: null,
      fromString: null,
      to: "[10019]",
      toString: "Impediment",
    },
    { field: "Feature flag notes", fieldId: "customfield_10500", from: null, to: null, toString: "Secret flag text" },
    { field: "Link", from: null, fromString: null, to: "ABC-9", toString: "This issue is blocked by ABC-9" },
    { field: "duedate", fieldId: "duedate", from: "2026-11-20", fromString: "2026-11-20 00:00:00.0", to: "2026-12-01" },
  ]),
  ...(n === 3
    ? [
        entry(`${n}3`, NOW - 6 * 3_600_000, [
          { field: "status", fieldId: "status", from: "2", fromString: "In Progress", to: "3", toString: "Done" },
        ]),
      ]
    : []),
];

type Answer = { status?: number; json?: unknown; headers?: Record<string, string> };
type Handler = (method: string, path: string, body: any) => Answer | undefined;

/** A small healthy Jira: board 42 (kanban). `over` answers first; return undefined to fall through. */
function fakeJira(over: Handler = () => undefined): {
  fetch: FetchLike;
  calls: Array<{ method: string; path: string }>;
} {
  const calls: Array<{ method: string; path: string }> = [];
  const healthy = (method: string, path: string, body: any): Answer => {
    if (path === "/rest/api/3/myself")
      return { json: { accountId: "acc-1", displayName: "Me", timeZone: "Europe/Berlin" } };
    if (path === "/rest/api/3/field")
      return { json: [{ id: "customfield_10021", name: "Flagged", custom: true, schema: { type: "array" } }] };
    if (path === "/rest/api/3/priority")
      return { json: ["Highest", "High", "Medium", "Low"].map((n, i) => ({ id: String(i + 1), name: n })) };
    if (path === "/rest/api/3/status") return { json: [TODO, DOING, DONE] };
    if (path === "/rest/api/3/issueLinkType")
      return { json: { issueLinkTypes: [{ name: "Blocks", inward: "is blocked by", outward: "blocks" }] } };
    if (path === "/rest/agile/1.0/board/42/configuration")
      return {
        json: {
          id: 42,
          name: "Team",
          type: "kanban",
          filter: { id: "7" },
          columnConfig: {
            columns: [
              { name: "To Do", statuses: [{ id: "1" }] },
              { name: "Doing", statuses: [{ id: "2" }] },
              { name: "Done", statuses: [{ id: "3" }] },
            ],
          },
          subQuery: { query: "resolution IS EMPTY OR resolved >= -2w" },
        },
      };
    if (path.startsWith("/rest/agile/1.0/board/42/project")) return { json: { values: [{ key: "ABC" }] } };
    if (path === "/rest/api/3/filter/7")
      return {
        json: {
          name: "Team filter",
          jql: 'project = ABC AND (labels IS EMPTY OR labels != "SecretLabel") ORDER BY Rank',
        },
      };
    if (path === "/rest/api/3/search/approximate-count")
      return { json: { count: body.jql.includes("In Progress") ? 2 : 3 } };
    if (path === "/rest/api/3/search/jql") {
      const jql: string = body.jql;
      let found = issues;
      if (jql.includes("NOT (")) found = [];
      else if (jql.includes("key = ")) found = issues.filter((i) => jql.includes(`"${i.key}"`));
      else if (jql.includes('statusCategory = "In Progress"') && !jql.includes("CHANGED")) found = [];
      return { json: { issues: found, isLast: true } };
    }
    if (path === "/rest/api/3/changelog/bulkfetch")
      return {
        json: {
          issueChangeLogs: body.issueIdsOrKeys.map((id: string) => ({
            issueId: id,
            changeHistories: changelog(Number(id) - 100),
          })),
        },
      };
    const m = path.match(/^\/rest\/api\/3\/issue\/(\d+)\/changelog$/);
    if (m) return { json: { values: changelog(Number(m[1]) - 100), isLast: true } };
    return { status: 404, json: { errorMessages: [`no fake for ${method} ${path}`] } };
  };
  const fetchFn: FetchLike = async (url, init) => {
    const path = new URL(url).pathname;
    const method = String(init.method);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path });
    const r = over(method, path, body) ?? healthy(method, path, body);
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200, headers: r.headers });
  };
  return { fetch: fetchFn, calls };
}

const run = (
  over?: Handler,
  scope: { boards?: string[]; filters?: string[]; projects?: string[] } = {},
  rawErrors = false,
): Promise<DoctorReport> =>
  runDoctor(CREDS, {
    rawErrors,
    scopeArgs: {
      boards: scope.boards ?? (scope.filters || scope.projects ? [] : ["42"]),
      filters: scope.filters,
      projects: scope.projects ?? [],
      jqls: [],
    },
    now: NOW,
    fetch: fakeJira(over).fetch,
    sleep: async () => {},
  });
const byId = (r: DoctorReport) => Object.fromEntries(r.checks.map((c) => [c.id, c]));
function expectNoSecrets(r: DoctorReport): void {
  for (const out of [renderDoctorText(r, new Painter("none")), renderDoctorJson(r)])
    for (const secret of SECRETS) expect(out).not.toContain(secret);
}

describe("jiradiff doctor", () => {
  test("a healthy site passes every check, read-only, with no secret or issue content in the output", async () => {
    const { fetch, calls } = fakeJira();
    const r = await runDoctor(CREDS, {
      scopeArgs: { boards: ["42"], projects: [], jqls: [] },
      now: NOW,
      fetch,
      sleep: async () => {},
    });
    const failed = r.checks.filter((c) => c.status !== "PASS").map((c) => `${c.id} ${c.status}: ${c.detail}`);
    expect(failed).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.requests).toBe(calls.length);
    expect(r.requests).toBeLessThan(40);
    for (const c of calls)
      expect(c.method === "GET" || c.path.startsWith("/rest/api/3/search") || c.path.endsWith("/bulkfetch")).toBe(true);
    expect(byId(r).flagged!.detail).toContain('"Impediment"');
    expect(byId(r).links!.detail).toContain('"This issue is blocked by <key>"');

    const json = JSON.parse(renderDoctorJson(r));
    expect(Object.keys(json.checks[0]).sort()).toEqual([
      "detail",
      "feature",
      "hint",
      "id",
      "ms",
      "requests",
      "status",
      "title",
    ]);
    expect(json.summary).toEqual({ pass: r.checks.length, warn: 0, fail: 0, skip: 0 });
    const text = renderDoctorText(r, new Painter("none"));
    expect(text).toContain("Paste this output when you report a problem");
    expectNoSecrets(r);
  });

  test("error texts show no names from the site: Jira's quoted values, ambiguous scope names", async () => {
    const errorsFrom: Handler = (_m, p, body) => {
      if (p === "/rest/api/3/search/approximate-count" && body.jql.includes("resolution IS EMPTY"))
        return {
          status: 400,
          json: {
            errorMessages: [
              "The value 'SecretLabel' does not exist for the field 'labels'.",
              `O'Brien's filter "SecretLabel" is invalid`,
              "« SecretProject » n'existe pas",
            ],
            // With C1, bidi and tag characters, which --raw-errors must not print.
            errors: { jql: "SecretUnquoted is not a user\x9b2J\u202e\u{e0041}" },
          },
        };
      if (p === "/rest/api/3/issueLinkType")
        return { status: 403, json: { errors: { project: 'No access to "SecretProject"' } } };
      return undefined;
    };
    const hostile = await run(errorsFrom);
    const c = byId(hostile);
    expect(c["board-jql"]!.status).toBe("FAIL");
    expect(c["board-jql"]!.detail).toBe(
      "Jira answered 400 for POST /rest/api/3/search/approximate-count; Jira names: labels, jql",
    );
    expect(c.links!.detail).toBe("Jira answered 403 for GET /rest/api/3/issueLinkType; Jira names: project");
    expectNoSecrets(hostile);

    const ambiguous = await run(
      (_m, p) =>
        p === "/rest/api/3/filter/search"
          ? {
              json: {
                values: [1, 2].map((n) => ({
                  id: String(n),
                  name: `Team filter ${n}`,
                  owner: { displayName: "Alice Owner" },
                })),
                isLast: true,
              },
            }
          : undefined,
      { filters: ["Team"] },
    );
    expect(byId(ambiguous).scope!.detail).toBe(
      "The saved filter name is ambiguous: 2 matches (names not shown); use the id",
    );
    expectNoSecrets(ambiguous);

    // A project given by name: its name stays out of the path when Jira refuses with another status than 404.
    const project = await run(
      (_m, p) => (p.startsWith("/rest/api/3/project/") ? { status: 403, json: {} } : undefined),
      {
        projects: ["SecretProject"],
      },
    );
    expect(byId(project).scope!.detail).toBe("Jira answered 403 for GET /rest/api/3/project/<project>");
    expectNoSecrets(project);
    expect(renderDoctorJson(project)).not.toContain("SECRETPROJECT");

    // --raw-errors: Jira's text in full, and the last line says to read it before sharing.
    const raw = await run(errorsFrom, {}, true);
    expect(byId(raw)["board-jql"]!.detail).toContain(`O'Brien's filter "SecretLabel" is invalid; « SecretProject »`);
    expect(byId(raw)["board-jql"]!.detail).toContain("jql: SecretUnquoted is not a user2J");
    expect(byId(raw)["board-jql"]!.detail).not.toMatch(/[\x80-\x9f\u202e\u{e0041}]/u);
    expect(renderDoctorText(raw, new Painter("none"))).toMatch(
      /may contain names from your Jira\. Read this output before you share it\.$/,
    );
    expect(JSON.parse(renderDoctorJson(raw)).rawErrors).toBe(true);

    // A cut text never splits a character in two: here an emoji at the cut of the zone name.
    const zone = await run((_m, p) =>
      p === "/rest/api/3/myself" ? { json: { accountId: "acc-1", timeZone: `${"a".repeat(58)}😀bb` } } : undefined,
    );
    expect(byId(zone).timezone!.detail).toBe(`The profile time zone "${"a".repeat(58)}…" is not a known IANA zone`);
  });

  test("the guard refuses writes, other paths and dot segments before fetching, and no retry", async () => {
    let fetched = 0;
    let slept = 0;
    const guarded = readOnlyFetch(
      async () => {
        fetched++;
        return new Response("{}");
      },
      [],
      CREDS.baseUrl,
    );
    const B = CREDS.baseUrl;
    for (const [method, url] of [
      ["POST", `${B}/rest/api/3/issue`],
      ["PUT", `${B}/rest/api/3/search/jql`],
      ["DELETE", `${B}/rest/api/3/myself`],
      ["POST", `${B}/rest/api/3/search/jql/../../issue/1/comment`],
      ["POST", `${B}/rest/api/3/search/jql/%2e%2e/%2e%2e/issue`],
      ["GET", "https://evil.example/rest/api/3/myself"],
    ] as const)
      await expect(guarded(url, { method })).rejects.toBeInstanceOf(RequestRefused);
    expect(fetched).toBe(0);
    const client = new JiraClient(CREDS, {
      fetch: guarded,
      sleep: async () => {
        slept++;
      },
    });
    await expect(client.request("POST", "/rest/api/3/issue/1/comment", {})).rejects.toThrow(
      "POST /rest/api/3/issue/1/comment refused by the read-only guard",
    );
    expect(slept).toBe(0);
    expect(client.requests).toBe(1);
  });

  test("a redirect is not followed and counts as a failed request", async () => {
    const seen: RequestInit[] = [];
    const { fetch } = fakeJira((_m, p) =>
      p === "/rest/api/3/myself"
        ? { status: 307, headers: { location: "https://x.atlassian.net/rest/api/3/issue" } }
        : undefined,
    );
    const r = await runDoctor(CREDS, {
      scopeArgs: { boards: ["42"], projects: [], jqls: [] },
      fetch: (u, i) => {
        seen.push(i);
        return fetch(u, i);
      },
      sleep: async () => {},
    });
    expect(seen.map((i) => i.redirect)).toEqual(["manual"]);
    expect(byId(r).site!.detail).toBe("Jira answered 307 (a redirect) for GET /rest/api/3/myself; not followed");
    expect(r.ok).toBe(false);

    // An unreachable site: one "retrying..." line on stderr while the client backs off, no host anywhere.
    const notes: string[] = [];
    const down = await runDoctor(CREDS, {
      scopeArgs: { boards: [], projects: [], jqls: [] },
      fetch: async () => {
        throw new TypeError("connect ECONNREFUSED x.atlassian.net");
      },
      sleep: async () => {},
      stderr: (l) => notes.push(l),
    });
    expect(notes).toEqual(["jiradiff doctor: the Jira site does not answer; retrying..."]);
    expect(byId(down).site!.detail).toBe("Cannot reach the Jira site (no answer)");
    expectNoSecrets(down);
  });

  test("without the bulk changelog: WARN with the fallback's cost", async () => {
    const r = await run((_m, p) => (p.endsWith("/bulkfetch") ? { status: 404, json: {} } : undefined));
    const c = byId(r)["changelog-bulk"]!;
    expect(c.status).toBe("WARN");
    expect(c.detail).toMatch(/refused \(404\); the per-issue read worked: 4 requests for 3 issues/);
    expect(r.ok).toBe(true);
  });

  test("statusCategory rejected: FAIL naming the stalled rule and the history, exit not ok", async () => {
    const r = await run((_m, p, body) =>
      p.startsWith("/rest/api/3/search") && body.jql.includes("statusCategory")
        ? { status: 400, json: { errorMessages: ["Field 'statusCategory' does not exist."] } }
        : undefined,
    );
    const c = byId(r);
    expect(c["jql-stalled"]!.status).toBe("FAIL");
    expect(c["jql-stalled"]!.feature).toContain("stalled");
    expect(c["jql-stalled"]!.detail).toContain("statusCategory");
    expect(c["jql-history"]!.status).toBe("FAIL");
    expect(c["jql-history"]!.detail).toContain('statusCategory = "In Progress"; statusCategory != "Done"');
    expect(c["jql-history"]!.detail).not.toContain("CHANGED");
    expect(r.ok).toBe(false);
  });
});
