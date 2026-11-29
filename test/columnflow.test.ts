import { describe, expect, test } from "bun:test";
import {
  chartDays,
  columnFlow,
  columnFlowJson,
  columnFlowText,
  findings,
  type ColumnFlowOptions,
  type ColumnSeries,
} from "../src/columnflow.ts";
import { Painter } from "../src/render/ansi.ts";
import { flowView } from "../src/render/flowchart.ts";
import { renderFlowPage } from "../src/render/flowhtml.ts";
import type { IssueRecord } from "../src/types.ts";
import { flowSample } from "./flow-sample.ts";
import { BOARD, H, STATUSES, hist, issue, statusItem } from "./helpers.ts";

const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const D = 24 * H;
const opts = (over: Partial<ColumnFlowOptions> = {}): ColumnFlowOptions => ({
  scopeId: "board:1",
  scopeLabel: "Team board",
  columns: BOARD.columns,
  statuses,
  historySince: Date.parse("2026-11-01T00:00:00Z"),
  until: Date.parse("2026-11-20T12:00:00Z"),
  timezone: "UTC",
  truncated: false,
  ...over,
});
const col = (f: ReturnType<typeof columnFlow>, name: string): ColumnSeries => f.columns.find((c) => c.column === name)!;
const card = (id: string, created: number, moves: Array<[number, string, string]>, now: string): IssueRecord =>
  issue({
    id,
    key: `ABC-${id}`,
    created,
    histories: moves.map(([at, f, t]) => hist(at, [statusItem(f, t)])),
    status: STATUSES.find((s) => s.id === now)!,
  });

describe("days", () => {
  test("midnight in a zone far from UTC, also on the day its clocks go forward; a move at midnight belongs to the day it ends", () => {
    // Pacific/Auckland: UTC+12, and UTC+13 from 02:00 on Sunday 27 Sep 2026 (a 23-hour day).
    const tz = "Pacific/Auckland";
    const days = chartDays(Date.parse("2026-09-25T10:30:00Z"), Date.parse("2026-09-28T13:00:00Z"), tz);
    expect(days.map((d) => d.date)).toEqual(["2026-09-26", "2026-09-27", "2026-09-28", "2026-09-29"]);
    expect(days[0]!.start).toBe(Date.parse("2026-09-25T12:00:00Z")); // 26 Sep 00:00 +12
    expect((days[1]!.end - days[1]!.start) / H).toBe(23);
    expect(days.at(-1)).toMatchObject({ partial: true, end: Date.parse("2026-09-28T13:00:00Z") });
    // A card into In Progress at 23:59 local on the 27th, into Review at exactly midnight local (the 27th's end).
    const midnight = days[1]!.end;
    const f = columnFlow(
      [
        card(
          "1",
          midnight - 3 * D,
          [
            [midnight - 60_000, "1", "2"],
            [midnight, "2", "3"],
          ],
          "3",
        ),
      ],
      {
        ...opts(),
        timezone: tz,
        historySince: Date.parse("2026-09-25T10:30:00Z"),
        until: Date.parse("2026-09-28T13:00:00Z"),
      },
    );
    expect(col(f, "In Progress").arrived).toEqual([0, 1, 0, 0]);
    expect(col(f, "In Progress").left).toEqual([0, 1, 0, 0]);
    expect(col(f, "In Progress").counts).toEqual([0, 0, 0, 0]);
    expect(col(f, "Review").counts).toEqual([0, 1, 1, 1]);
  });
});

