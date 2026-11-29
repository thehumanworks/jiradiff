import { describe, expect, test } from "bun:test";
import type { IssueDiff } from "../src/diff.ts";
import type { DueCard, FlowColumn, IssueFlow, ScopeFlow } from "../src/flowreport.ts";
import type { AttentionItem } from "../src/report.ts";
import {
  type RiskLine,
  atRiskLine,
  changedLine,
  keyList,
  riskSegments,
  riskSummary,
  slowLine,
  type RiskInput,
} from "../src/risksummary.ts";
import { renderText } from "../src/render/text.ts";
import type { Report } from "../src/report.ts";
import type { ScopeTrend, TrendMeasure } from "../src/trend.ts";
import type { DiffContext } from "../src/diff.ts";
import { buildReport } from "../src/report.ts";
import type { IssueRecord, Scope, StatusCategory } from "../src/types.ts";
import { BOARD, H, STATUSES, T0, context, hist, human, issue, statusItem } from "./helpers.ts";
import { doneCards, sampleReport } from "./sample.ts";

// Hand-made report parts: only the fields the risk summary reads.
const DAY = 86_400_000;
const enough: FlowColumn = { column: "Review", n: 12, enough: true, openCards: 1 } as FlowColumn;
const thin = (column: string, openCards = 1): FlowColumn => ({ ...enough, column, n: 0, enough: false, openCards });
const scope = (id: string, title = id) => ({ id, kind: "board", title, jql: "" });
const flowOf = (over: Partial<ScopeFlow> = {}): ScopeFlow =>
  ({ scopeId: "a", columns: [enough], slow: [], fast: [], ...over }) as ScopeFlow;
const due = (key: string, risk: DueCard["risk"], dueAt: number | null = 0): DueCard =>
  ({ issueKey: key, risk, dueAt }) as DueCard;
const slowDiff = (key: string, column: string, ratio: number): IssueDiff =>
  ({
    key,
    attention: [],
    flow: { column, verdict: "slow", ratio, seconds: ratio * 1000 } as IssueFlow,
  }) as unknown as IssueDiff;
const stalledDiff = (key: string, seconds: number): IssueDiff =>
  ({ key, attention: [], stalled: { seconds } }) as unknown as IssueDiff;
const item = (key: string, code: AttentionItem["code"]): AttentionItem =>
  ({ issueKey: key, code, message: "" }) as AttentionItem;
const input = (over: Partial<RiskInput> = {}): RiskInput => ({
  scopes: [scope("a")],
  issues: [],
  attention: [],
  flow: [flowOf()],
  stalledDays: 5,
  ...over,
});
const measure = (over: Partial<TrendMeasure>): TrendMeasure =>
  ({
    measure: "done",
    value: 1,
    previous: null,
    usual: { low: 6, median: 6, high: 7, windows: 11 },
    verdict: "usual",
    previousVerdict: null,
    attention: false,
    text: "",
    ...over,
  }) as TrendMeasure;
const trend = (measures: TrendMeasure[], over: Partial<ScopeTrend> = {}): ScopeTrend =>
  ({ windowMs: DAY, strideMs: 7 * DAY, earlier: [], truncated: false, measures, ...over }) as ScopeTrend;

