import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  argsFromQuery,
  blockedHref,
  epicsHref,
  controlsHtml,
  downloadName,
  explainForm,
  flowHref,
  MAX_CACHED,
  queryFromArgs,
  scopeKey,
  serve,
  startLink,
  type Backend,
  type Running,
} from "../src/server.ts";
import { blockedText } from "../src/blocked.ts";
import { epicsText } from "../src/epics.ts";
import { columnFlowText } from "../src/columnflow.ts";
import { explainText } from "../src/explain.ts";
import { NotFoundError, UsageError, type DiffArgs, type PaceAsk } from "../src/service.ts";
import { paceText } from "../src/pace.ts";
import { paceSample } from "./pace-sample.ts";
import { sampleExplanation } from "./explain-sample.ts";
import { blockedSample } from "./blocked-sample.ts";
import { epicsSample } from "./epics-sample.ts";
import { renderHtml } from "../src/render/html.ts";
import { renderJson } from "../src/render/json.ts";
import { renderMarkdown } from "../src/render/markdown.ts";
import { flowSample } from "./flow-sample.ts";
import { formatDateTime } from "../src/time.ts";
import { weeklyJson, weeklyMarkdown, weeklyText } from "../src/weekly.ts";
import { dueCards, sampleReport, trendCards } from "./sample.ts";

const TOKEN = "test-token-0123456789abcdef";
const calls: DiffArgs[] = [];
const explainCalls: Array<[string, DiffArgs]> = [];
const flowCalls: DiffArgs[] = [];
const weeklyCalls: DiffArgs[] = [];
const blockedCalls: DiffArgs[] = [];
const epicsCalls: DiffArgs[] = [];
const paceCalls: Array<[DiffArgs, PaceAsk]> = [];
/** The blocked sample with Jira text that must be escaped on the page. */
function evilBlocked() {
  const b = blockedSample();
  b.lines[0]!.blocker!.summary = '<img src=x onerror=alert(1)> "SDK"';
  b.lines[0]!.cause = "PLAT-88";
  return b;
}
/** The epics sample with Jira text that must be escaped on the page. */
function evilEpics() {
  const s = epicsSample();
  s.epics[0]!.summary = '<img src=x onerror=alert(1)> "SDK"';
  return s;
}
const backend: Backend = {
  async report(args) {
    calls.push(args);
    if (args.board?.includes("bad")) throw new UsageError('No board matches "bad".');
    if (args.board?.includes("blk")) {
      const report = sampleReport([], {}, true, trendCards());
      report.flow![0]!.blocked = {
        top: {
          kind: "status",
          cause: "On <Hold>",
          text: "Status On <Hold>: 3.0 card-days while 1 card was in it",
          seconds: 259_200,
          cards: 1,
        },
        unreadBlockers: 0,
      };
      return { report };
    }
    if (args.board?.[0]?.startsWith("hostile")) {
      const r = sampleReport();
      r.scopes[0] = { ...r.scopes[0]!, title: '../Équipe "Ops"\r\nSet-Cookie: x=1;\u0000 ünïcode' };
      return { report: r };
    }
    return {
      report: args.board?.includes("trend")
        ? sampleReport([], {}, true, trendCards())
        : args.board?.includes("due")
          ? sampleReport([], { untilIsNow: true, jiraTimeZone: "UTC" }, true, dueCards())
          : sampleReport(),
      extras: { counts: new Map([["board:1", [5, 7, 3, 12]]]), cards: new Map(), warnings: [] },
    };
  },
  async lookup(command) {
    return { command };
  },
  async explain(key, args) {
    explainCalls.push([key, args]);
    if (key === "APP-999") throw new NotFoundError("APP-999 does not exist, or the API user cannot see it.");
    if (key === "OPS-1") throw new UsageError("OPS-1 is not in Team board (board 42).");
    if (key === "FLAKY-1" && explainCalls.filter(([k]) => k === key).length === 1) throw new Error("Jira hiccup");
    return { explanation: sampleExplanation(), tz: "UTC", warnings: ["capped <b>"] };
  },
  async flow(args) {
    flowCalls.push(args);
    if (args.board?.includes("bad")) throw new UsageError('No board matches "bad".');
    return { flows: [flowSample()], tz: "Europe/London", warnings: ["cut <b>"] };
  },
  async weekly(args) {
    weeklyCalls.push(args);
    if (args.board?.includes("bad")) throw new UsageError('No board matches "bad".');
    return sampleReport([], { since: Date.parse("2026-11-19T12:00:00Z") });
  },
  async blocked(args) {
    blockedCalls.push(args);
    if (args.board?.includes("bad")) throw new UsageError('No board matches "bad".');
    return { scopes: [evilBlocked()], tz: "UTC", warnings: ["cut <b>"] };
  },
  async epics(args) {
    epicsCalls.push(args);
    if (args.board?.includes("bad")) throw new UsageError('No board matches "bad".');
    return { scopes: [evilEpics()], tz: "UTC", dueTz: "UTC", warnings: ["cut <b>"] };
  },
  async pace(args, ask) {
    paceCalls.push([args, ask]);
    if (args.board?.includes("bad")) throw new UsageError('No board matches "bad".');
    return { scopes: [paceSample({ scopeLabel: "<b>Pay</b>" })], tz: "UTC", dueTz: "UTC", warnings: ["cut <b>"] };
  },
  async pickers() {
    return {
      boards: [{ id: 42, name: "Team Board", projectKey: "ABC" }],
      filters: [],
      projects: [{ key: "ABC", name: "Alphabet" }],
    };
  },
};

let running: Running;
beforeAll(async () => {
  running = await serve({
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    config: { views: { daily: { boards: [42] } } },
    configPath: null,
    backend,
    log: () => {},
  });
});
afterAll(async () => {
  await running.close();
});

