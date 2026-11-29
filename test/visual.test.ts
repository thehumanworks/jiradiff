import { describe, expect, spyOn, test } from "bun:test";
import { main } from "../src/cli.ts";
import { Painter, detectDepth, detectTheme, sanitize, strWidth, to256, wrapSegs } from "../src/render/ansi.ts";
import { issueView, renderVisual, textRows } from "../src/render/visual.ts";
import { lineOps, wordEmphasis } from "../src/textdiff.ts";
import { Viewer, browserCommands, isWsl, openUrl, parseKeys } from "../src/tui.ts";
import type { CardExplanation } from "../src/explain.ts";
import { dueSample, sampleExplanation } from "./explain-sample.ts";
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
  test("sanitize removes escape sequences and control characters", () => {
    expect(sanitize("\x1b[31mred\x1b[0m\x07 \x1b]52;c;aGk=\x07ok\tz")).toBe("red ok  z");
    expect(sanitize("a\r\nb", true)).toBe("a b");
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

  test("Jira text cannot send escape sequences to the terminal", () => {
    const r = sampleReport();
    r.issues[0]!.summary = "Evil \x1b]52;c;aGk=\x07title \x1b[2J";
    r.issues[0]!.changes[0]!.to = "Done\x1b[31m";
    const out = renderVisual(r, plain, opts);
    expect(out).not.toContain("\x1b");
    expect(out).toContain("Evil title");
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
