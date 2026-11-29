import { describe, expect, test } from "bun:test";
import { JiraClient, type FetchLike } from "../src/jira.ts";
import { diffArgsFrom, explainToolText, McpServer, PROTOCOL_VERSIONS, TOOLS } from "../src/mcp.ts";
import { clockOf, parseWorkingDays } from "../src/workingtime.ts";
import { filtersOnStatus } from "../src/service.ts";

const server = (): McpServer =>
  new McpServer({
    config: { views: { daily: { boards: ["Team Board"] } } },
    configPath: "/x/jiradiff.json",
    makeClient: () => {
      throw new Error("no network in tests");
    },
    log: () => {},
  });
const call = (s: McpServer, name: string, args: Record<string, unknown> = {}) =>
  s.handle({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });

describe("MCP protocol", () => {
  test("initialize negotiates the protocol version and names the server", async () => {
    const r = (await server().handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    })) as any;
    expect(r.result.protocolVersion).toBe("2025-06-18");
    expect(r.result.serverInfo.name).toBe("jiradiff");
    expect(r.result.capabilities).toEqual({ tools: { listChanged: false } });
    const other = (await server().handle({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    })) as any;
    expect(other.result.protocolVersion).toBe(PROTOCOL_VERSIONS[0]);
  });

  test("notifications get no answer; ping, unknown methods and bad requests do", async () => {
    const s = server();
    expect(await s.handle({ jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(await s.handle({ jsonrpc: "2.0", id: "p", method: "ping" })).toEqual({
      jsonrpc: "2.0",
      id: "p",
      result: {},
    });
    expect(((await s.handle({ jsonrpc: "2.0", id: 3, method: "resources/list" })) as any).error.code).toBe(-32601);
    expect(((await s.handle({ id: 4, method: "ping" })) as any).error.code).toBe(-32600);
    expect(((await s.handle("nonsense")) as any).error.code).toBe(-32600);
  });

  test("tools/list: every tool is read-only and has an object schema", async () => {
    const r = (await server().handle({ jsonrpc: "2.0", id: 5, method: "tools/list" })) as any;
    expect(r.result.tools.map((t: any) => t.name)).toEqual([
      "jira_diff",
      "jira_briefing",
      "jira_unplanned",
      "jira_explain",
      "jira_flow",
      "jira_weekly",
      "jira_blocked",
      "jira_epics",
      "jira_pace",
      "list_boards",
      "list_filters",
      "list_projects",
      "list_fields",
      "list_versions",
      "list_statuses",
      "list_users",
      "list_views",
      "attention_rules",
    ]);
    for (const t of TOOLS) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.annotations.destructiveHint).toBe(false);
    }
  });
});

describe("MCP tools", () => {
  test("attention_rules and list_views answer without Jira", async () => {
    const rules = (await call(server(), "attention_rules")) as any;
    expect(JSON.parse(rules.result.content[0].text)).toHaveProperty("due_date_slipped");
    const views = (await call(server(), "list_views")) as any;
    expect(JSON.parse(views.result.content[0].text).views).toEqual({ daily: { boards: ["Team Board"] } });
  });

  test("bad input is a tool error the agent can read, not a protocol error", async () => {
    const noScope = (await call(server(), "jira_diff", {})) as any;
    expect(noScope.result.isError).toBe(true);
    expect(noScope.result.content[0].text).toContain("Choose what to diff");
    // Error texts quote input and Jira's messages: cleaned of escapes and hidden text.
    const badFormat = (await call(server(), "jira_diff", { boards: ["42"], format: "pd\x1b[2Jf\u200b" })) as any;
    expect(badFormat.result.content[0].text).toContain('Unknown format "pdf"');
    const thrower = new McpServer({
      config: {},
      configPath: null,
      makeClient: () => {
        throw new Error("x\x1b[2J\u202ey");
      },
      log: () => {},
    });
    const other = (await call(thrower, "list_boards", {})) as any;
    expect([other.result.isError, other.result.content[0].text]).toEqual([true, "jiradiff error: xy"]);
    const noUser = (await call(server(), "list_users", {})) as any;
    expect(noUser.result.isError).toBe(true);
    const unknown = (await call(server(), "drop_tables")) as any;
    expect(unknown.error.code).toBe(-32602);
  });

  test("arguments map to the command-line options", () => {
    expect(
      diffArgsFrom({
        boards: ["API2", 42],
        jql: "status = Done",
        since: "7d",
        ignore_bots: true,
        mode: "log",
        max_issues: 50,
        fields: ["@workflow"],
      }),
    ).toMatchObject({
      board: ["API2", "42"],
      jql: ["status = Done"],
      since: "7d",
      "ignore-bots": true,
      log: true,
      "max-issues": "50",
      fields: ["@workflow"],
    });
    expect(() => diffArgsFrom({ max_issues: 0 })).toThrow("max_issues");
    expect(diffArgsFrom({ stalled_days: 0 })["stalled-days"]).toBe("0");
    expect(() => diffArgsFrom({ stalled_days: 1.5 })).toThrow("stalled_days");
    expect(diffArgsFrom({ history: "8w", history_max: 500 })).toMatchObject({ history: "8w", "history-max": "500" });
    expect(() => diffArgsFrom({ history_max: 0 })).toThrow("history_max");
    expect(
      diffArgsFrom({ working_days: "sun-thu", working_hours: "9-17", working_tz: "Asia/Jerusalem" }),
    ).toMatchObject({
      "working-days": "sun-thu",
      "working-hours": "9-17",
      "working-tz": "Asia/Jerusalem",
    });
  });
});

