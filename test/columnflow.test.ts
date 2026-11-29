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
    // Card 2's move from In Progress to Blocked (one column) at midnight ending day 2: neither in nor out.
    expect([ip.arrived[2], ip.left[2]]).toEqual([0, 0]);
    expect([ip.arrived[3], ip.left[3], ip.counts[3]]).toEqual([1, 1, 1]);
    expect(col(f, "To Do").arrived[3]).toBe(1); // created into To Do
    expect(col(f, "Review").counts.slice(2, 4)).toEqual([0, 1]);
    expect(ip.counts.every((c) => c === 1)).toBe(true);
    // To Do and Done keep no counts; they say why.
    expect(col(f, "To Do")).toMatchObject({ counted: false, inProgress: false, counts: Array(20).fill(null) });
    expect(col(f, "Done").reason).toContain("not read");
  });

  test("a column with a To Do status next to an in-progress one keeps no counts; a card created at the first midnight is in the start count, not an arrival", () => {
    const o = opts({
      columns: [
        { name: "Ready or doing", statusIds: ["1", "2"] },
        { name: "Review", statusIds: ["3"] },
        { name: "Done", statusIds: ["4"] },
      ],
    });
    const f = columnFlow([card("1", o.historySince, [[o.historySince + D + H, "1", "3"]], "3")], o);
    expect(col(f, "Ready or doing")).toMatchObject({ counted: false, inProgress: true, startCount: null });
    expect(col(f, "Ready or doing").counts.every((x) => x === null)).toBe(true);
    expect(col(f, "Ready or doing").arrived[0]).toBe(0);
    expect(col(f, "Ready or doing").left[1]).toBe(1);
    const review = columnFlow([card("1", o.historySince, [], "3")], o);
    expect(col(review, "Review")).toMatchObject({ startCount: 1 });
    expect(col(review, "Review").arrived[0]).toBe(0);
  });

  test("cards counted in an earlier scope: the note names the columns that lack them", () => {
    const o = opts();
    const other = card("9", o.historySince - D, [[o.historySince + 2 * D, "2", "3"]], "3");
    const f = columnFlow([], { ...o, elsewhere: [other] });
    expect(f.elsewhereColumns).toEqual(["In Progress", "Review"]);
    expect(columnFlowText([f])).toContain(
      "note 1 card also in an earlier scope are counted there, so In Progress, Review here lack it on some days",
    );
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
    // A gap at the instant of the change before, at a midnight (a property's shrunk case): that day's moves.
    const at = o.historySince + 3 * D;
    const zero = columnFlow(
      [
        card(
          "2",
          o.historySince - D,
          [
            [at, "1", "1"],
            [at, "2", "1"],
          ],
          "1",
        ),
      ],
      o,
    );
    expect(col(zero, "In Progress").left.slice(1, 4)).toEqual([0, null, 0]);
    // A change at exactly the midnight ending day 2, then a gap from day 5: day 2's moves stay known.
    const atMid = card(
      "3",
      o.historySince - D,
      [
        [o.historySince + 3 * D, "1", "2"],
        [o.historySince + 5 * D + H, "3", "4"],
      ],
      "4",
    );
    const mid = columnFlow([atMid], { ...o, until: o.historySince + 8 * D });
    expect(col(mid, "In Progress").arrived[2]).toBe(1);
    expect(col(mid, "To Do").left[2]).toBe(1);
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
    expect(f[0]!.text).toContain("+3.1, above the highest count of the days before it, 2");
    expect(f[2]).toMatchObject({ now: 7, low: 2, high: 2, usualDays: 23, usualPeriod: [0, 22] });
    expect(f[2]!.text).toBe(
      "now 7 cards; usual 2 (10th to 95th percentile of 23 days, 2026-09-01 to 2026-09-23, before the last 7): above usual by 5",
    );
  });

  test("growth is flagged only at +3, +50% and above every earlier day, with 4 known days a week", () => {
    // 8 to 11.6: +3.6 but under +50%.
    const big = findings([series("Review", [...flat(23, 8), 11, 12, 12, 11, 12, 11, 12])], days).find(
      (x) => x.kind === "grew",
    );
    expect(big).toMatchObject({ change: 3.6, attention: false });
    expect(big!.text).toContain("not notable (needs +3 and +50%)");
    // 2 to 6, but one day of 7 before: the last week is not above every earlier day (though above their 90th percentile).
    const spiky = [...flat(15, 2), 7, ...flat(7, 2), ...flat(7, 6)];
    const s2 = findings([series("Review", spiky)], days).find((x) => x.kind === "grew");
    expect(s2).toMatchObject({ change: 4, attention: false, high: 7 });
    expect(s2!.text).toContain("the last week is not above the highest count of the days before it, 7)");
    // Equal to the highest earlier day is not above it.
    const equal = findings([series("Review", [...flat(15, 2), 6, ...flat(7, 2), ...flat(7, 6)])], days);
    expect(equal.find((x) => x.kind === "grew")).toMatchObject({ attention: false, high: 6 });
    // The highest of all days before the last week, the first week too.
    const early = findings([series("Review", [2, 2, 2, 9, 2, 2, 2, ...flat(16, 2), ...flat(7, 6)])], days);
    expect(early.find((x) => x.kind === "grew")).toMatchObject({ attention: false, high: 9 });
    // 7 earlier days: named, not flagged; 14 earlier days: flagged. A mean of 1 is "1 card".
    const two = (n: number) =>
      chartDays(Date.parse("2026-09-01T00:00:00Z"), Date.parse("2026-09-01T00:00:00Z") + n * D, "UTC");
    const short = findings([series("Review", [...flat(7, 1), ...flat(7, 5)])], two(14)).find((x) => x.kind === "grew")!;
    expect(short).toMatchObject({ attention: false });
    expect(short.text).toContain("a mean of 1 card at the end");
    expect(short.text).toContain("(7 earlier days with a known count, 14 needed to compare with)");
    const enough = findings([series("Review", [...flat(14, 1), ...flat(7, 5)])], two(21)).find(
      (x) => x.kind === "grew",
    );
    expect(enough).toMatchObject({ attention: true, high: 1 });
    // A first week with 3 known days: no growth is named.
    const sparse: Array<number | null> = [1, null, null, 1, null, 1, null, ...flat(16, 1), ...flat(7, 9)];
    expect(findings([{ ...series("Review", flat(30, 0)), counts: sparse }], days).map((x) => x.kind)).not.toContain(
      "grew",
    );
  });

  test("four days with moves of more in than out are not yet a run, five are; the usual range leaves out a pile-up older than a week", () => {
    const arrived = [...flat(24, 0), 1, 2, 2, 2, 2, 2];
    const left = [...flat(24, 0), 1, 0, 0, 0, 0, 0];
    const run = (from: number) =>
      findings([series("Review", flat(30, 1), [...flat(from, 0), ...arrived.slice(from)], left)], days);
    expect(run(26).map((x) => x.kind)).not.toContain("inflow"); // 4 days
    expect(run(25).find((x) => x.kind === "inflow")).toMatchObject({ attention: true, moveDays: 5, days: [25, 29] });
    const long = chartDays(Date.parse("2026-08-01T00:00:00Z"), Date.parse("2026-09-30T00:00:00Z"), "UTC");
    const counts = [...Array.from({ length: 39 }, (_, i) => 1 + (i % 2)), ...flat(14, 12), ...flat(7, 14)];
    const f = findings([series("Review", counts)], long);
    const usual = f.find((x) => x.column === "Review" && x.kind.endsWith("usual"))!;
    expect(usual).toMatchObject({ kind: "above_usual", low: 1, high: 2, usualDays: 39, usualPeriod: [0, 38] });
    expect(usual.text).toContain("39 days, 2026-08-01 to 2026-09-08, before the last 21): above usual by 12");
    // The 95th percentile: two days of 8 among 23 set the top of the range (the 90th would be 1).
    const rare = findings([series("Review", [...flat(21, 1), 8, 8, ...flat(6, 1), 9])], days).find((x) =>
      x.kind.endsWith("usual"),
    );
    expect(rare).toMatchObject({ kind: "usual", low: 1, high: 7, attention: false });
    // Exactly 14 known days before the last 21 are enough to leave the last 21 out.
    const d35 = chartDays(Date.parse("2026-08-01T00:00:00Z"), Date.parse("2026-09-05T00:00:00Z"), "UTC");
    const just = findings([series("Review", [...flat(14, 1), ...flat(21, 5)])], d35).find((x) =>
      x.kind.endsWith("usual"),
    );
    expect(just).toMatchObject({ kind: "above_usual", low: 1, high: 1, usualDays: 14, usualPeriod: [0, 13] });
    expect(just!.text).toContain(
      "(10th to 95th percentile of 14 days, 2026-08-01 to 2026-08-14, before the last 21): above usual by 4",
    );
  });

  test("an unknown day ends an inflow run; too few known days give no usual range", () => {
    const counts: Array<number | null> = [...Array(20).fill(null), ...flat(10, 4)];
    const arrived: Array<number | null> = [...flat(24, 0), null, 2, 2, 2, 2, 2];
    const f = findings([{ ...series("Review", flat(30, 0)), counts, arrived }], days);
    expect(f.map((x) => x.kind)).toEqual(["inflow", "not_enough_history"]);
    expect(f[1]!.text).toBe("now 4 cards; 3 earlier days with a known count, 14 needed for a usual range");
    expect(f[0]).toMatchObject({ moveDays: 5, days: [25, 29] });
    // With the unknown day inside the last five, the run is four days: none.
    const cut: Array<number | null> = [...flat(25, 0), null, 2, 2, 2, 2];
    expect(findings([{ ...series("Review", flat(30, 0)), counts, arrived: cut }], days).map((x) => x.kind)).toEqual([
      "not_enough_history",
    ]);
    // An unknown day ends the run: three days after it are not joined to three before it.
    const gapArrived = [...flat(23, 0), 2, 2, 2, null, 2, 2, 2];
    const gapLeft = [...flat(23, 0), 1, 1, 1, null, 1, 1, 1];
    const gapped = findings([{ ...series("Review", flat(30, 5)), arrived: gapArrived, left: gapLeft }], days);
    expect(gapped.map((x) => x.kind)).not.toContain("inflow");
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
      "finding above_usual attention",
      "finding grew", // Review had 10 cards before the last week: its mean (7.3) is not above that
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
    expect(s.findings[0].usualPeriod).toEqual(["2026-09-04", "2026-11-05"]);
    expect(json.rules).toMatchObject({ minInflowDays: 5, usualPercentiles: [10, 95], growthAbove: "max_before" });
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
    // A short hostile name (not clipped away): in colour, the only escapes left are colour codes.
    const short = "Q\x1b[2J\x1b]8;;http://x\x07A\r\u009b1m\x07";
    const sneaky = {
      ...f,
      scopeLabel: short,
      columns: f.columns.map((c) => ({ ...c, column: short + c.column.slice(0, 2) })),
      findings: f.findings.map((x) => ({ ...x, column: short })),
    };
    const colour = flowView([sneaky, sneaky], new Painter("truecolor"), { width: 120 }).join("\n");
    expect(colour.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    // Without colour, every line fits the width.
    for (const w of [60, 100, 160])
      for (const l of flowView([f], new Painter("none"), { width: w })) expect(l.length).toBeLessThanOrEqual(w);
  });
});
