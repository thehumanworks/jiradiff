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
import type { ScopeTrend, TrendMeasure } from "../src/trend.ts";

// Hand-made report parts: only the fields the risk summary reads.
const DAY = 86_400_000;
const enough: FlowColumn = { column: "Review", n: 12, enough: true } as FlowColumn;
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
    expect(atRiskLine(input({ flow: [flowOf({ due: [] })] })).text).toBe("unknown (no open card has a due date)");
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

  test("nothing at risk: on track, or unknown when no card is on track", () => {
    expect(
      atRiskLine(input({ flow: [flowOf({ due: [due("A-1", "on_track"), due("A-2", "unknown")] })] })),
    ).toMatchObject({ level: "ok", text: "none overdue or at risk: 1 on track, 1 unknown", issueKeys: [] });
    expect(atRiskLine(input({ flow: [flowOf({ due: [due("A-1", "on_track")] })] })).text).toBe(
      "none overdue or at risk: 1 on track",
    );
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
    expect(l.text).toBe(
      "3 slow for their column (2 in Review, 1 in Dev); 2 stalled; 2 blocked or flagged in the window: A-3, A-1, A-2 and 3 more",
    );
    expect(l.issueKeys).toEqual(["A-3", "A-1", "A-2", "A-5", "A-4", "A-6"]);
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
      text: "no card slow for its column, stalled, blocked or flagged",
    });
    expect(slowLine(input({ flow: undefined }))).toMatchObject({
      level: "unknown",
      text: "no card stalled, blocked or flagged; slow for their column unknown (no history read)",
    });
    expect(slowLine(input({ flow: [flowOf({ columns: [{ ...enough, enough: false }] })] })).text).toBe(
      "no card stalled, blocked or flagged; slow for their column unknown (not enough history)",
    );
    expect(slowLine(input({ stalledDays: null }))).toMatchObject({
      level: "unknown",
      text: "no card slow for its column, blocked or flagged; stalled not checked",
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
      text: "no notable change against the earlier 24h windows in Team A; unknown in Team B (not enough history)",
    });
  });

  test("no change, too few to show a drop, not enough history, no history", () => {
    expect(changedLine(input({ flow: [flowOf({ compare: trend([measure({})]) })] }))).toMatchObject({
      level: "ok",
      text: "no notable change against the earlier 24h windows",
    });
    expect(
      changedLine(input({ flow: [flowOf({ compare: trend([measure({ tooFewToShowDrop: true })]) })] })),
    ).toMatchObject({ level: "unknown", text: "no notable change, but too few cards per 24h to show a drop" });
    expect(
      changedLine(input({ flow: [flowOf({ compare: trend([measure({ verdict: "not_enough_history" })]) })] })).text,
    ).toBe("unknown (not enough history)");
    expect(changedLine(input({ flow: [flowOf({ compare: trend([], { limit: "x" }) })] })).text).toBe(
      "unknown (not enough history)",
    );
    expect(changedLine(input({ flow: undefined })).text).toBe("unknown (no history read)");
  });
});

describe("the summary", () => {
  test("one line per question in order; one line when all three found nothing", () => {
    expect(riskSummary(input()).map((l) => l.question)).toEqual(["at_risk", "slow", "changed"]);
    const clear = input({ flow: [flowOf({ due: [due("A-1", "on_track")], compare: trend([measure({})]) })] });
    expect(riskSummary(clear)).toEqual([
      { question: "all", level: "ok", label: "Risk", text: "nothing at risk, slow or changed", issueKeys: [] },
    ]);
    // One question not ok keeps all three.
    expect(riskSummary({ ...clear, stalledDays: null })).toHaveLength(3);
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
  });
});