const get = (path: string, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${running.url}${path}`, { headers, redirect: "manual" });
const cookie = { Cookie: `jiradiff_token=${TOKEN}` };
const bearer = { Authorization: `Bearer ${TOKEN}` };
const mcp = (body: unknown, headers: Record<string, string> = bearer): Promise<Response> =>
  fetch(`${running.url}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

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
    expect(r.headers.get("set-cookie")).toMatch(
      /^jiradiff_token=test-token-0123456789abcdef; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/,
    );
  });

  test("any printable token works from the start link and the cookie; maxIssues 0 is refused before Jira", async () => {
    // The default backend, with a Jira that must not be asked.
    const odd = "ab=cd+ef&gh%ij#kl mn=";
    const own = await serve({
      host: "127.0.0.1",
      port: 0,
      token: odd,
      config: {},
      configPath: null,
      makeClient: () => {
        throw new Error("Jira was asked");
      },
      log: () => {},
    });
    try {
      const link = new URL(startLink(own.url, { board: ["42"] }, odd));
      const r = await fetch(link, { redirect: "manual" });
      expect(r.status).toBe(303);
      expect(r.headers.get("location")).toBe("/?board=42");
      const jar = { Cookie: r.headers.get("set-cookie")!.split(";")[0]! };
      expect((await fetch(`${own.url}/api/views`, { headers: jar })).status).toBe(200);
      const bad = await fetch(`${own.url}/api/diff?board=42&maxIssues=0`, {
        headers: { Authorization: `Bearer ${odd}` },
      });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error).toContain("at least 1");
      const huge = await fetch(`${own.url}/api/diff?board=42&history=99999999w`, {
        headers: { Authorization: `Bearer ${odd}` },
      });
      expect(huge.status).toBe(400);
      const lastVisit = await fetch(`${own.url}/api/diff?board=42&since=last-visit`, {
        headers: { Authorization: `Bearer ${odd}` },
      });
      expect(lastVisit.status).toBe(400);
      expect((await lastVisit.json()).error).toContain("only in the web view");
      // Risk per epic reads the cards as they are now: a past end is refused.
      const pastEpics = await fetch(`${own.url}/api/epics?board=42&until=2026-01-01`, {
        headers: { Authorization: `Bearer ${odd}` },
      });
      expect(pastEpics.status).toBe(400);
      expect((await pastEpics.json()).error).toContain("it takes no --until");
      const pastPace = await fetch(`${own.url}/api/pace?board=42&until=2026-01-01`, {
        headers: { Authorization: `Bearer ${odd}` },
      });
      expect([pastPace.status, (await pastPace.json()).error]).toEqual([400, expect.stringContaining("no --until")]);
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
    // Every style element, also those that only a page with "Compared with before" or due dates has, is in style-src.
    const styleSrc = csp.split("; ").find((d) => d.startsWith("style-src "))!;
    const page = await (await get("/?board=trend", cookie)).text();
    const styles = [...page.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!);
    expect(styles.length).toBe(2);
    const due = await get("/?board=due", cookie);
    expect(due.headers.get("content-security-policy")).toBe(csp);
    const dueStyles = [...(await due.text()).matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!);
    expect(dueStyles.length).toBe(3); // the report's, Compared with before, due dates
    styles.push(dueStyles[2]!);
    // The explain page too: its one style element is hashed, and it has no script.
    const explain = await get("/explain?key=APP-311&board=42", cookie);
    expect(explain.headers.get("content-security-policy")).toBe(csp);
    const xp = await explain.text();
    styles.push(...[...xp.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!));
    expect(styles.length).toBe(4);
    expect(xp).not.toContain("<script");
    // And the flow page, with a style element of its own.
    const fl = await get("/flow?board=42", cookie);
    expect(fl.headers.get("content-security-policy")).toBe(csp);
    const flHtml = await fl.text();
    styles.push(...[...flHtml.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!));
    expect(styles.length).toBe(6);
    expect(flHtml).not.toContain("<script");
    // And the blocked page, with the report's style element only.
    const bl = await get("/blocked?board=42", cookie);
    expect(bl.headers.get("content-security-policy")).toBe(csp);
    const blHtml = await bl.text();
    const blStyles = [...blHtml.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!);
    expect(blStyles).toEqual([styles[0]!]);
    expect(blHtml).not.toContain("<script");
    for (const css of styles)
      expect(styleSrc).toContain(`'sha256-${createHash("sha256").update(css).digest("base64")}'`);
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
    expect(html).toContain('<ul class="risk" aria-label="Risk summary">');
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
    const body = await r.json();
    expect(body.schemaVersion).toBe(1);
    expect(body.summary.risk.map((l: { question: string }) => l.question)).toEqual(["at_risk", "slow", "changed"]);
    expect(await (await get("/api/boards", bearer)).json()).toEqual({ command: "boards" });
    expect((await get("/api/nope", bearer)).status).toBe(404);
    expect((await (await get("/api/diff?board=bad", bearer)).json()).error).toContain("No board matches");
  });

  test("briefing: text by default, JSON on request, from the report's cache", async () => {
    const before = calls.length;
    await get("/api/diff?board=due,brief", bearer);
    const r = await get("/api/briefing?board=due,brief&limit=2", bearer);
    expect(calls.length - before).toBe(1);
    expect(r.headers.get("content-type")).toContain("text/plain");
    const text = await r.text();
    expect(text).toStartWith("briefing | Team board (board 1) | ");
    expect(text).toContain("\nAt risk | attention | 1 overdue, 1 likely late, 1 at risk");
    expect(text).toContain("\n2 | ABC-112 | Ship the holiday banner | ");
    expect(text).toMatch(/\nand \d+ more cards \(.*\) \| limit 2; raise it to list them\n$/);
    const j = await (await get("/api/briefing?board=due&format=json", bearer)).json();
    expect(j).toMatchObject({ schemaVersion: 1, limit: 10, cards: 5 });
    expect(j.items[0].issueKey).toBe("ABC-111");
    expect((await get("/api/briefing?board=due&format=pdf", bearer)).status).toBe(400);
    expect((await get("/api/briefing?board=due&limit=0", bearer)).status).toBe(400);
    expect((await get("/api/briefing?board=bad", bearer)).status).toBe(400);
    expect((await get("/api/briefing?board=due")).status).toBe(401);
    // Unplanned work: the same report from the cache, text by default, JSON on request.
    const mid = calls.length;
    const u = await get("/api/unplanned?board=due,brief", bearer);
    expect(calls.length).toBe(mid);
    expect(await u.text()).toStartWith("unplanned | Team board (board 1) | ");
    expect(await (await get("/api/unplanned?board=due&format=json", bearer)).json()).toMatchObject({
      schemaVersion: 1,
      unplanned: [{ scopeId: "board:1" }],
    });
    expect((await get("/api/unplanned?board=due&limit=0", bearer)).status).toBe(400);
    expect((await get("/api/unplanned?board=due")).status).toBe(401);
  });

  test("the same question within the cache time is computed once", async () => {
    const before = calls.length;
    await get("/api/diff?board=cache-me", bearer);
    await get("/api/diff?board=cache-me", bearer);
    expect(calls.length - before).toBe(1);
  });
});

