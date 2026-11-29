import { describe, expect, test } from "bun:test";
import type { DiffContext } from "../src/diff.ts";
import type { Report } from "../src/report.ts";
import { riskSummary } from "../src/risksummary.ts";
import { renderWeeklyPage } from "../src/render/weeklyhtml.ts";
import { weeklyArgs } from "../src/service.ts";
import { FINISHED_NOTE, weeklyJson, weeklyMarkdown, weeklySummary, weeklyText } from "../src/weekly.ts";
import { H, T0, hist, human, issue, statusItem } from "./helpers.ts";
import { dueCards, reworkCards, sampleReport, stalledIssue, trendCards } from "./sample.ts";

const UNTIL = T0 + 24 * H;
const WEEK = { since: UNTIL - 7 * 24 * H, stalledDays: 5, untilIsNow: true, jiraTimeZone: "UTC" };

/** The sample report over the 7 days to UNTIL, with its history: something in every section. */
const week = (over: Partial<DiffContext> = {}, extra = [stalledIssue()]): Report =>
  sampleReport(extra, { ...WEEK, timezone: "Europe/London", ...over }, true, [
    ...trendCards(),
    ...reworkCards(),
    ...dueCards(),
  ]);

/** Cards moved from In Progress to Done in the week. */
const finishedCards = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    issue({
      id: String(600 + i),
      key: `ABC-${600 + i}`,
      summary: `Finished card ${i}`,
      status: { id: "4", name: "Done", category: "done" },
      histories: [
        hist(T0 - 48 * H, [statusItem("1", "2")]),
        hist(T0 + i * 60_000, [statusItem("2", "4")], human("Bo")),
      ],
    }),
  );

