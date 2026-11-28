import { describe, expect, test } from "bun:test";
import { McpServer, PROTOCOL_VERSIONS, TOOLS, diffArgsFrom } from "../src/mcp.ts";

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
    const badFormat = (await call(server(), "jira_diff", { boards: ["42"], format: "pdf" })) as any;
    expect(badFormat.result.content[0].text).toContain('Unknown format "pdf"');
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
