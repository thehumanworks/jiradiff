import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { argsFromQuery, controlsHtml, queryFromArgs, serve, startLink, type Backend, type Running } from "../src/server.ts";
import { UsageError, type DiffArgs } from "../src/service.ts";
import { sampleReport } from "./sample.ts";

const TOKEN = "test-token-0123456789abcdef";
const calls: DiffArgs[] = [];
const backend: Backend = {
  async report(args) {
    calls.push(args);
    if (args.board?.includes("bad")) throw new UsageError('No board matches "bad".');
    return { report: sampleReport(), extras: { counts: new Map([["board:1", [5, 7, 3, 12]]]), cards: new Map(), warnings: [] } };
  },
  async lookup(command) {
    return { command };
  },
  async pickers() {
    return { boards: [{ id: 42, name: "Team Board", projectKey: "ABC" }], filters: [], projects: [{ key: "ABC", name: "Alphabet" }] };
  },
};

let running: Running;
beforeAll(async () => {
  running = await serve({ host: "127.0.0.1", port: 0, token: TOKEN, config: { views: { daily: { boards: [42] } } }, configPath: null, backend, log: () => {} });
});
afterAll(async () => {
  await running.close();
});

const get = (path: string, headers: Record<string, string> = {}): Promise<Response> => fetch(`${running.url}${path}`, { headers, redirect: "manual" });
const cookie = { Cookie: `jiradiff_token=${TOKEN}` };
const bearer = { Authorization: `Bearer ${TOKEN}` };
const mcp = (body: unknown, headers: Record<string, string> = bearer): Promise<Response> =>
  fetch(`${running.url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("access", () => {
  test("health check is open; everything else needs the token", async () => {
    expect(await (await get("/healthz")).text()).toBe("ok\n");
    const page = await get("/");
    expect(page.status).toBe(401);
    expect(await page.text()).toContain("needs the access token");
    expect((await get("/api/diff?board=42")).status).toBe(401);
    expect((await get("/?token=wrong")).status).toBe(401);
  });

  test("the token link sets an HttpOnly cookie and drops the token from the address", async () => {
    const r = await get(`/?board=42&token=${TOKEN}`);
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/?board=42");
    expect(r.headers.get("set-cookie")).toMatch(/^jiradiff_token=test-token-0123456789abcdef; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/);
  });

  test("any printable token works from the start link and the cookie; maxIssues 0 is refused before Jira", async () => {
    // The default backend, with a Jira that must not be asked.
    const odd = "ab=cd+ef&gh%ij#kl mn=";
    const own = await serve({ host: "127.0.0.1", port: 0, token: odd, config: {}, configPath: null, makeClient: () => { throw new Error("Jira was asked"); }, log: () => {} });
    try {
      const link = new URL(startLink(own.url, { board: ["42"] }, odd));
      const r = await fetch(link, { redirect: "manual" });
      expect(r.status).toBe(303);
      expect(r.headers.get("location")).toBe("/?board=42");
      const jar = { Cookie: r.headers.get("set-cookie")!.split(";")[0]! };
      expect((await fetch(`${own.url}/api/views`, { headers: jar })).status).toBe(200);
      const bad = await fetch(`${own.url}/api/diff?board=42&maxIssues=0`, { headers: { Authorization: `Bearer ${odd}` } });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error).toContain("at least 1");
    } finally {
      await own.close();
    }
  });

  test("pages send a strict Content-Security-Policy that allows exactly their own inline script", async () => {
    const r = await get("/?board=42", cookie);
    const csp = r.headers.get("content-security-policy")!;
    expect(csp).toContain("default-src 'none'");
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("cache-control")).toBe("no-store");
    const html = await r.text();
    const script = /<script>([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(csp).toContain(`'sha256-${createHash("sha256").update(script).digest("base64")}'`);
  });

  test("only GET and HEAD on pages", async () => {
    expect((await fetch(`${running.url}/`, { method: "POST", headers: cookie })).status).toBe(405);
    const head = await fetch(`${running.url}/healthz`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});

describe("pages and API", () => {
  test("the start page shows the form with suggestions and saved views", async () => {
    const html = await (await get("/", cookie)).text();
    expect(html).toContain('<details class="controls" open>');
    expect(html).toContain('<option value="Team Board">board 42 · ABC</option>');
    expect(html).toContain('<a href="/?view=daily">daily</a>');
  });

  test("a report page has the report and the form, filled in", async () => {
    const html = await (await get("/?board=42&since=7d&ignoreBots=1", cookie)).text();
    expect(html).toContain('<article class="issue attn" id="issue-ABC-101">');
    expect(html).toContain('<input name="board" value="42"');
    expect(html).toContain('<input type="checkbox" name="ignoreBots" value="1" checked>');
  });

  test("bad input shows the message with the form open, status 400", async () => {
    const r = await get("/?board=bad", cookie);
    expect(r.status).toBe(400);
    const html = await r.text();
    expect(html).toContain("No board matches &quot;bad&quot;.");
    expect(html).toContain('<details class="controls" open>');
  });

  test("JSON API: the report and the lists", async () => {
    const r = await get("/api/diff?board=42", bearer);
    expect(r.headers.get("content-type")).toContain("application/json");
    expect((await r.json()).schemaVersion).toBe(1);
    expect(await (await get("/api/boards", bearer)).json()).toEqual({ command: "boards" });
    expect((await get("/api/nope", bearer)).status).toBe(404);
    expect((await (await get("/api/diff?board=bad", bearer)).json()).error).toContain("No board matches");
  });

  test("the same question within the cache time is computed once", async () => {
    const before = calls.length;
    await get("/api/diff?board=cache-me", bearer);
    await get("/api/diff?board=cache-me", bearer);
    expect(calls.length - before).toBe(1);
  });
});

describe("MCP over HTTP", () => {
  test("needs the bearer token (a cookie is not enough) and rejects other origins", async () => {
    expect((await mcp({ jsonrpc: "2.0", id: 1, method: "ping" }, {})).status).toBe(401);
    expect((await mcp({ jsonrpc: "2.0", id: 1, method: "ping" }, cookie)).status).toBe(401);
    expect((await mcp({ jsonrpc: "2.0", id: 1, method: "ping" }, { ...bearer, Origin: "https://evil.example" })).status).toBe(403);
    expect((await fetch(`${running.url}/mcp`, { headers: bearer })).status).toBe(405);
  });

  test("answers requests, accepts notifications with 202", async () => {
    const r = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect((await r.json()).result.serverInfo.name).toBe("jiradiff");
    expect((await mcp({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const rules = await (await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "attention_rules", arguments: {} } })).json();
    expect(rules.result.content[0].text).toContain("due_date_slipped");
    expect((await (await fetch(`${running.url}/mcp`, { method: "POST", headers: bearer, body: "{" })).json()).error.code).toBe(-32700);
  });
});

describe("query and form", () => {
  test("lists split on commas, JQL does not, flags read 1/true/on", () => {
    const a = argsFromQuery(new URLSearchParams("board=API2,42&board=Team&jql=project = A, B&ignoreBots=on&allCards=0&mode=log&since=7d&until="));
    expect(a).toMatchObject({ board: ["API2", "42", "Team"], jql: ["project = A, B"], "ignore-bots": true, log: true, since: "7d" });
    expect(a["all-cards"]).toBeUndefined();
    expect(a.until).toBeUndefined();
  });

  test("the link jiradiff serve prints asks for the scope and window it was started with", () => {
    const args = { board: ["Team Board", "42"], jql: ["project = A, B"], since: "monday", "ignore-bots": true, log: true };
    expect(queryFromArgs(args).toString()).toBe("board=Team+Board%2C42&jql=project+%3D+A%2C+B&since=monday&ignoreBots=1&mode=log");
    expect(argsFromQuery(queryFromArgs(args))).toMatchObject(args);
    expect(queryFromArgs({}).toString()).toBe("");
    // Every other option comes back the same; --from and --to as since and until.
    const rest = { where: "assignee = currentUser()", view: "daily", from: "2026-11-01", to: "2026-11-08", tz: "Europe/Berlin", fields: ["Due date", "labels"], exclude: ["Rank"], "all-cards": true, "show-reverted": true, "all-fields": true, "max-issues": "50" };
    const { from, to, ...same } = rest;
    expect(argsFromQuery(queryFromArgs(rest))).toMatchObject({ ...same, since: from, until: to });
  });

  test("form values are escaped", () => {
    const html = controlsHtml({ board: ['"><script>alert(1)</script>'] }, null, [], true);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&quot;&gt;&lt;script&gt;");
  });
});
