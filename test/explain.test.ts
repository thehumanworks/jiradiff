import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { main } from "../src/cli.ts";
import { explainCard, explainJson, explainText, MAIN_SHARE } from "../src/explain.ts";
import { Painter, strWidth } from "../src/render/ansi.ts";
import { renderExplainPage } from "../src/render/explainhtml.ts";
import {
  type CardTimeline,
  cardTimeline,
  cellSize,
  cellsOf,
  DONE_TAIL,
  dueTone,
  emptyNote,
  explainView,
  forecastLines,
  heatOf,
  heatOfColumn,
  mainSentence,
} from "../src/render/timeline.ts";
import { baseline } from "../src/flow.ts";
import type { IssueRecord } from "../src/types.ts";
import {
  alex,
  app311,
  assign,
  base,
  D,
  dueSample,
  flag,
  history,
  jo,
  link,
  sam,
  sampleExplanation,
  statuses,
  t,
  UNTIL,
} from "./explain-sample.ts";
import { BOARD, H, hist, human, issue, item, STATUSES, statusItem } from "./helpers.ts";

const explain = (card: IssueRecord, until = UNTIL) =>
  explainCard(card, base(), BOARD.columns, until, statuses, { scopeLabel: "Team board" });

describe("explainCard", () => {
  test("the design's example: columns against the baseline, conditions with who and when, a move back", () => {
    const e = explain(app311());
    expect(e.cycle).toMatchObject({
      from: t("2026-11-13T09:10:00Z"),
      startedAt: t("2026-11-13T12:00:00Z"),
      startedBy: "Sam Lee",
      doneAt: null,
      elapsedSeconds: 357 * 3600,
    });
    expect(e.columns.map((c) => [c.column, c.visits, c.seconds / 3600, c.verdict])).toEqual([
      ["To Do", 1, 170 / 60, null],
      ["In Progress", 2, 138 + 32 / 60, "usual"],
      ["Review", 2, 218 + 28 / 60, "slow"],
    ]);
    // Column spans are the visits; shares are of the time since the start, so To Do has none.
    expect(e.columns[2]!.spans).toEqual([
      [t("2026-11-17T14:02:00Z"), t("2026-11-21T16:30:00Z")],
      [t("2026-11-23T09:00:00Z"), UNTIL],
    ]);
    expect(e.columns[0]!.share).toBeNull();
    expect(e.columns[1]!.share! + e.columns[2]!.share!).toBeCloseTo(1, 9);
    expect(e.conditions.map((c) => [c.kind, c.blocker, c.seconds / 3600])).toEqual([
      ["flagged", undefined, 196],
      ["blocked_link", "APP-290", 144],
      ["unassigned", undefined, 13],
    ]);
    expect(e.conditions[0]!.periods).toEqual([
      {
        setAt: t("2026-11-18T10:00:00Z"),
        clearedAt: t("2026-11-26T14:00:00Z"),
        setBy: "Jo Park",
        clearedBy: "Jo Park",
        span: [t("2026-11-18T10:00:00Z"), t("2026-11-26T14:00:00Z")],
        seconds: 196 * 3600,
      },
    ]);
    // Unassigned since creation: its span starts with the cycle, its time counts from the start.
    expect(e.conditions[2]!.periods[0]).toMatchObject({ setAt: null, setBy: null, clearedBy: "Jo Park" });
    expect(e.main).toMatchObject({ kind: "condition", condition: "flagged", seconds: 196 * 3600 });
    expect(e.verdict).toEqual({ column: "Review", kind: "slow" });
    expect(e.movesBack).toEqual([{ at: t("2026-11-21T16:30:00Z"), from: "Review", to: "In Progress", by: "Alex Kim" }]);
    expect(e.lastActivity).toMatchObject({ kind: "comment", by: "Jo Park", secondsAgo: (42 * 3600) as number });
    expect(e.now).toEqual({
      statusSince: t("2026-11-23T09:00:00Z"),
      statusSeconds: 5 * 24 * 3600,
      statusBy: "Sam Lee",
      columnSince: t("2026-11-23T09:00:00Z"),
      columnSeconds: 5 * 24 * 3600,
      columnBy: "Sam Lee",
      status: "Review",
      column: "Review",
    });
    expect(e.unknown).toEqual(["blocker APP-290 status not read", "reasons outside Jira not recorded"]);
  });

  test("golden: the text format for agents", () => {
    expect(explainText(explain(app311()))).toBe(GOLDEN);
  });

  test("the main condition needs 40% of the elapsed time; below it, the column with most time", () => {
    const start = UNTIL - 10 * H;
    const card = (flagHours: number) =>
      issue({
        key: "APP-1",
        created: start - H,
        status: statuses.get("2")!,
        histories: [hist(start, [statusItem("1", "2")]), hist(UNTIL - flagHours * 3600_000, [flag(true)], jo)],
      });
    expect(MAIN_SHARE).toBe(0.4);
    const at = explain(card(4));
    expect(at.main).toEqual({ kind: "condition", condition: "flagged", seconds: 4 * 3600, share: 0.4 });
    const below = explain(card(4 - 1 / 60));
    expect(below.main).toEqual({ kind: "column", column: "In Progress", seconds: 10 * 3600, share: 1 });
    // Printed shares are rounded down, so the text never shows 40% for a share below the rule.
    expect(explainText(below)).toContain(
      "main none | no single condition; most time in In Progress (0d 10h = 100% of elapsed)",
    );
    expect(explainText(below)).toContain("  flagged | 0d 3h | 39% |");
    expect(explainText(at)).toContain("main flagged 0d 4h = 40% of elapsed");
  });

  test("overlapping conditions: shares add up to more than 100%, and the text says so", () => {
    // Moved to Blocked, flagged and unassigned at once, for the whole time since the start.
    const start = UNTIL - 10 * H;
    const e = explain(
      issue({
        key: "APP-2",
        created: start - H,
        assignee: null,
        status: statuses.get("5")!,
        histories: [hist(start, [statusItem("1", "5"), flag(true)], jo)],
      }),
    );
    expect(e.conditions.map((c) => [c.kind, c.share])).toEqual([
      ["flagged", 1],
      ["blocked_status", 1],
      ["unassigned", 1],
    ]);
    expect(e.conditions[1]!.periods[0]).toMatchObject({ status: "Blocked", setBy: "Jo Park" });
    const text = explainText(e);
    expect(text).toContain("main flagged 0d 10h = 100% of elapsed (conditions overlap; shares can exceed 100%)");
    expect(text).toContain(
      "conditions: kind | total | share | from-to | who (conditions overlap; shares can exceed 100%)",
    );
  });

  test("a reopened card: only the current cycle counts", () => {
    const c0 = UNTIL - 30 * D;
    const reopened = UNTIL - 5 * D;
    const e = explain(
      issue({
        key: "APP-3",
        created: c0,
        status: statuses.get("2")!,
        histories: [
          hist(c0 + D, [statusItem("1", "2")]),
          hist(c0 + 2 * D, [flag(true)], jo),
          hist(c0 + 3 * D, [flag(false)], jo),
          hist(c0 + 4 * D, [statusItem("2", "4")]),
          hist(reopened, [statusItem("4", "2")], alex),
        ],
      }),
    );
    expect(e.cycle).toMatchObject({
      from: c0 + 4 * D,
      reopenedAt: reopened,
      reopenedBy: "Alex Kim",
      startedAt: reopened,
      elapsedSeconds: 5 * 24 * 3600,
    });
    expect(e.conditions).toEqual([]); // the flag was in the earlier cycle
    // The stay in Done before the reopening belongs to the earlier cycle.
    expect(e.columns.map((c) => [c.column, c.visits, c.seconds / 3600])).toEqual([["In Progress", 1, 120]]);
    expect(e.movesBack.map((m) => [m.from, m.to])).toEqual([["Done", "In Progress"]]);
    expect(explainText(e)).toContain(`| reopened ${new Date(reopened).toISOString().slice(0, 16)}Z by Alex Kim`);
  });

  test("a changelog gap: times are lower bounds and the gap is listed as unknown", () => {
    const c0 = UNTIL - 10 * D;
    const e = explain(
      issue({
        key: "APP-4",
        created: c0,
        status: statuses.get("3")!,
        histories: [hist(c0 + D, [statusItem("1", "2")]), hist(c0 + 3 * D, [statusItem("5", "3")])],
      }),
    );
    expect(e.columns.every((c) => !c.complete)).toBe(true);
    expect(e.columns.find((c) => c.column === "Review")!.verdict).toBe("unknown");
    expect(e.unknown).toContain(
      `changelog gap before ${new Date(c0 + 3 * D).toISOString().slice(0, 16)}Z: some column times unknown`,
    );
    expect(explainText(e)).toContain("  Review | 1 | >=7d 0h | 77% | 1d 5h-1d 16h | unknown");
  });

  test("without a creation time, the cycle starts at the first change, never after the start", () => {
    // Found by the property test: a gap hid the In Progress stay, so the cycle began after the start.
    const e = explain(
      issue({
        key: "APP-5",
        created: 0,
        status: statuses.get("2")!,
        histories: [hist(UNTIL - 2 * H, [statusItem("1", "2")]), hist(UNTIL - H, [statusItem("1", "2")])],
      }),
    );
    expect(e.cycle).toMatchObject({ from: UNTIL - 2 * H, startedAt: UNTIL - 2 * H, elapsedSeconds: 2 * 3600 });
    expect(e.unknown).toContain("creation time unknown");
  });

  test("a past --until: the status then, not now", () => {
    // Before the first move the card was in To Do, though it is in Review now.
    const e = explain(app311(), t("2026-11-13T11:00:00Z"));
    expect(e.now).toMatchObject({ status: "To Do", column: "To Do", statusSince: t("2026-11-13T09:10:00Z") });
    expect(e.cycle).toMatchObject({ startedAt: null, doneAt: null });
    expect(e.assignee).toBeNull();
  });

  test("status and column since apart: both are printed", () => {
    const e = explain(
      issue({
        key: "APP-6",
        created: UNTIL - 6 * D,
        status: statuses.get("5")!,
        histories: [
          hist(UNTIL - 5 * D, [statusItem("1", "2")], sam),
          hist(UNTIL - D, [statusItem("2", "5")], jo), // Blocked is in the In Progress column
        ],
      }),
    );
    expect(explainText(e)).toContain(
      "now Blocked since 2026-11-27T09:00Z (1d 0h) moved by Jo Park | column In Progress since 2026-11-23T09:00Z (5d 0h) moved by Sam Lee\n",
    );
  });

  test("several blockers: a union row, which the main-condition rule uses", () => {
    const start = UNTIL - 10 * H;
    const e = explain(
      issue({
        key: "APP-7",
        created: start - H,
        status: statuses.get("2")!,
        histories: [
          hist(start, [statusItem("1", "2"), link("APP-8", true)], sam),
          hist(start + 4 * H, [link("APP-9", true)], jo),
          hist(start + 6 * H, [link("APP-8", false)], jo),
          hist(start + 8 * H, [link("APP-9", false)], alex),
        ],
      }),
    );
    expect(e.conditions.map((c) => [c.blocker ?? (c.any ? "any" : ""), c.seconds / 3600])).toEqual([
      ["any", 8],
      ["APP-8", 6],
      ["APP-9", 4],
    ]);
    expect(e.main).toMatchObject({ kind: "condition", condition: "blocked_link", any: true, seconds: 8 * 3600 });
    const text = explainText(e);
    expect(text).toContain("main blocked_link (any) 0d 8h = 80% of elapsed");
    expect(text).toContain(
      "  blocked_link (any) | 0d 8h | 80% | 2026-11-27T23:00Z-2026-11-28T07:00Z | added by Sam Lee; removed by Alex Kim\n",
    );
    expect(text).toContain("unknown blocker APP-8 status not read; blocker APP-9 status not read;");
  });

  test("--history 0: the verdict says no history was read; a condition with no time is not listed", () => {
    const start = UNTIL - 10 * H;
    const card = issue({
      key: "APP-10",
      created: start - H,
      assignee: "Ann",
      status: statuses.get("2")!,
      // Unassigned only before the start: no time in the elapsed time, so no row.
      histories: [hist(start, [statusItem("1", "2"), assign(null, "Ann")])],
    });
    const e = explainCard(card, baseline([], BOARD, UNTIL, { statuses, since: UNTIL }), BOARD.columns, UNTIL, statuses);
    const text = explainText(e);
    expect(text).toContain("verdict unknown | In Progress 0d 10h; no history read\n");
    expect(text).toContain("baseline none");
    expect(text).toContain("conditions none\n");
  });

  test("Jira text cannot break the format: no escapes, no control characters, no extra lines", () => {
    const evil = "a\x1b[2Jb\x07c\u2028d\u0085e|f\x0bg\x0ch\ri\nj\u2029k\x1b]0;title\x07";
    const bad = human(`Eve\u2028unknown forged\x1b[31m`);
    const card = app311();
    const e = explain({
      ...card,
      summary: evil,
      histories: [...card.histories, hist(t("2026-11-27T09:00:00Z"), [flag(true)], bad)],
    });
    const text = explainText(e);
    expect(text).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    const lines = text.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/);
    expect(lines).toHaveLength(GOLDEN.split("\n").length);
    expect(lines[0]).toBe("card APP-311 | abc d e f g h i j k | Bug | High | assignee Sam Lee");
    expect(text).toContain("set by Eve unknown forged");
  });

  test("JSON: ISO times in the zone, spans as pairs, shares rounded", () => {
    const j = JSON.parse(explainJson(explain(app311()), "UTC", ["w"]));
    expect(j).toMatchObject({ schemaVersion: 1, timezone: "UTC", key: "APP-311", warnings: ["w"] });
    expect(j.cycle.startedAt).toBe("2026-11-13T12:00:00+00:00");
    expect(j.columns[2].spans[1]).toEqual(["2026-11-23T09:00:00+00:00", "2026-11-28T09:00:00+00:00"]);
    expect(j.conditions[0].share).toBe(0.549);
    expect(j.conditions[0].periods[0].span[0]).toBe("2026-11-18T10:00:00+00:00");
    expect(j.forecast).toBeUndefined();
  });
});

