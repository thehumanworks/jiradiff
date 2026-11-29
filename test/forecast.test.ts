import { describe, expect, test } from "bun:test";
import { explainCard, explainText } from "../src/explain.ts";
import { type Baseline, columnStats, type ToDone } from "../src/flow.ts";
import { dueRisk, duePhrase, endOfDueDay, type Forecast, forecastCard, forecastPhrase } from "../src/forecast.ts";
import type { IssueRecord } from "../src/types.ts";
import { BOARD, H, hist, issue, STATUSES, statusItem, T0 } from "./helpers.ts";

const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const D = 24 * H;
const DS = 86_400; // a day in seconds
const NOW = T0; // 2026-11-25T12:00Z

/** Card X: created 20d ago in To Do, In Progress 15d ago, Review 10d ago (unless `moves` says otherwise). */
function card(
  moves: [daysAgo: number, from: string, to: string][] = [
    [15, "1", "2"],
    [10, "2", "3"],
  ],
): IssueRecord {
  return issue({
    id: "X",
    key: "ABC-9",
    created: NOW - 20 * D,
    status: statuses.get(moves.length ? moves[moves.length - 1]![2] : "1")!,
    histories: moves.map(([d, f, t]) => hist(NOW - d * D, [statusItem(f, t)])),
  });
}

const done = (days: number, id = `D${days}`): ToDone => ({ issueId: id, staySeconds: 0, toDoneSeconds: days * DS });
const open = (days: number, id = `O${days}`): ToDone => ({
  issueId: id,
  staySeconds: 0,
  toDoneSeconds: null,
  openSeconds: days * DS,
});
const range = (n: number, f: (i: number) => ToDone): ToDone[] => Array.from({ length: n }, (_, i) => f(i + 1));

function base(review: ToDone[], over: Partial<Baseline> = {}): Baseline {
  return {
    scopeId: BOARD.id,
    since: NOW - 84 * D,
    until: NOW,
    issues: 40,
    truncated: false,
    minCards: 10,
    columns: [
      columnStats(
        "In Progress",
        [1, 2, 3].map((d) => d * DS),
      )!, // median 2d
      columnStats(
        "Review",
        [2, 3, 4].map((d) => d * DS),
      )!, // median 3d
    ],
    toDone: new Map([["Review", review]]),
    startToDone: range(12, (i) => done(i, `S${i}`)),
    ...over,
  };
}

// 12 done look-alikes in Review: done 11d..22d after entering it, so 1d..12d after the card's 10d.
// Also two cards done before 10d (no look-alikes), one open for 5d (too recent) and the card itself.
const twelve = [...range(12, (i) => done(10 + i)), done(3), done(9), open(5), open(10, "X")];
const at = (days: number): number => NOW + days * D;

describe("forecastCard", () => {
  test("look-alikes: percentiles of the time the cards still open after 10d in Review took after that", () => {
    const f = forecastCard(card(), base(twelve), BOARD.columns, NOW, statuses)!;
    // Remaining 1d..12d: p50 at rank 5.5 = 6.5d; p85 at rank 9.35 = 10d + 0.35 * 1d.
    expect(f).toMatchObject({
      method: "look_alike",
      column: "Review",
      elapsedSeconds: 10 * DS,
      lookAlikes: 12,
      stillOpen: 0,
      censored: 1,
      p50At: at(6.5),
      p85At: at(10.35),
      laterThanAt: null,
    });
    expect(f.notStarted).toBeUndefined();
    expect(forecastPhrase(f, "UTC")).toBe(
      "Of 12 cards still open 10d after entering Review, half were done by 2 Dec and 85% by 5 Dec",
    );
  });

  test("still-open look-alikes count as later than every done one: p85 moves later, then becomes unknown", () => {
    const one = forecastCard(card(), base([...twelve, open(12)]), BOARD.columns, NOW, statuses)!;
    // 1d..12d and one at +infinity, 13 values: p50 at rank 6 = 7d; p85 at rank 10.2 = 11.2d.
    expect([one.stillOpen, one.p50At, one.p85At]).toEqual([1, at(7), at(11.2)]);
    const three = forecastCard(card(), base([...twelve, open(12), open(30), open(11)]), BOARD.columns, NOW, statuses)!;
    // 15 values: p50 at rank 7 = 8d; p85 at rank 11.9 falls on an open card: later than the last done (12d).
    expect([three.stillOpen, three.p50At, three.p85At, three.laterThanAt]).toEqual([3, at(8), null, at(12)]);
    expect(forecastPhrase(three, "UTC")).toBe(
      "Of 15 cards still open 10d after entering Review, half were done by 3 Dec and fewer than 85% by 7 Dec (3 are still open)",
    );
    expect(dueRisk(three, "2026-12-31", "UTC")).toMatchObject({ risk: "at_risk" });
  });

  test("rough with fewer than 10 look-alikes: what is left of the column's median plus the later medians", () => {
    const few = base(range(5, (i) => done(10 + i)));
    // Review median 3d, the card has been there 10d: 0 left, and no later in-progress column.
    expect(forecastCard(card(), few, BOARD.columns, NOW, statuses)).toMatchObject({
      method: "rough",
      lookAlikes: 5,
      p50At: NOW,
      p85At: NOW,
      rough: [{ column: "Review", seconds: 0 }],
    });
    // In Progress for 12h: 2d median - 12h = 1d 12h, plus Review's 3d = 4d 12h; p85 is twice that.
    const f = forecastCard(card([[0.5, "1", "2"]]), few, BOARD.columns, NOW, statuses)!;
    expect(f).toMatchObject({
      method: "rough",
      column: "In Progress",
      p50At: at(4.5),
      p85At: at(9),
      rough: [
        { column: "In Progress", seconds: 1.5 * DS },
        { column: "Review", seconds: 3 * DS },
      ],
    });
    expect(forecastPhrase(f, "UTC")).toBe(
      "Rough estimate from usual times, too few look-alike cards (0): about 30 Nov, allow until 4 Dec",
    );
  });

  test("none with fewer than 10 done cards in the history; null for a done card; a card not started", () => {
    const thin = base(twelve, { startToDone: [...range(9, (i) => done(i, `S${i}`)), open(30)] });
    expect(forecastCard(card(), thin, BOARD.columns, NOW, statuses)).toMatchObject({
      method: "none",
      p50At: null,
      p85At: null,
      note: "not enough history to forecast",
    });
    expect(dueRisk(forecastCard(card(), thin, BOARD.columns, NOW, statuses), "2026-12-31", "UTC")!.risk).toBe(
      "unknown",
    );
    expect(forecastCard(card([[1, "3", "4"]]), base(twelve), BOARD.columns, NOW, statuses)).toBeNull();

    // In To Do: start-to-done of the cards that started (1d..10d, one still open, the card's own entry left out).
    const startToDone = [...range(10, (i) => done(i, `S${i}`)), open(20), open(1, "X")];
    const f = forecastCard(card([]), base(twelve, { startToDone }), BOARD.columns, NOW, statuses)!;
    // 11 values, 1d..10d and +infinity: p50 at rank 5 = 6d; p85 at rank 8.5 = 9.5d.
    expect(f).toMatchObject({
      method: "look_alike",
      column: "To Do",
      notStarted: true,
      lookAlikes: 10,
      stillOpen: 1,
      p50At: at(6),
      p85At: at(9.5),
    });
    expect(forecastPhrase(f, "UTC")).toBe(
      "Not started. If it starts now: of 11 cards that started, half were done by 1 Dec and 85% by 5 Dec (1 is still open)",
    );
  });
});