describe("at risk", () => {
  test("says why it cannot answer: no history, a past window, not judged, no due dates", () => {
    expect(atRiskLine(input({ flow: undefined }))).toMatchObject({
      level: "unknown",
      text: "unknown (no history read)",
    });
    expect(atRiskLine(input({ flow: [flowOf({ dueJudged: false })] })).text).toBe(
      "unknown (due dates are judged only for a window that ends now)",
    );
    expect(atRiskLine(input()).text).toBe("unknown (due dates not judged)");
    expect(atRiskLine(input({ flow: [flowOf({ due: [] })] }))).toMatchObject({
      level: "unknown",
      text: "unknown (no open card has a due date)",
    });
  });

  test("counts per risk, most at risk first across scopes, at most 3 keys named", () => {
    const l = atRiskLine(
      input({
        scopes: [scope("a"), scope("b")],
        flow: [
          flowOf({ due: [due("A-5", "at_risk", 1), due("A-6", "on_track"), due("A-2", "likely_late", 9)] }),
          flowOf({ scopeId: "b", due: [due("B-1", "likely_late", 3), due("B-9", "overdue", 5)] }),
        ],
      }),
    );
    expect(l.level).toBe("attention");
    expect(l.text).toBe(
      "1 overdue, 2 likely late, 1 at risk (of 5 open cards with a due date): B-9, B-1, A-2 and 1 more",
    );
    expect(l.issueKeys).toEqual(["B-9", "B-1", "A-2", "A-5"]);
  });

  test("a cut history may have left due dates out: never clear", () => {
    const cut = (d: DueCard[]) => atRiskLine(input({ flow: [flowOf({ truncated: true, due: d })] }));
    expect(cut([due("A-1", "on_track")])).toMatchObject({
      level: "unknown",
      text: "none overdue or at risk: 1 on track; history cut at --history-max: open cards may be missing; raise --history-max",
    });
    expect(cut([due("A-1", "overdue")]).level).toBe("attention");
    expect(atRiskLine(input({ flow: [flowOf({ truncated: true })] })).text).toBe("unknown (due dates not judged)");
  });

  test("nothing at risk: clear only when every forecast is known", () => {
    // A card with an unknown risk could be late: unknown, and no all-clear.
    const some = input({
      flow: [
        flowOf({
          due: [due("A-1", "on_track"), due("A-2", "unknown"), due("A-3", "unknown")],
          compare: trend([measure({})]),
        }),
      ],
    });
    expect(atRiskLine(some)).toMatchObject({
      level: "unknown",
      text: "none overdue or at risk: 1 on track, 2 unknown",
      issueKeys: [],
    });
    expect(riskSummary(some)).toHaveLength(3);
    expect(atRiskLine(input({ flow: [flowOf({ due: [due("A-1", "on_track")] })] }))).toMatchObject({
      level: "ok",
      text: "none overdue or at risk: 1 on track",
    });
    expect(atRiskLine(input({ flow: [flowOf({ due: [due("A-2", "unknown")] })] })).text).toBe(
      "unknown for the 1 open card with a due date",
    );
    expect(
      atRiskLine(input({ flow: [flowOf({ due: [due("A-2", "unknown"), due("A-3", "unknown")] })] })),
    ).toMatchObject({ level: "unknown", text: "unknown for all 2 open cards with a due date" });
  });
});