describe("counts, arrivals and departures", () => {
  test("a card that enters and leaves a column on one day counts as both and not at the day's end; creation is an arrival", () => {
    const o = opts();
    const day3 = o.historySince + 3 * D;
    const f = columnFlow(
      [
        card(
          "1",
          day3 + H,
          [
            [day3 + 2 * H, "1", "2"],
            [day3 + 5 * H, "2", "3"],
          ],
          "3",
        ),
        // Between two statuses of one column: no move.
        card(
          "2",
          o.historySince - 10 * D,
          [
            [o.historySince - 5 * D, "1", "2"],
            [day3, "2", "5"],
          ],
          "5",
        ),
      ],
      o,
    );
    const ip = col(f, "In Progress");
    expect(ip.startCount).toBe(1);
    expect([ip.arrived[3], ip.left[3], ip.counts[3]]).toEqual([1, 1, 1]);
    expect(col(f, "To Do").arrived[3]).toBe(1); // created into To Do
    expect(col(f, "Review").counts.slice(2, 4)).toEqual([0, 1]);
    expect(ip.counts.every((c) => c === 1)).toBe(true);
    // To Do and Done keep no counts; they say why.
    expect(col(f, "To Do")).toMatchObject({ counted: false, inProgress: false, counts: Array(20).fill(null) });
    expect(col(f, "Done").reason).toContain("not read");
  });

  test("each day's count is the day before plus arrivals minus departures (the flow sample, with a gap)", () => {
    const f = flowSample("America/New_York");
    let checked = 0;
    for (const c of f.columns.filter((x) => x.counted)) {
      c.counts.forEach((v, d) => {
        const prev = d ? c.counts[d - 1] : c.startCount;
        const [a, l] = [c.arrived[d], c.left[d]];
        if (v === null || prev === null || prev === undefined || a === null || l === null) return;
        expect(v).toBe(prev + a! - l!);
        checked++;
      });
    }
    expect(checked).toBeGreaterThan(150);
  });

  test("unknown: a changelog gap hides the counts while it hides the status, and the moves on the days it spans; a cut history hides every count", () => {
    const o = opts();
    const gap = card(
      "1",
      o.historySince - D,
      [
        [o.historySince + 2 * D + H, "1", "2"],
        [o.historySince + 5 * D + H, "3", "4"], // leaves Review, which it never entered: a change is missing
      ],
      "4",
    );
    const f = columnFlow([gap], o);
    const ip = col(f, "In Progress");
    expect(ip.counts.slice(1, 7)).toEqual([0, null, null, null, 0, 0]);
    expect(ip.arrived.slice(1, 7)).toEqual([0, null, null, null, null, 0]);
    expect(f.unknown).toEqual([
      { what: "counts", reason: "changelog_gap", from: 2, to: 4, cards: ["ABC-1"] },
      { what: "moves", reason: "changelog_gap", from: 2, to: 5, cards: ["ABC-1"] },
    ]);
    // A gap the next change shows only after `until` still hides the days before it.
    const late = columnFlow([gap], { ...o, until: o.historySince + 4 * D });
    expect(col(late, "In Progress").counts).toEqual([0, 0, null, null]);

    const cut = columnFlow([gap], { ...o, truncated: true, completeSince: o.historySince + 10 * D + H });
    expect(col(cut, "In Progress").counts.every((x) => x === null)).toBe(true);
    expect(col(cut, "In Progress").startCount).toBeNull();
    expect(col(cut, "To Do").arrived.slice(9, 12)).toEqual([null, null, 0]);
    expect(columnFlowText([cut])).toContain(
      "unknown counts unknown 2026-11-01 to 2026-11-20 (history cut at --history-max)",
    );
  });
});