describe("the picture: timeline, terminal and HTML", () => {
  const plain = new Painter("none");
  const lengths = (tl: CardTimeline): number =>
    [...tl.visits, ...tl.gaps].reduce((sum, x) => sum + (x.end - x.start), 0);

  test("visits in time order with the move back; visits and gaps add up to the axis, also with a gap", () => {
    const tl = cardTimeline(sampleExplanation())!;
    expect(tl.visits.map((v) => [v.column, v.back, v.heat])).toEqual([
      ["To Do", false, 0],
      ["In Progress", false, 3],
      ["Review", false, 4],
      ["In Progress", true, 3],
      ["Review", false, 4],
    ]);
    expect(tl.visits[3]).toMatchObject({ backFrom: "Review", backBy: "Alex Kim" });
    expect(tl.visits[4]!.open).toBe(true);
    expect(tl.gaps).toEqual([]);
    expect(lengths(tl)).toBe(tl.to - tl.from);
    // A gap in the changelog: the time before the move into Review is in no known column.
    const c0 = UNTIL - 10 * D;
    const gapped = explain(
      issue({
        key: "APP-4",
        created: c0,
        status: statuses.get("3")!,
        histories: [hist(c0 + D, [statusItem("1", "2")]), hist(c0 + 3 * D, [statusItem("5", "3")])],
      }),
    );
    const g = cardTimeline(gapped)!;
    expect(g.gaps).toEqual([{ start: c0 + D, end: c0 + 3 * D }]);
    expect(lengths(g)).toBe(g.to - g.from);
    expect(explainView(gapped, plain, { width: 80, tz: "UTC" }).join("\n")).toContain("Not recorded");
  });

  test("terminal: fits 60 to 160 columns, no colour codes without colour, heat glyphs and the slow mark", () => {
    const e = sampleExplanation();
    for (const width of [60, 80, 100, 160]) {
      const lines = explainView(e, plain, { width, tz: "UTC" });
      for (const l of lines) expect(strWidth(l)).toBeLessThanOrEqual(width);
      const text = lines.join("\n");
      expect(text).not.toContain("\x1b");
      expect(text).toContain("8d 4h of the 14d 21h elapsed were while flagged (54%).");
      expect(text).toMatch(/^Review +[ █]+ +9d 2h +61% slow$/m);
      expect(text).toMatch(/^In Progress +▓+ +◀▓+ +5d 18h +38%$/m);
      if (width >= 100) expect(text).toContain("◀ moved back Sat 21 Nov 16:30: Review → In Progress by Alex Kim");
    }
    // The forecast and the due risk: below the main sentence, only with a forecast, the risk toned.
    expect(explainView(e, plain, { width: 80, tz: "UTC" }).join("\n")).not.toMatch(/cards still open|^Due /m);
    const due = explainView(dueSample(), plain, { width: 120, tz: "UTC" });
    const main = due.indexOf(mainSentence(dueSample()));
    expect(due.slice(main + 1, main + 3)).toEqual([
      "Of 12 cards still open 3d after entering In Progress, half were done by 30 Nov and about 85% by 2 Dec.",
      "Due 30 Nov; likely done 30 Nov to 2 Dec: at risk.",
    ]);
    const toned = explainView(dueSample(), new Painter("truecolor"), { width: 100, tz: "UTC" });
    expect(toned.find((l) => l.includes("Due 30 Nov"))).toContain("\x1b[");
    expect((["overdue", "likely_late", "at_risk", "on_track", "unknown"] as const).map(dueTone)).toEqual([
      "strong",
      "strong",
      "medium",
      "plain",
      "plain",
    ]);
    const none = dueSample();
    expect(
      forecastLines(
        {
          ...none,
          forecast: {
            ...none.forecast!,
            method: "none",
            note: "too few",
            due: { ...none.forecast!.due!, risk: "unknown" },
          },
        },
        "UTC",
      ),
    ).toEqual({
      forecast: "No forecast: too few.",
      due: { text: "Due 30 Nov; no forecast: risk unknown.", label: "risk unknown", tone: "plain" },
    });
    // Jira text in a column name cannot reach the terminal as an escape sequence.
    const evil = { ...e, columns: e.columns.map((c) => ({ ...c, column: `${c.column}\x1b[2J\x1b]0;x\x07` })) };
    const shown = explainView(evil, plain, { width: 100, tz: "UTC" }).join("\n");
    expect(shown).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    expect(shown).toContain("Review");
    // With colour: blocks in the heat colours, in either theme.
    const light = explainView(e, new Painter("truecolor", "light"), { width: 100, tz: "UTC" }).join("\n");
    expect(light).toContain("\x1b[38;2;156;47;0m█");
  });

  test("heat steps at their bounds; columns that are not in progress are grey whatever their share", () => {
    expect([0, 0.0999, 0.1, 0.2499, 0.25, 0.4999, 0.5, 1].map(heatOf)).toEqual([0, 1, 2, 2, 3, 3, 4, 4]);
    expect(heatOf(null)).toBe(0);
    expect(heatOfColumn({ verdict: null, share: 1 })).toBe(0);
    expect(heatOfColumn({ verdict: "usual", share: 0.5 })).toBe(4);
    // The smallest round cell that fits: 15 days in 30 cells is 12 hours; 10 hours in 20 cells is 30 minutes.
    expect(cellSize(15 * D, 30)).toBe(12 * H);
    expect(cellSize(15 * D, 29)).toBe(16 * H);
    expect(cellSize(10 * H, 20)).toBe(H / 2);
    expect(cellsOf(0, 0, 0, H, 5)).toEqual([0, 1]); // at least one cell
    expect(cellsOf(9 * H, 12 * H, 0, H, 5)).toEqual([4, 5]); // within the axis
  });

  test("exact cells: one bar and one condition band; the zone is named", () => {
    // To Do for 1h, In Progress for 10h10m (a third of a cell past 20 cells: rounded down, not up), then
    // Review for 50m; flagged from 5h20m to 9h on the axis: 24 cells of 30 minutes.
    const start = UNTIL - 11 * H;
    const e = explain(
      issue({
        key: "APP-40",
        created: start - H,
        status: statuses.get("3")!,
        histories: [
          hist(start, [statusItem("1", "2")], sam),
          hist(start + 4 * H + 20 * 60_000, [flag(true)], jo),
          hist(start + 8 * H, [flag(false)], jo),
          hist(start + 10 * H + 10 * 60_000, [statusItem("2", "3")], sam),
        ],
      }),
    );
    const lines = explainView(e, plain, { width: 60, tz: "Europe/Berlin" });
    expect(lines).toContain("Where the time went");
    expect(lines.join("\n")).toContain("· 1 cell = 30m · Europe/Berlin");
    const strip = (label: string): string => lines.find((l) => l.startsWith(label))!.slice(12, 12 + 24);
    expect(strip("To Do")).toBe(`··${" ".repeat(22)}`);
    expect(strip("In Progress")).toBe(`  ${"█".repeat(20)}  `);
    expect(strip("Review")).toBe(`${" ".repeat(22)}░░`);
    // Flagged from 5h20m on the axis, two thirds into cell 10: the band starts at cell 11.
    expect(strip("Flagged")).toBe(`${" ".repeat(11)}${"━".repeat(7)}${" ".repeat(6)}`);
  });

  test("a reopened card: the axis starts at the reopening, and says so; no known time is 'not recorded'", () => {
    const c0 = UNTIL - 30 * D;
    const reopened = UNTIL - 5 * D;
    const e = explain(
      issue({
        key: "APP-3",
        created: c0,
        status: statuses.get("2")!,
        histories: [
          hist(c0 + D, [statusItem("1", "2")]),
          hist(c0 + 4 * D, [statusItem("2", "4")]),
          hist(reopened, [statusItem("4", "2")], alex),
        ],
      }),
    );
    const tl = cardTimeline(e)!;
    expect([tl.from, tl.to, tl.reopenedAt, tl.gaps]).toEqual([reopened, UNTIL, reopened, []]);
    const text = explainView(e, plain, { width: 100, tz: "UTC" }).join("\n");
    expect(text).toContain("Reopened Mon 23 Nov 09:00: the axis starts there.");
    expect(text).not.toContain("Not recorded");
    expect(text).toContain("No column moves recorded since the reopening");
  });

  test("a done card: the axis ends shortly after the done; Done is grey", () => {
    const d0 = UNTIL - 40 * D;
    const e = explain(
      issue({
        key: "APP-9",
        created: d0,
        status: statuses.get("4")!,
        histories: [hist(d0 + D, [statusItem("1", "2")]), hist(d0 + 5 * D, [statusItem("2", "4")])],
      }),
    );
    const tl = cardTimeline(e)!;
    expect(tl.doneAt).toBe(d0 + 5 * D);
    expect(tl.to).toBe(d0 + 5 * D + 5 * D * DONE_TAIL);
    expect(tl.visits.at(-1)).toMatchObject({ column: "Done", heat: 0, open: true, seconds: 35 * 24 * 3600 });
    expect(lengths(tl)).toBe(tl.to - tl.from);
    // Found by the property test: done from the creation, then a move after the tail; nothing past the axis.
    const late = explainCard(
      issue({
        key: "APP-8",
        created: UNTIL - 10 * D,
        status: statuses.get("6")!,
        histories: [hist(UNTIL - 10 * D + H + 1, [statusItem("4", "6")])],
      }),
      base(),
      undefined,
      UNTIL,
      statuses,
    );
    const lt = cardTimeline(late)!;
    expect([lt.to - lt.from, lt.gaps, lt.visits.map((v) => v.column)]).toEqual([H, [], ["Done"]]);
  });

  test("thirty short visits: one ◀ per run of cells, three moved-back lines, a shortened path", () => {
    const s0 = UNTIL - 2 * D;
    const hs = [hist(s0, [statusItem("1", "2")], sam)];
    for (let i = 1; i <= 30; i++)
      hs.push(hist(s0 + i * 600_000, [i % 2 ? statusItem("2", "3") : statusItem("3", "2")], alex));
    const e = explain(issue({ key: "APP-30", created: s0 - H, status: statuses.get("2")!, histories: hs }));
    for (const width of [60, 100]) {
      const lines = explainView(e, plain, { width, tz: "UTC" });
      for (const l of lines) expect(strWidth(l)).toBeLessThanOrEqual(width);
      const text = lines.join("\n");
      expect(text.match(/◀ moved back \w{3} /g)).toHaveLength(3);
      expect(text).toContain("and 12 more moves back");
      expect(text).toContain("… 20 more …");
      // More visits than cells: one ◀ for the run, the rest a solid block.
      expect(lines.find((l) => l.startsWith("In Progress"))).toMatch(/^In Progress +█?◀█{10,} /);
    }
    // Runs of cells: a move back in a cell an earlier visit drew gets no ◀ (the first run), and
    // each later run after a Review stay gets its own.
    const r0 = UNTIL - 11 * H;
    const runs = explain(
      issue({
        key: "APP-31",
        created: r0 - H,
        status: statuses.get("2")!,
        histories: [
          hist(r0, [statusItem("1", "2")], sam),
          hist(r0 + 5 * 60_000, [statusItem("2", "3")], sam),
          hist(r0 + 10 * 60_000, [statusItem("3", "2")], alex),
          hist(r0 + 3 * H, [statusItem("2", "3")], sam),
          hist(r0 + 5 * H, [statusItem("3", "2")], alex),
          hist(r0 + 7 * H, [statusItem("2", "3")], sam),
          hist(r0 + 9 * H, [statusItem("3", "2")], alex),
        ],
      }),
    );
    const rl = explainView(runs, plain, { width: 60, tz: "UTC" });
    expect(rl.join("\n")).toContain("· 1 cell = 30m ·");
    expect(rl.find((l) => l.startsWith("In Progress"))!.slice(12, 36)).toBe("  ██████    ◀███    ◀███");
  });

  test("the main line: a gap with elapsed time is said, not 'no elapsed time'", () => {
    const e = sampleExplanation();
    expect(mainSentence({ ...e, main: null })).toBe(
      "No column time recorded in the 14d 21h elapsed: the changelog has a gap.",
    );
    expect(mainSentence({ ...e, main: null, cycle: { ...e.cycle, elapsedSeconds: 0 } })).toBe(
      "No elapsed time yet in this cycle.",
    );
  });

  test("a card that never moved, and one with no stay, say so", () => {
    const still = explain(issue({ key: "APP-20", created: UNTIL - 2 * D, status: statuses.get("1")!, histories: [] }));
    expect(emptyNote(still, cardTimeline(still))).toBe(
      "No column moves recorded in this cycle: APP-20 has been in To Do all along.",
    );
    const nowhere = explain(
      issue({ key: "APP-21", created: UNTIL - 2 * D, status: statuses.get("6")!, histories: [] }),
    );
    const text = explainView(nowhere, plain, { width: 80, tz: "UTC" }).join("\n");
    expect(text).toContain("No column stays recorded for APP-21 in this cycle");
    expect(renderExplainPage(nowhere, { tz: "UTC" })).toContain("No column stays recorded for APP-21");
  });

  test("HTML: every Jira text is escaped, in text, titles and labels", () => {
    const evil = `<img src=x onerror=alert(1)>"'&`;
    const card = app311();
    const e = explain({
      ...card,
      summary: evil,
      histories: [...card.histories, hist(t("2026-11-27T09:00:00Z"), [flag(true)], human(evil))],
    });
    const page = renderExplainPage(
      { ...e, scopeLabel: evil },
      { tz: "UTC", warnings: [evil], reportHref: `/?x="><b>` },
    );
    expect(page).not.toContain("<img");
    expect(page).not.toContain('"><b>');
    expect(page).toContain("&lt;img src=x onerror=alert(1)&gt;&quot;&#39;&amp;");
    expect(page).not.toMatch(/<script|style="/);
    // The column name in the path list and the bars' titles; a javascript: link to Jira is no link.
    const cols = renderExplainPage(
      { ...e, url: "javascript:alert(1)", columns: e.columns.map((c) => ({ ...c, column: `<b>${c.column}</b>` })) },
      { tz: "UTC" },
    );
    expect(cols).toContain('<span class="pn">&lt;b&gt;Review&lt;/b&gt;</span>');
    expect(cols).not.toContain("<b>");
    expect(cols).not.toContain("javascript:");
    expect(cols).not.toContain("Open in Jira");
    // A past until: the page names the time, not "now".
    const past = renderExplainPage(sampleExplanation(), { tz: "UTC", asNow: false });
    expect(past).not.toMatch(/→ now|to now|Now in/);
    expect(past).toContain("At Sat 28 Nov 09:00 in Review for 5d");
    expect(past).toContain("Times in UTC");
    // The forecast: absent without one; with one, a hostile column name inside the phrase is escaped.
    expect(renderExplainPage(sampleExplanation(), { tz: "UTC" })).not.toContain('class="xp-fc"');
    const d = dueSample();
    const fc = renderExplainPage({ ...d, forecast: { ...d.forecast!, column: "<b>Doing</b>" } }, { tz: "UTC" });
    expect(fc).toContain("after entering &lt;b&gt;Doing&lt;/b&gt;, half were done by 30 Nov");
    expect(fc).not.toContain("<b>");
    expect(fc).toContain(
      '<span class="badge due medium">at risk</span> Due 30 Nov; likely done 30 Nov to 2 Dec: at risk.',
    );
    // A hostile due date in the due line.
    const hostile = renderExplainPage(dueSample(`<img src=x onerror=alert(1)>`), { tz: "UTC" });
    expect(hostile).toContain('<p class="xp-due"><span class="badge due plain">risk unknown</span> Due &lt;img');
    expect(hostile).not.toContain("<img");
  });
});

describe("jiradiff explain", () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  /** A fake Jira on the global fetch: APP-311 and the history behind its baseline, in project APP. */
  function fakeJira() {
    const calls: string[] = [];
    const rawStatus = (id: string) => {
      const s = statuses.get(id)!;
      return { id, name: s.name, statusCategory: { key: s.category } };
    };
    const rawIssue = (i: IssueRecord) => ({
      id: i.id,
      key: i.key,
      fields: {
        summary: i.summary,
        created: new Date(i.created).toISOString(),
        updated: new Date(i.histories.at(-1)?.at ?? i.created).toISOString(),
        status: rawStatus(i.status!.id),
        issuetype: { name: i.issueType },
        priority: i.priority,
        assignee: i.assignee ? { displayName: i.assignee } : null,
        ...(i.dueDate ? { duedate: i.dueDate } : {}),
        comment: {
          total: i.comments.length,
          comments: i.comments.map((c) => ({
            id: c.id,
            author: { displayName: c.author.displayName },
            created: new Date(c.created).toISOString(),
          })),
        },
      },
    });
    // APP-400 is in the scope but not in the history read: a new card, not started.
    const fresh = issue({
      id: "400",
      key: "APP-400",
      created: t("2026-11-27T09:00:00Z"),
      status: statuses.get("1")!,
      histories: [hist(t("2026-11-27T10:00:00Z"), [item("summary", "a", "b")], sam)],
    });
    const all = [...history(), app311(), fresh];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const path = String(url).replace("https://x.atlassian.net", "");
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push(body?.jql ? `search ${body.jql}` : `${init.method} ${path.split("?")[0]}`);
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (path === "/rest/api/3/myself") return json({ accountId: "me", timeZone: "UTC" });
      if (path === "/rest/api/3/status") return json(STATUSES.map((s) => rawStatus(s.id)));
      if (path === "/rest/api/3/field" || path === "/rest/api/3/priority") return json([]);
      if (path === "/rest/agile/1.0/board/1/configuration")
        return json({
          id: 1,
          name: "Team board",
          type: "kanban",
          filter: { id: "10" },
          columnConfig: {
            columns: BOARD.columns!.map((c) => ({ name: c.name, statuses: c.statusIds.map((id) => ({ id })) })),
          },
        });
      if (path.startsWith("/rest/agile/1.0/board/1/project")) return json({ values: [{ key: "APP" }] });
      if (path === "/rest/api/3/filter/10") return json({ name: "Team", jql: "project = APP ORDER BY Rank" });
      if (path === "/rest/api/3/search/jql") {
        const jql: string = body.jql;
        if (jql.includes("CHANGED AFTER")) return json({ issues: all.filter((i) => i !== fresh).map(rawIssue) });
        const key = jql.match(/key = "([^"]+)"/)?.[1];
        if (key) {
          if (key === "APP-999")
            return json({ errorMessages: ["An issue with key 'APP-999' does not exist for field 'key'."] }, 400);
          if (key === "APP-998") return json({ errorMessages: ["Field 'cf[1]' does not exist."] }, 400);
          return json({ issues: all.filter((i) => i.key === key && jql.includes("project = APP")).map(rawIssue) });
        }
        return json({ issues: [] }); // the window read: nothing changed in the last 24 hours
      }
      if (path === "/rest/api/3/changelog/bulkfetch")
        return json({
          issueChangeLogs: body.issueIdsOrKeys.map((id: string) => ({
            issueId: id,
            changeHistories: all
              .find((i) => i.id === id)!
              .histories.map((h) => ({
                id: h.id,
                created: new Date(h.at).toISOString(),
                author: { displayName: h.author.displayName },
                items: h.items.map((it) => ({
                  field: it.field,
                  fieldId: it.fieldId,
                  from: it.from,
                  fromString: it.fromText,
                  to: it.to,
                  toString: it.toText,
                })),
              })),
          })),
        });
      if (path.startsWith("/rest/api/3/issue/APP-999")) return json({ errorMessages: ["Issue does not exist"] }, 404);
      if (path.startsWith("/rest/api/3/issue/")) return json({ id: "1", key: "OPS-1", fields: {} });
      return json({}, 404);
    }) as typeof fetch;
    process.env.ATLASSIAN_BASE_URL = "https://x.atlassian.net";
    process.env.ATLASSIAN_API_USERNAME = "me@x.com";
    process.env.ATLASSIAN_API_TOKEN = "t";
    return calls;
  }

  /** Runs the CLI as in a pipe, or (tty) as on a terminal 100 columns wide. */
  async function run(args: string[], tty = false): Promise<{ code: number; out: string; err: string }> {
    let out = "";
    let err = "";
    const [isTTY, columns] = [process.stdout.isTTY, process.stdout.columns];
    Object.assign(process.stdout, { isTTY: tty, columns: 100 });
    const o = spyOn(process.stdout, "write").mockImplementation((s) => {
      out += String(s);
      return true;
    });
    const e = spyOn(process.stderr, "write").mockImplementation((s) => {
      err += String(s);
      return true;
    });
    try {
      const code = await main(args);
      return { code, out, err };
    } finally {
      o.mockRestore();
      e.mockRestore();
      Object.assign(process.stdout, { isTTY, columns });
    }
  }

  test("finds the card in the history, reads its comments with one search, and prints text or JSON", async () => {
    const fetch0 = globalThis.fetch;
    try {
      const calls = fakeJira();
      const until = ["--until", "2026-11-28T09:00:00Z", "-b", "1"];
      // A display zone other than the profile's (UTC): the due day is still read in the profile's zone.
      const text = await run(["explain", "app-311", ...until, "--tz", "America/New_York"]);
      expect(text.err).toBe("");
      expect(text.code).toBe(0);
      // The history holds the card too; its forecast: 10d in Review, past the usual time there.
      expect(text.out).toBe(
        GOLDEN.replace("12 cards", "13 cards").replace(
          "\nunknown ",
          "\nforecast none | already past the usual time in Review; too few look-alike cards to forecast" +
            "\ndue_risk unknown (no forecast) | due 2026-12-01 ends 2026-12-02T00:00Z\nunknown ",
        ),
      );
      // Profile, fields, statuses, priorities and the board; the window read (in and out of the
      // scope); the history search and its changelogs; one search for the card's comments, which
      // also checks the scope. The stalled read is skipped.
      expect(calls).toEqual([
        "GET /rest/api/3/myself",
        "GET /rest/api/3/field",
        "GET /rest/api/3/status",
        "GET /rest/api/3/priority",
        "GET /rest/agile/1.0/board/1/configuration",
        "GET /rest/agile/1.0/board/1/project",
        "GET /rest/api/3/filter/10",
        expect.stringMatching(/^search \(project = APP\) AND \(updated >= /),
        expect.stringMatching(/^search \(project in \("APP"\)\) AND \(updated >= .*\) AND \(NOT/),
        expect.stringContaining("status CHANGED AFTER"),
        "POST /rest/api/3/changelog/bulkfetch",
        'search (project = APP) AND (key = "APP-311")',
      ]);
      // On a terminal, the picture by default (no colour with NO_COLOR); -o text is the same text as in a pipe.
      process.env.NO_COLOR = "1";
      const visual = await run(["explain", "APP-311", ...until], true);
      expect(visual.out).toStartWith("APP-311  Checkout fails on retry\n");
      expect(visual.out).toContain("Where the time went");
      expect(visual.out).not.toContain("\x1b[");
      expect((await run(["explain", "APP-311", ...until, "-o", "text"], true)).out).toBe(text.out);
      const json = await run(["explain", "APP-311", ...until, "-o", "json"]);
      expect(JSON.parse(json.out)).toMatchObject({ key: "APP-311", main: { condition: "flagged" }, warnings: [] });

      // A card outside the history read: one search, and its changelog.
      calls.length = 0;
      const other = await run(["explain", "APP-400", ...until]);
      expect(other.out).toContain("started - (not started) | elapsed 1d 0h since created 2026-11-27T09:00Z");
      expect(calls.slice(-2)).toEqual([
        'search (project = APP) AND (key = "APP-400")',
        "POST /rest/api/3/changelog/bulkfetch",
      ]);

      const missing = await run(["explain", "APP-999", ...until]);
      expect([missing.code, missing.err]).toEqual([
        1,
        "jiradiff: APP-999 does not exist, or the API user cannot see it.\n",
      ]);
      const otherError = await run(["explain", "APP-998", ...until]);
      expect(otherError.code).toBe(1);
      expect(otherError.err).toContain("Jira returned 400");
      const outside = await run(["explain", "OPS-1", ...until]);
      expect(outside.code).toBe(2);
      expect(outside.err).toContain(
        "OPS-1 is not in Team board (board 1). Give the board, filter or project that holds it",
      );
      expect((await run(["explain", "APP-311", ...until, "-o", "md"])).code).toBe(2);
      expect((await run(["explain", "not a key", ...until])).err).toContain("explain needs an issue key");
      expect((await run(["explain", "APP-311x", ...until])).err).toContain("explain needs an issue key");
      expect((await run(["explain", "1APP-311", ...until])).err).toContain("explain needs an issue key");
    } finally {
      globalThis.fetch = fetch0;
    }
  });

  test("prints Markdown by default from the reads of a 7-day report, and no more; refuses --since", async () => {
    const fetch0 = globalThis.fetch;
    try {
      const calls = fakeJira();
      const until = ["-b", "1", "--until", "2026-11-28T09:00:00Z", "--stalled-days", "0"];
      const diff = await run(["-b", "1", "--until", "2026-11-28T09:00:00Z", "--stalled-days", "0", "--since", "7d"]);
      expect(diff.code).toBe(0);
      const asked = calls.splice(0);
      const md = await run(["weekly", ...until]);
      expect([md.code, md.err]).toEqual([0, ""]);
      expect(calls).toEqual(asked);
      expect(md.out).toStartWith(
        "# Weekly summary: Team board (board 1)\n\n_Sat 21 Nov 2026 09:00 → Sat 28 Nov 2026 09:00 (7d, UTC)_\n",
      );
      expect((await run(["weekly", ...until, "-o", "text"])).out).toStartWith("weekly Team board (board 1) | period ");
      expect(JSON.parse((await run(["weekly", ...until, "-o", "json"])).out)).toMatchObject({ schemaVersion: 1 });
      expect((await run(["weekly", ...until, "-o", "html"])).out).toContain("<h1>Weekly summary</h1>");
      const since = await run(["weekly", ...until, "--since", "monday"]);
      expect([since.code, since.err]).toEqual([2, expect.stringContaining("weekly covers the 7 days up to --until")]);
      expect((await run(["weekly", "extra", ...until])).code).toBe(2);
    } finally {
      globalThis.fetch = fetch0;
    }
  });
});

