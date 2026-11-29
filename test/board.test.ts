import { describe, expect, test } from "bun:test";
import type { BoardExtras } from "../src/collect.ts";
import { Painter, strWidth } from "../src/render/ansi.ts";
import { buildBoard, layoutBoard, renderBoards } from "../src/render/board.ts";
import { Viewer } from "../src/tui.ts";
import type { IssueRecord } from "../src/types.ts";
import { H, T0, STATUSES, hist, human, issue, statusItem } from "./helpers.ts";
import { sampleReport } from "./sample.ts";

const plain = new Painter("none");
const visible = (s: string): number => strWidth(s.replace(/\x1b\[[0-9;]*m/g, ""));
const extras = (over: Partial<BoardExtras> = {}): BoardExtras => ({
  counts: new Map([["board:1", [5, 7, 3, 12]]]),
  cards: new Map(),
  warnings: [],
  ...over,
});
const cardsOf = (b: ReturnType<typeof buildBoard>, name: string): string[] =>
  b.columns.find((c) => c.name === name)!.cards.map((c) => `${c.kind} ${c.key} ${c.note}`);

describe("board model", () => {
  test("cards go to their column at the end; moves leave a ghost where the card was", () => {
    const b = buildBoard(sampleReport(), "board:1", { extras: extras() });
    expect(b.columns.map((c) => c.name)).toEqual(["To Do", "In Progress", "Review", "Done"]);
    expect(cardsOf(b, "To Do")).toEqual(["added ABC-102 new · Cara Diaz"]);
    expect(cardsOf(b, "In Progress")).toEqual([
      "moved ABC-103 6d 4h in column Review · Assignee, Fix versions, Story Points",
      "gone ABC-101 moved to Review",
      "gone ABC-104 left the board · now Closed",
    ]);
    expect(cardsOf(b, "Review")).toEqual([
      "moved ABC-101 3d 6h in column In Progress · Due date, Labels, Description · 1 comment",
      "gone ABC-103 moved to In Progress",
    ]);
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
    const cards = new Map([
      [
        "board:1",
        [
          {
            key: "ABC-200",
            summary: "Old work",
            url: "u",
            statusId: "4",
            status: "Done",
            statusCategory: "done" as const,
            assignee: null,
          },
        ],
      ],
    ]);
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
    // A moved card shows how long it was in its start status before it first left it (not the board column's 3d 6h).
    expect(cardsOf(b, "Review")[0]).toBe(
      "moved ABC-101 3d 4h in status In Progress · Due date, Labels, Description · 1 comment",
    );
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
    expect(lines[0]!.trimEnd()).toMatch(/^To Do\s+5 {3}In Progress\s+7 {3}Review\s+3 {3}Done\s+12$/);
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
    // The move's two columns are in different rows of columns: two plain cards, no arrow.
    const ghost = cards.find((c) => c.key === "ABC-101" && c.kind === "gone")!;
    expect(ghost.line).not.toBe(review.line);
    expect(lines.join("\n")).not.toMatch(/[▶◀]/);
  });

  test("a move's ghost and card share a row, with an arrow from the ghost (before) to the card (after)", () => {
    const b = buildBoard(sampleReport(), "board:1", { extras: extras() });
    const { lines, cards } = layoutBoard(plain, b, { width: 120 });
    const pos = (key: string, kind: string) => cards.find((c) => c.key === key && c.kind === kind)!;
    // Forward: In Progress → Review. The ghost is on the left, the arrow points right.
    expect(pos("ABC-101", "gone").line).toBe(pos("ABC-101", "moved").line);
    expect(lines[pos("ABC-101", "moved").line]).toMatch(/│− ABC-101 +──▶│→ ABC-101/);
    // Back: Review → In Progress. The card is on the left, the arrow points left.
    expect(pos("ABC-103", "gone").line).toBe(pos("ABC-103", "moved").line);
    expect(lines[pos("ABC-103", "moved").line]).toMatch(/│← ABC-103 +!2 ◀──│− ABC-103/);
    // A column the moves leave free takes its next card on the same row.
    expect(pos("ABC-102", "added").line).toBe(pos("ABC-103", "moved").line);
    // Cards come column by column, top to bottom.
    expect(cards.map((c) => `${c.column} ${c.key} ${c.kind}`)).toEqual([
      "0 ABC-102 added",
      "1 ABC-103 moved",
      "1 ABC-101 gone",
      "1 ABC-104 gone",
      "2 ABC-103 gone",
      "2 ABC-101 moved",
    ]);
  });

  test("long moves run through the columns between; moves that share no column share a row", () => {
    const mv = (n: number, from: string, to: string): IssueRecord =>
      issue({
        id: String(n),
        key: `ABC-${n}`,
        summary: `Move ${n}`,
        url: `u${n}`,
        status: STATUSES.find((s) => s.id === to)!,
        histories: [hist(T0 + H, [statusItem(from, to)], human("Ann"))],
      });
    // ABC-120 goes to Closed, a status on no column: the arrow ends in "Not on the board".
    const r = sampleReport([
      mv(110, "1", "4"),
      mv(111, "1", "2"),
      mv(112, "3", "4"),
      mv(113, "4", "1"),
      mv(120, "2", "6"),
    ]);
    const b = buildBoard(r, "board:1", { extras: extras() });
    const { lines, cards } = layoutBoard(plain, b, { width: 120 });
    const line = (key: string): string => lines[cards.find((c) => c.key === key && c.kind === "moved")!.line]!;
    expect(line("ABC-110")).toMatch(/^│− ABC-110 +─{30,}▶│→ ABC-110 *$/);
    expect(line("ABC-113")).toMatch(/^│← ABC-113 +(!1 )?◀─{30,}│− ABC-113 *$/);
    expect(line("ABC-111")).toBe(line("ABC-112"));
    expect(line("ABC-111")).toMatch(/^│− ABC-111 +──▶│→ ABC-111 +│− ABC-112 +──▶│→ ABC-112 *$/);
    const wide = layoutBoard(plain, b, { width: 150 });
    expect(wide.lines[wide.cards.find((c) => c.key === "ABC-120" && c.kind === "moved")!.line]).toMatch(
      /│− ABC-120 +─{30,}▶│→ ABC-120 *$/,
    );
    expect(b.columns.at(-1)!.cards.find((c) => c.key === "ABC-120")!.move).toEqual({
      from: "In Progress",
      to: "Not on the board",
    });
    for (const w of [60, 90, 120, 200]) {
      for (const l of layoutBoard(new Painter("truecolor"), b, { width: w }).lines) expect(visible(l)).toBe(w);
    }
  });

  test("the selected card's arrow is highlighted", () => {
    const p = new Painter("truecolor");
    const b = buildBoard(sampleReport(), "board:1", { extras: extras() });
    const { lines, cards } = layoutBoard(p, b, { width: 120, selected: "ABC-101" });
    const row = (key: string): string => lines[cards.find((c) => c.key === key && c.kind === "moved")!.line]!;
    expect(row("ABC-101")).toContain(p.paint("──", "attn"));
    expect(row("ABC-103")).toContain(p.paint("──", "before"));
    expect(row("ABC-103")).not.toContain(p.paint("──", "attn"));
  });

  test("renderBoards prints the legend and one board per scope", () => {
    const out = renderBoards(sampleReport(), plain, { width: 120, brief: false, extras: extras() });
    expect(out).toContain(
      "+ new or joined  → moved here  ← moved back  ~ changed  − was here: moved away or left  ─▶ move  !n needs attention",
    );
    expect(out).toContain("━━ Team board (board 1)");
    expect(out).not.toContain("\x1b");
  });
});

describe("board view in the viewer", () => {
  const viewer = (): Viewer =>
    new Viewer(sampleReport(), plain, { split: null, context: 3, maxRows: 400, mode: "board", extras: extras() });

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
    // Row 0 top bar, row 1 legend, then the board stream: the risk summary (3 lines), blank, scope rule, blank, column header (3 lines), blank, cards.
    v.handle({ mouse: "click", x: 40, y: 12 });
    expect(v.frame(130, 30)[29]).toContain("ABC-103");
    v.handle({ mouse: "click", x: 40, y: 12 });
    expect(v.mode).toBe("diff");
  });
});