describe("download", () => {
  const extras = { counts: new Map([["board:1", [5, 7, 3, 12]]]), cards: new Map(), warnings: [] };
  const links = (html: string): Record<string, string> =>
    Object.fromEntries(
      [...html.matchAll(/<a href="(\/api\/diff\?[^"]*)" download="jiradiff-report\.(html|md|json)">([^<]*)<\/a>/g)]
        .filter((m) => m[2] === { "HTML file": "html", Markdown: "md", JSON: "json" }[m[3]!])
        .map((m) => [m[3]!, m[1]!.replace(/&amp;/g, "&")]),
    );

  test("the page's links give its report as the --format files, from the cache: one report for page and files", async () => {
    const before = calls.length;
    const html = await (await get("/?board=dl&since=7d&workingDays=mon-fri&textLines=2", cookie)).text();
    const l = links(html);
    expect(Object.keys(l)).toEqual(["HTML file", "Markdown", "JSON"]);
    expect(l["HTML file"]).toBe("/api/diff?board=dl&since=7d&workingDays=mon-fri&textLines=2&format=html&download=1");
    const days = "2026-11-25-to-2026-11-26"; // sampleReport's window, in its zone (UTC)
    for (const [label, type, ext, body] of [
      ["HTML file", "text/html", "html", renderHtml(sampleReport(), { context: 2, maxRows: 2, brief: false, extras })],
      ["Markdown", "text/markdown", "md", renderMarkdown(sampleReport(), { brief: false, textLines: 2 })],
      ["JSON", "application/json", "json", renderJson(sampleReport())],
    ] as const) {
      const r = await get(l[label]!, cookie);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe(`${type}; charset=utf-8`);
      expect(r.headers.get("content-disposition")).toBe(
        `attachment; filename="jiradiff-Team-board-board-1-${days}.${ext}"`,
      );
      expect(await r.text()).toBe(body);
    }
    expect(calls.length - before).toBe(1);
    // The HTML file is the plain report: no form, no links into the server, its styles and script in the CSP.
    const file = await get(l["HTML file"]!, cookie);
    const csp = file.headers.get("content-security-policy")!;
    const text = await file.text();
    expect(text).not.toMatch(/<form|Download this report|href="\/(?!\/)/);
    for (const m of text.matchAll(/<(style|script)>([\s\S]*?)<\/\1>/g))
      expect(csp).toContain(`'sha256-${createHash("sha256").update(m[2]!).digest("base64")}'`);
  });

  test("since=last-visit: the links ask for the window shown, and the file comes from the page's cache entry", async () => {
    const before = calls.length;
    const l = links(await (await get("/?board=lv&since=last-visit", cookie)).text());
    expect(l.JSON).toBe("/api/diff?board=lv&since=24h&until=now&format=json&download=1");
    expect((await get(l.JSON!, cookie)).status).toBe(200);
    expect(calls.length - before).toBe(1);
  });

  test("API: format and download, defaults, refusals; the same access rules", async () => {
    const markdown = renderMarkdown(sampleReport(), { brief: false, textLines: 4 });
    for (const f of ["Markdown", "md"]) {
      const md = await get(`/api/diff?board=42&format=${f}`, bearer);
      expect(md.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(md.headers.get("content-disposition")).toBeNull();
      expect(await md.text()).toBe(markdown);
    }
    const page = renderHtml(sampleReport(), { context: 2, maxRows: 60, brief: false, extras });
    expect(await (await get("/api/diff?board=42&format=html&textLines=0", bearer)).text()).toBe(page);
    expect(await (await get("/api/diff?board=42&format=HTM", bearer)).text()).toBe(page);
    // download: 1, true, on or yes (any case) make it a file; anything else does not.
    for (const [d, file] of [
      ["", false],
      ["0", false],
      ["TRUE", true],
      ["yes", true],
    ] as const) {
      const r = await get(`/api/diff?board=42${d ? `&download=${d}` : ""}`, bearer);
      expect(r.headers.get("content-disposition")).toBe(
        file ? `attachment; filename="${downloadName(sampleReport(), "json")}"` : null,
      );
    }
    // An unknown format is refused before Jira is asked (a scope nothing else asks for).
    const before = calls.length;
    const bad = await get("/api/diff?board=fmt-unasked&format=pdf", bearer);
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe('Unknown format "pdf". Use json, markdown or html.');
    for (const f of ["constructor", "__proto__"])
      expect((await get(`/api/diff?board=fmt-unasked&format=${f}`, bearer)).status).toBe(400);
    expect(calls.length).toBe(before);
    expect((await get("/api/diff?board=42&format=html&download=1")).status).toBe(401);
    expect((await get("/api/diff?board=42&format=html&download=1", { Cookie: "jiradiff_token=nope" })).status).toBe(
      401,
    );
  });

  test("the file name holds only safe characters, whatever the scope's title and the query", async () => {
    const r = await get(
      `/api/diff?board=${encodeURIComponent('hostile"\r\nSet-Cookie: a=1')}&format=json&download=1&x=%0d%0aSet-Cookie:%20b=2`,
      bearer,
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toBe(
      'attachment; filename="jiradiff-Equipe-Ops-Set-Cookie-x-1-unicode-2026-11-25-to-2026-11-26.json"',
    );
    expect(r.headers.get("set-cookie")).toBeNull();
    const report = sampleReport();
    const named = (title: string, until = report.window.until): string =>
      downloadName({ ...report, window: { ...report.window, until }, scopes: [{ ...report.scopes[0]!, title }] }, "md");
    const oneDay = report.window.since + 60_000;
    expect(named("¿…!", oneDay)).toBe("jiradiff-report-2026-11-25.md");
    expect(named(`${"a".repeat(59)} b`, oneDay)).toBe(`jiradiff-${"a".repeat(59)}-2026-11-25.md`);
    expect(named(".v1.2_x")).toBe("jiradiff-v1.2_x-2026-11-25-to-2026-11-26.md");
    // The days are in the report's zone (UTC+14 here: a day later).
    expect(downloadName({ ...report, window: { ...report.window, timezone: "Pacific/Kiritimati" } }, "md")).toContain(
      "-2026-11-26-to-2026-11-27.md",
    );
  });
});

describe("explain", () => {
  test("report keys link to the explanation with the scope, not the window; the page is a heat map within the CSP", async () => {
    const report = await (await get("/?board=42&since=last-visit&history=8w", cookie)).text();
    expect(report).toContain('<a class="key" href="/explain?key=ABC-101&amp;board=42&amp;history=8w"');
    const r = await get("/explain?key=app-311&board=42&history=8w", cookie);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toContain("script-src");
    const html = await r.text();
    expect(explainCalls.at(-1)).toEqual(["APP-311", expect.objectContaining({ board: ["42"], history: "8w" })]);
    expect(html).toContain("<h2>Where the time went</h2>");
    expect(html).toMatch(/<rect [^>]*class="h4"><title>Review: Tue 17 Nov 14:02/);
    expect(html).toContain('href="/?board=42&amp;history=8w">Back to the report</a>');
    expect(html).toContain('<input type="hidden" name="board" value="42">');
    expect(html).toContain("capped &lt;b&gt;");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("Download this report"); // one card's view: its JSON is linked on the page
    // Working time is part of the question: the keys link to an explanation on the same clock.
    const working = await (await get("/?board=42&workingDays=mon-fri&workingHours=9-17&workingTz=UTC", cookie)).text();
    expect(working).toContain(
      'href="/explain?key=ABC-101&amp;board=42&amp;workingDays=mon-fri&amp;workingHours=9-17&amp;workingTz=UTC"',
    );
    await get("/explain?key=APP-311&board=42&workingDays=mon-fri&workingHours=9-17", cookie);
    expect(explainCalls.at(-1)![1]).toMatchObject({ "working-days": "mon-fri", "working-hours": "9-17" });
  });

  test("API: JSON by default, the agent text with format=text, and the error shapes", async () => {
    const j = await get("/api/explain?key=APP-311&board=42", bearer);
    expect(j.headers.get("content-type")).toContain("application/json");
    expect(await j.json()).toMatchObject({ schemaVersion: 1, key: "APP-311", warnings: ["capped <b>"] });
    const text = await get("/api/explain?key=APP-311&board=42&format=text", bearer);
    expect(text.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    // The text for agents byte for byte, then the warnings as lines.
    expect(await text.text()).toBe(`${explainText(sampleExplanation())}warning capped <b>\n`);
    const missing = await get("/api/explain?key=APP-999&board=42", bearer);
    expect([missing.status, await missing.json()]).toEqual([
      404,
      { error: "APP-999 does not exist, or the API user cannot see it." },
    ]);
    expect((await get("/api/explain?key=OPS-1&board=42", bearer)).status).toBe(400);
    expect((await (await get("/api/explain?board=42", bearer)).json()).error).toContain("Give the issue key");
    expect((await get("/api/explain?key=APP-311&format=pdf", bearer)).status).toBe(400);
    expect((await get("/api/explain?key=APP-311")).status).toBe(401);
    const page = await get("/explain?key=APP-999&board=42", cookie);
    expect(page.status).toBe(404);
    expect(await page.text()).toContain("APP-999 does not exist");
    expect((await get("/explain", cookie)).status).toBe(400);
  });

  test("the cache: another zone is another question; a failure is not kept", async () => {
    const count = (): number => explainCalls.filter(([k]) => k === "APP-77").length;
    await get("/api/explain?key=APP-77&board=42&tz=UTC", bearer);
    await get("/api/explain?key=app-77&board=42&tz=UTC", bearer);
    expect(count()).toBe(1);
    await get("/api/explain?key=APP-77&board=42&tz=Europe/Berlin", bearer);
    expect(count()).toBe(2);
    expect((await get("/api/explain?key=FLAKY-1&board=42", bearer)).status).toBe(500);
    expect((await get("/api/explain?key=FLAKY-1&board=42", bearer)).status).toBe(200);
    // At most MAX_CACHED answers are kept: one more drops the oldest, within the cache time too.
    const asked = (key: string): number => explainCalls.filter(([k]) => k === key).length;
    for (let i = 0; i <= MAX_CACHED; i++) await get(`/api/explain?key=CAP-${i}&board=42`, bearer);
    await get(`/api/explain?key=CAP-${MAX_CACHED}&board=42`, bearer);
    expect(asked(`CAP-${MAX_CACHED}`)).toBe(1);
    await get("/api/explain?key=CAP-1&board=42", bearer);
    expect(asked("CAP-1")).toBe(1);
    await get("/api/explain?key=CAP-0&board=42", bearer);
    expect(asked("CAP-0")).toBe(2);
  });

  test("the key form keeps the scope and escapes the key", () => {
    const form = explainForm(`"><script>x</script>`, new URLSearchParams("board=42&key=old&tz=UTC"));
    expect(form).toContain('value="&quot;&gt;&lt;script&gt;x&lt;/script&gt;"');
    expect(form).not.toContain("<script>");
    expect(form).toContain('<input type="hidden" name="board" value="42"><input type="hidden" name="tz" value="UTC">');
  });
});

describe("since=last-visit", () => {
  // A backend whose window follows the request, as Jira's would: since from the args, until now.
  const seen: Array<string | undefined> = [];
  let lastUntil: string | undefined;
  let own: Running;
  beforeAll(async () => {
    const windowed: Backend = {
      ...backend,
      async report(args) {
        seen.push(args.since);
        lastUntil = args.until;
        const r = sampleReport();
        const until = Date.now();
        r.window = {
          ...r.window,
          since: args.since === "24h" ? until - 24 * 3_600_000 : Date.parse(args.since!),
          until,
        };
        return { report: r };
      },
    };
    const config = { views: { past: { boards: [42], since: "last-visit", until: "yesterday" } } };
    own = await serve({
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
      config,
      configPath: null,
      backend: windowed,
      cacheSeconds: 0,
      log: () => {},
    });
  });
  afterAll(async () => {
    await own.close();
  });
  const page = (
    path: string,
    jar = "",
    init: { method?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> =>
    fetch(`${own.url}${path}`, {
      ...init,
      headers: { Cookie: `jiradiff_token=${TOKEN}${jar ? `; ${jar}` : ""}`, ...init.headers },
      redirect: "manual",
    });
  const entry = (board: string, from: number, to: number, prev?: number): string =>
    `${scopeKey({ board: [board], filter: [], project: [], jql: [] })}:${from.toString(36)}:${to.toString(36)}${prev === undefined ? "" : `:${prev.toString(36)}`}`;
  const prevLink = (from: number, to: number): string =>
    `<a class="prev" href="/?board=42&amp;since=${encodeURIComponent(new Date(from).toISOString())}&amp;until=${encodeURIComponent(new Date(to).toISOString())}">Previous: ${formatDateTime(from, "UTC", false)} → ${formatDateTime(to, "UTC", false)}</a>`;
  const stored = (r: Response): string[] =>
    /^jiradiff_seen=([^;]*)/.exec(r.headers.get("set-cookie") ?? "")?.[1]?.split(".") ?? [];

  test("the form's button asks for since=last-visit", async () => {
    const r = await page("/?board=42&since=&lastVisit=1");
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/?board=42&since=last-visit");
  });

  test("first visit: the last 24 hours, said on the page; then a reload within the grace time keeps that window", async () => {
    const first = await page("/?board=42&since=last-visit");
    expect(seen.at(-1)).toBe("24h");
    const html = await first.text();
    expect(html).toContain(
      "No recent visit remembered for this scope in this browser, so this shows the last 24 hours.",
    );
    expect(html).not.toContain("Previous:");
    expect(html).toContain('<input name="since" value="last-visit"');
    expect(first.headers.get("set-cookie")).toMatch(
      /^jiradiff_seen=[\w-]{11}:[0-9a-z]+:[0-9a-z]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=2592000$/,
    );
    const [key, from] = stored(first)[0]!.split(":");
    expect(key).toBe(scopeKey({ board: ["42"], filter: [], project: [], jql: [] }));

    const reload = await page("/?board=42&since=last-visit", first.headers.get("set-cookie")!.split(";")[0]!);
    expect(seen.at(-1)).toBe(new Date(parseInt(from!, 36)).toISOString());
    expect(reload.headers.get("set-cookie")).toBeNull();
    const again = await reload.text();
    expect(again).toContain(`Since your last visit (${formatDateTime(parseInt(from!, 36), "UTC", false)}).</p>`);
    expect(again).not.toContain("Previous:"); // nothing before the first visit

    // A HEAD request or a prefetch serves the page but is not a visit: the stored time stays.
    const old = `jiradiff_seen=${entry("42", Date.now() - 26 * 3_600_000, Date.now() - 2 * 3_600_000)}`;
    const head = await page("/?board=42&since=last-visit", old, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("set-cookie")).toBeNull();
    for (const purpose of [{ "Sec-Purpose": "prefetch;prerender" }, { Purpose: "prefetch" }] as Array<
      Record<string, string>
    >) {
      const pre = await page("/?board=42&since=last-visit", old, { headers: purpose });
      expect(pre.status).toBe(200);
      expect(pre.headers.get("set-cookie")).toBeNull();
    }

    // A clock that goes back does not bring back a cached report (cacheSeconds is 0 here).
    // Found by the state machine in test/property/lastvisit.test.ts.
    const asked = seen.length;
    setSystemTime(Date.now() - 60_000);
    try {
      await page("/?board=42&since=last-visit");
    } finally {
      setSystemTime();
    }
    expect(seen.length).toBe(asked + 1);
  });

  test("after the marker moved, the page links to the window before; so does a reload of it", async () => {
    const now = Date.now();
    const [a, b] = [now - 26 * 3_600_000, now - 2 * 3_600_000];
    const r = await page("/?board=42&since=last-visit", `jiradiff_seen=${entry("42", a, b)}`);
    expect(await r.text()).toContain(
      `Since your last visit (${formatDateTime(b, "UTC", false)}).</p><p class="win">${prevLink(a, b)}</p>`,
    );
    const [, from, , prev] = stored(r)[0]!.split(":");
    expect([from, prev]).toEqual([b.toString(36), a.toString(36)]);

    // A reload within the grace time shows the same window and the same link.
    const reload = await page("/?board=42&since=last-visit", `jiradiff_seen=${entry("42", b, now - 60_000, a)}`);
    expect(seen.at(-1)).toBe(new Date(b).toISOString());
    expect(reload.headers.get("set-cookie")).toBeNull();
    expect(await reload.text()).toContain(prevLink(a, b));

    // A stored window longer than 30 days is cut to 30 days.
    const long = await page("/?board=42&since=last-visit", `jiradiff_seen=${entry("42", b - 90 * 86_400_000, b)}`);
    expect(await long.text()).toContain(prevLink(b - 30 * 86_400_000, b));
  });

  test("a later visit starts where the last one ended and moves it to now; other scopes are kept apart", async () => {
    const now = Date.now();
    const lastEnd = now - 2 * 3_600_000;
    const other = entry("7", now - 50 * 3_600_000, now - 30 * 3_600_000);
    const r = await page(
      "/?board=42&since=last-visit",
      `jiradiff_seen=${other}.${entry("42", now - 26 * 3_600_000, lastEnd)}`,
    );
    expect(seen.at(-1)).toBe(new Date(lastEnd).toISOString());
    const [newest, kept] = stored(r);
    expect(newest!.split(":")[1]).toBe(lastEnd.toString(36));
    expect(parseInt(newest!.split(":")[2]!, 36)).toBeGreaterThanOrEqual(now);
    expect(kept).toBe(other);

    // Board 7 has its own last visit; board 8 has none yet.
    await page("/?board=7&since=last-visit", `jiradiff_seen=${other}`);
    expect(seen.at(-1)).toBe(new Date(now - 30 * 3_600_000).toISOString());
    expect(await (await page("/?board=8&since=last-visit", `jiradiff_seen=${other}`)).text()).toContain(
      "No recent visit",
    );
  });

  test("at most 20 scopes are kept, newest first; other windows leave the stored time alone", async () => {
    const now = Date.now();
    const many = Array.from({ length: 20 }, (_, i) => entry(`b${i}`, now - 30 * 3_600_000, now - 3_600_000 - i));
    const r = await page("/?board=new&since=last-visit", `jiradiff_seen=${many.join(".")}`);
    expect(stored(r)).toHaveLength(20);
    expect(stored(r).slice(1)).toEqual(many.slice(0, 19));
    expect((await page("/?board=42&since=7d", `jiradiff_seen=${many.join(".")}`)).headers.get("set-cookie")).toBeNull();
  });

  test("a malformed, oversized or future cookie is a first visit, never an error", async () => {
    const now = Date.now();
    for (const bad of [
      "%%%",
      "x".repeat(5000),
      `${entry("42", now - 1000, now - 10 * 3_600_000)}`,
      entry("42", now, now + 3_600_000),
      "a:b:c..",
    ]) {
      const r = await page("/?board=42&since=last-visit", `jiradiff_seen=${bad}`);
      expect(r.status).toBe(200);
      expect(await r.text()).toContain("No recent visit");
    }
    expect((await page("/?board=42&since=last-visit&until=yesterday")).status).toBe(400);
    expect((await page("/?view=past")).status).toBe(400); // a saved view with since last-visit and an until
    expect((await page("/?view=past&until=now")).status).toBe(200); // until=now wins over the view's until
    expect(lastUntil).toBe("now");
  });
});

describe("MCP over HTTP", () => {
  test("needs the bearer token (a cookie is not enough) and rejects other origins", async () => {
    expect((await mcp({ jsonrpc: "2.0", id: 1, method: "ping" }, {})).status).toBe(401);
    expect((await mcp({ jsonrpc: "2.0", id: 1, method: "ping" }, cookie)).status).toBe(401);
    expect(
      (await mcp({ jsonrpc: "2.0", id: 1, method: "ping" }, { ...bearer, Origin: "https://evil.example" })).status,
    ).toBe(403);
    expect((await fetch(`${running.url}/mcp`, { headers: bearer })).status).toBe(405);
  });

  test("answers requests, accepts notifications with 202", async () => {
    const r = await mcp({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
    expect((await r.json()).result.serverInfo.name).toBe("jiradiff");
    expect((await mcp({ jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const rules = await (
      await mcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "attention_rules", arguments: {} } })
    ).json();
    expect(rules.result.content[0].text).toContain("due_date_slipped");
    expect(
      (await (await fetch(`${running.url}/mcp`, { method: "POST", headers: bearer, body: "{" })).json()).error.code,
    ).toBe(-32700);
  });
});

describe("query and form", () => {
  test("lists split on commas, JQL does not, flags read 1/true/on", () => {
    const a = argsFromQuery(
      new URLSearchParams(
        "board=API2,42&board=Team&jql=project = A, B&ignoreBots=on&allCards=0&mode=log&since=7d&until=&workingDays=mon-fri",
      ),
    );
    expect(a).toMatchObject({
      board: ["API2", "42", "Team"],
      jql: ["project = A, B"],
      "ignore-bots": true,
      log: true,
      since: "7d",
      "working-days": "mon-fri",
    });
    expect(a["all-cards"]).toBeUndefined();
    expect(a.until).toBeUndefined();
  });

  test("the link jiradiff serve prints asks for the scope and window it was started with", () => {
    const args = {
      board: ["Team Board", "42"],
      jql: ["project = A, B"],
      since: "monday",
      "ignore-bots": true,
      log: true,
    };
    expect(queryFromArgs(args).toString()).toBe(
      "board=Team+Board%2C42&jql=project+%3D+A%2C+B&since=monday&ignoreBots=1&mode=log",
    );
    expect(argsFromQuery(queryFromArgs(args))).toMatchObject(args);
    expect(queryFromArgs({}).toString()).toBe("");
    // Every other option comes back the same; --from and --to as since and until.
    const rest = {
      where: "assignee = currentUser()",
      view: "daily",
      from: "2026-11-01",
      to: "2026-11-08",
      tz: "Europe/Berlin",
      fields: ["Due date", "labels"],
      exclude: ["Rank"],
      "all-cards": true,
      "show-reverted": true,
      "all-fields": true,
      "max-issues": "50",
      history: "0",
      "history-max": "500",
      "working-days": "sun-thu",
      "working-hours": "9-17",
      "working-tz": "Asia/Jerusalem",
    };
    const { from, to, ...same } = rest;
    expect(argsFromQuery(queryFromArgs(rest))).toMatchObject({ ...same, since: from, until: to });
  });

  test("form values are escaped", () => {
    const html = controlsHtml({ board: ['"><script>alert(1)</script>'] }, null, [], true);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&quot;&gt;&lt;script&gt;");
  });
});

describe("flow", () => {
  test("the report links to the chart with the scope; the page, the JSON and the agent text, with the error shapes", async () => {
    const report = await (await get("/?board=trend&since=7d&history=8w", cookie)).text();
    expect(report).toContain(
      '<a href="/flow?board=trend&amp;history=8w">Cards per column per day over the history</a>',
    );
    const page = await get("/flow?board=42&history=8w&since=7d", cookie);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(flowCalls.at(-1)).toMatchObject({ board: ["42"], history: "8w" });
    expect(flowCalls.at(-1)).not.toHaveProperty("since"); // the window's start does not matter to it
    expect(html).toContain("<h1>Cards per column per day</h1>");
    expect(html).toMatch(/<rect [^>]*class="h3"><title>2026-11-26: 10 cards at the end of the day<\/title>/);
    expect(html).toContain('<a href="/?board=42&amp;history=8w">Back to the report</a>');
    expect(html).toContain('href="/api/flow?board=42&amp;history=8w&amp;format=text"');
    expect(html).not.toContain("Download this report"); // it links its own API instead
    expect(html).toContain("cut &lt;b&gt;");
    const j = await get("/api/flow?board=42", bearer);
    expect(j.headers.get("content-type")).toContain("application/json");
    const body = await j.json();
    expect(body).toMatchObject({ schemaVersion: 1, timezone: "Europe/London", warnings: ["cut <b>"] });
    expect(body.scopes[0].days).toHaveLength(84);
    const text = await get("/api/flow?board=42&format=text", bearer);
    expect(text.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await text.text()).toBe(`${columnFlowText([flowSample()])}warning cut <b>\n`);
    const bad = await get("/api/flow?board=bad", bearer);
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'No board matches "bad".' }]);
    expect((await get("/api/flow?board=42&format=pdf", bearer)).status).toBe(400);
    expect((await get("/api/flow?board=42")).status).toBe(401);
    // The same question is answered from memory; another zone is another question.
    const asked = (): number => flowCalls.filter((a) => a.board?.includes("77")).length;
    await get("/api/flow?board=77&tz=UTC", bearer);
    await get("/api/flow?board=77&tz=UTC&since=2d", bearer);
    expect(asked()).toBe(1);
    await get("/api/flow?board=77&tz=Europe/Berlin", bearer);
    expect(asked()).toBe(2);
    expect(flowHref({})).toBe("/flow");
    expect(flowHref({ board: ["42"], since: "7d", tz: "UTC" })).toBe("/flow?board=42&tz=UTC");
    // Working time does not change calendar-day counts: it is not passed on, and it shares the cache.
    expect(flowHref({ board: ["42"], "working-days": "mon-fri", "working-hours": "09:00-17:00" })).toBe(
      "/flow?board=42",
    );
    const badPage = await get("/flow?board=bad", cookie);
    expect(badPage.status).toBe(400);
    expect(await badPage.text()).toContain("No board matches");
  });
});

describe("weekly", () => {
  test("the page, the agent text by default, JSON and Markdown on request; the 7 days to until; the error shapes", async () => {
    const report = sampleReport([], { since: Date.parse("2026-11-19T12:00:00Z") });
    const page = await get("/weekly?board=42&until=2026-11-26T12:00Z", cookie);
    expect(page.status).toBe(200);
    expect(weeklyCalls.at(-1)).toMatchObject({ board: ["42"], since: "7d", until: "2026-11-26T12:00Z" });
    const html = await page.text();
    expect(html).toContain("<h1>Weekly summary</h1>");
    expect(html).toContain(
      '<a href="/?board=42&amp;since=7d&amp;until=2026-11-26T12%3A00Z">The report of these 7 days</a>',
    );
    expect(html).toContain('<a href="/api/weekly?board=42&amp;until=2026-11-26T12%3A00Z">Text for agents</a>');
    const text = await get("/api/weekly?board=42", bearer);
    expect(text.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await text.text()).toBe(weeklyText(report));
    const j = await get("/api/weekly?board=42&format=json", bearer);
    expect(j.headers.get("content-type")).toContain("application/json");
    expect(await j.text()).toBe(weeklyJson(report));
    const md = await get("/api/weekly?board=42&format=MD", bearer);
    expect(md.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await md.text()).toBe(weeklyMarkdown(report));
    // The start is fixed: since is refused, on the API and the page.
    const since = await get("/api/weekly?board=42&since=monday", bearer);
    expect([since.status, (await since.json()).error]).toEqual([
      400,
      expect.stringContaining("weekly covers the 7 days"),
    ]);
    expect((await get("/weekly?board=42&since=monday", cookie)).status).toBe(400);
    const bad = await get("/api/weekly?board=bad", bearer);
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'No board matches "bad".' }]);
    expect((await get("/api/weekly?board=42&format=html", bearer)).status).toBe(400);
    expect((await get("/api/weekly?board=42")).status).toBe(401);
  });
});

describe("blocked", () => {
  test("the report links to it; the page, the JSON and the agent text, escaped, with the error shapes", async () => {
    const report = await (await get("/?board=blk&since=7d&history=8w&workingDays=mon-fri", cookie)).text();
    expect(report).toContain(
      '<p class="muted">Blocked time: most in the last 12w, from the history: Status On &lt;Hold&gt;: 3.0 card-days while 1 card was in it · links Jira holds now not checked here. <a href="/blocked?board=blk&amp;workingDays=mon-fri&amp;history=8w">Blocked time by cause</a></p>',
    );
    const page = await get("/blocked?board=42&history=8w&since=7d&workingHours=09:00-17:00", cookie);
    expect(page.status).toBe(200);
    const html = await page.text();
    // Working time is passed on; the window's start does not matter.
    expect(blockedCalls.at(-1)).toMatchObject({ board: ["42"], history: "8w", "working-hours": "09:00-17:00" });
    expect(blockedCalls.at(-1)).not.toHaveProperty("since");
    expect(html).toContain("<h1>Blocked time by cause</h1>");
    expect(html).not.toContain("Download this report"); // it links its own API instead
    expect(html).toContain('<span class="pn">PLAT-88 open</span><span class="pd">71 card-days</span>');
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; &quot;SDK&quot; · now In Progress");
    expect(html).not.toContain("<img");
    expect(html).toContain(
      '<a href="/explain?key=APP-311&amp;board=42&amp;workingHours=09%3A00-17%3A00&amp;history=8w"><code>APP-311</code></a>',
    );
    expect(html).toContain(
      'href="/api/blocked?board=42&amp;workingHours=09%3A00-17%3A00&amp;history=8w&amp;format=text"',
    );
    expect(html).toContain("cut &lt;b&gt;");
    // The cards in the unknown list link to their explain pages too; the blocker of an unknown link does not.
    expect(html).toContain(
      'not counted: <a href="/explain?key=APP-355&amp;board=42&amp;workingHours=09%3A00-17%3A00&amp;history=8w"><code>APP-355</code></a> by PLAT-88.',
    );
    const j = await get("/api/blocked?board=42", bearer);
    expect(j.headers.get("content-type")).toContain("application/json");
    const body = await j.json();
    expect(body).toMatchObject({ schemaVersion: 1, timezone: "UTC", warnings: ["cut <b>"] });
    // JSON keeps Jira text raw.
    expect(body.scopes[0].lines[0].blocker.summary).toBe('<img src=x onerror=alert(1)> "SDK"');
    const text = await get("/api/blocked?board=42&format=text", bearer);
    expect(text.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await text.text()).toBe(`${blockedText([evilBlocked()])}warning cut <b>\n`);
    const bad = await get("/api/blocked?board=bad", bearer);
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'No board matches "bad".' }]);
    expect((await get("/api/blocked?board=42&format=pdf", bearer)).status).toBe(400);
    expect((await get("/api/blocked?board=42")).status).toBe(401);
    const badPage = await get("/blocked?board=bad", cookie);
    expect(badPage.status).toBe(400);
    expect(await badPage.text()).toContain("No board matches");
    expect(blockedHref({})).toBe("/blocked");
    expect(blockedHref({ board: ["42"], since: "7d", "working-days": "mon-fri" })).toBe(
      "/blocked?board=42&workingDays=mon-fri",
    );
  });
});