describe("findings", () => {
  const days = chartDays(Date.parse("2026-09-01T00:00:00Z"), Date.parse("2026-10-01T00:00:00Z"), "UTC");
  const series = (column: string, counts: number[], arrived?: number[], left?: number[]): ColumnSeries => ({
    column,
    counted: true,
    inProgress: true,
    done: false,
    startCount: counts[0]!,
    counts,
    arrived: arrived ?? counts.map(() => 0),
    left: left ?? counts.map(() => 0),
  });
  const flat = (n: number, v: number): number[] => Array(n).fill(v);

  test("small changes do not alarm: +2 cards, or a doubling from 1 to 3, is no notable growth and within the usual range", () => {
    const f = findings([series("Review", [...flat(23, 1), ...flat(7, 3)])], days);
    expect(f.map((x) => [x.kind, x.attention])).toEqual([
      ["grew", false],
      ["usual", false],
    ]);
    expect(f[0]!.text).toContain("not notable (needs +3 and +50%)");
  });

  test("growth, a run of inflow days and a count above its range are flagged, with their evidence", () => {
    const counts = [...flat(23, 2), 3, 4, 5, 5, 6, 6, 7];
    const arrived = [...flat(23, 1), 2, 1, 1, 0, 2, 0, 3];
    const left = [...flat(23, 1), 1, 0, 0, 0, 1, 0, 2];
    const f = findings([series("Review", counts, arrived, left)], days);
    expect(f.map((x) => x.kind)).toEqual(["grew", "inflow", "above_usual"]);
    expect(f[0]).toMatchObject({ firstMean: 2, lastMean: 5.1, change: 3.1, attention: true });
    // Days without moves are skipped; the run stops at the last day where departures kept up.
    expect(f[1]).toMatchObject({ days: [23, 29], moveDays: 5, arrived: 9, left: 4 });
    expect(f[2]).toMatchObject({ now: 7, low: 2, high: 2, usualDays: 23 });
    expect(f[2]!.text).toBe(
      "now 7 cards; usual 2 (10th to 90th percentile of 23 days before the last 7): above usual by 5",
    );
  });

  test("an unknown day ends an inflow run; too few known days give no usual range", () => {
    const counts: Array<number | null> = [...Array(20).fill(null), ...flat(10, 4)];
    const arrived: Array<number | null> = [...flat(26, 0), null, 2, 2, 2];
    const f = findings([{ ...series("Review", flat(30, 0)), counts, arrived }], days);
    expect(f.map((x) => x.kind)).toEqual(["inflow", "not_enough_history"]);
    expect(f[1]!.text).toBe("now 4 cards; 3 earlier days with a known count, 14 needed for a usual range");
    expect(f[0]).toMatchObject({ moveDays: 3, days: [27, 29] });
  });
});

describe("outputs", () => {
  test("text for agents: fixed lines, weekly values, findings; JSON: the daily series with zoned times", () => {
    const f = flowSample();
    const text = columnFlowText([f]);
    const lines = text.split("\n");
    expect(lines[0]).toBe(
      "flow board:1 Team board | asof 2026-11-26T21:00Z | days 2026-09-04..2026-11-26 (84, each to midnight Europe/London; the last to asof) | cards 150",
    );
    expect(lines).toContain(
      "  Review | 10 | 4 3 1 2 1 1 1 0 1 8 9 10 | 16 12 7 13 9 ? 9 12 10 11 9 10 | 12 13 9 12 10 ? 9 13 9 4 8 9",
    );
    expect(lines.filter((l) => l.startsWith("finding ")).map((l) => l.split(" |")[0])).toEqual([
      "finding grew attention",
      "finding inflow attention",
      "finding above_usual attention",
      "finding usual",
    ]);
    const json = JSON.parse(columnFlowJson([f], "Europe/London", ["w"]));
    expect(json).toMatchObject({ schemaVersion: 1, timezone: "Europe/London", warnings: ["w"] });
    const s = json.scopes[0];
    expect(s.days).toHaveLength(84);
    expect(s.days[0]).toEqual({
      date: "2026-09-04",
      start: "2026-09-04T00:00:00+01:00",
      end: "2026-09-05T00:00:00+01:00",
      partial: false,
    });
    expect(s.columns[2]).toMatchObject({ column: "Review", counted: true });
    expect(s.columns[2].counts).toHaveLength(84);
    expect(s.findings[1].days).toEqual(["2026-11-23", "2026-11-26"]);
  });

  test("Jira text is escaped on the page and stripped of escapes in the terminal and the text", () => {
    const f = flowSample();
    const evil = "<script>x</script>\x1b[2J|";
    const bad = { ...f, scopeLabel: evil, columns: f.columns.map((c) => ({ ...c, column: `${c.column} ${evil}` })) };
    bad.findings = bad.findings.map((x) => ({ ...x, column: `${x.column} ${evil}` }));
    const page = renderFlowPage([bad], { reportHref: "/?board=1", apiHref: "/api/flow?board=1" });
    expect(page).not.toContain("<script");
    expect(page).toContain("&lt;script&gt;");
    expect(page).toContain('href="/api/flow?board=1&amp;format=text"');
    const term = flowView([bad, bad], new Painter("none"), { width: 80 }).join("\n");
    expect(term).not.toContain("\x1b");
    for (const l of columnFlowText([bad]).split("\n")) expect(l.split("|").length).toBeLessThanOrEqual(5);
    // Without colour, every line fits the width.
    for (const w of [60, 100, 160])
      for (const l of flowView([f], new Painter("none"), { width: w })) expect(l.length).toBeLessThanOrEqual(w);
  });
});