describe("weekly summary", () => {
  test("text for agents: the period, the risk lines, finished, the watch list and the weeks before, in a fixed order", () => {
    expect(weeklyText(week())).toBe(GOLDEN);
  });

  test("Markdown: the period with its zone, then each section; keys link to the site", () => {
    const md = weeklyMarkdown(week());
    expect(md).toStartWith(
      "# Weekly summary: Team board (board 1)\n\n_Thu 19 Nov 2026 12:00 → Thu 26 Nov 2026 12:00 (7d to now, Europe/London)_\n\n**At risk:** 1 overdue",
    );
    const heads = [...md.matchAll(/^## (.*)$/gm)].map((m) => m[1]);
    expect(heads).toEqual([
      "Finished: 2 cards",
      "Slow, stalled or at risk of missing its due date",
      "Compared with the weeks before",
    ]);
    expect(md).toContain(
      "- [ABC-107](https://example.atlassian.net/browse/ABC-107) 6d 4h in Review over 2 visits; usual 8h to 1d — Retry failed payment webhooks (Ann Lee)",
    );
    expect(md).toContain("- ⚠ **Done:** 31 cards; previous 7d: 42; usual 38 to 57: fewer than usual");
    expect(md).toContain("  - ⚠ **Back from Review:** 8 of 37 that left (22%)");
    const page = renderWeeklyPage(week());
    expect(page).toContain("(2, and 1 more under Stalled)");
    expect(page).toContain("<b>3</b><span>slow");
    // Evidence, never a reason or advice.
    for (const out of [md, weeklyText(week()), renderWeeklyPage(week())]) expect(out).not.toMatch(/because|should/i);
  });

  test("lists are capped with 'and N more'; JSON has every card", () => {
    const r = week({}, [stalledIssue(), ...finishedCards(12)]);
    for (let i = 0; i < 6; i++)
      r.attention.push({ ...r.attention.find((a) => a.code === "stalled")!, issueKey: `ABC-${900 + i}` });
    const md = weeklyMarkdown(r);
    expect(md).toContain("## Finished: 14 cards");
    expect(md.match(/^- \[ABC-6\d\d\]/gm)).toHaveLength(10);
    expect(md).toContain("- _and 4 more_");
    expect(md).toContain("**Stalled (7)**");
    // The risk line counts 3 slow cards; the stalled one is listed under Stalled, and the group says so.
    expect(md).toContain("**Slow for its column (2, and 1 more under Stalled)**");
    expect(md).toContain(
      "## Finished: 14 cards\n\n_Finished counts cards that ended the week done; Done below counts every move into done._\n",
    );
    expect(md).toContain("- _and 2 more_");
    const text = weeklyText(r);
    expect(text).toContain("finished 14 cards | shown 10 | note ");
    expect(text).toContain("watch stalled 7 | shown 5\n");
    expect(text).toContain("  and 2 more (format=json has all)\n");
    const json = JSON.parse(weeklyJson(r));
    expect(json.finished.cards).toHaveLength(14);
    expect(json.watch.groups.find((g: any) => g.code === "stalled").cards).toHaveLength(7);
    expect(json).toMatchObject({ schemaVersion: 1, window: { since: "2026-11-19T12:00:00+00:00", endsNow: true } });
  });

  test("never all clear without evidence: unknown lines, a failed or cut read, a past week", () => {
    // No history: every risk line unknown, the watch list not judged, the comparison unknown.
    const bare = sampleReport([], { since: UNTIL - 7 * 24 * H });
    const w = weeklySummary(bare);
    expect(w.risk.map((l) => l.level)).toEqual(["unknown", "unknown", "unknown"]);
    expect(w.watch).toMatchObject({ groups: [], judged: false, counts: { due: null, slow: null, stalled: null } });
    const unjudged =
      "None found among the cards judged, but not everything could be judged: see At risk and Slow above.";
    expect(w.watch.text).toBe(unjudged);
    expect(weeklyText(bare)).toContain(`\nwatch unknown | ${unjudged}\n`);
    expect(weeklyMarkdown(bare)).toContain(`\n_${unjudged}_\n`);
    const barePage = renderWeeklyPage(bare);
    expect(barePage).toContain(`<p class="muted">${unjudged}</p>`);
    // No zero over a question not judged: "?" on the tiles.
    for (const label of ["due at risk", "slow", "stalled"]) {
      expect(barePage).not.toContain(`<b>0</b><span>${label}`);
      expect(barePage).toContain(`<b>?</b><span>${label}`);
    }
    expect(w.flow[0]!.heading).toBe("unknown (no history read)");

    // Judged everywhere and found nothing: the only case that says so, with zeros.
    const clear = week();
    clear.attention = [];
    clear.issues = clear.issues.filter((d) => !d.stalled && d.flow?.verdict !== "slow");
    clear.summary = {
      ...clear.summary,
      risk: [{ question: "all", level: "ok", label: "Risk", text: "x", issueKeys: [] }],
    };
    expect(weeklySummary(clear).watch).toMatchObject({
      judged: true,
      counts: { due: 0, slow: 0, stalled: 0 },
      text: "None found: no card is slow for its column, stalled or at risk of missing its due date.",
    });
    // ... but not with the stalled rule off, a scope without its history, or a read that came back cut.
    for (const off of [
      { ...clear, stalledDays: null },
      { ...clear, flow: [] },
      { ...clear, reads: [{ scopeId: "board:1", left: "truncated" as const }] },
    ])
      expect(weeklySummary(off).watch.judged).toBe(false);
    expect(weeklySummary({ ...clear, stalledDays: null }).watch.counts).toEqual({ due: 0, slow: 0, stalled: null });
    expect(weeklySummary({ ...clear, flow: [] }).watch.counts).toEqual({ due: 0, slow: null, stalled: 0 });
    const reads = (x: object) => weeklySummary({ ...clear, reads: [{ scopeId: "board:1", ...x }] }).watch.counts;
    expect(reads({ stalled: "failed" })).toEqual({ due: 0, slow: 0, stalled: null });
    expect(reads({ history: "truncated" })).toEqual({ due: 0, slow: null, stalled: 0 });
    // Slow not judged for every card: a card behind a changelog gap, or a column with open cards and too little history.
    const f0 = clear.flow![0]!;
    expect(f0.columns.some((c) => c.openCards > 0)).toBe(true);
    for (const flow of [
      { ...f0, unjudged: [{ issueKey: "ABC-1", reason: "changelog_gap" as const, column: "In Progress" }] },
      { ...f0, columns: f0.columns.map((c) => (c.openCards > 0 ? { ...c, enough: false } : c)) },
    ]) {
      const r = { ...clear, flow: [flow] };
      expect(weeklySummary(r).watch.counts.slow).toBeNull();
      expect(renderWeeklyPage(r)).toContain("<b>?</b><span>slow");
    }
    // Found something, but not all judged: said under the list.
    const some = week();
    some.summary.risk[1] = { ...some.summary.risk[1]!, level: "unknown" };
    expect(weeklySummary(some).watch.text).toBe("Not everything could be judged: see At risk and Slow above.");
    expect(weeklySummary({ ...week(), stalledDays: null }).watch.text).toBe(
      "Not everything could be judged: see At risk and Slow above.",
    );

    // Reads that failed or were cut: in words, and the finished count is a lower bound.
    const cut = week();
    cut.reads = [{ scopeId: "board:1", search: "truncated", stalled: "failed", history: "truncated" }];
    cut.warnings = ["capped <here>"];
    cut.summary.risk = riskSummary(cut);
    const md = weeklyMarkdown(cut);
    expect(md).toContain("## Finished: at least 2 cards");
    const notKnown = [
      "Team board (board 1): the window search was cut at --max-issues; raise it: finished cards and changes may be missing",
      "Team board (board 1): the stalled read failed: stalled cards unknown",
      "Team board (board 1): the history was cut at --history-max: open cards may be missing; raise --history-max",
    ];
    expect(md).toContain(`## Not known\n\n${notKnown.map((u) => `- ${u}\n`).join("")}- ⚠ capped \\<here\\>\n`);
    const text = weeklyText(cut);
    expect(text).toContain("\nrisk slow attention | ");
    expect(text).toContain("stalled unknown (the read failed)");
    expect(text).toEndWith(`${notKnown.map((u) => `unknown ${u}\n`).join("")}warning capped <here>\n`);
    const cutPage = renderWeeklyPage(cut);
    for (const u of notKnown) expect(cutPage).toContain(`<p class="warn">${u}</p>`);
    expect(cutPage).toContain('<p class="warn">Warning: capped &lt;here&gt;</p>');
    expect(cutPage).toContain("<b>≥2</b><span>finished");
    expect(cutPage).toContain(`<p class="muted">${FINISHED_NOTE}</p>`);

    // Cut with no finished card: no flat "none", no "at least 0".
    const none = { ...cut, issues: cut.issues.filter((d) => !["ABC-104", "ABC-108"].includes(d.key)) };
    const noneText = "None found in the cards read (the window search was cut).";
    expect(weeklyMarkdown(none)).toContain(`## Finished: ?\n\n_${FINISHED_NOTE}_\n\n${noneText}\n`);
    expect(weeklyText(none)).toContain(`\nfinished ? | ${noneText} | note `);
    const nonePage = renderWeeklyPage(none);
    expect(nonePage).toContain("<b>?</b><span>finished");
    expect(nonePage).toContain('Finished <span class="muted">?</span>');
    // The window search cut alone is enough.
    const onlyCut = renderWeeklyPage({ ...none, reads: [{ scopeId: "board:1", search: "truncated" }] });
    expect(onlyCut).toContain('Finished <span class="muted">?</span>');
    expect(onlyCut).toContain("<b>?</b><span>finished");
    expect(nonePage).toContain(`<p class="muted">${noneText}</p>`);
    for (const out of [weeklyMarkdown(none), weeklyText(none), nonePage]) {
      expect(out).not.toContain("No card moved to done");
      expect(out).not.toMatch(/at least 0|≥0/);
    }

    const failed = {
      ...cut,
      flow: undefined,
      reads: [
        { scopeId: "board:1", left: "truncated" as const, stalled: "truncated" as const, history: "failed" as const },
      ],
    };
    expect(weeklySummary(failed).unknown).toEqual([
      "Team board (board 1): the read for cards that left the scope was cut at --max-issues; raise it: finished cards that left it may be missing",
      "Team board (board 1): the stalled read was cut at --max-issues; raise it: more cards may be stalled",
      "Team board (board 1): the history read failed: slow cards, due dates and the comparison with earlier weeks unknown",
    ]);
    expect(weeklySummary(failed).finished).toMatchObject({
      atLeast: true,
      why: "the read for cards that left the scope was cut",
    });
    expect(weeklySummary(failed).flow[0]!.heading).toBe("unknown (the history read failed)");
    expect(weeklySummary({ ...failed, reads: [{ scopeId: "board:1", left: "failed" as const }] }).finished.why).toBe(
      "the read for cards that left the scope failed",
    );

    // A week that ended in the past: no "to now".
    const past = { ...bare, generatedAt: UNTIL + 24 * H };
    expect(weeklySummary(past).period).toBe("Thu 19 Nov 2026 12:00 → Thu 26 Nov 2026 12:00 (7d, UTC)");
  });

  test("Jira text is cleaned for text and Markdown and escaped in HTML", () => {
    const r = week();
    const d = r.issues.find((x) => x.key === "ABC-108")!;
    d.summary = "Bump | <b>logs</b>\x1b[31m red\nnext";
    expect(weeklyText(r)).toContain("  ABC-108 | Bump <b>logs</b> red next | Cara Diaz\n");
    expect(weeklyText(r)).not.toMatch(/\x1b/);
    expect(weeklyMarkdown(r)).toContain("Bump \\| \\<b\\>logs\\</b\\> red next");
    const page = renderWeeklyPage(r, { reportHref: "/?board=1&since=7d", apiHref: "/api/weekly?board=1" });
    expect(page).toContain("Bump | &lt;b&gt;logs&lt;/b&gt; red next");
    expect(page).toContain('<a href="/api/weekly?board=1&amp;format=markdown">Markdown</a>');
    expect(page).toContain(
      '<p class="win">Thu 19 Nov 2026 12:00 → Thu 26 Nov 2026 12:00 (7d to now, Europe/London)</p>',
    );
    expect(page).not.toContain("<script");
  });

  test("the window is the 7 days to --until; --since is refused", () => {
    expect(weeklyArgs({ board: ["42"] })).toMatchObject({ board: ["42"], since: "7d", until: undefined });
    expect(weeklyArgs({ board: ["42"], to: "2026-11-20", log: true })).toMatchObject({
      since: "7d",
      until: "2026-11-20",
      to: undefined,
      log: undefined,
    });
    expect(() => weeklyArgs({ since: "monday" })).toThrow("weekly covers the 7 days up to --until");
    expect(() => weeklyArgs({ from: "monday" })).toThrow("give the end with --until");
  });
});

const GOLDEN = `weekly Team board (board 1) | period Thu 19 Nov 2026 12:00 → Thu 26 Nov 2026 12:00 (7d to now, Europe/London) | utc 2026-11-19T12:00Z..2026-11-26T12:00Z
risk at_risk attention | 1 overdue (of 5 open cards with a due date): ABC-111
risk slow attention | 3 slow for their column (2 in In Progress, 1 in Review): ABC-106, ABC-107, ABC-103; 1 stalled (named above)
risk changed attention | against the earlier 7d windows: done fewer than usual (31; usual 38 to 57; the previous 7d was usual), moved back more than usual (8; usual 2 to 3; the previous 7d was usual), started fewer than usual (29; usual 41 to 55; the previous 7d was usual)
finished 2 cards | note Finished counts cards that ended the week done; Done below counts every move into done.
  ABC-108 | Bump the logging library to 2.4 | Cara Diaz
  ABC-104 | Update the onboarding emails | Ann
watch due_date_at_risk 1
  ABC-111 | due 24 Nov; overdue | Renew the payment provider certificate | Bob Ray
watch slow_for_column 2 | and 1 more under stalled
  ABC-107 | 6d 4h in Review over 2 visits; usual 8h to 1d | Retry failed payment webhooks | Ann Lee
  ABC-103 | 4d 20h in In Progress over 2 visits; usual 16h to 2d | Move billing jobs to the new queue | -
watch stalled 1
  ABC-106 | No activity for 10d · 13d in column In Progress; usual 16h to 2d | Migrate the audit log to the new storage cluster | Dan Moss
compare board:1 Team board (board 1) | the last 7d against the 11 7d windows before it; usual = lowest to highest
  done attention | 31 cards; previous 7d: 42; usual 38 to 57: fewer than usual; the previous 7d was usual
  started | 29; previous 7d: 43; usual 41 to 55: fewer than usual; the previous 7d was usual
  moved_back attention | 8; previous 7d: 2; usual 2 to 3: more than usual; the previous 7d was usual
  reopened | 0; previous 7d: 0; usual 0: no notable change
  cycle_time | median 2d; previous 7d: 2d; usual 2d: no notable change
  wip | 11 cards; previous 7d: 13; usual 11 to 18: no notable change
rework board:1 | moved back or reopened, against 11 earlier windows
  Back from Review attention | 8 of 37 that left (22%): ABC-103, ABC-107, ABC-1011, ABC-1026, ABC-2001, and 3 more; usual 4% to 7%: more than usual
`;
