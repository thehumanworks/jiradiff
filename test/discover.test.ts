import { describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import {
  fieldCatalogListing,
  renderListing,
  statusesListing,
  textTable,
  versionsListing,
  viewsListing,
} from "../src/discover.ts";
import { DEFAULT_EXCLUDE, selectableFields, unknownFieldTokens } from "../src/fields.ts";
import { JiraClient, type FetchLike } from "../src/jira.ts";
import { resolveScopes } from "../src/scope.ts";
import { sameName, squash, suggest } from "../src/suggest.ts";
import { FIELDS } from "./helpers.ts";

function fake(handler: (path: string) => { status?: number; json?: unknown }): JiraClient {
  const fetchFn: FetchLike = async (url) => {
    const r = handler(url.replace("https://x.atlassian.net", ""));
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200 });
  };
  return new JiraClient(
    { baseUrl: "https://x.atlassian.net", email: "e", token: "t" },
    { fetch: fetchFn, sleep: async () => {} },
  );
}

describe("suggestions", () => {
  const boards = ["AI Outreach", "API2", "ARPT", "IR Reporting", "_z Basecamp_KNUC"];
  test("near misses and typos", () => {
    expect(squash("AI-Outreach")).toBe("aioutreach");
    expect(sameName("ai outreach", boards, (b) => [b])).toEqual(["AI Outreach"]);
    expect(suggest("outreech", boards, (b) => [b])).toEqual(["AI Outreach"]);
    expect(suggest("reporting", boards, (b) => [b])).toEqual(["IR Reporting"]);
    expect(suggest("aiot", ["AIOUT", "ARPT", "GIT"], (b) => [b])).toEqual(["AIOUT"]);
    expect(suggest("zzzz", boards, (b) => [b])).toEqual([]);
  });
});