const GOLDEN = `card APP-311 | Checkout fails on retry | Bug | High | assignee Sam Lee
scope board:1 Team board | asof 2026-11-28T09:00Z | baseline 12w, 12 cards
now Review since 2026-11-23T09:00Z (5d 0h) moved by Sam Lee
started 2026-11-13T12:00Z by Sam Lee | elapsed 14d 21h | due 2026-12-01
verdict slow | Review 9d 2h over 2 visits vs usual 1d 5h-1d 16h, p85 1d 18h, n=12
main flagged 8d 4h = 54% of elapsed (conditions overlap; shares can exceed 100%)
stays: column | visits | total | share | usual p25-p75 | verdict
  To Do | 1 | 0d 2h | - | - | -
  In Progress | 2 | 5d 18h | 38% | 2d 22h-4d 18h | usual
  Review | 2 | 9d 2h | 61% | 1d 5h-1d 16h | slow
conditions: kind | total | share | from-to | who (conditions overlap; shares can exceed 100%)
  flagged | 8d 4h | 54% | 2026-11-18T10:00Z-2026-11-26T14:00Z | set by Jo Park; cleared by Jo Park
  blocked_link APP-290 | 6d 0h | 40% | 2026-11-22T09:00Z-now | added by Sam Lee
  unassigned | 0d 13h | 3% | created-2026-11-14T01:00Z | assigned by Jo Park
moves_back 1: at | from->to | who
  2026-11-21T16:30Z | Review->In Progress | moved by Alex Kim
last_activity 2026-11-26T15:00Z comment by Jo Park (1d 18h ago)
unknown blocker APP-290 status not read; reasons outside Jira not recorded
`;