describe("slow", () => {
  test("names the column that holds the slow cards, most first; slowest, then stalled, then blocked", () => {
    const l = slowLine(
      input({
        issues: [
          slowDiff("A-1", "Dev", 3),
          slowDiff("A-2", "Review", 2),
          slowDiff("A-3", "Review", 5),
          stalledDiff("A-4", 10),
          stalledDiff("A-5", 20),
        ],
        attention: [item("A-6", "blocked"), item("A-6", "flagged"), item("A-1", "blocked")],
      }),
    );
    expect(l.level).toBe("attention");
    // Each part names its own cards; a card named in an earlier part (A-1) is not named again.
    expect(l.text).toBe(
      "3 slow for their column (2 in Review, 1 in Dev): A-3, A-1, A-2; 2 stalled: A-5, A-4; 2 blocked or flagged in the window: A-6 (and 1 named above)",
    );
    expect(l.issueKeys).toEqual(["A-3", "A-1", "A-2", "A-5", "A-4", "A-6"]);
  });

  test("at most 3 cards per part; a card left unnamed in one part is named in the next", () => {
    const l = slowLine(
      input({
        issues: [
          slowDiff("A-1", "R", 9),
          slowDiff("A-2", "R", 8),
          slowDiff("A-3", "R", 7),
          { ...slowDiff("A-4", "R", 6), stalled: { seconds: 5 } } as unknown as IssueDiff,
          { ...slowDiff("A-5", "R", 5), stalled: { seconds: 9 } } as unknown as IssueDiff,
        ],
        attention: [item("A-1", "flagged")],
      }),
    );
    expect(l.text).toBe(
      "5 slow for their column (all in R): A-1, A-2, A-3 and 2 more; 2 stalled: A-5, A-4; 1 flagged in the window (named above)",
    );
    expect(l.issueKeys).toEqual(["A-1", "A-2", "A-3", "A-4", "A-5"]);
  });

  test("one column, one card, more than 3 columns; Jira text stays raw", () => {
    const text = (issues: IssueDiff[]): string => slowLine(input({ issues })).text;
    // Raw, as the rest of the JSON: the printed outputs clean it (cleanReport), HTML escapes it.
    expect(text([slowDiff("A-1", "Re\x1b[31mview", 2)])).toBe("1 slow for its column (in Re\x1b[31mview): A-1");
    expect(text([slowDiff("A-1", "Review", 2), slowDiff("A-2", "Review", 3)])).toBe(
      "2 slow for their column (all in Review): A-2, A-1",
    );
    // Equal counts keep the order of the slowest card in each column.
    expect(
      text([
        slowDiff("A-1", "W", 9),
        slowDiff("A-2", "X", 8),
        slowDiff("A-3", "Y", 7),
        slowDiff("A-4", "Z", 6),
        slowDiff("A-5", "Z", 1),
      ]),
    ).toBe("5 slow for their column (2 in Z, 1 in W, 1 in X, 1 elsewhere): A-1, A-2, A-3 and 2 more");
  });

  test("blocked alone, flagged alone", () => {
    expect(slowLine(input({ attention: [item("A-1", "blocked")] })).text).toBe("1 blocked in the window: A-1");
    expect(slowLine(input({ attention: [item("A-1", "flagged")] })).text).toBe("1 flagged in the window: A-1");
  });

  test("what it cannot judge: no history, no column with enough done cards, stalled off", () => {
    expect(slowLine(input())).toMatchObject({
      level: "ok",
      text: "no card slow for its column or stalled; none became blocked or flagged in the window",
    });
    expect(slowLine(input({ flow: undefined }))).toMatchObject({
      level: "unknown",
      text: "no card stalled; none became blocked or flagged in the window; slow for their column unknown (no history read)",
    });
    // A column with cards in it but too few done cards: those cards were not judged.
    const blocked = input({
      flow: [
        flowOf({ columns: [enough, thin("Blocked")], due: [due("A-1", "on_track")], compare: trend([measure({})]) }),
      ],
    });
    expect(slowLine(blocked)).toMatchObject({
      level: "unknown",
      text: "no card stalled; none became blocked or flagged in the window; slow for their column: none in the judged columns; unknown in Blocked (not enough history)",
    });
    expect(riskSummary(blocked)).toHaveLength(3);
    // With slow cards found, the unknown part follows them.
    expect(slowLine({ ...blocked, issues: [slowDiff("A-1", "Review", 3)] }).text).toBe(
      "1 slow for its column (in Review): A-1; slow for their column unknown in Blocked (not enough history)",
    );
    // At most 3 columns, then how many more: one more column, two more columns.
    const cols = (k: number) =>
      input({ flow: [flowOf({ columns: ["Q", "R", "S", "T", "U"].slice(0, k).map((c) => thin(c)) })] });
    expect(slowLine(cols(4)).text).toEndWith("unknown in Q, R, S and 1 more column (not enough history)");
    expect(slowLine(cols(5)).text).toEndWith("unknown in Q, R, S and 2 more columns (not enough history)");
    // An empty column without history leaves nothing unjudged.
    expect(slowLine(input({ flow: [flowOf({ columns: [enough, thin("Blocked", 0)] })] })).level).toBe("ok");
    // Any scope counts, and the columns are named with their scope; at most 3, then how many more.
    const two = input({
      scopes: [scope("a", "Team A"), scope("b", "Team B")],
      flow: [flowOf(), flowOf({ scopeId: "b", columns: [thin("Q"), thin("R"), thin("S"), thin("T"), thin("U")] })],
    });
    expect(slowLine(two)).toMatchObject({
      level: "unknown",
      text: "no card stalled; none became blocked or flagged in the window; slow for their column: none in the judged columns; unknown in Q (Team B), R (Team B), S (Team B) and 2 more columns (not enough history)",
    });
    expect(slowLine(input({ stalledDays: null }))).toMatchObject({
      level: "unknown",
      text: "no card slow for its column; none became blocked or flagged in the window; stalled not checked",
    });
    // Cards not judged: a gap in the changelog, a status on no board column; a cut history.
    const gaps = (keys: string[], reason: "changelog_gap" | "no_column" = "changelog_gap") =>
      keys.map((issueKey) => ({ issueKey, reason, column: "In Progress" }));
    // A thin column and a card not judged: "among the judged cards", since a judged column has an unjudged card.
    expect(
      slowLine(input({ flow: [flowOf({ columns: [enough, thin("Blocked")], unjudged: gaps(["A-7"]) })] })).text,
    ).toBe(
      "no card stalled; none became blocked or flagged in the window; slow for their column: none among the judged cards; unknown in Blocked (not enough history); unknown for 1 card (gap in the changelog): A-7",
    );
    expect(slowLine(input({ flow: [flowOf({ unjudged: gaps(["A-7"]) })] }))).toMatchObject({
      level: "unknown",
      text: "no card stalled; none became blocked or flagged in the window; slow for their column: none among the judged cards; unknown for 1 card (gap in the changelog): A-7",
      issueKeys: ["A-7"],
    });
    expect(
      slowLine(
        input({ flow: [flowOf({ unjudged: [...gaps(["A-1", "A-2", "A-3", "A-4"]), ...gaps(["B-1"], "no_column")] })] }),
      ).text,
    ).toBe(
      "no card stalled; none became blocked or flagged in the window; slow for their column: none among the judged cards; unknown for 4 cards (gap in the changelog): A-1, A-2, A-3 and 1 more; unknown for 1 card (status on no board column): B-1",
    );
    expect(slowLine(input({ flow: [flowOf({ truncated: true })] }))).toMatchObject({
      level: "unknown",
      text: "no card stalled; none became blocked or flagged in the window; slow for their column: none among the judged cards; unknown (history cut at --history-max: open cards may be missing; raise --history-max)",
    });
    // A finding is still said, with what could not be judged after it.
    expect(slowLine(input({ flow: undefined, issues: [stalledDiff("A-1", 1)] }))).toMatchObject({
      level: "attention",
      text: "1 stalled: A-1; slow for their column unknown (no history read)",
    });
  });
});

