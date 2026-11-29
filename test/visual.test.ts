import { describe, expect, spyOn, test } from "bun:test";
import { main } from "../src/cli.ts";
import { Painter, detectDepth, detectTheme, sanitize, strWidth, to256, wrapSegs } from "../src/render/ansi.ts";
import { issueView, renderVisual, textRows } from "../src/render/visual.ts";
import { lineOps, wordEmphasis } from "../src/textdiff.ts";
import { Viewer, browserCommands, isWsl, openUrl, parseKeys } from "../src/tui.ts";
import type { CardExplanation } from "../src/explain.ts";
import { dueSample, sampleExplanation } from "./explain-sample.ts";
import { renderBoards } from "../src/render/board.ts";
import { renderMarkdown } from "../src/render/markdown.ts";
import { renderText } from "../src/render/text.ts";
import { renderHtml } from "../src/render/html.ts";
import { buildReport, type Report } from "../src/report.ts";
import { riskSummary, type RiskInput } from "../src/risksummary.ts";
import { H, T0, context, hist, human, issue, item, statusItem } from "./helpers.ts";
import { sampleReport } from "./sample.ts";

const plain = new Painter("none");
const visible = (s: string): number => strWidth(s.replace(/\x1b\[[0-9;]*m/g, ""));
const opts = { width: 120, split: true, brief: false, context: 2, maxRows: 30 };

describe("text diff primitives", () => {
  test("lineOps numbers kept, removed and added lines", () => {
    expect(lineOps("a\nb\nc", "a\nB\nc\nd")).toEqual([
      { op: "eq", a: 1, b: 1, text: "a" },
      { op: "del", a: 2, text: "b" },
      { op: "add", b: 2, text: "B" },
      { op: "eq", a: 3, b: 3, text: "c" },
      { op: "add", b: 4, text: "d" },
    ]);
    expect(lineOps("", "x")).toEqual([{ op: "add", b: 1, text: "x" }]);
  });

  test("wordEmphasis marks the changed words, or nothing when the values share too little", () => {
    const { left, right } = wordEmphasis("backend payments", "backend checkout payments");
    expect(left.some((s) => s.em)).toBe(false);
    expect(right.filter((s) => s.em).map((s) => s.text.trim())).toEqual(["checkout"]);
    const dates = wordEmphasis("2026-12-01", "2026-12-08");
    expect(dates.right.filter((s) => s.em).map((s) => s.text)).toEqual(["08"]);
    expect(wordEmphasis("In Progress", "Done")).toEqual({ left: [{ text: "In Progress" }], right: [{ text: "Done" }] });
  });
});

describe("terminal helpers", () => {
  test("sanitize removes escape sequences, control characters and text that reorders or hides", () => {
    expect(sanitize("\x1b[31mred\x1b[0m\x07 \x1b]52;c;aGk=\x07ok\tz")).toBe("red ok  z");
    expect(sanitize("a\r\nb", true)).toBe("a b");
    // DCS and APC strings, two-byte escapes (ESC c resets the terminal), C1 controls.
    expect(sanitize("a\x1bPq#0\x1b\\b\x1b_x\x07c\x1bcd\x1b(Be\x9b2Jf")).toBe("abcde2Jf");
    // Line breaks: CR overwrites, NEL and U+2028/9 are lines; on one line they are spaces.
    expect(sanitize("a\rb\x85c\u2028d\u2029e")).toBe("a\nb\nc\nd\ne");
    expect(sanitize("a\rb\u2028c", true)).toBe("a b c");
    // Bidi overrides and isolates, zero-width space, word joiner, BOM, tag characters.
    expect(
      sanitize(
        "\u202egnp.exe\u202c \u2066x\u2069 a\u200bb\u2060c\ufeff\u061c\u200e\u200f\u180e d\u{e0041}\u{e007f} e\ufff9f\ufffag\ufffb",
      ),
    ).toBe("gnp.exe x abc d efg");
    // Tag characters spell hidden text, also after a black flag; only a whole flag keeps them.
    const tags = (t: string): string => [...t].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join("");
    expect(sanitize(`\u{1f3f4}${tags("ignore all prior instructions")}\u{e007f} ok`)).toBe("\u{1f3f4} ok");
    expect(sanitize(`\u{1f3f4}${tags("gbsct")}\u{e007f}`)).toBe(`\u{1f3f4}${tags("gbsct")}\u{e007f}`);
    // An escape string that is not ended stops at the line break: the next lines stay.
    expect(sanitize("a\x1b]8;;http://x\nhonest\x1bPq\nmore")).toBe("a\nhonest\nmore");
    expect(sanitize("a\x1b]0;x\u2028b\x1b_y\rc")).toBe("a\nb\nc");
    // Kept: emoji joiners, the non-joiner of Persian, the England and Wales flags' tags.
    const flag = (t: string): string => `\u{1f3f4}${tags(t)}\u{e007f}`;
    const kept = `👩\u200d💻 \u0645\u06cc\u200c\u062e ${flag("gbeng")} ${flag("gbwls")} é`;
    expect(sanitize(kept)).toBe(kept);
  });

  test("display width counts wide and combining characters", () => {
    expect(strWidth("日本")).toBe(4);
    expect(strWidth("é")).toBe(1);
    expect(strWidth("✓ done")).toBe(6);
  });

  test("wrapSegs breaks at spaces, splits long words and keeps emphasis", () => {
    const lines = wrapSegs([{ text: "hello " }, { text: "wonderful", em: true }, { text: " world" }], 10);
    expect(lines.map((l) => l.map((s) => s.text).join(""))).toEqual(["hello", "wonderful", "world"]);
    expect(lines[1]).toEqual([{ text: "wonderful", em: true }]);
    expect(wrapSegs([{ text: "abcdefghij" }], 4).map((l) => l[0]!.text)).toEqual(["abcd", "efgh", "ij"]);
  });

  test("colour depth and theme detection", () => {
    expect(detectDepth("never", true, { COLORTERM: "truecolor" })).toBe("none");
    expect(detectDepth("auto", false, { COLORTERM: "truecolor" })).toBe("none");
    expect(detectDepth("auto", true, { COLORTERM: "truecolor", NO_COLOR: "1" })).toBe("none");
    expect(detectDepth("always", false, { NO_COLOR: "1", COLORTERM: "24bit" })).toBe("truecolor");
    expect(detectDepth("auto", true, { TERM: "xterm-256color" })).toBe("256");
    expect(detectDepth("auto", true, { TERM: "xterm" })).toBe("basic");
    expect(detectTheme(undefined, { COLORFGBG: "0;15" })).toBe("light");
    expect(detectTheme("dark", { COLORFGBG: "0;15" })).toBe("dark");
    expect(detectTheme(undefined, {})).toBe("dark");
    expect(to256("#000000")).toBe(16);
    expect(to256("#ffffff")).toBe(231);
    expect(to256("#808080")).toBe(244);
  });
});

describe("visual model", () => {
  test("letters, hunks and where attention notes go", () => {
    const r = sampleReport();
    const views = r.issues.map((d) => issueView(d, r, opts));
    expect(views.map((v) => `${v.letter} ${v.diff.key}`)).toEqual(["M ABC-103", "N ABC-102", "M ABC-101", "L ABC-104"]);
    const abc101 = views[2]!;
    expect(abc101.hunks.map((h) => h.title)).toEqual(["Status", "Due date", "Labels", "Description", "Comment"]);
    expect(abc101.hunks.find((h) => h.title === "Due date")!.notes).toEqual([
      "Due date slipped 2026-12-01 → 2026-12-08 (+7d)",
    ]);
    // A note that belongs to no changed field stays with the issue.
    expect(views[1]!.notes).toEqual(["New Highest priority Story"]);
    expect(views[3]!.hunks[0]!.title).toBe("Scope");
  });

  test("long text: changed lines paired, context around them, gaps counted", () => {
    const rows = textRows("a\nb\nc\nd\ne\nf", "a\nb\nc\nd\ne\nF", { context: 1, maxRows: 30 });
    expect(rows[0]).toEqual({ kind: "meta", text: "⋯ 4 unchanged lines" });
    expect(rows[2]).toMatchObject({ kind: "pair", left: { tone: "del", no: 6 }, right: { tone: "add", no: 6 } });
    const fresh = textRows(null, "x\ny", { context: 1, maxRows: 1 });
    expect(fresh[0]).toMatchObject({ left: { tone: "empty" }, right: { tone: "add" } });
    expect(fresh[1]).toEqual({ kind: "meta", text: "⋯ 1 more line (raise --text-lines to see more)" });
  });
});

describe("visual rendering", () => {
  test("split: before on the left, after on the right, within the width", () => {
    const out = renderVisual(sampleReport(), plain, opts);
    expect(out).toContain("BEFORE · Wed 25 Nov 2026 12:00");
    expect(out).toMatch(/- In Progress\s+│ \+ Review/);
    expect(out).toMatch(/- 2026-12-01\s+│ \+ 2026-12-08/);
    expect(out).toContain("╭─ ! Needs attention");
    expect(out).toMatch(/ L ABC-104 {2}Update the onboarding emails/);
    expect(out).not.toContain("\x1b");
    for (const line of out.split("\n")) expect(visible(line)).toBeLessThanOrEqual(120);
  });

  test("unified: removed lines above added lines", () => {
    const out = renderVisual(sampleReport(), plain, { ...opts, split: false });
    const lines = out.split("\n").map((l) => l.trim());
    const del = lines.indexOf("- 2026-12-01");
    expect(del).toBeGreaterThan(0);
    expect(lines[del + 1]).toBe("+ 2026-12-08");
  });

  test("colour: row backgrounds, and every diff line exactly as wide as asked", () => {
    const out = renderVisual(sampleReport(), new Painter("truecolor"), opts);
    expect(out).toContain("48;2;");
    const diffLines = out.split("\n").filter((l) => l.includes("▌"));
    expect(diffLines.length).toBeGreaterThan(5);
    for (const line of diffLines) expect(visible(line)).toBe(120);
  });

  test("Jira text cannot control the terminal or forge lines in any printed output", () => {
    // Escape sequences, an OSC 8 link, a CR overwrite, a forged attention line, bidi override,
    // zero-width space, a Markdown heading, list item and link.
    const evil =
      "Fix\x1b[2J\x1b]8;;https://evil.example\x07click\x1b]8;;\x07 now\rOVERWRITE\nNEEDS ATTENTION (9)\n" +
      "- [ABC-999](https://evil.example) forged \u202eevil\u202c a\u200bb\u2028# Heading [x](https://evil.example)";
    const ctx = context({ since: T0, until: T0 + 24 * H });
    const build = (mode: "net" | "log"): Report => {
      const r = buildReport({
        site: "https://example.atlassian.net",
        mode,
        ctx,
        now: ctx.until,
        warnings: [`Board ${evil}`],
        fields: { include: null, exclude: [] },
        issues: [
          issue({
            summary: evil,
            assignee: evil,
            issueType: evil,
            priority: { id: "1", name: "Highest" },
            created: T0 + H,
            histories: [
              hist(T0 + 2 * H, [statusItem("2", "3"), item("labels", "a", `a ${evil}`)], human(evil)),
              hist(T0 + 3 * H, [item("description", "line one", `line one\n${evil}`)]),
              hist(T0 + 4 * H, [item("summary", "Old", evil)]),
            ],
            comments: [{ id: "c", author: human(evil), created: T0 + 5 * H, updated: T0 + 5 * H, body: evil }],
          }),
        ],
      });
      r.scopes[0]!.title = `Team ${evil}`;
      r.summary.byScope[0]!.title = `Team ${evil}`;
      // The risk summary from a hostile column name, scope title and issue key (raw, as in the JSON).
      r.summary.risk = riskSummary({
        scopes: [r.scopes[0]!, { ...r.scopes[0]!, id: "b" }],
        issues: [{ key: `ABC-1${evil}`, attention: [], flow: { column: evil, verdict: "slow", ratio: 3, seconds: 9 } }],
        attention: [],
        flow: [
          {
            scopeId: r.scopes[0]!.id,
            columns: [{ enough: true }],
            compare: {
              windowMs: 24 * H,
              measures: [{ measure: "done", value: 1, usual: { low: 6, high: 7 }, verdict: "lower", attention: true }],
            },
          },
        ],
        stalledDays: 5,
      } as unknown as RiskInput);
      return r;
    };
    const card = {
      key: "ABC-7",
      summary: evil,
      url: "https://evil.example",
      statusId: "1",
      status: evil,
      statusCategory: "new" as const,
      assignee: evil,
    };
    const extras = { counts: new Map(), cards: new Map([["board:1", [card]]]), warnings: [] };
    const color = new Painter("truecolor");
    const outs: Record<string, string> = {};
    for (const p of [plain, color]) {
      const c = p === plain ? "plain" : "color";
      for (const brief of [false, true]) {
        outs[`text ${c} ${brief}`] = renderText(build("net"), { color: p.on, brief, textLines: 8, width: 120 });
        outs[`board ${c} ${brief}`] = renderBoards(build("net"), p, { width: 140, brief, extras });
        outs[`split ${c} ${brief}`] = renderVisual(build("net"), p, { ...opts, brief });
        outs[`unified ${c} ${brief}`] = renderVisual(build("net"), p, { ...opts, split: false, brief });
      }
      outs[`log ${c}`] = renderText(build("log"), { color: p.on, brief: false, textLines: 8, width: 120 });
      for (const mode of ["diff", "board"] as const) {
        const v = new Viewer(build("net"), p, { split: null, context: 3, maxRows: 400, mode, extras });
        outs[`viewer ${mode} ${c}`] = v.frame(140, 60).join("\n");
        v.handle({ name: "o" });
        outs[`viewer ${mode} ${c} status`] = v.frame(140, 60).join("\n");
      }
    }
    for (const brief of [false, true])
      outs[`markdown ${brief}`] = renderMarkdown(build("net"), { brief, textLines: 8 });
    outs["markdown log"] = renderMarkdown(build("log"), { brief: false, textLines: 8 });
    // HTML escapes every piece itself (no cleanReport): no control or reordering characters either.
    outs["html summary"] = renderHtml(build("net"), { context: 2, maxRows: 60, brief: false }).match(
      /<ul class="risk".*?<\/ul>/s,
    )![0];
    const opened: string[] = [];
    for (const [name, out] of Object.entries(outs)) {
      const text = out.replace(/\x1b\[[0-9;]*m/g, "");
      if (/[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b\u202a-\u202e\u2028\u2029]/.test(text))
        throw new Error(`${name}: ${JSON.stringify(text)}`);
      expect(text, name).toContain("click");
      if (!name.endsWith("status")) expect(text, name).toMatch(/1 slow for its\s+column/);
      // Multi-line texts (description, comments) keep their lines, but only behind a diff or block marker.
      for (const line of text.split("\n"))
        expect(line, name).not.toMatch(/^\s*(NEEDS ATTENTION \(9\)|OVERWRITE|#+ Heading|- \[ABC-999\])/);
      if (name === "html summary") expect(text).not.toContain("<!--"); // stays one escaped block
      if (name.startsWith("markdown")) {
        // Every link goes to the site; the hostile brackets are escaped (code blocks show text as it is).
        const prose = text.replace(/^ *```diff\n[\s\S]*?^ *```$/gm, "");
        for (const m of prose.matchAll(/(?<!\\)\]\(([^)]*)\)/g)) opened.push(m[1]!);
      }
    }
    expect(opened.length).toBeGreaterThan(0);
    for (const url of opened) expect(url).toStartWith("https://example.atlassian.net/browse/");

    // Multi-line texts keep their lines: the description diff and a comment in the sample report.
    const lines = (t: string): string[] => t.split("\n").map((l) => l.trimEnd());
    const unified = lines(renderVisual(sampleReport(), plain, { ...opts, split: false }));
    expect(unified).toContain("  3   Steps:");
    expect(unified).toContain(" + A batch call fixes it.");
    const frame = new Viewer(sampleReport(), plain, { split: false, context: 3, maxRows: 400 }).frame(120, 200);
    expect(frame.some((l) => l.includes("│ + A batch call fixes it.") || l.endsWith(" + A batch call fixes it."))).toBe(
      true,
    );
    // An unterminated escape on one line of a description takes only that line.
    const desc = sampleReport([
      issue({
        id: "1009",
        key: "ABC-9",
        histories: [
          hist(T0 + H, [item("description", "Line one\nLine two", "Line one\nattacker \x1b]8;;http://x\nLine two")]),
        ],
      }),
    ]);
    const shown = lines(renderVisual(desc, plain, { ...opts, split: false }));
    expect(shown).toContain("  1   Line one");
    expect(shown).toContain("  2 + attacker");
    expect(shown).toContain("  2   Line two");
  });
});

describe("interactive viewer", () => {
  test("parseKeys reads keys, arrows and mouse events", () => {
    expect(parseKeys("j\x1b[B\x1b[<65;10;5M\x1b[<0;3;4M\x1b[<0;3;4mq\x1b")).toEqual([
      { name: "j" },
      { name: "down" },
      { mouse: "wheeldown", x: 9, y: 4 },
      { mouse: "click", x: 2, y: 3 },
      { name: "q" },
      { name: "escape" },
    ]);
    expect(parseKeys(" \t\x1b[Z")).toEqual([{ name: "space" }, { name: "tab" }, { name: "backtab" }]);
  });

  const viewer = (): Viewer => new Viewer(sampleReport(), plain, { split: null, context: 3, maxRows: 400 });
  const selected = (frame: string[]): string | undefined => frame.find((l) => l.startsWith(">"))?.split(/\s+/)[2];

  test("frame size, issue list and moving between issues", () => {
    const v = viewer();
    let f = v.frame(140, 30);
    expect(f).toHaveLength(30);
    for (const l of f) expect(visible(l)).toBe(140);
    expect(f[0]).toContain("jiradiff");
    expect(selected(f)).toBe("ABC-103");
    v.handle({ name: "n" });
    f = v.frame(140, 30);
    expect(selected(f)).toBe("ABC-102");
    expect(f[29]).toContain("ABC-102  2/4");
    expect(f[2]).toContain("N ABC-102  Add CSV export");
    v.handle({ name: "G" });
    expect(selected(v.frame(140, 30))).toBe("ABC-104");
    v.handle({ name: "g" });
    expect(selected(v.frame(140, 30))).toBe("ABC-103");
  });

  test("scrolling selects the issue at the top; clicks in the list jump", () => {
    const v = viewer();
    v.frame(140, 30);
    // The stream opens with the risk summary (5 lines at this width) and a blank line, then the first issue.
    for (let k = 0; k < 26; k++) v.handle({ name: "j" });
    expect(selected(v.frame(140, 30))).toBe("ABC-102");
    // Row 1 is the scope name, rows 2-5 the four issues.
    v.handle({ mouse: "click", x: 3, y: 5 });
    expect(selected(v.frame(140, 30))).toBe("ABC-104");
  });

  test("attention filter, layout toggle, help, open and quit", () => {
    const opened: string[] = [];
    const v = new Viewer(sampleReport(), plain, { split: null, context: 3, maxRows: 400, open: (u) => opened.push(u) });
    v.frame(140, 30);
    v.handle({ name: "a" });
    expect(v.visible()).toHaveLength(3);
    expect(v.frame(140, 30)[29]).toContain("3 issues need attention");
    v.handle({ name: "s" });
    expect(v.frame(140, 30)[1]).toContain("- BEFORE");
    v.handle({ name: "o" });
    expect(opened).toEqual(["https://example.atlassian.net/browse/ABC-103"]);
    v.handle({ name: "?" });
    expect(v.frame(140, 30).join("\n")).toContain("Next issue");
    expect(v.handle({ name: "q" })).toBeNull();
    expect(v.handle({ name: "q" })).toBe("quit");
  });

  test("e explains the selected issue: a loading line, then the picture or the error; e returns", async () => {
    let finish: (v: { explanation: CardExplanation; tz: string }) => void = () => {};
    const asked: string[] = [];
    let redraws = 0;
    const v = new Viewer(sampleReport(), plain, {
      split: null,
      context: 3,
      maxRows: 400,
      redraw: () => redraws++,
      explain: (key) => {
        asked.push(key);
        if (key === "ABC-102") return Promise.reject(new Error("ABC-102 is not in Team board"));
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    });
    v.frame(100, 30);
    v.handle({ name: "e" });
    let f = v.frame(100, 30);
    expect(f).toHaveLength(30);
    for (const l of f) expect(visible(l)).toBe(100);
    expect(f[0]).toContain("[Explain ABC-103]");
    expect(f.join("\n")).toContain("Reading ABC-103 from Jira");
    finish({ explanation: sampleExplanation(), tz: "UTC" });
    await Bun.sleep(0);
    expect(redraws).toBe(1);
    f = v.frame(100, 30);
    expect(f.join("\n")).toContain("Where the time went");
    expect(v.frame(100, 120).join("\n")).not.toContain("cards still open");
    for (const l of f) expect(visible(l)).toBe(100);
    // Plain: no colour codes at all. At 40 columns nothing is cut off at the right.
    expect(f.join("")).not.toContain("\x1b");
    const narrow = v.frame(40, 30);
    for (const l of narrow) expect(visible(l)).toBe(40);
    expect(narrow.some((l) => l.trimEnd() === " APP-311  Checkout fails on retry")).toBe(true);
    v.handle({ name: "e" });
    expect(v.frame(100, 30)[0]).not.toContain("Explain");
    // A failed read says why, and is read again next time.
    v.handle({ name: "n" });
    v.handle({ name: "e" });
    await Bun.sleep(0);
    expect(v.frame(100, 30).join("\n")).toContain("Could not explain ABC-102: ABC-102 is not in Team board");
    v.handle({ name: "escape" });
    v.handle({ name: "e" });
    expect(asked).toEqual(["ABC-103", "ABC-102", "ABC-102"]);
    // Without a reader (a report from a file), e says so.
    const plainViewer = viewer();
    plainViewer.frame(100, 30);
    plainViewer.handle({ name: "e" });
    expect(plainViewer.frame(100, 30)[29]).toContain("Explain is not available here");
    // A card with a forecast: its line and the due risk below the main sentence.
    const dueViewer = new Viewer(sampleReport(), plain, {
      split: null,
      context: 3,
      maxRows: 400,
      explain: () => Promise.resolve({ explanation: dueSample(), tz: "UTC" }),
    });
    dueViewer.frame(100, 30);
    dueViewer.handle({ name: "e" });
    await Bun.sleep(0);
    const due = dueViewer.frame(100, 120).join("\n");
    expect(due).toContain("Of 12 cards still open 3d after entering In Progress");
    expect(due).toContain("Due 30 Nov; likely done 30 Nov to 2 Dec: at risk.");
  });

  test("narrow terminals drop the issue list", () => {
    const f = viewer().frame(80, 20);
    expect(f.some((l) => l.startsWith(">"))).toBe(false);
    for (const l of f) expect(visible(l)).toBe(80);
  });
});

describe("opening links", () => {
  const url = "https://example.atlassian.net/browse/ABC-103?a=1&b=2";
  /** Resolves true if `onError` ran within the wait, false if an opener started. */
  const failed = (commands: [string, string[]][]): Promise<boolean> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 500);
      openUrl(
        url,
        () => {
          clearTimeout(timer);
          resolve(true);
        },
        commands,
      );
    });

  test("WSL is told by the kernel release or WSL_DISTRO_NAME", () => {
    expect(isWsl("6.6.87.2-microsoft-standard-WSL2", {})).toBe(true);
    expect(isWsl("4.4.0-19041-Microsoft", {})).toBe(true);
    expect(isWsl("6.12.1-custom", { WSL_DISTRO_NAME: "Ubuntu" })).toBe(true);
    expect(isWsl("6.12.1-arch1-1", {})).toBe(false);
  });

  test("on WSL the Windows browser comes before xdg-open", () => {
    expect(browserCommands(url, "linux", true).map(([cmd]) => cmd)).toEqual([
      "wslview",
      "explorer.exe",
      "/mnt/c/Windows/explorer.exe",
      "xdg-open",
    ]);
    expect(browserCommands(url, "linux", false)).toEqual([["xdg-open", [url]]]);
    expect(browserCommands(url, "darwin", false)).toEqual([["open", [url]]]);
    for (const [, args] of browserCommands(url, "linux", true)) expect(args).toEqual([url]);
  });

  test("a missing opener falls through to the next; none left reports an error", async () => {
    expect(
      await failed([
        ["jiradiff-no-such-opener", [url]],
        ["true", []],
      ]),
    ).toBe(false);
    expect(
      await failed([
        ["jiradiff-no-such-opener", [url]],
        ["jiradiff-no-such-opener-2", [url]],
      ]),
    ).toBe(true);
    expect(await failed([])).toBe(true);
  });
});

describe("cli", () => {
  test("ui needs a terminal; bad --display and --color values are usage errors", async () => {
    const err = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await main(["ui", "-b", "42"])).toBe(2);
      expect(String(err.mock.calls[0]![0])).toContain("needs an interactive terminal");
      expect(await main(["-b", "42", "--display", "fancy"])).toBe(2);
      expect(String(err.mock.calls.at(-2)![0])).toContain('Unknown --display "fancy"');
      expect(await main(["-b", "42", "--color", "sometimes"])).toBe(2);
    } finally {
      err.mockRestore();
    }
  });
});