describe("epics", () => {
  test("the page, the JSON and the agent text, escaped, with the error shapes", async () => {
    const page = await get("/epics?board=42&history=8w&since=7d&stalledDays=3", cookie);
    expect(page.status).toBe(200);
    const html = await page.text();
    // The stalled days are passed on; the window's start does not matter.
    expect(epicsCalls.at(-1)).toMatchObject({ board: ["42"], history: "8w", "stalled-days": "3" });
    expect(epicsCalls.at(-1)).not.toHaveProperty("since");
    expect(html).toContain("<h1>Risk per epic</h1>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; &quot;SDK&quot;");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).toContain(
      '<span class="pd">2 open</span><span class="pt"><b>overdue · 1 card with findings</b></span>',
    );
    expect(html).toContain('Slow: <a href="/explain?key=PAY-21&amp;board=42&amp;history=8w"><code>PAY-21</code></a>');
    expect(html).toContain('href="/api/epics?board=42&amp;stalledDays=3&amp;history=8w&amp;format=text"');
    expect(html).toContain("And 1 more epic (0 with a finding; JSON has all).");
    expect(html).toContain("cut &lt;b&gt;");
    const j = await get("/api/epics?board=42", bearer);
    const body = await j.json();
    expect(body).toMatchObject({ schemaVersion: 1, timezone: "UTC", dueTimeZone: "UTC", warnings: ["cut <b>"] });
    expect(body.scopes[0].epics).toHaveLength(11);
    expect(body.scopes[0].epics[0].summary).toBe('<img src=x onerror=alert(1)> "SDK"');
    const text = await get("/api/epics?board=42&format=text", bearer);
    expect(await text.text()).toBe(`${epicsText([evilEpics()], "UTC")}warning cut <b>\n`);
    const bad = await get("/api/epics?board=bad", bearer);
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'No board matches "bad".' }]);
    expect((await get("/api/epics?board=42&format=pdf", bearer)).status).toBe(400);
    expect((await get("/api/epics?board=42")).status).toBe(401);
    expect((await get("/epics?board=bad", cookie)).status).toBe(400);
    expect(epicsHref({ board: ["42"], since: "7d", "stalled-days": "3" })).toBe("/epics?board=42&stalledDays=3");
  });
});