describe("tables and listings", () => {
  test("textTable aligns, caps widths and leaves the last column unpadded", () => {
    expect(
      textTable(
        ["Id", "Name"],
        [
          ["1", "Alpha"],
          ["22", "A very long board name"],
        ],
        [0, 10],
      ),
    ).toBe("Id  Name\n1   Alpha\n22  A very lo…");
  });

  test("renderListing in text, Markdown and JSON", () => {
    const l = {
      title: "2 things",
      columns: ["A", "B"],
      rows: [["x", "y|z"]],
      data: [{ a: 1 }],
      empty: "none",
      hint: "Use it",
    };
    expect(renderListing(l, "text")).toBe("2 things\n\nA  B\nx  y|z\n\nUse it");
    expect(renderListing(l, "markdown")).toBe("## 2 things\n\n| A | B |\n| --- | --- |\n| x | y\\|z |\n\nUse it");
    expect(JSON.parse(renderListing(l, "json"))).toEqual([{ a: 1 }]);
    expect(renderListing({ ...l, rows: [] }, "text")).toContain("none");
    // Names from Jira: no escapes, line breaks or hidden text; in Markdown no link or HTML.
    const evil = { ...l, rows: [["a\x1b[2J\x1b]8;;https://evil\x07b\u202e", "c\r\n## d [e](https://evil) <i>"]] };
    expect(renderListing(evil, "text")).toContain("\nab  c ## d [e](https://evil) <i>\n");
    // A cut does not split an emoji in two.
    expect(textTable(["A"], [["a😀bcd"]], [3])).toBe("A\na…");
    expect(renderListing(evil, "markdown")).toContain("| ab | c ## d \\[e\\](https://evil) \\<i\\> |");
  });

  test("field catalogue includes changelog-only and pseudo-fields and marks default-hidden ones", async () => {
    const client = fake(() => ({
      json: FIELDS.map((f) => ({
        id: f.id,
        name: f.name,
        custom: f.custom,
        schema: { type: f.schemaType, custom: f.schemaCustom },
      })),
    }));
    const l = await fieldCatalogListing(client, { defaultExclude: DEFAULT_EXCLUDE });
    const byName = Object.fromEntries(l.rows.map((r) => [r[0], r]));
    expect(byName["Due date"]).toEqual(["Due date", "duedate", "@dates", "date", "system"]);
    expect(byName["Rank"]![4]).toBe("custom, hidden by default");
    expect(byName["Link"]![4]).toBe("changelog only");
    expect(byName["scope"]![4]).toBe("pseudo-field");
    const due = await fieldCatalogListing(client, { name: "due", defaultExclude: DEFAULT_EXCLUDE });
    expect(due.rows.map((r) => r[0])).toEqual(["Due date"]);
  });

  test("versions: open by default, --all for everything", async () => {
    const client = fake(() => ({
      json: [
        { id: "1", name: "AIOUT", released: false, archived: false, releaseDate: "2026-12-23" },
        { id: "2", name: "Old", released: true, archived: false },
        { id: "3", name: "Gone", released: false, archived: true },
      ],
    }));
    expect((await versionsListing(client, { projects: ["squad"], all: false })).rows).toEqual([
      ["SQUAD", "1", "AIOUT", "open", "", "2026-12-23"],
    ]);
    expect((await versionsListing(client, { projects: ["SQUAD"], all: true })).rows.map((r) => r[3])).toEqual([
      "open",
      "archived",
      "released",
    ]);
  });

  test("statuses of a project are merged across issue types", async () => {
    const st = (id: string, name: string, cat: string) => ({ id, name, statusCategory: { key: cat } });
    const client = fake(() => ({
      json: [
        { name: "Story", statuses: [st("1", "To Do", "new"), st("3", "Done", "done")] },
        { name: "Bug", statuses: [st("1", "To Do", "new")] },
      ],
    }));
    const l = await statusesListing(client, { projects: ["SQUAD"] });
    expect(l.rows).toEqual([
      ["1", "To Do", "To Do", "Story, Bug"],
      ["3", "Done", "Done", "Story"],
    ]);
  });

  test("views without a config file say where to put one", () => {
    const l = viewsListing({}, null, "/nowhere/jiradiff.json");
    expect(l.title).toBe("No config file found");
    expect(l.empty).toContain("/nowhere/jiradiff.json");
    const withViews = viewsListing(
      { defaultView: "daily", views: { daily: { boards: [42], since: "24h", ignoreBots: true } } },
      "/x/jiradiff.json",
    );
    expect(withViews.rows).toEqual([["daily", "yes", "boards 42", "24h", "no bots"]]);
  });
});

describe("resolving names", () => {
  const boardConfig = {
    id: 1733,
    name: "AI Outreach",
    type: "kanban",
    filter: { id: "16112" },
    columnConfig: { columns: [] },
  };
  const handler = (path: string) => {
    if (path.startsWith("/rest/agile/1.0/board?") && path.includes("name="))
      return { json: { values: [], isLast: true } };
    if (path.startsWith("/rest/agile/1.0/board?"))
      return {
        json: {
          values: [
            { id: 1733, name: "AI Outreach", type: "kanban" },
            { id: 1202, name: "API2", type: "kanban" },
          ],
          isLast: true,
        },
      };
    if (path.startsWith("/rest/agile/1.0/board/1733/configuration")) return { json: boardConfig };
    if (path.startsWith("/rest/agile/1.0/board/1733/project")) return { json: { values: [{ key: "SQUAD" }] } };
    if (path.startsWith("/rest/api/3/filter/16112"))
      return { json: { name: "AIOUT", jql: "project in (SQUAD) AND fixVersion = AIOUT" } };
    if (path.startsWith("/rest/api/3/project/FEATURESQUAD") || path.startsWith("/rest/api/3/project/FEATURE"))
      return { status: 404 };
    if (path.startsWith("/rest/api/3/project/search"))
      return { json: { values: [{ id: "13030", key: "SQUAD", name: "FEATURE SQUAD" }], isLast: true } };
    return { status: 404 };
  };

  test("a board name that differs only in spaces or punctuation resolves", async () => {
    const [scope] = await resolveScopes(fake(handler), { boards: ["ai-outreach"], projects: [], jqls: [] });
    expect(scope!.id).toBe("board:1733");
  });

  test("a typo fails with a suggestion", async () => {
    await expect(resolveScopes(fake(handler), { boards: ["outreech"], projects: [], jqls: [] })).rejects.toThrow(
      'No board matches "outreech". Did you mean: AI Outreach (1733)?',
    );
  });

  test("a project can be given by name", async () => {
    const [scope] = await resolveScopes(fake(handler), { boards: [], projects: ["feature squad"], jqls: [] });
    expect(scope).toMatchObject({ id: "project:SQUAD", label: "FEATURE SQUAD" });
  });
});