describe("MCP over stdio", () => {
  test("jiradiff mcp answers JSON-RPC lines on stdout and nothing else", async () => {
    const proc = Bun.spawn(["bun", "src/cli.ts", "mcp"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "",
        ATLASSIAN_BASE_URL: "https://example.invalid",
        ATLASSIAN_API_USERNAME: "u@example.com",
        ATLASSIAN_API_TOKEN: "t",
      },
    });
    const lines = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "attention_rules", arguments: {} } },
    ];
    proc.stdin.write(lines.map((l) => JSON.stringify(l)).join("\n") + "\nnot json\n");
    await proc.stdin.end();
    const out = (await new Response(proc.stdout).text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(await proc.exited).toBe(0);
    const byId = new Map(out.map((m: any) => [m.id, m]));
    expect((byId.get(1) as any).result.protocolVersion).toBe("2025-06-18");
    expect((byId.get(2) as any).result.tools).toHaveLength(TOOLS.length);
    expect((byId.get(3) as any).result.content[0].text).toContain("due_date_slipped");
    expect((byId.get(null) as any).error.code).toBe(-32700);
    expect(out).toHaveLength(4);
  });
});

describe("MCP jira_diff with a history", () => {
  test("returns the flow section and the slow card in JSON, brief JSON and text, at two more requests", async () => {
    const H = 3_600_000;
    const now = Date.now();
    const iso = (t: number): string => new Date(t).toISOString().replace("Z", "+0000");
    const status = (id: string) =>
      ({
        "1": { id: "1", name: "To Do", statusCategory: { key: "new" } },
        "2": { id: "2", name: "In Progress", statusCategory: { key: "indeterminate" } },
        "3": { id: "3", name: "Done", statusCategory: { key: "done" } },
      })[id]!;
    const move = (at: number, from: string, to: string) => ({
      id: `h${at}`,
      created: iso(at),
      author: { accountId: "a", displayName: "Ann" },
      items: [
        { field: "status", fieldId: "status", from, fromString: status(from).name, to, toString: status(to).name },
      ],
    });
    // Ten cards done after 1d to 1d 18h in progress, and ABC-50 in progress for 10 days.
    const cards = Array.from({ length: 10 }, (_, i) => {
      const start = now - (20 + i) * 24 * H;
      return {
        id: String(10 + i),
        status: "3",
        logs: [move(start, "1", "2"), move(start + (24 + 2 * i) * H, "2", "3")],
      };
    });
    cards.push({ id: "50", status: "2", logs: [move(now - 240 * H, "1", "2")] });
    // ABC-11 was linked as blocked by ABC-50, in the history, from its start to its done 26 hours later.
    cards[1]!.logs.push({
      id: "l11",
      created: iso(now - 21 * 24 * H),
      author: { accountId: "a", displayName: "Ann" },
      items: [
        {
          field: "Link",
          fieldtype: "jira",
          from: null,
          fromString: null,
          to: "ABC-50",
          toString: "This issue is blocked by ABC-50",
        },
      ],
    } as any);
    // ABC-10 has been linked as blocked by ABC-99, outside the history, since it started (it was done a day later).
    const start10 = now - 20 * 24 * H;
    cards[0]!.logs.push({
      id: "l10",
      created: iso(start10),
      author: { accountId: "a", displayName: "Ann" },
      items: [
        {
          field: "Link",
          fieldtype: "jira",
          from: null,
          fromString: null,
          to: "ABC-99",
          toString: "This issue is blocked by ABC-99",
        },
      ],
    } as any);
    const calls: string[] = [];
    const fetched: string[] = [];
    const jqls: string[] = [];
    const fetchFn: FetchLike = async (url, init) => {
      const path = url.replace("https://x.atlassian.net", "");
      const body = init.body ? JSON.parse(String(init.body)) : {};
      calls.push(path);
      if (body.jql) jqls.push(String(body.jql));
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
      if (path === "/rest/api/3/myself") return json({ accountId: "me", timeZone: "UTC" });
      if (path === "/rest/api/3/status") return json(["1", "2", "3"].map(status));
      if (path === "/rest/api/3/search/jql") {
        if (String(body.jql).includes('key = "ABC-50"'))
          return json({
            issues: [
              {
                id: "50",
                key: "ABC-50",
                fields: { summary: "Card 50", status: status("2"), created: iso(now - 40 * 24 * H) },
              },
            ],
          });
        // The stalled read (only with stalled_days): ABC-50, quiet for 10 days.
        if (String(body.jql).includes("updated <="))
          return json({
            issues: [
              {
                id: "50",
                key: "ABC-50",
                fields: { summary: "Card 50", status: status("2"), created: iso(now - 40 * 24 * H) },
              },
            ],
          });
        // The blocked view's search for the links Jira holds now.
        if (String(body.jql).includes("issueLinkType"))
          return json({
            issues: [
              {
                id: "10",
                key: "ABC-10",
                fields: {
                  issuelinks: [
                    {
                      type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
                      inwardIssue: { key: "ABC-99" },
                    },
                    {
                      type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
                      outwardIssue: { key: "ABC-12" },
                    },
                  ],
                },
              },
              {
                id: "11",
                key: "ABC-11",
                fields: {
                  issuelinks: [
                    {
                      type: { name: "Blocks", inward: "is blocked by", outward: "blocks" },
                      inwardIssue: { key: "ABC-50" },
                    },
                  ],
                },
              },
            ],
          });
        if (!String(body.jql).includes("CHANGED AFTER")) return json({ issues: [] });
        return json({
          issues: cards.map((c) => ({
            id: c.id,
            key: `ABC-${c.id}`,
            fields: {
              summary: `Card ${c.id}`,
              status: status(c.status),
              created: iso(now - 40 * 24 * H),
              // ABC-50 was due two days ago: overdue.
              ...(c.id === "50" ? { duedate: new Date(now - 48 * H).toISOString().slice(0, 10) } : {}),
            },
          })),
        });
      }
      if (path === "/rest/api/3/changelog/bulkfetch")
        return json({
          issueChangeLogs: cards.map((c) => ({ issueId: c.id, changeHistories: c.logs })),
        });
      if (path === "/rest/api/3/issue/bulkfetch") fetched.push(...body.issueIdsOrKeys);
      if (path === "/rest/api/3/issue/bulkfetch")
        return json({
          issues: body.issueIdsOrKeys.includes("ABC-99")
            ? [
                {
                  id: "99",
                  key: "ABC-99",
                  fields: { summary: "Blocker", status: status("2"), created: iso(now - 60 * 24 * H) },
                },
              ]
            : [],
        });
      if (path.startsWith("/rest/api/3/issue/ABC-404")) return new Response("{}", { status: 404 });
      return json([]);
    };
    const mcpServer = (): McpServer =>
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
    const s = mcpServer();
    const run = async (args: Record<string, unknown>): Promise<string> =>
      ((await call(s, "jira_diff", { jql: ["project = ABC"], stalled_days: 0, ...args })) as any).result.content[0]
        .text;

    const full = JSON.parse(await run({}));
    // myself, fields, statuses, priorities, the window's two searches; then the history's search and changelogs.
    expect(calls).toHaveLength(8);
    expect(full.flow[0]).toMatchObject({ historyDays: 84, issuesRead: 11, truncated: false });
    expect(full.flow[0].columns).toMatchObject([{ column: "In Progress", n: 10, enough: true }]);
    expect(full.flow[0].slow.map((c: any) => [c.issueKey, c.seconds, c.verdict])).toEqual([["ABC-50", 864000, "slow"]]);
    const item = full.attention.find((a: any) => a.code === "slow_for_column");
    expect(item).toMatchObject({ issueKey: "ABC-50", message: "10d in In Progress; usual 1d 4h to 1d 13h" });
    expect(full.issues.find((d: any) => d.key === "ABC-50")).toMatchObject({
      unchanged: true,
      flow: { verdict: "slow" },
    });
    expect(full.flow[0].due[0]).toMatchObject({ issueKey: "ABC-50", risk: "overdue", method: "none" });
    // jira_briefing: the same reads as the diff (a new server: no cached history), text by default, JSON on request.
    calls.length = 0;
    const fresh = mcpServer();
    const briefed = ((await call(fresh, "jira_briefing", { jql: ["project = ABC"], stalled_days: 0 })) as any).result;
    expect(calls).toHaveLength(8);
    expect(briefed.content[0].text).toContain(
      "\nAt risk | attention | 1 overdue (of 1 open card with a due date): ABC-50\n" +
        "Slow | attention | 1 slow for its column (in In Progress): ABC-50; stalled not checked\n",
    );
    expect(briefed.content[0].text).toContain(
      "\n1 | ABC-50 | Card 50 | unassigned | due " +
        new Date(now - 48 * H).toUTCString().slice(5, 11).replace(/^0/, "") +
        "; overdue | slow: 10d in In Progress; usual 1d 4h to 1d 13h\n",
    );
    const briefJson = JSON.parse(
      (
        (await call(fresh, "jira_briefing", {
          jql: ["project = ABC"],
          stalled_days: 0,
          format: "JSON",
          limit: 1,
        })) as any
      ).result.content[0].text,
    );
    expect(briefJson).toMatchObject({ schemaVersion: 1, cards: 1, limit: 1, items: [{ issueKey: "ABC-50" }] });
    for (const bad of [{ format: "board" }, { limit: 0 }])
      expect(((await call(fresh, "jira_briefing", { jql: ["project = ABC"], ...bad })) as any).result.isError).toBe(
        true,
      );
    // Brief: flow[].due slimmed; text folds due dates at risk to a line per risk.
    const brief = JSON.parse(await run({ brief: true }));
    expect(brief.flow[0].slow).toHaveLength(1);
    expect(Object.keys(brief.flow[0].due[0])).toEqual(["issueKey", "risk", "dueDate", "message"]);
    expect(await run({ format: "text", brief: true })).toMatch(/\n {2}Overdue \(1\) {2}ABC-50\n/);
    expect(brief.summary.risk[0]).toMatchObject({ question: "at_risk", issueKeys: ["ABC-50"] });
    const text = await run({ format: "text" });
    expect(text).toContain("ABC-50  10d in In Progress; usual 1d 4h to 1d 13h");
    expect(text).toContain("\nAt risk  1 overdue (of 1 open card with a due date): ABC-50\n");
    expect(text).toContain(
      "Flow  usual = the middle half of cards done in the last 12w: In Progress 1d 4h to 1d 13h (10 cards)",
    );
    // Blocked time in the flow section, from the history alone: ABC-50 is in it; ABC-99 is outside it, so not counted here.
    const line11 = "ABC-50 open: 1.1 card-days while 1 card was linked as blocked by it";
    expect(full.flow[0].blocked).toEqual({
      top: { kind: "blocker", cause: "ABC-50", text: line11, seconds: 26 * 3600, cards: 1 },
      unreadBlockers: 1,
    });
    expect(text).toContain(
      `Blocked time  most in the last 12w, from the history: ${line11} (1 blocking issue outside the history not read here) · links Jira holds now not checked here; all causes: jiradiff blocked (MCP jira_blocked)`,
    );
    // Under working time (whole days, Monday to Friday, in the Jira profile's zone), the line counts working time.
    const weekdays = clockOf({ days: parseWorkingDays("mon-fri"), hours: null, timezone: "UTC" });
    const start11 = now - 21 * 24 * H;
    const w11 = Math.floor(weekdays.between(start11, start11 + 26 * H) / 1000);
    const wfull = JSON.parse(await run({ working_days: "mon-fri" }));
    expect(wfull.flow[0].blocked.top).toMatchObject({ cause: "ABC-50", seconds: w11 });
    // jira_blocked reads the links Jira holds now and the blockers outside the history: three more requests.
    calls.length = 0;
    const blocked = async (args: Record<string, unknown>) =>
      ((await call(s, "jira_blocked", { jql: ["project = ABC"], ...args })) as any).result;
    const bj = JSON.parse((await blocked({ format: "json" })).content[0].text);
    expect(calls.slice(-3)).toEqual([
      "/rest/api/3/search/jql",
      "/rest/api/3/issue/bulkfetch",
      "/rest/api/3/changelog/bulkfetch",
    ]);
    // Only the blocker outside the history is read; ABC-50, in it, is not read again.
    expect(fetched).toEqual(["ABC-99"]);
    expect(jqls.at(-1)).toBe('(project = ABC) AND (issueLinkType = "is blocked by")');
    // ABC-99 was open the whole day ABC-10 was in progress; ABC-12 is blocked by ABC-10, not the other way.
    expect(bj.scopes[0].lines[0]).toMatchObject({
      cause: "ABC-50",
      seconds: 26 * 3600,
      cards: [{ issueKey: "ABC-11" }],
    });
    expect(bj.scopes[0].lines.slice(1)).toEqual([
      {
        kind: "blocker",
        cause: "ABC-99",
        text: "ABC-99 open: 1.0 card-days while 1 card was linked as blocked by it",
        seconds: 86_400,
        cardDays: 1,
        blocker: {
          key: "ABC-99",
          summary: "Blocker",
          url: "https://x.atlassian.net/browse/ABC-99",
          status: "In Progress",
          statusCategory: "indeterminate",
        },
        cards: [{ issueKey: "ABC-10", seconds: 86_400 }],
      },
    ]);
    expect(bj.scopes[0].unknown).toMatchObject({ sinceUnknown: [], endUnknown: [], unread: [] });
    expect(bj.scopes[0].currentLinksRead).toBe(true);
    const bt = (await blocked({})).content[0].text as string;
    expect(bt).toMatch(/^blocked jql:1 project = ABC \| asof .* \| cards 11 \| unit card-days, 1d = 24h$/m);
    expect(bt).toContain(
      "  blocker | ABC-99 | 1.0 | 1: ABC-10 1.0 | ABC-99 open: 1.0 card-days while 1 card was linked as blocked by it | now In Progress: Blocker\n",
    );
    // Working time: the clock, and working card-days.
    const wb = JSON.parse((await blocked({ working_days: "mon-fri", format: "json" })).content[0].text);
    expect(wb.scopes[0].clock).toMatchObject({
      days: ["mon", "tue", "wed", "thu", "fri"],
      hours: null,
      timezone: "UTC",
    });
    expect(wb.scopes[0].lines.find((l: any) => l.cause === "ABC-99").seconds).toBe(
      Math.floor(weekdays.between(start10, start10 + 24 * H) / 1000),
    );
    expect((await blocked({ working_days: "mon-fri" })).content[0].text).toContain(
      "| unit working card-days, 1d = 24h",
    );
    // More cards hold a link now than history_max: the links held now are not used, and the outputs say so.
    const capped = JSON.parse((await blocked({ history_max: 1, format: "json" })).content[0].text);
    expect(capped.scopes[0].currentLinksRead).toBe(false);
    expect(capped.warnings).toContain(
      'project = ABC: more than 1 cards have an "is blocked by" link now, so the links Jira holds now were not used; links without a recorded addition are not seen. Use --history-max to raise the limit.',
    );
    expect((await blocked({ history: "0" })).isError).toBe(true);
    expect((await blocked({ format: "board" })).isError).toBe(true);
    // jira_explain: the text for agents by default, JSON on request, from the cached history.
    const explain = async (args: Record<string, unknown>) =>
      ((await call(s, "jira_explain", { jql: ["project = ABC"], ...args })) as any).result;
    calls.length = 0;
    const agentText = (await explain({ key: "abc-50" })).content[0].text;
    expect(agentText).toStartWith("card ABC-50 | Card 50 |");
    expect(agentText).toMatch(/^verdict slow \| In Progress 10d 0h vs usual /m);
    expect(calls.filter((c) => c === "/rest/api/3/changelog/bulkfetch")).toEqual([]); // the history is reused
    const asJson = JSON.parse((await explain({ key: "ABC-50", format: "json" })).content[0].text);
    expect(asJson).toMatchObject({ schemaVersion: 1, key: "ABC-50", verdict: { kind: "slow" }, warnings: [] });
    const missing = await explain({ key: "ABC-404" });
    expect([missing.isError, missing.content[0].text]).toEqual([
      true,
      "ABC-404 does not exist, or the API user cannot see it.",
    ]);
    expect((await explain({})).content[0].text).toContain("jira_explain needs key");
    expect((await explain({ key: "ABC-50", format: "board" })).isError).toBe(true);
    // Warnings follow in a second block, one line each, without terminal escapes.
    expect(explainToolText("card\n", [])).toBe("card\n");
    const warned = explainToolText("card\n", ["a \x1b[2J\x1b]8;;http://x\x07b", "c"]);
    expect(warned[0]).toBe("card\n");
    const lines = (warned[1] as string).split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toStartWith("warning a ");
    expect(lines[1]).toBe("warning c");
    for (const l of lines) expect(l).not.toMatch(/[\x00-\x1f\x7f]/);

    // Working hours: the stalled read looks back 5 working days of 8 hours; the clock is the
    // Jira profile's (UTC), and the display zone changes no number.
    jqls.length = 0;
    const nine = { stalled_days: 5, working_hours: "09:00-17:00" };
    const working = JSON.parse(await run(nine));
    const cut = /updated <= "(\d{4})\/(\d\d)\/(\d\d) (\d\d):(\d\d)"/.exec(jqls.find((j) => j.includes("updated <="))!)!;
    const cutAt = Date.UTC(+cut[1]!, +cut[2]! - 1, +cut[3]!, +cut[4]!, +cut[5]!);
    expect(Math.abs(cutAt - (now - 40 * H))).toBeLessThan(3 * 60_000);
    expect(working.clock).toMatchObject({ hours: "09:00-17:00", timezone: "UTC", daySeconds: 28_800 });
    expect(working.flow[0].columns).not.toEqual(full.flow[0].columns);
    // ABC-50 is stalled: quiet since it started 240 calendar hours ago, in working hours here.
    const nineClock = clockOf({
      days: parseWorkingDays("mon-fri"),
      hours: { start: "09:00", end: "17:00" },
      timezone: "UTC",
    });
    const quiet = working.issues.find((d: any) => d.key === "ABC-50").stalled.seconds;
    const until = Date.parse(working.window.until);
    expect(Math.abs(quiet - nineClock.between(now - 240 * H, until) / 1000)).toBeLessThan(2);
    expect(working.stalledDays).toBe(5);
    // A window in the past: the stalled rule is not checked, and the warning counts working days.
    const past = JSON.parse(await run({ ...nine, until: "1d" }));
    expect(past.warnings.join(" ")).toContain("(no activity for 5 working days)");
    const tokyo = JSON.parse(await run({ ...nine, timezone: "Asia/Tokyo" }));
    expect(tokyo.window.timezone).toBe("Asia/Tokyo");
    expect(tokyo.flow[0].columns).toEqual(working.flow[0].columns);
    // jira_flow: the text for agents by default, JSON on request; a card in two scopes is counted in the first.
    const flow = async (args: Record<string, unknown>) => (await call(s, "jira_flow", args)) as any;
    const flowText = (await flow({ jql: ["project = ABC"] })).result.content[0].text as string;
    expect(flowText).toMatch(
      /^flow jql:1 project = ABC \| asof .* \| days .*\(84, each to midnight UTC; the last to asof\) \| cards 11$/m,
    );
    expect(flowText).toMatch(/^ {2}In Progress \| 1 \| /m);
    const two = JSON.parse(
      (
        await flow({
          jql: [
            "project = ABC",
            "project = ABC AND status != Closed",
            "project = ABC AND resolution IS EMPTY",
            "project = ABC AND labels = status-page",
          ],
          format: "json",
        })
      ).result.content[0].text,
    );
    // A scope that picks cards by status or resolution loses those that moved on: a warning says past
    // counts may be low. A label or project named like the fields is no filter on them.
    const tail =
      ": the scope's JQL filters on status, statusCategory or resolution, so cards that no longer match it are missing from the past: past counts in the flow chart may be too low.";
    expect(two.warnings).toEqual([
      `project = ABC AND status != Closed${tail}`,
      `project = ABC AND resolution IS EMPTY${tail}`,
    ]);
    for (const [jql, filters] of [
      ["project = STATUS", false],
      ["labels in (status, resolution)", false],
      ["cf_status = x", false],
      ["statusCategory was Done", true],
      ["status changed", true],
      ["status not in (Done)", true],
      ["status NOT IN (Done)", true],
      ['"status" = Done', true],
      ["'Status' = Done", true],
    ] as const)
      expect([jql, filtersOnStatus(jql)]).toEqual([jql, filters]);
    expect(two.scopes.map((x: any) => [x.cards, x.elsewhere])).toEqual([
      [11, 0],
      [0, 11],
      [0, 11],
      [0, 11],
    ]);
    expect(two.scopes[1].notes[1]).toBe(
      "11 cards also in an earlier scope are counted there, so To Do, In Progress, Done here lack them on some days",
    );
    expect((await flow({ jql: ["project = ABC"], history: "0" })).result).toMatchObject({ isError: true });
    expect((await flow({ jql: ["project = ABC"], format: "board" })).result.isError).toBe(true);

    // jira_weekly: the same Jira requests as jira_diff over 7 days (each on a fresh server, so no
    // history from the cache), and no more; the text for agents by default.
    const asked = async (tool: string, args: Record<string, unknown>): Promise<[string[], string]> => {
      calls.length = 0;
      jqls.length = 0;
      const r = ((await call(mcpServer(), tool, { jql: ["project = ABC"], ...args })) as any).result;
      return [[...calls, ...jqls.map((j) => j.replace(/\d{4}\/\d\d\/\d\d \d\d:\d\d/g, "<time>"))], r.content[0].text];
    };
    const [diffAsked] = await asked("jira_diff", { since: "7d" });
    const [weeklyAsked, weekly] = await asked("jira_weekly", {});
    expect(weeklyAsked).toEqual(diffAsked);
    expect(weekly).toMatch(/^weekly JQL: project = ABC \| period .* \(7d to now, UTC\) \| utc /);
    expect(weekly).not.toContain("\nwatch unknown"); // At risk and Slow were judged; Changed is not the watch list's
    expect(weekly).toContain("\nwatch due_date_at_risk 1\n  ABC-50 | due ");
    expect(weekly).toContain("\nwatch stalled 1\n  ABC-50 | No activity for 10d");
    expect(JSON.parse((await asked("jira_weekly", { format: "JSON" }))[1]).finished.count).toBe(0);
    expect((await asked("jira_weekly", { format: "markdown" }))[1]).toStartWith("# Weekly summary: ");
    expect(((await call(s, "jira_weekly", { jql: ["project = ABC"], since: "1d" })) as any).result.isError).toBe(true);
    expect(((await call(s, "jira_weekly", { jql: ["project = ABC"], format: "board" })) as any).result.isError).toBe(
      true,
    );

    // --history 0: no history read, no flow.
    calls.length = 0;
    expect(JSON.parse(await run({ history: "0" })).flow).toBeUndefined();
    expect(calls).toHaveLength(6);
  });
});