describe("pace", () => {
  test("the page with its chart and form, the text by default and the JSON, escaped, with the error shapes", async () => {
    const page = await get("/pace?board=42&history=8w&since=7d&workingDays=mon-fri&by=2026-12-31&cards=20,40", cookie);
    expect(page.status).toBe(200);
    const html = await page.text();
    // The questions are passed on as given; the window's start and working time do not matter to it.
    expect(paceCalls.at(-1)).toEqual([
      expect.objectContaining({ board: ["42"], history: "8w" }),
      { by: ["2026-12-31"], cards: ["20", "40"] },
    ]);
    expect(paceCalls.at(-1)![0]).not.toHaveProperty("since");
    expect(paceCalls.at(-1)![0]).not.toHaveProperty("working-days");
    expect(html).toContain("<h1>Pace</h1>");
    expect(html).toContain("&lt;b&gt;Pay&lt;/b&gt;");
    expect(html).not.toContain("<b>Pay");
    expect(html).not.toContain("<script");
    expect(html.match(/<rect [^>]*class="h3"/g)).toHaveLength(12);
    expect(html).toContain('<input type="hidden" name="board" value="42">');
    expect(html).toContain('name="by" value="2026-12-31"');
    expect(html).toContain('href="/api/pace?board=42&amp;history=8w&amp;by=2026-12-31&amp;cards=20&amp;cards=40"');
    expect(html).toContain("cut &lt;b&gt;");
    const text = await get("/api/pace?board=42", bearer);
    expect(text.headers.get("content-type")).toStartWith("text/plain");
    expect(await text.text()).toBe(`${paceText([paceSample({ scopeLabel: "<b>Pay</b>" })], "UTC")}warning cut <b>\n`);
    expect(paceCalls.at(-1)![1]).toEqual({});
    const j = await (await get("/api/pace?board=42&format=json", bearer)).json();
    expect(j).toMatchObject({ schemaVersion: 1, warnings: ["cut <b>"], scopes: [{ done: 41, openCards: 31 }] });
    const bad = await get("/api/pace?board=bad", bearer);
    expect([bad.status, await bad.json()]).toEqual([400, { error: 'No board matches "bad".' }]);
    expect((await get("/api/pace?board=42&format=pdf", bearer)).status).toBe(400);
    expect((await get("/api/pace?board=42")).status).toBe(401);
    expect((await get("/pace?board=bad", cookie)).status).toBe(400);
  });
});