describe("unknown field tokens", () => {
  const known = selectableFields(FIELDS);
  test("typos get suggestions; valid names, ids, globs, groups and pseudo-fields pass", () => {
    expect(
      unknownFieldTokens(["duedate", "Due date", "cf[10016]", "Date-In*", "@people", "@all", "comment", "Link"], known),
    ).toEqual([]);
    expect(unknownFieldTokens(["duedat"], known)).toEqual([{ token: "duedat", suggestions: ["Due date (duedate)"] }]);
    expect(unknownFieldTokens(["@peple"], known)).toEqual([{ token: "@peple", suggestions: ["@people"] }]);
    expect(unknownFieldTokens(["Nothing*"], known)[0]!.token).toBe("Nothing*");
  });
});

describe("cli usage errors", () => {
  test("lookups that need an argument explain it, with exit code 2", async () => {
    const err = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await main(["versions"])).toBe(2);
      expect(String(err.mock.calls[0]![0])).toContain("versions needs a project: jiradiff versions -p <key>");
      expect(await main(["users"])).toBe(2);
      // Everything on stderr is cleaned for the terminal: warnings and errors quote Jira text.
      expect(await main(["non\x1b[2Jsense\u202e"])).toBe(2);
      expect(String(err.mock.calls.at(-2)![0])).toContain('Unknown command "nonsense".');
      // The words people try for the web view point to it.
      expect(await main(["web"])).toBe(2);
      expect(String(err.mock.calls.at(-2)![0])).toContain("For the web view in your browser, run: jiradiff serve");
      // Like MCP, the command line refuses a limit below 1 (before asking Jira).
      expect(await main(["--board", "42", "--max-issues", "0"])).toBe(2);
      expect(String(err.mock.calls.at(-2)![0])).toContain('--max-issues needs a whole number of at least 1, got "0".');
      // flow and explain take -o visual (not a diff format) and refuse the diff's formats themselves.
      expect(await main(["flow", "-b", "42", "-o", "md"])).toBe(2);
      expect(String(err.mock.calls.at(-2)![0])).toContain("flow prints text, visual or json");
      expect(await main(["flow", "-b", "42", "--history", "0", "-o", "visual"])).toBe(2);
      expect(String(err.mock.calls.at(-2)![0])).toContain("flow draws the history, and --history is 0");
    } finally {
      err.mockRestore();
    }
  });

  test("each word people try for the web view or the terminal viewer points to serve or ui", async () => {
    const words: Record<string, string> = {
      web: "serve",
      webview: "serve",
      "Web-View": "serve",
      browser: "serve",
      server: "serve",
      html: "serve",
      http: "serve",
      app: "serve",
      www: "serve",
      site: "serve",
      tui: "ui",
      viewer: "ui",
      interactive: "ui",
      terminal: "ui",
    };
    const err = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const [word, command] of Object.entries(words)) {
        err.mockClear();
        expect(await main([word])).toBe(2);
        expect([word, err.mock.calls.join("")]).toEqual([
          word,
          expect.stringContaining(`run: jiradiff ${command}${command === "ui" ? "." : " "}`),
        ]);
      }
    } finally {
      err.mockRestore();
    }
  });

  test("views reads the config file given with --config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "jiradiff-"));
    const path = join(dir, "c.json");
    writeFileSync(path, JSON.stringify({ views: { squad: { boards: ["API2"] } } }));
    const out = spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      expect(await main(["views", "--config", path])).toBe(0);
      expect(String(out.mock.calls[0]![0])).toContain("squad");
    } finally {
      out.mockRestore();
    }
  });
});
