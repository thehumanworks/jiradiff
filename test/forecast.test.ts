import { describe, expect, test } from "bun:test";
import { explainCard, explainText } from "../src/explain.ts";
import { type FetchLike, JiraClient } from "../src/jira.ts";
import { loadExplanation } from "../src/service.ts";
import { type Baseline, columnStats, type ToDone } from "../src/flow.ts";
import { dueRisk, duePhrase, endOfDueDay, type Forecast, forecastCard, forecastPhrase } from "../src/forecast.ts";
import type { IssueRecord } from "../src/types.ts";
import { clockOf, parseWorkingDays, workingClock, workingFromJson } from "../src/workingtime.ts";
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
    // Review 10d ago, back to In Progress 6d ago, Review again 4d ago: 8d in Review, but 10d since entering it.
    const bounced = card([
      [15, "1", "2"],
      [10, "2", "3"],
      [6, "3", "2"],
      [4, "2", "3"],
    ]);
    expect(forecastCard(bounced, base(twelve), BOARD.columns, NOW, statuses)).toEqual(
      forecastCard(card(), base(twelve), BOARD.columns, NOW, statuses),
    );
    const f = forecastCard(bounced, base(twelve), BOARD.columns, NOW, statuses)!;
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
      "Of 12 cards still open 10d after entering Review, half were done by 2 Dec and about 85% by 5 Dec",
    );
    // Moved into Review exactly at now: 0 elapsed, so every card that went through Review is a look-alike.
    expect(
      forecastCard(
        card([
          [15, "1", "2"],
          [0, "2", "3"],
        ]),
        base(twelve),
        BOARD.columns,
        NOW,
        statuses,
      ),
    ).toMatchObject({ method: "look_alike", elapsedSeconds: 0, lookAlikes: 14, stillOpen: 1 });
  });

  test("still-open look-alikes count as later than every done one: p85 moves later, then becomes unknown", () => {
    const one = forecastCard(card(), base([...twelve, open(12)]), BOARD.columns, NOW, statuses)!;
    // 1d..12d and one at +infinity, 13 values: p50 at rank 6 = 7d; p85 at rank 10.2 = 11.2d.
    expect([one.stillOpen, one.p50At, one.p85At]).toEqual([1, at(7), at(11.2)]);
    // open(100) reached 10d in Review 90d ago, before the history's start (84d): it does not count.
    const three = forecastCard(
      card(),
      base([...twelve, open(12), open(30), open(11), open(100)]),
      BOARD.columns,
      NOW,
      statuses,
    )!;
    // 15 values: p50 at rank 7 = 8d; p85 at rank 11.9 falls on an open card: later than the last done (12d).
    expect([three.stillOpen, three.p50At, three.p85At, three.laterThanAt]).toEqual([3, at(8), null, at(12)]);
    expect(forecastPhrase(three, "UTC")).toBe(
      "Of 15 cards still open 10d after entering Review, half were done by 3 Dec, and only 12 of 15 were done by 7 Dec (3 still open)",
    );
    // Earliest possible: the open cards at their time seen open past 10d (2d, 20d, 1d; open(5) is too
    // recent): 1,1,2,2,3,...,12,20. p50 at rank 7 = 6d = 1 Dec 12:00; p85 at rank 11.9 = 10.9d = 6 Dec 09:36.
    expect([three.p50LowAt, three.p85LowAt]).toEqual([at(6), at(10.9)]);
    const r3 = (d: string) => dueRisk(three, d, "UTC")!;
    expect(["2026-11-30", "2026-12-01", "2026-12-05", "2026-12-06"].map((d) => r3(d).risk)).toEqual([
      "likely_late",
      "at_risk",
      "at_risk",
      "unknown",
    ]);
    expect([duePhrase(r3("2026-12-05"), three, "UTC"), duePhrase(r3("2026-12-31"), three, "UTC")]).toEqual([
      "due 5 Dec; half the comparable cards took until 1 Dec or later, the slowest of them until 6 Dec or later: at risk",
      "due 31 Dec; the slowest comparable cards took until 6 Dec or later; comparable cards are still open, so it could go either way: risk unknown",
    ]);

    // An open card that reached 10d in Review after the history's start counts, though it entered before it.
    const count = (extra: ToDone) =>
      forecastCard(card(), base([...twelve, extra]), BOARD.columns, NOW, statuses)!.stillOpen;
    expect([count(open(90)), count(open(100))]).toEqual([1, 0]);

    // Exactly half done: the p50 falls on an open card, so the phrase gives counts.
    const half = forecastCard(
      card(),
      base([...range(5, (i) => done(10 + i)), ...range(5, (i) => open(10 + i))]),
      BOARD.columns,
      NOW,
      statuses,
    )!;
    expect([half.method, half.p50At, half.laterThanAt]).toEqual(["look_alike", null, at(5)]);
    expect(forecastPhrase(half, "UTC")).toBe(
      "Of 10 cards still open 10d after entering Review, only 5 of 10 were done by 30 Nov (5 still open)",
    );
    // The open ones were seen open 1d to 5d past 10d: 1,1,2,2,...,5,5, earliest p50 3d = 28 Nov 12:00,
    // earliest p85 4.65d = 30 Nov 03:36.
    expect([half.p50LowAt, half.p85LowAt]).toEqual([at(3), at(4.65)]);
    expect(["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"].map((d) => dueRisk(half, d, "UTC")!.risk)).toEqual([
      "likely_late",
      "at_risk",
      "at_risk",
      "unknown",
    ]);
    // Reviewer's case: done after 1d to 5d, open seen 20d to 24d past 10d. Earliest p50 = 5d + 0.5 x 15d
    // = 12.5d = 8 Dec 00:00, earliest p85 = 22d + 0.65d = 18 Dec 03:36. A too-recent open card does not enter.
    const stuck = forecastCard(
      card(),
      base([...range(5, (i) => done(10 + i)), ...range(5, (i) => open(29 + i)), open(5)]),
      BOARD.columns,
      NOW,
      statuses,
    )!;
    expect([stuck.censored, stuck.laterThanAt, stuck.p50LowAt, stuck.p85LowAt]).toEqual([
      1,
      at(5),
      at(12.5),
      at(22.65),
    ]);
    const risks = ["2026-12-06", "2026-12-07", "2026-12-17", "2026-12-18"].map((d) => dueRisk(stuck, d, "UTC")!);
    expect(risks.map((r) => r.risk)).toEqual(["likely_late", "at_risk", "at_risk", "unknown"]);
    expect(risks.map((r) => duePhrase(r, stuck, "UTC"))).toEqual([
      "due 6 Dec; half the comparable cards took until 8 Dec or later: likely late",
      "due 7 Dec; half the comparable cards took until 7 Dec or later, the slowest of them until 18 Dec or later: at risk",
      "due 17 Dec; half the comparable cards took until 8 Dec or later, the slowest of them until 18 Dec or later: at risk",
      "due 18 Dec; the slowest comparable cards took until 18 Dec or later; comparable cards are still open, so it could go either way: risk unknown",
    ]);
    // Reviewer's 85% case: done after 1d to 17d, open seen 20d to 22d past 10d: p50 10.5d = 6 Dec 00:00 at
    // both ends; earliest p85 at rank 16.15 = 17d + 0.15 x 3d = 17.45d = 12 Dec 22:48.
    const most = forecastCard(
      card(),
      base([...range(17, (i) => done(10 + i)), ...range(3, (i) => open(29 + i))]),
      BOARD.columns,
      NOW,
      statuses,
    )!;
    expect([most.p50At, most.p85At, most.p50LowAt, most.p85LowAt]).toEqual([at(10.5), null, at(10.5), at(17.45)]);
    // p50 ends equal, p85 ends not: the interval wording, not "likely done 6 Dec to ...".
    expect(duePhrase(dueRisk(most, "2026-12-04", "UTC")!, most, "UTC")).toBe(
      "due 4 Dec; half the comparable cards took until 6 Dec or later: likely late",
    );
    expect(["2026-12-04", "2026-12-05", "2026-12-11", "2026-12-12"].map((d) => dueRisk(most, d, "UTC")!.risk)).toEqual([
      "likely_late",
      "at_risk",
      "at_risk",
      "unknown",
    ]);
    // 11 done (1d to 11d past 10d), 9 open seen open only 0.1d to 0.9d past it: the p50 lies between
    // 1.5d (27 Nov 00:00) and 10.5d (6 Dec 00:00), the p85 at or after 8.15d (3 Dec 15:36).
    const mixed = forecastCard(
      card(),
      base([...range(11, (i) => done(10 + i)), ...range(9, (i) => open(10 + i / 10))]),
      BOARD.columns,
      NOW,
      statuses,
    )!;
    expect([mixed.p50LowAt, mixed.p50At, mixed.p85LowAt, mixed.p85At]).toEqual([at(1.5), at(10.5), at(8.15), null]);
    const rm = ["2026-11-25", "2026-11-26", "2026-12-02", "2026-12-03"].map((d) => dueRisk(mixed, d, "UTC")!);
    expect(rm.map((r) => r.risk)).toEqual(["likely_late", "at_risk", "at_risk", "unknown"]);
    expect(duePhrase(rm[1]!, mixed, "UTC")).toBe(
      // The earliest p50 is 27 Nov 00:00, the end of the due day: on time, so shown as 26 Nov.
      "due 26 Nov; half the comparable cards took until 26 Nov or later, the slowest of them until 3 Dec or later: at risk",
    );
    // None done yet.
    const allOpen = forecastCard(card(), base(range(10, (i) => open(10 + i))), BOARD.columns, NOW, statuses)!;
    expect(forecastPhrase(allOpen, "UTC")).toBe(
      "Of 10 cards still open 10d after entering Review, none of 10 is done yet (all still open)",
    );
    // The threshold counts open cards: 8 done and 2 open are enough look-alikes.
    const eight = base([...range(8, (i) => done(10 + i)), open(11), open(12)]);
    expect(forecastCard(card(), eight, BOARD.columns, NOW, statuses)).toMatchObject({
      method: "look_alike",
      lookAlikes: 8,
      stillOpen: 2,
    });
  });

  test("working time: elapsed and remaining in working days, finish dates back on the calendar", () => {
    // Mon to Fri in UTC. The card entered Review 10 calendar days ago (Sunday 15 Nov, 12:00): 7.5
    // working days by Wednesday noon. Look-alikes: the 13 done 9d or more after entering Review.
    const working = base(twelve, {
      clock: workingClock({ days: parseWorkingDays("mon-fri"), hours: null, timezone: "UTC" }),
    });
    const f = forecastCard(card(), working, BOARD.columns, NOW, statuses)!;
    expect(f).toMatchObject({ method: "look_alike", elapsedSeconds: 7.5 * DS, lookAlikes: 13, stillOpen: 0 });
    // p50: 8.5 working days after Wednesday noon is the end of Monday 7 Dec; p85 12.7: Monday 14 Dec, 04:48.
    expect(new Date(f.p50At!).toISOString()).toBe("2026-12-08T00:00:00.000Z");
    expect(new Date(f.p85At!).toISOString()).toBe("2026-12-14T04:48:00.000Z");
    // The end of Monday shows as the Monday, not as the Tuesday its midnight begins; 04:48 is its own day.
    expect(forecastPhrase(f, "UTC")).toStartWith(
      "Of 13 cards still open 7d 12h after entering Review, half were done by 7 Dec and about 85% by 14 Dec",
    );
    expect(forecastPhrase({ ...f, working: undefined }, "UTC")).toContain("half were done by 8 Dec");
    // Only a time exactly at midnight moves to the day before; 30 seconds past it does not.
    expect(forecastPhrase({ ...f, p85At: Date.parse("2026-12-15T00:00:00Z") }, "UTC")).toContain("about 85% by 14 Dec");
    expect(forecastPhrase({ ...f, p50At: Date.parse("2026-12-14T00:00:30Z") }, "UTC")).toContain(
      "half were done by 14 Dec",
    );
    expect(duePhrase(dueRisk(f, "2026-12-10", "UTC")!, f, "UTC")).toBe(
      "due 10 Dec; likely done 7 Dec to 14 Dec: at risk",
    );
    // Open look-alikes count only when they reached the card's 7.5 working days after the history's
    // start (60 working days ago): open for 67.4 working days yes, for exactly 67.5 not.
    const nearStart = base([...twelve, open(67.4, "E1"), open(67.5, "E2")], { clock: working.clock });
    expect(forecastCard(card(), nearStart, BOARD.columns, NOW, statuses)).toMatchObject({
      lookAlikes: 13,
      stillOpen: 1,
    });
  });

  test("rough with fewer than 10 look-alikes: what is left of the column's median plus the later medians", () => {
    const few = base(range(5, (i) => done(10 + i)));
    // Review median 3d, the card has been there 10d: past the usual time, so no forecast at all.
    const past = forecastCard(card(), few, BOARD.columns, NOW, statuses)!;
    expect(past).toMatchObject({
      method: "none",
      lookAlikes: 5,
      p50At: null,
      p85At: null,
      note: "already past the usual time in Review; too few look-alike cards to forecast",
    });
    expect(dueRisk(past, "2026-12-31", "UTC")!.risk).toBe("unknown");
    // The boundary: exactly the median (3d) is past it; an hour less is still rough.
    const inReview = (days: number) =>
      card([
        [15, "1", "2"],
        [days, "2", "3"],
      ]);
    expect(forecastCard(inReview(3), few, BOARD.columns, NOW, statuses)!.method).toBe("none");
    expect(forecastCard(inReview(3 - 1 / 24), few, BOARD.columns, NOW, statuses)).toMatchObject({
      method: "rough",
      rough: [{ column: "Review", seconds: 3600 }],
    });
    // In Progress with no done card in the history: none.
    const noDone = { ...few, columns: few.columns.filter((c) => c.column === "Review") };
    expect(forecastCard(card([[0.5, "1", "2"]]), noDone, BOARD.columns, NOW, statuses)).toMatchObject({
      method: "none",
      note: "no done card in the history went through In Progress",
    });
    // A gap: the change 10d ago leaves To Do, but the card was in In Progress.
    const gap = card([
      [15, "1", "2"],
      [10, "1", "3"],
    ]);
    expect(forecastCard(gap, base(twelve), BOARD.columns, NOW, statuses)).toMatchObject({
      method: "none",
      note: "changelog gap: time in the column unknown",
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
    // The rough p85 is an allowance, and the reasons say so.
    expect(["2026-11-28", "2026-12-03", "2026-12-04"].map((d) => dueRisk(f, d, "UTC")!.reason)).toEqual([
      "due before the rough estimate",
      "due before the rough allowance",
      "due after the rough allowance",
    ]);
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
    // Done exactly at now is done.
    expect(
      forecastCard(
        card([
          [15, "1", "2"],
          [0, "2", "4"],
        ]),
        base(twelve),
        BOARD.columns,
        NOW,
        statuses,
      ),
    ).toBeNull();
    // A status on a column that is not in progress, but not a to-do status either: no forecast.
    const triage = { id: "9", name: "Triage", category: "unknown" as const };
    const cols = [{ name: "Triage", statusIds: ["9"] }, ...BOARD.columns!];
    expect(forecastCard({ ...card([]), status: triage }, base(twelve), cols, NOW, statuses)).toBeNull();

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
      "Not started. If it starts now: of 11 cards that started, half were done by 1 Dec and about 85% by 5 Dec (1 still open)",
    );
    // Moved back to To Do after work started: not "not started".
    const back = card([
      [15, "1", "2"],
      [2, "2", "1"],
    ]);
    const g = forecastCard(back, base(twelve, { startToDone }), BOARD.columns, NOW, statuses)!;
    expect([g.notStarted, g.backInToDo, g.p50At]).toEqual([undefined, true, at(6)]);
    expect(forecastPhrase(g, "UTC")).toMatch(/^Back in To Do\. If it starts again now: of 11 cards that started, /);
  });
});