describe("changed", () => {
  const fewer = measure({ verdict: "lower", attention: true });
  const shorter = measure({ measure: "cycle_time", value: 86_400, verdict: "lower", usual: null });
  test("the flagged measures; attention when one can delay work, else change", () => {
    expect(changedLine(input({ flow: [flowOf({ compare: trend([fewer, shorter, measure({})]) })] }))).toMatchObject({
      level: "attention",
      text: "against the earlier 24h windows: done fewer than usual (1; usual 6 to 7), cycle time shorter than usual (1d)",
      issueKeys: [],
    });
    expect(changedLine(input({ flow: [flowOf({ compare: trend([shorter]) })] })).level).toBe("change");
  });

  test("sudden or ongoing, in the words of Compared with before; one usual value", () => {
    const text = (m: Partial<TrendMeasure>): string =>
      changedLine(input({ flow: [flowOf({ compare: trend([{ ...fewer, ...m }]) })] })).text;
    expect(text({ previousVerdict: "lower" })).toBe(
      "against the earlier 24h windows: done fewer than usual (1; usual 6 to 7; as in the previous 24h)",
    );
    expect(text({ previousVerdict: "usual" })).toBe(
      "against the earlier 24h windows: done fewer than usual (1; usual 6 to 7; the previous 24h was usual)",
    );
    expect(text({ previousVerdict: "higher" })).toBe(
      "against the earlier 24h windows: done fewer than usual (1; usual 6 to 7)",
    );
    expect(text({ previousVerdict: "not_enough_history" })).toBe(
      "against the earlier 24h windows: done fewer than usual (1; usual 6 to 7)",
    );
    expect(text({ value: 5, verdict: "higher", usual: { low: 0, median: 0, high: 0, windows: 11 } })).toBe(
      "against the earlier 24h windows: done more than usual (5; usual 0)",
    );
  });

  test("names the scope when the report has several; says which scopes it could not judge", () => {
    const two = { scopes: [scope("a", "Team A"), scope("b", "Team B")] };
    expect(
      changedLine(
        input({
          ...two,
          flow: [flowOf({ compare: trend([measure({})]) }), flowOf({ scopeId: "b", compare: trend([fewer]) })],
        }),
      ).text,
    ).toBe("against the earlier 24h windows: Team B: done fewer than usual (1; usual 6 to 7)");
    expect(
      changedLine(
        input({
          ...two,
          flow: [
            flowOf({ compare: trend([measure({})]) }),
            flowOf({ scopeId: "b", compare: trend([], { limit: "the window is shorter than a day" }) }),
          ],
        }),
      ),
    ).toMatchObject({
      level: "unknown",
      text: "against the earlier 24h windows: Team A: no notable change · Team B: unknown (not enough history)",
    });
    expect(
      changedLine(
        input({
          ...two,
          flow: [flowOf({ compare: trend([measure({})]) }), flowOf({ scopeId: "b", compare: trend([measure({})]) })],
        }),
      ),
    ).toMatchObject({
      level: "ok",
      text: "against the earlier 24h windows: Team A, Team B: no notable change",
    });
    // Every quiet scope unknown: one short line.
    expect(
      changedLine(
        input({
          ...two,
          flow: [
            flowOf({ compare: trend([], { limit: "x" }) }),
            flowOf({ scopeId: "b", compare: trend([], { limit: "x" }) }),
          ],
        }),
      ),
    ).toMatchObject({ level: "unknown", text: "unknown (not enough history)" });
  });

  test("no change, too few to show a drop, not enough history, no history", () => {
    expect(changedLine(input({ flow: [flowOf({ compare: trend([measure({})]) })] }))).toMatchObject({
      level: "ok",
      text: "no notable change against the earlier 24h windows",
    });
    expect(
      changedLine(input({ flow: [flowOf({ compare: trend([measure({ tooFewToShowDrop: true })]) })] })),
    ).toMatchObject({
      level: "unknown",
      text: "no notable change against the earlier 24h windows, but too few cards per 24h to show a drop",
    });
    // A measure not judged: named, and the line is not clear.
    const partly = input({
      flow: [
        flowOf({
          due: [due("A-1", "on_track")],
          compare: trend([measure({}), measure({ measure: "cycle_time", value: null, verdict: "not_enough_history" })]),
        }),
      ],
    });
    expect(changedLine(partly)).toMatchObject({
      level: "unknown",
      text: "no notable change against the earlier 24h windows; not judged: cycle time (not enough history)",
    });
    expect(riskSummary(partly)).toHaveLength(3);
    expect(
      changedLine(input({ flow: [flowOf({ compare: trend([measure({ verdict: "not_enough_history" })]) })] })).text,
    ).toBe("unknown (not enough history)");
    expect(changedLine(input({ flow: [flowOf({ compare: trend([], { limit: "x" }) })] })).text).toBe(
      "unknown (not enough history)",
    );
    expect(changedLine(input({ flow: undefined })).text).toBe("unknown (no history read)");
  });
});

