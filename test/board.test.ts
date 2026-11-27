import { describe, expect, test } from "bun:test";
import type { BoardExtras } from "../src/collect.ts";
import { Painter, strWidth } from "../src/render/ansi.ts";
import { buildBoard, layoutBoard, renderBoards } from "../src/render/board.ts";
import { Viewer } from "../src/tui.ts";
import { sampleReport } from "./sample.ts";

const plain = new Painter("none");
const visible = (s: string): number => strWidth(s.replace(/\x1b\[[0-9;]*m/g, ""));
const extras = (over: Partial<BoardExtras> = {}): BoardExtras => ({ counts: new Map([["board:1", [5, 7, 3, 12]]]), cards: new Map(), warnings: [], ...over });
const cardsOf = (b: ReturnType<typeof buildBoard>, name: string): string[] => b.columns.find((c) => c.name === name)!.cards.map((c) => `${c.kind} ${c.key} ${c.note}`);

describe("board model", () => {
  test("cards go to their column at the end; moves leave a ghost where the card was", () => {
    const b = buildBoard(sampleReport(), "board:1", { extras: extras() });
    expect(b.columns.map((c) => c.name)).toEqual(["To Do", "In Progress", "Review", "Done"]);
    expect(cardsOf(b, "To Do")).toEqual(["added ABC-102 new · Cara Diaz"]);
    expect(cardsOf(b, "In Progress")).toEqual([
      "moved ABC-103 from Review · Assignee, Fix versions, Story Points",
      "gone ABC-101 moved to Review",
      "gone ABC-104 left the board · now Closed",
    ]);
    expect(cardsOf(b, "Review")).toEqual(["moved ABC-101 from In Progress · Due date, Labels, Description · 1 comment", "gone ABC-103 moved to In Progress"]);
    expect(cardsOf(b, "Done")).toEqual([]);
    const moved = b.columns[1]!.cards[0]!;
    expect(moved.back).toBe(true);
    expect(b.columns.map((c) => [c.total, c.added, c.removed, c.changed])).toEqual([
      [5, 1, 0, 0],
      [7, 1, 2, 0],
      [3, 1, 1, 0],
      [12, 0, 0, 0],
    ]);
    expect(b.note).toBeNull();
  });

  test("attention filter keeps only issues that need attention", () => {
    const b = buildBoard(sampleReport(), "board:1", { attentionOnly: true });
    expect(b.columns.flatMap((c) => c.cards.map((x) => x.key))).not.toContain("ABC-104");
  });

  test("--all-cards adds unchanged cards in their column, and counts what is shown", () => {
    const cards = new Map([["board:1", [{ key: "ABC-200", summary: "Old work", url: "u", statusId: "4", status: "Done", statusCategory: "done" as const, assignee: null }]]]);
    const b = buildBoard(sampleReport(), "board:1", { extras: extras({ cards }) });
    expect(cardsOf(b, "Done")).toEqual(["same ABC-200 Unassigned"]);
    expect(b.allCards).toBe(true);
    expect(b.columns.map((c) => c.total)).toEqual([1, 1, 1, 1]);
  });

  test("a scope that is not a board gets one column per status that holds a card", () => {
    const r = sampleReport();
    delete r.scopes[0]!.columns;
    const b = buildBoard(r, "board:1");
    expect(b.byStatus).toBe(true);
    expect(b.note).toBe("Not a board: one column per status.");
    expect(b.columns.map((c) => c.name)).toEqual(["To Do", "In Progress", "Review"]);
  });

  test("scrum boards say what their counts cover", () => {
    const r = sampleReport();
    r.scopes[0]!.boardType = "scrum";
    expect(buildBoard(r, "board:1").note).toContain("open sprints");
  });
});

describe("board layout", () => {
  test("columns side by side, unchanged counts, exact width", () => {
    const b = buildBoard(sampleReport(), "board:1", { extras: extras() });
    const { lines, cards } = layoutBoard(plain, b, { width: 120 });
    expect(lines[0]!.trimEnd()).toMatch(/^To Do\s+5 In Progress\s+7 Review\s+3 Done\s+12$/);
    expect(lines[1]).toMatch(/^\+1\s+\+1 −2\s+\+1 −1\s+no changes/);
    expect(lines.join("\n")).toContain("· 4 unchanged");
    expect(lines.join("\n")).toContain("· 12 unchanged");
    for (const l of lines) expect(visible(l)).toBe(120);
    const abc101 = cards.filter((c) => c.key === "ABC-101");
    expect(abc101.map((c) => [c.kind, c.column])).toEqual([
      ["gone", 1],
      ["moved", 2],
    ]);
    expect(lines[abc101[1]!.line]!.slice(abc101[1]!.x)).toMatch(/^│→ ABC-101/);
  });

  test("the selected issue is highlighted on its card, not on its ghost", () => {
    const b = buildBoard(sampleReport(), "board:1", { extras: extras() });
    const { lines, cards } = layoutBoard(plain, b, { width: 120, selected: "ABC-101" });
    const [ghost, card] = cards.filter((c) => c.key === "ABC-101");
    expect(lines[card!.line]!.slice(card!.x, card!.x + 1)).toBe(">");
    expect(lines[ghost!.line]!.slice(ghost!.x, ghost!.x + 1)).toBe("│");
  });

  test("narrow widths wrap columns into rows of columns", () => {
    const b = buildBoard(sampleReport(), "board:1", { extras: extras() });
    const { lines, cards } = layoutBoard(new Painter("truecolor"), b, { width: 60 });
    for (const l of lines) expect(visible(l)).toBe(60);
    const review = cards.find((c) => c.key === "ABC-101" && c.kind === "moved")!;
    expect(review.x).toBe(0);
    expect(review.line).toBeGreaterThan(cards.find((c) => c.key === "ABC-102")!.line);
  });

  test("renderBoards prints the legend and one board per scope", () => {
    const out = renderBoards(sampleReport(), plain, { width: 120, brief: false, extras: extras() });
    expect(out).toContain("+ new or joined  → moved here  ← moved back  ~ changed  − was here: moved away or left");
    expect(out).toContain("━━ Team board (board 1)");
    expect(out).not.toContain("\x1b");
  });
});

describe("board view in the viewer", () => {
  const viewer = (): Viewer => new Viewer(sampleReport(), plain, { split: null, context: 3, maxRows: 400, mode: "board", extras: extras() });

  test("arrows move between columns and cards; Enter shows the card in the diff view; v goes back", () => {
    const v = viewer();
    let f = v.frame(130, 30);
    expect(f[0]).toContain("[Board]");
    expect(f[29]).toContain("ABC-102  1/4");
    v.handle({ name: "right" });
    expect(v.frame(130, 30)[29]).toContain("ABC-103  2/4");
    v.handle({ name: "right" });
    expect(v.frame(130, 30)[29]).toContain("ABC-101  4/4");
    v.handle({ name: "left" });
    v.handle({ name: "down" });
    expect(v.frame(130, 30)[29]).toContain("ABC-104  3/4");
    v.handle({ name: "enter" });
    f = v.frame(130, 30);
    expect(v.mode).toBe("diff");
    expect(f[0]).toContain("[Diff]");
    expect(f[29]).toContain("ABC-104  4/4");
    v.handle({ name: "v" });
    expect(v.mode).toBe("board");
    expect(v.frame(130, 30)[29]).toContain("ABC-104  3/4");
  });

  test("a click selects a card, a second click opens its changes", () => {
    const v = viewer();
    v.frame(130, 30);
    // Row 0 top bar, row 1 legend, then the board stream: scope rule, blank, column header (3 lines), blank, cards.
    v.handle({ mouse: "click", x: 40, y: 8 });
    expect(v.frame(130, 30)[29]).toContain("ABC-103");
    v.handle({ mouse: "click", x: 40, y: 8 });
    expect(v.mode).toBe("diff");
  });
});