describe("dueRisk", () => {
  // Berlin is UTC+1 in December: 1 Dec ends at 2026-12-01T23:00Z.
  const TZ = "Europe/Berlin";
  const end = Date.parse("2026-12-01T23:00:00Z");
  const f = (p50At: number | null, p85At: number | null, asof = NOW): Forecast => ({
    method: "look_alike",
    column: "Review",
    elapsedSeconds: 0,
    lookAlikes: 20,
    stillOpen: 0,
    censored: 0,
    p50At,
    p85At,
    laterThanAt: p50At === null || p85At === null ? NOW : null,
    asof,
    note: "",
  });

  test("the due day ends at midnight in the Jira zone; a finish at that moment is on time", () => {
    expect(endOfDueDay("2026-12-01", TZ)).toBe(end);
    expect(endOfDueDay("2026-02-30", TZ)).toBeNull();
    const risk = (p50: number, p85: number, asof?: number) => dueRisk(f(p50, p85, asof), "2026-12-01", TZ)!.risk;
    expect(risk(end - 5 * H, end)).toBe("on_track");
    expect(risk(end - 5 * H, end + 1)).toBe("at_risk");
    expect(risk(end, end + D)).toBe("at_risk");
    expect(risk(end + 1, end + D)).toBe("likely_late");
    // Overdue once the day is over in Berlin, though it is still 1 Dec in UTC.
    expect(risk(end + D, end + 2 * D, end - 1)).toBe("likely_late");
    expect(risk(end + D, end + 2 * D, end)).toBe("overdue");
    expect(dueRisk(f(end, end), null, TZ)).toBeNull();
    expect(dueRisk(null, "2026-12-01", TZ)).toBeNull();
  });

  test("phrases", () => {
    const g = f(Date.parse("2026-11-30T10:00:00Z"), Date.parse("2026-12-03T10:00:00Z"));
    expect(duePhrase(dueRisk(g, "2026-12-01", TZ)!, g, TZ)).toBe("due 1 Dec; likely done 30 Nov to 3 Dec: at risk");
    const late = f(null, null);
    const r = dueRisk({ ...late, laterThanAt: end + D }, "2026-12-01", TZ)!;
    expect([r.risk, duePhrase(r, { ...late, laterThanAt: end + D }, TZ)]).toEqual([
      "likely_late",
      "due 1 Dec; likely done after 3 Dec: likely late",
    ]);
    const o = dueRisk(f(end, end, end + H), "2026-12-01", TZ)!;
    expect(duePhrase(o, g, TZ)).toBe("due 1 Dec; overdue");
  });
});

test("explain prints the forecast and the due-date risk only when given a forecast", () => {
  const x = { ...card(), dueDate: "2026-12-04" };
  const b = base([...twelve, open(12)]);
  const f = forecastCard(x, b, BOARD.columns, NOW, statuses);
  const lines = (o = {}) =>
    explainText(explainCard(x, b, BOARD.columns, NOW, statuses, o))
      .split("\n")
      .filter((l) => /^(forecast|due_risk)/.test(l));
  expect(lines()).toEqual([]);
  expect(lines({ forecast: f, jiraTimeZone: "UTC" })).toEqual([
    "forecast p50 2026-12-02T12:00Z | p85 2026-12-06T16:48Z | look_alike | from 13 cards still open 10d 0h after entering Review | 1 still open (counted as later), 1 too recent",
    "due_risk at_risk (due before p85) | due 2026-12-04 ends 2026-12-05T00:00Z",
  ]);
});