describe("a scope without a history read, beside one with", () => {
  test("no question is clear for it", () => {
    const r = input({
      scopes: [scope("a", "Team A"), scope("b", "Team B")],
      flow: [flowOf({ due: [due("A-1", "on_track")], compare: trend([measure({})]) })],
    });
    expect(riskSummary(r).map((l) => [l.level, l.text])).toEqual([
      ["unknown", "none overdue or at risk: 1 on track; unknown in Team B (no history read)"],
      [
        "unknown",
        "no card stalled; none became blocked or flagged in the window; slow for their column: none among the judged cards; unknown in Team B (no history read)",
      ],
      ["unknown", "against the earlier 24h windows: Team A: no notable change · Team B: unknown (no history read)"],
    ]);
    const fewer = measure({ verdict: "lower", attention: true });
    expect(changedLine({ ...r, flow: [flowOf({ compare: trend([fewer]) })] }).text).toBe(
      "against the earlier 24h windows: Team A: done fewer than usual (1; usual 6 to 7); unknown in Team B (no history read)",
    );
  });
});

describe("the summary", () => {
  test("one line per question in order; one line when all three found nothing", () => {
    expect(riskSummary(input()).map((l) => l.question)).toEqual(["at_risk", "slow", "changed"]);
    const clear = input({ flow: [flowOf({ due: [due("A-1", "on_track")], compare: trend([measure({})]) })] });
    expect(riskSummary(clear)).toEqual([
      {
        question: "all",
        level: "ok",
        label: "Risk",
        text: "nothing at risk, slow, newly blocked or changed",
        issueKeys: [],
      },
    ]);
    // One question not ok keeps all three; blocked and flagged are said to be in the window.
    const three = riskSummary({ ...clear, stalledDays: null });
    expect(three).toHaveLength(3);
    expect(three[1]!.text).toContain("none became blocked or flagged in the window");
    expect(riskSummary({ ...clear, reads: [{ scopeId: "a", search: "truncated" }] })[1]!.text).toContain(
      "blocked or flagged in the window unknown",
    );
  });

  test("a read that failed or was cut: never the all-clear; the line it touches says what is unknown", () => {
    const clear = input({ flow: [flowOf({ due: [due("A-1", "on_track")], compare: trend([measure({})]) })] });
    const ok = "no card slow for its column";
    const cases: Array<[Omit<NonNullable<RiskInput["reads"]>[number], "scopeId">, number, string]> = [
      [
        { stalled: "failed" },
        1,
        `${ok}; none became blocked or flagged in the window; stalled unknown (the read failed)`,
      ],
      [
        { stalled: "truncated" },
        1,
        `${ok}; none became blocked or flagged in the window; stalled unknown (search cut at --max-issues; raise it)`,
      ],
      [
        { search: "truncated" },
        1,
        `${ok} or stalled; blocked or flagged in the window unknown (search cut at --max-issues; raise it)`,
      ],
      [
        { left: "failed" },
        1,
        `${ok} or stalled; blocked or flagged in the window unknown for cards that left the scope (the read failed)`,
      ],
    ];
    for (const [read, at, text] of cases) {
      const lines = riskSummary({ ...clear, reads: [{ scopeId: "a", ...read }] });
      expect(lines).toHaveLength(3);
      expect(lines[at]).toMatchObject({ level: "unknown", text });
      // The others stay as they were.
      expect(lines.filter((l) => l.level === "unknown")).toHaveLength(1);
    }
    // A failed history read leaves the scope without a flow: every question says so.
    expect(
      riskSummary({ ...clear, flow: [], reads: [{ scopeId: "a", history: "failed" }] }).map((l) => [l.level, l.text]),
    ).toEqual([
      ["unknown", "unknown (the history read failed)"],
      [
        "unknown",
        "no card stalled; none became blocked or flagged in the window; slow for their column unknown (the history read failed)",
      ],
      ["unknown", "unknown (the history read failed)"],
    ]);
    // The left read cut, and a read flag with every line clear (a guard): three lines, no all-clear.
    expect(riskSummary({ ...clear, reads: [{ scopeId: "a", left: "truncated" }] })[1]!.text).toBe(
      `${ok} or stalled; blocked or flagged in the window unknown for cards that left the scope (search cut at --max-issues; raise it)`,
    );
    expect(riskSummary({ ...clear, stalledDays: 5, reads: [{ scopeId: "zz", stalled: "failed" }] })).toHaveLength(3);
    // A cut history: its line is the flow's (flow.truncated), the read is kept too.
    const cut = riskSummary({
      ...clear,
      flow: [{ ...clear.flow![0]!, truncated: true }],
      reads: [{ scopeId: "a", history: "truncated" }],
    });
    expect(cut.map((l) => l.level)).toEqual(["unknown", "unknown", "ok"]);
    expect(cut[0]!.text).toBe(
      "none overdue or at risk: 1 on track; history cut at --history-max: open cards may be missing; raise --history-max",
    );
    // A finding is still shown, and what is unknown after it.
    expect(
      slowLine({ ...clear, issues: [stalledDiff("A-1", 1)], reads: [{ scopeId: "a", stalled: "truncated" }] }),
    ).toMatchObject({
      level: "attention",
      text: "1 stalled: A-1; more stalled unknown (search cut at --max-issues; raise it)",
    });
    // Several scopes: the scope is named; "no card stalled" still holds for the others.
    const two = input({
      scopes: [scope("a", "Team A"), scope("b", "Team B")],
      flow: [flowOf(), flowOf({ scopeId: "b" })],
      reads: [{ scopeId: "b", stalled: "failed" }],
    });
    expect(slowLine(two)).toMatchObject({
      level: "unknown",
      text: `${ok}; none became blocked or flagged in the window; stalled unknown in Team B (the read failed)`,
    });
    // Only one scope's history failed: that scope is named with why.
    expect(atRiskLine({ ...two, reads: [{ scopeId: "b", history: "failed" }], flow: [flowOf({ due: [] })] }).text).toBe(
      "unknown (no open card has a due date); unknown in Team B (the history read failed)",
    );
  });

  test("keys: at most 3 named, then how many more; segments cut out whole keys only", () => {
    expect(keyList(["A-1", "A-2", "A-3"])).toBe("A-1, A-2, A-3");
    expect(keyList(["A-1", "A-2", "A-3", "A-4"])).toBe("A-1, A-2, A-3 and 1 more");
    const l: RiskLine = {
      question: "slow",
      level: "attention",
      label: "Slow",
      text: "2 slow: A-12, A-1",
      issueKeys: ["A-1", "A-12"],
    };
    expect(riskSegments(l)).toEqual([
      { text: "2 slow: " },
      { text: "A-12", key: "A-12" },
      { text: ", " },
      { text: "A-1", key: "A-1" },
    ]);
    expect(riskSegments({ ...l, issueKeys: [] })).toEqual([{ text: l.text }]);
    expect(riskSegments({ ...l, text: "2 slow: A-12, A-1 and 2 more" }).at(-1)).toEqual({ text: " and 2 more" });
    // Every key the line names is cut out, not only the first three of issueKeys.
    const four = slowLine(
      input({
        issues: [
          slowDiff("A-1", "R", 4),
          slowDiff("A-2", "R", 3),
          slowDiff("A-3", "R", 2),
          slowDiff("A-4", "R", 1),
          stalledDiff("A-9", 1),
        ],
      }),
    );
    expect(riskSegments(four)).toContainEqual({ text: "A-9", key: "A-9" });
  });
});