describe("dueRisk", () => {
  // Berlin is UTC+1 in December: 1 Dec ends at 2026-12-01T23:00Z.
  const TZ = "Europe/Berlin";
  const end = Date.parse("2026-12-01T23:00:00Z");
  const f = (
    p50At: number | null,
    p85At: number | null,
    asof = NOW,
    [p50LowAt, p85LowAt] = [p50At ?? NOW, p85At ?? NOW],
  ): Forecast => ({
    method: "look_alike",
    column: "Review",
    elapsedSeconds: 0,
    lookAlikes: 20,
    stillOpen: 0,
    censored: 0,
    p50At,
    p85At,
    laterThanAt: p50At === null || p85At === null ? NOW : null,
    p50LowAt,
    p85LowAt,
    asof,
    note: "",
  });

  test("the due day ends at midnight in the Jira zone; a finish at that moment is on time", () => {
    expect(endOfDueDay("2026-12-01", TZ)).toBe(end);
    expect(endOfDueDay("2026-02-30", TZ)).toBeNull();
    // Santiago skips midnight on 6 Sep 2026: the day begins at 01:00 (-03), 04:00Z.
    expect(new Date(endOfDueDay("2026-09-05", "America/Santiago")!).toISOString()).toBe("2026-09-06T04:00:00.000Z");
    expect(dueRisk(f(end, end), "soon", TZ)).toMatchObject({ risk: "unknown", dueAt: null });
    const risk = (p50: number, p85: number, asof?: number) => dueRisk(f(p50, p85, asof), "2026-12-01", TZ)!.risk;
    expect(risk(end - 5 * H, end)).toBe("on_track");
    expect(risk(end - 5 * H, end + 1)).toBe("at_risk");
    expect(risk(end, end + D)).toBe("at_risk");
    expect(risk(end + 1, end + D)).toBe("likely_late");
    // Overdue once the day is over in Berlin, though it is still 1 Dec in UTC.
    expect(risk(end + D, end + 2 * D, end - 1)).toBe("likely_late");
    expect(risk(end + D, end + 2 * D, end)).toBe("overdue");
    // The bounds: due exactly at the earliest possible p85 is no longer at risk; between it and the
    // p85 the risk is unknown; at the p85, on track.
    const wide = (asof = NOW) => f(end - 2 * D, end + D, asof, [end - 3 * D, end]);
    const at1 = (d: string) => dueRisk(wide(), d, TZ)!.risk;
    expect([at1("2026-11-30"), at1("2026-12-01"), at1("2026-12-02")]).toEqual(["at_risk", "unknown", "on_track"]);
    const w = wide();
    expect(duePhrase(dueRisk(w, "2026-12-02", TZ)!, w, TZ)).toBe(
      "due 2 Dec; about 85% of the comparable cards were done by 2 Dec: on track", // the p85 is the end of 2 Dec
    );
    expect(dueRisk(f(end, end), null, TZ)).toBeNull();
    expect(dueRisk(null, "2026-12-01", TZ)).toBeNull();
  });

  test("phrases", () => {
    const g = f(Date.parse("2026-11-30T10:00:00Z"), Date.parse("2026-12-03T10:00:00Z"));
    expect(duePhrase(dueRisk(g, "2026-12-01", TZ)!, g, TZ)).toBe("due 1 Dec; likely done 30 Nov to 3 Dec: at risk");
    const late = f(null, null);
    const lateKnown = { ...late, laterThanAt: end + D, p50LowAt: end + D, p85LowAt: end + D };
    const r = dueRisk(lateKnown, "2026-12-01", TZ)!;
    expect([r.risk, duePhrase(r, lateKnown, TZ)]).toEqual([
      "likely_late",
      "due 1 Dec; half the comparable cards took until 3 Dec or later: likely late",
    ]);
    // A percentile exactly at the end of the due day is on time for its share: shown as the due day, not the next.
    const atEnd = f(end, end + D);
    expect(duePhrase(dueRisk(atEnd, "2026-12-01", TZ)!, atEnd, TZ)).toBe(
      "due 1 Dec; likely done 1 Dec to 3 Dec: at risk",
    );
    const bothAtEnd = f(end, end);
    expect(duePhrase(dueRisk(bothAtEnd, "2026-12-01", TZ)!, bothAtEnd, TZ)).toBe(
      "due 1 Dec; likely done 1 Dec: on track",
    );
    const o = dueRisk(f(end, end, end + H), "2026-12-01", TZ)!;
    expect(duePhrase(o, g, TZ)).toBe("due 1 Dec; overdue");
    // Both ends on one day: said once. Names from Jira are sanitised.
    const same = f(Date.parse("2026-11-30T08:00:00Z"), Date.parse("2026-11-30T20:00:00Z"));
    expect(duePhrase(dueRisk(same, "2026-12-01", TZ)!, same, TZ)).toBe("due 1 Dec; likely done 30 Nov: on track");
    expect(forecastPhrase({ ...same, column: "Re\x1b[31mview\nnow" }, TZ)).toStartWith(
      "Of 20 cards still open <1m after entering Review now, ",
    );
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
    "forecast p50 2026-12-01T12:00Z to 2026-12-02T12:00Z | p85 2026-12-05T16:48Z to 2026-12-06T16:48Z | look_alike | from 13 cards still open 10d 0h after entering Review | 1 still open (counted as later), 1 too recent",
    "due_risk at_risk (due before the earliest possible p85) | due 2026-12-04 ends 2026-12-05T00:00Z",
  ]);
});

test("jiradiff explain: the forecast and the due-date risk, due day in the Jira profile zone", async () => {
  const now = Date.now();
  const iso = (t: number): string => new Date(t).toISOString().replace("Z", "+0000");
  const status = (id: string) =>
    ({
      "1": { id: "1", name: "To Do", statusCategory: { key: "new" } },
      "2": { id: "2", name: "In Progress", statusCategory: { key: "indeterminate" } },
      "3": { id: "3", name: "Done", statusCategory: { key: "done" } },
    })[id]!;
  const move = (at: number, from: string, to: string) => ({
    id: `h${at}`,
    created: iso(at),
    author: { accountId: "a", displayName: "Ann" },
    items: [{ field: "status", fieldId: "status", from, fromString: status(from).name, to, toString: status(to).name }],
  });
  // 14 cards done after 24h, 32h, ..., 128h in progress; ABC-50 in progress for 48h, due far ahead.
  const cards = Array.from({ length: 14 }, (_, i) => {
    const start = now - (20 + i) * D;
    return { id: String(10 + i), status: "3", logs: [move(start, "1", "2"), move(start + (24 + 8 * i) * H, "2", "3")] };
  });
  cards.push({ id: "50", status: "2", logs: [move(now - 48 * H, "1", "2")] });
  const raw = (c: (typeof cards)[number]) => ({
    id: c.id,
    key: `ABC-${c.id}`,
    fields: {
      summary: `Card ${c.id}`,
      status: status(c.status),
      created: iso(now - 40 * D),
      ...(c.id === "50" ? { duedate: "2099-01-01" } : {}),
    },
  });
  const fetchFn: FetchLike = async (url, init) => {
    const path = url.replace("https://x.atlassian.net", "");
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (path === "/rest/api/3/myself") return json({ accountId: "me", timeZone: "Europe/Berlin" });
    if (path === "/rest/api/3/status") return json(["1", "2", "3"].map(status));
    if (path === "/rest/api/3/search/jql") {
      const jql = String(body.jql);
      if (jql.includes("CHANGED AFTER")) return json({ issues: cards.map(raw) });
      if (jql.includes("key = ")) return json({ issues: [raw(cards[cards.length - 1]!)] });
      return json({ issues: [] });
    }
    if (path === "/rest/api/3/changelog/bulkfetch")
      return json({ issueChangeLogs: cards.map((c) => ({ issueId: c.id, changeHistories: c.logs })) });
    return json([]);
  };
  const client = () =>
    new JiraClient(
      { baseUrl: "https://x.atlassian.net/", email: "me@x.com", token: "t" },
      { fetch: fetchFn, sleep: async () => {} },
    );
  const { explanation } = await loadExplanation("ABC-50", { jql: ["project = ABC"] }, {}, () => {}, client);
  // Look-alikes: the 11 cards with at least 48h in progress, 0h to 80h left: p50 40h, p85 68h.
  expect(explanation.forecast).toMatchObject({ method: "look_alike", lookAlikes: 11, stillOpen: 0 });
  expect(explanation.forecast!.p85At! - explanation.forecast!.p50At!).toBe(28 * H);
  const text = explainText(explanation);
  expect(text).toContain("| look_alike | from 11 cards still open 2d 0h after entering In Progress |");
  // 1 Jan 2099 ends at midnight in Berlin (UTC+1), the Jira profile's zone.
  expect(text).toContain("due_risk on_track (due after p85) | due 2099-01-01 ends 2099-01-01T23:00Z");

  // Working hours: the clock reaches the explanation and its baseline, in the Jira profile's zone
  // (not --tz); the column's time is the working time of its span.
  const logged: string[] = [];
  const nine = { "working-hours": "09:00-17:00", tz: "Asia/Tokyo" };
  const w = (await loadExplanation("ABC-50", { jql: ["project = ABC"], ...nine }, {}, (l) => logged.push(l), client))
    .explanation;
  expect(w.clock).toMatchObject({ hours: "09:00-17:00", timezone: "Europe/Berlin", daySeconds: 8 * 3600 });
  const clock = clockOf(workingFromJson(w.clock)!);
  const col = w.columns.find((c) => c.column === "In Progress")!;
  expect(col.spans).toEqual([[now - 48 * H, w.asof]]);
  expect(col.seconds).toBe(Math.floor(clock.between(now - 48 * H, w.asof) / 1000));
  expect(w.forecast).toMatchObject({ working: true });
  expect(logged).toEqual([]);
  // --working-tz moves the hours to that zone.
  const tokyo = (
    await loadExplanation(
      "ABC-50",
      { jql: ["project = ABC"], "working-hours": "09:00-17:00", "working-tz": "Asia/Tokyo" },
      {},
      () => {},
      client,
    )
  ).explanation;
  expect(tokyo.clock?.timezone).toBe("Asia/Tokyo");
  const tokyoClock = clockOf(workingFromJson(tokyo.clock)!);
  expect(tokyo.columns.find((c) => c.column === "In Progress")!.seconds).toBe(
    Math.floor(tokyoClock.between(now - 48 * H, tokyo.asof) / 1000),
  );
  // --working-tz alone changes nothing, and says so once.
  await loadExplanation("ABC-50", { jql: ["project = ABC"], "working-tz": "UTC" }, {}, (l) => logged.push(l), client);
  expect(logged).toEqual([
    "--working-tz has no effect without --working-days or --working-hours: durations are calendar time.",
  ]);
});