describe("from a built report: cards that cannot be judged", () => {
  const board = (columns: Array<[string, string[]]>) => ({
    scopes: [{ ...BOARD, columns: columns.map(([name, statusIds]) => ({ name, statusIds })) }],
  });
  const slowText = (r: Report): RiskLine => r.summary.risk.find((l) => l.question === "slow")!;

  // Leaves Blocked (5), which it never entered: a gap.
  const gapCard = (over: Partial<IssueRecord> = {}): IssueRecord =>
    issue({
      id: "700",
      key: "ABC-700",
      status: STATUSES[1]!,
      histories: [hist(T0 - 480 * H, [statusItem("1", "3")]), hist(T0 - 470 * H, [statusItem("5", "2")])],
      comments: [{ id: "c", author: human(), created: T0 + 2 * H, updated: T0 + 2 * H, body: "x" }],
      ...over,
    });
  /** A report from a history only: the done cards and `extra`, in each of `scopes`. */
  const fromHistory = (extra: IssueRecord[], scopes: Scope[] = [BOARD], over: Partial<DiffContext> = {}): Report => {
    const ctx = context({ stalledDays: 5, scopes, ...over });
    return buildReport({
      site: "https://example.atlassian.net",
      mode: "net",
      ctx,
      now: ctx.until,
      warnings: [],
      fields: { include: null, exclude: [] },
      issues: [],
      history: scopes.map((s) => ({
        scopeId: s.id,
        since: ctx.until - 12 * 7 * DAY,
        until: ctx.until,
        issues: [...doneCards(), ...extra].map((i) => ({ ...i, inScopeIds: [s.id] })),
        truncated: false,
        issuesRead: 0,
        requests: 0,
      })),
    });
  };

  test("a gap in the changelog hides a card's time in its column: named, and unknown", () => {
    const r = sampleReport([], {}, true, [gapCard()]);
    expect(r.flow![0]!.unjudged).toEqual([{ issueKey: "ABC-700", reason: "changelog_gap", column: "In Progress" }]);
    expect(r.summary.risk).toHaveLength(3);
    expect(slowText(r).text).toContain("; slow for their column unknown for 1 card (gap in the changelog): ABC-700");
    expect(slowText(r).issueKeys).toContain("ABC-700");
    // Without it the same history is clear for slow; a gap card in To Do (not in progress) keeps it clear.
    expect(slowText(fromHistory([])).level).toBe("ok");
    const toDo = gapCard({
      status: STATUSES[0]!,
      histories: [hist(T0 - 480 * H, [statusItem("2", "3")]), hist(T0 - 470 * H, [statusItem("5", "1")])],
    });
    const waiting = fromHistory([toDo]);
    expect([waiting.flow![0]!.unjudged, slowText(waiting).level]).toEqual([[], "ok"]);
    // In two scopes, the card counts once, in its primary scope (the first).
    const two = fromHistory([gapCard()], [BOARD, { ...BOARD, id: "board:2", boardId: 2, label: "Other board" }]);
    expect(two.flow!.map((f) => f.unjudged!.map((u) => u.issueKey))).toEqual([["ABC-700"], []]);
    expect(slowText(two).text).toContain("unknown for 1 card (gap in the changelog): ABC-700");
  });

  test("a status on no board column counts as not judged only when it is in progress", () => {
    const off = (category: StatusCategory) => {
      const status = { id: "7", name: "Parked", category };
      const r = fromHistory(
        [
          issue({
            id: "702",
            key: "ABC-702",
            status,
            histories: [
              hist(T0 - 300 * H, [
                { field: "status", fieldId: "status", from: "1", fromText: "To Do", to: "7", toText: "Parked" },
              ]),
            ],
          }),
        ],
        [BOARD],
        { statuses: new Map([...STATUSES, status].map((s) => [s.id, s])) },
      );
      return [r.flow![0]!.unjudged!.map((u) => u.reason), slowText(r).level];
    };
    expect(off("new")).toEqual([[], "ok"]);
    expect(off("indeterminate")).toEqual([["no_column"], "unknown"]);
  });

  test("a column with cards in it but too few done cards", () => {
    const columns: Array<[string, string[]]> = [
      ["To Do", ["1"]],
      ["In Progress", ["2"]],
      ["Blocked", ["5"]],
      ["Review", ["3"]],
      ["Done", ["4"]],
    ];
    const stuck = issue({
      id: "701",
      key: "ABC-701",
      status: STATUSES[4]!,
      histories: [hist(T0 + 24 * H - 400 * H, [statusItem("1", "5")])],
    });
    const r = sampleReport([], board(columns), true, [stuck]);
    expect(r.flow![0]!.columns.find((c) => c.column === "Blocked")!.openCards).toBe(1);
    expect(slowText(r)).toMatchObject({ level: "attention" });
    expect(slowText(r).text).toContain("slow for their column unknown in Blocked (not enough history)");
  });

  test("a status on no board column: no forecast, overdue when the due day is over, else unknown", () => {
    // Blocked (5) is on no column of this board.
    const columns: Array<[string, string[]]> = [
      ["To Do", ["1"]],
      ["In Progress", ["2"]],
      ["Review", ["3"]],
      ["Done", ["4"]],
    ];
    const off = (id: string, dueDate: string) =>
      issue({
        id,
        key: `ABC-${id}`,
        status: STATUSES[4]!,
        dueDate,
        histories: [hist(T0 - 300 * H, [statusItem("1", "5")])],
      });
    const late = Array.from({ length: 21 }, (_, i) => off(String(800 + i), "2026-11-10"));
    const r = sampleReport([], { ...board(columns), untilIsNow: true, jiraTimeZone: "UTC" }, true, [
      ...late,
      off("900", "2026-12-20"),
    ]);
    const due = r.flow![0]!.due!;
    expect(due.find((c) => c.issueKey === "ABC-800")).toMatchObject({
      risk: "overdue",
      method: "none",
      column: "Blocked",
      message: "due 10 Nov; overdue",
    });
    expect(due.find((c) => c.issueKey === "ABC-900")).toMatchObject({
      risk: "unknown",
      message: "due 20 Dec; no forecast: risk unknown",
    });
    expect(r.summary.dueAtRisk).toBe(21);
    expect(r.attention.filter((a) => a.code === "due_date_at_risk")).toHaveLength(21);
    expect(r.summary.risk[0]!.text).toStartWith(
      "21 overdue (of 22 open cards with a due date): ABC-800, ABC-801, ABC-802 and 18 more",
    );
    // The printed outputs show 20 and say how many more; the heading counts the cards without a forecast.
    const text = renderText(r, { color: false, brief: false, textLines: 4, width: 200 });
    expect(text).toContain("and 1 more overdue or at risk (the 20 most at risk are listed; JSON has all)");
    expect(text).toContain(
      "22 open cards with a due date, forecast from the cards done in the last 12w (22 without a forecast)",
    );
    // Not judged for slow either: their status is on no column.
    expect(slowText(r).text).toContain(
      "unknown for 22 cards (status on no board column): ABC-800, ABC-801, ABC-802 and 19 more",
    );
  });
});
