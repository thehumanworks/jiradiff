import { describe, expect, test } from "bun:test";
import { renderJson } from "../src/render/json.ts";
import { renderMarkdown } from "../src/render/markdown.ts";
import { dueLines, flowLines, renderText } from "../src/render/text.ts";
import type { DueCard, ScopeFlow } from "../src/flowreport.ts";
import { reworkDetail, type ReworkRow, type ScopeRework } from "../src/rework.ts";
import { Painter } from "../src/render/ansi.ts";
import { renderBoards } from "../src/render/board.ts";
import { cleanReport } from "../src/render/clean.ts";
import { esc, renderHtml } from "../src/render/html.ts";
import { renderVisual } from "../src/render/visual.ts";
import { buildReport, type Report } from "../src/report.ts";
import { Viewer } from "../src/tui.ts";
import { parseWorkingDays, parseWorkingHours } from "../src/workingtime.ts";
import { H, T0, context, hist, human, issue, item, statusItem } from "./helpers.ts";
import { dueCards, reworkCards, sampleReport, stalledIssue, trendCards, unplannedCards } from "./sample.ts";

function sample(mode: "net" | "log" = "net"): Report {
  const ctx = context();
  return buildReport({
    site: "https://example.atlassian.net",
    mode,
    ctx,
    now: ctx.until,
    warnings: [],
    fields: { include: null, exclude: [] },
    issues: [
      issue({
        histories: [
          hist(T0 + 2 * H, [statusItem("2", "4")]),
          hist(T0 + 3 * H, [item("duedate", "2026-12-01", "2026-12-08")], human("Bob")),
        ],
        comments: [
          { id: "c", author: human("Bob"), created: T0 + 4 * H, updated: T0 + 4 * H, body: "Looks good to me" },
        ],
      }),
      issue({ id: "1002", key: "ABC-2", summary: "Quiet one", histories: [] }),
      issue({
        id: "1003",
        key: "ABC-3",
        summary: "Brand new",
        created: T0 + H,
        priority: { id: "1", name: "Highest" },
      }),
    ],
  });
}

describe("report", () => {
  test("summary counts and ordering", () => {
    const r = sample();
    expect(r.summary).toMatchObject({ issues: 2, newIssues: 1, movedToDone: 1, comments: 1, attention: 2 });
    // Equal attention counts: new issues come first.
    expect(r.attention.map((a) => a.code)).toEqual(["new_high_priority", "due_date_slipped"]);
    expect(r.issues.map((i) => i.key)).toEqual(["ABC-3", "ABC-1"]);
  });
});

describe("renderers", () => {
  test("text", () => {
    const out = renderText(sample(), { color: false, brief: false, textLines: 4, width: 120 });
    expect(out).toContain("2 issues changed · 1 new · 1 done · 1 comment · 2 need attention");
    expect(out).toContain("NEEDS ATTENTION (2)");
    expect(out).toContain("Due date slipped 2026-12-01 → 2026-12-08 (+7d)");
    expect(out).toMatch(/Status\s+In Progress \(30d 2h\) → Done\s+column In Progress → Done/);
    expect(out).toContain("Bob: “Looks good to me”");
    expect(out).not.toContain("\x1b[");
    const brief = renderText(sample(), { color: false, brief: true, textLines: 4, width: 120 });
    expect(brief).not.toContain("━━");
  });

  test("markdown", () => {
    const out = renderMarkdown(sample(), { brief: false, textLines: 4 });
    expect(out).toContain("## Needs attention");
    expect(out).toContain("### [ABC-1](https://example.atlassian.net/browse/ABC-1) Make the thing");
    expect(out).toContain("- **Status:** In Progress (30d 2h) → Done (column In Progress → Done)");
  });

  test("log mode lists events in time order", () => {
    const r = sample("log");
    expect(r.events!.map((e) => [e.issueKey, e.type, e.field ?? ""])).toEqual([
      ["ABC-3", "created", ""],
      ["ABC-1", "change", "Status"],
      ["ABC-1", "change", "Due date"],
      ["ABC-1", "comment", "Comment"],
    ]);
    expect(r.events![1]).toMatchObject({ enteredAt: T0 - 30 * 24 * H, seconds: (30 * 24 + 2) * 3600 });
    const text = renderText(r, { color: false, brief: false, textLines: 4, width: 120 });
    expect(text).toContain("Wed 25 Nov");
    expect(text).toMatch(/Status\s+In Progress \(30d 2h\) → Done/);
    expect(renderMarkdown(r, { brief: false, textLines: 4 })).toContain("Status: In Progress (30d 2h) → Done");
  });

  test("json uses ISO times and a stable shape", () => {
    const j = JSON.parse(renderJson(sample()));
    expect(j.schemaVersion).toBe(1);
    expect(j.window.since).toBe("2026-11-25T12:00:00+00:00");
    const abc1 = j.issues.find((i: { key: string }) => i.key === "ABC-1");
    expect(abc1.changes[0]).toMatchObject({
      field: "Status",
      fieldId: "status",
      from: "In Progress",
      to: "Done",
      lastAt: "2026-11-25T14:00:00+00:00",
    });
    // Time in the status and column left: whole seconds, entry times in ISO.
    expect(abc1.changes[0].steps).toEqual([
      {
        at: "2026-11-25T14:00:00+00:00",
        from: "In Progress",
        fromId: "2",
        to: "Done",
        toId: "4",
        enteredAt: "2026-10-26T12:00:00+00:00",
        seconds: 2599200,
        column: "In Progress",
        columnEnteredAt: "2026-10-26T12:00:00+00:00",
        columnSeconds: 2599200,
      },
    ]);
    expect(j.attention[1]).toMatchObject({ issueKey: "ABC-1", code: "due_date_slipped" });
  });

  test("stalled work shows in every output, and text outputs cap it per scope", () => {
    const msg = "No activity for 10d · 13d in column In Progress";
    const r = sampleReport([stalledIssue()], { stalledDays: 5 });
    const text = renderText(r, { color: false, brief: false, textLines: 4, width: 120 });
    expect(text).toContain("4 issues changed · 1 new · 1 done · 1 left · 1 comment · 1 stalled · 4 need attention");
    expect(text).toMatch(new RegExp(`ABC-106  ${msg}  Migrate the audit log`));
    expect(text).toMatch(new RegExp(`Stalled\\s+${msg}`));
    expect(renderMarkdown(r, { brief: false, textLines: 4 })).toContain(`- **Stalled:** ${msg}`);
    const plain = new Painter("none");
    const split = renderVisual(r, plain, { width: 120, split: true, brief: false, context: 2, maxRows: 30 });
    expect(split).toMatch(/ S ABC-106 .* ! 1 {2}no change/);
    expect(split).toContain(msg);
    // On the board without --all-cards: the unchanged card, marked, with its quiet time.
    const board = renderBoards(r, plain, {
      width: 120,
      brief: false,
      extras: { counts: new Map([["board:1", [5, 7, 4, 12]]]), cards: new Map(), warnings: [] },
    });
    expect(board).toMatch(/ABC-106 +!1/);
    expect(board).toContain("no activity 10d");
    const viewer = new Viewer(r, plain, { split: null, context: 3, maxRows: 400, mode: "board" });
    expect(viewer.frame(120, 60).join("\n")).toContain("no activity 10d");
    viewer.handle({ name: "G" }); // The stalled card can be selected, like a changed one: 5 cards, not 4.
    expect(viewer.frame(120, 60).at(-1)).toContain("5/5");
    const html = renderHtml(r, { context: 2, maxRows: 60, brief: false });
    expect(html).toContain(`<article class="issue attn" id="issue-ABC-106"><header class="ih"><span class="letter S"`);
    expect(html).toMatch(/<a class="card same" id="card-0-ABC-106" href="#issue-ABC-106">/);
    const j = JSON.parse(renderJson(r));
    expect(j.stalledDays).toBe(5);
    expect(j.summary).toMatchObject({ issues: 4, stalled: 1 });
    expect(j.attention.at(-1)).toMatchObject({ issueKey: "ABC-106", code: "stalled", message: msg });
    expect(j.issues.find((d: { key: string }) => d.key === "ABC-106")).toMatchObject({
      changes: [],
      unchanged: true,
      stalled: {
        lastActivityAt: "2026-11-16T12:00:00+00:00",
        seconds: 864000,
        status: "In Progress",
        statusEnteredAt: "2026-11-13T12:00:00+00:00",
        column: "In Progress",
        columnSeconds: 1123200,
      },
    });

    // 22 stalled cards: text lists the 20 longest and says how many more; JSON has all.
    const many = Array.from({ length: 22 }, (_, k) =>
      stalledIssue({
        id: `${200 + k}`,
        key: `ABC-${200 + k}`,
        created: T0 - 40 * 24 * H,
        comments: [],
        histories: [hist(T0 - (10 + k) * 24 * H, [statusItem("1", "2")])],
      }),
    );
    const big = sampleReport(many, { stalledDays: 5 });
    const out = renderText(big, { color: false, brief: true, textLines: 4, width: 120 });
    expect(out).toContain("ABC-221  No activity for 32d");
    expect(out).not.toContain("ABC-200 ");
    expect(out).toContain("and 2 more stalled (the 20 longest are listed; JSON has all)");
    expect(JSON.parse(renderJson(big)).attention.filter((a: { code: string }) => a.code === "stalled")).toHaveLength(
      22,
    );
    // The viewer scrolls, so it keeps all of them, and its counts agree with the summary.
    const all = new Viewer(big, plain, { split: null, context: 3, maxRows: 400, mode: "board" });
    expect(all.frame(120, 40)[0]).toContain("4 issues · 25 need attention");
    all.handle({ name: "a" });
    expect(all.frame(120, 40).at(-1)).toContain("25 issues need attention");
    all.handle({ name: "G" });
    expect(all.frame(120, 40).at(-1)).toContain("25/25"); // Every card that needs attention: 3 changed and all 22 stalled.
  });

  test("flow verdicts show in every output: slow cards, the usual time per column and fast passes", () => {
    const r = sampleReport([stalledIssue()], { stalledDays: 5 }, true);
    const slow = "6d 4h in Review over 2 visits; usual 1d to 2d";
    const text = renderText(r, { color: false, brief: false, textLines: 4, width: 160 });
    expect(text).toContain("1 stalled · 3 slow · 5 need attention");
    expect(text).toMatch(new RegExp(`ABC-107  ${slow}  Retry failed payment webhooks`));
    expect(text).toMatch(new RegExp(`Slow\\s+${slow}`));
    expect(text).toContain(
      "Flow  usual = the middle half of cards done in the last 12w: In Progress 1d to 3d (13 cards) · Review 1d to 2d (13 cards)",
    );
    expect(text).toContain("Passed quickly  ABC-108 Review in 3m; usual 1d to 2d");
    // Order: change items, then slow (by ratio to the median), then stalled; a stalled and slow card has one item.
    expect(r.attention.slice(-3).map((a) => [a.issueKey, a.code])).toEqual([
      ["ABC-107", "slow_for_column"],
      ["ABC-103", "slow_for_column"],
      ["ABC-106", "stalled"],
    ]);
    const md = renderMarkdown(r, { brief: false, textLines: 4 });
    expect(md).toContain(`- **Slow:** ${slow}`);
    expect(md).toContain("**Passed quickly:** ABC-108 Review in 3m; usual 1d to 2d");
    const plain = new Painter("none");
    const split = renderVisual(r, plain, { width: 120, split: true, brief: false, context: 2, maxRows: 30 });
    expect(split).toMatch(/ T ABC-107 .* ! 1 {2}no change/);
    const board = renderBoards(r, plain, { width: 130, brief: false });
    expect(board).toMatch(/ABC-107 +T !1/);
    expect(board).toContain("6d 4h ×2 · usual 1d–2d · A…"); // 130 columns: the range fits
    expect(board).toContain("13d · usual 1d–3d · no act…");
    expect(board).toMatch(/ABC-103 +T !3/); // the card, not the ghost it left in Review
    expect(board).not.toMatch(/ABC-103 +T\n/);
    const viewer = new Viewer(r, plain, { split: null, context: 3, maxRows: 400 });
    expect(viewer.frame(120, 40).join("\n")).toMatch(/T ABC-107/);
    const html = renderHtml(r, { context: 2, maxRows: 60, brief: false });
    expect(html).toContain(`id="issue-ABC-107"><header class="ih"><span class="letter T"`);
    expect(html).toContain(`<span class="badge slow" title="Slow for its column">slow</span>`);
    expect(html).toMatch(
      /<table class="flow">.*<th scope="row">Review<\/th><td>13<\/td><td>1d–2d<\/td><td>1d 12h<\/td>/,
    );
    expect(html).toContain(`<li><a href="#issue-ABC-108"><code>ABC-108</code></a> Review in 3m; usual 1d to 2d</li>`);
    const j = JSON.parse(renderJson(r));
    expect(j.schemaVersion).toBe(1);
    expect(j.summary).toMatchObject({ slow: 3, stalled: 1 });
    expect(j.flow[0]).toMatchObject({ scopeId: "board:1", since: "2026-09-03T12:00:00+00:00", historyDays: 84 });
    expect(j.flow[0].fast.map((c: { issueKey: string }) => c.issueKey)).toEqual(["ABC-108"]);
    expect(j.issues.find((d: { key: string }) => d.key === "ABC-108").flow).toEqual({
      column: "Review",
      seconds: 180,
      visits: 1,
      verdict: "fast",
      ratio: 0,
      usual: { n: 13, p25Seconds: 86400, medianSeconds: 129600, p75Seconds: 172800, p85Seconds: 178560 },
    });
    // Compared with before, in every output, from the history alone (with earlier cards done each day).
    const c = sampleReport([stalledIssue()], { stalledDays: 5 }, true, trendCards());
    const doneLine = "1 card; previous 24h: 5; usual 6 to 7: fewer than usual; the previous 24h was usual";
    const ctext = renderText(c, { color: false, brief: true, textLines: 4, width: 160 });
    expect(ctext).toMatch(
      /Compared with before {2}the last 24h against 11 earlier 24h windows at the same time of the week/,
    );
    expect(ctext).toMatch(new RegExp(`\nDone  [▁-█]{11} [▁-█]  ${doneLine}\n`));
    expect(ctext.indexOf("Compared with before")).toBeLessThan(ctext.indexOf("Flow  "));
    expect(ctext).toContain("Not enough history  cycle time (1 done card with a known start; 5 needed)");
    expect(renderMarkdown(c, { brief: true, textLines: 4 })).toContain(`**Done:** `);
    const chtml = renderHtml(c, { context: 2, maxRows: 60, brief: false });
    expect(chtml).toMatch(
      /<h2 id="compared">Compared with before<\/h2>.*<li class="attn"><svg class="spark"[^>]*>(<rect [^>]*\/>){12}<\/svg><span><b>Done<\/b> /,
    );
    expect(chtml).toContain(doneLine);
    expect(chtml).toContain("<style>\n.cmp-h{"); // its styles only on pages that show it
    expect(renderHtml(sampleReport(), { context: 2, maxRows: 60, brief: false })).not.toContain(".cmp-h{");
    const cj = JSON.parse(renderJson(c)).flow[0].compare;
    expect(cj.measures[0]).toMatchObject({ measure: "done", value: 1, verdict: "lower", attention: true });
    expect(cj.current).toMatchObject({ since: "2026-11-25T12:00:00+00:00", done: 1 });
    expect(cj.earlier).toHaveLength(11);
    expect(new Viewer(c, plain, { split: null, context: 3, maxRows: 400 }).frame(160, 40).join("\n")).toContain(
      `Done  `,
    );
    // Rework, after Compared with before, in every output.
    const back = "1 of 2 that left (50%): ABC-103; usual 0% to 17%: no notable change";
    expect(ctext).toContain(
      `\nRework  moved back or reopened, against 11 earlier windows\nBack from Review  ${back}\nFlow  `,
    );
    expect(renderMarkdown(c, { brief: true, textLines: 4 })).toContain(`**Back from Review:** ${back}`);
    expect(chtml).toContain(
      `<li><span><b>Back from Review</b> 1 of 2 that left (50%): <a href="#issue-ABC-103"><code>ABC-103</code></a>; usual 0% to 17%`,
    );
    for (const s of [
      renderBoards(c, plain, { width: 160, brief: true }),
      renderVisual(c, plain, { width: 160, split: true, brief: true, context: 2, maxRows: 30 }),
      new Viewer(c, plain, { split: null, context: 3, maxRows: 400 }).frame(160, 60).join("\n"),
    ])
      expect(s).toContain(`Back from Review  ${back}`);
    const rj = JSON.parse(renderJson(c)).flow[0].rework;
    expect(rj.columns[0]).toMatchObject({ column: "Review", count: 1, of: 2, share: 0.5, verdict: "usual" });
    expect(rj.earlier).toHaveLength(11);
    expect(rj.earlier[0]).toMatchObject({ since: expect.stringMatching(/^2026-/), reopened: { of: 7 } });
    // More rework than usual: in the attention tone, first.
    const more = sampleReport([stalledIssue()], { stalledDays: 5 }, true, [...trendCards(), ...reworkCards()]);
    const flagged =
      "5 of 6 that left (83%): ABC-103, ABC-2001, ABC-2002, ABC-2003, ABC-2004; usual 0% to 17%: more than usual";
    expect(renderText(more, { color: false, brief: true, textLines: 4, width: 300 })).toContain(
      `\nBack from Review  ${flagged}\n`,
    );
    expect(flowLines(more).find((l) => l.label === "Back from Review")?.tone).toBe("attention");
    expect(renderHtml(more, { context: 2, maxRows: 60, brief: false })).toContain(
      `<li class="attn"><span><b>Back from Review</b> 5 of 6 that left (83%): <a href="#issue-ABC-103">`,
    );
    // Unplanned work, after Rework, in every output; left out of them when no card started (above), never of JSON.
    expect(ctext).not.toContain("Unplanned");
    expect(JSON.parse(renderJson(c)).flow[0].unplanned).toMatchObject({ count: 0, of: 0, cards: [] });
    const un = sampleReport([stalledIssue()], { stalledDays: 5 }, true, [...trendCards(), ...unplannedCards()]);
    const unLine =
      "3 of 6 started within a day of creation (50%): ABC-3001, ABC-3002, ABC-3003; usual 25% to 40%: no notable change";
    expect(renderText(un, { color: false, brief: true, textLines: 4, width: 300 })).toContain(
      `\nBack from Review  ${back}\nUnplanned  ${unLine}\nFlow  `,
    );
    expect(renderMarkdown(un, { brief: true, textLines: 4 })).toContain(`**Unplanned:** ${unLine}`);
    for (const s of [
      renderBoards(un, plain, { width: 160, brief: true }),
      renderVisual(un, plain, { width: 160, split: true, brief: true, context: 2, maxRows: 30 }),
      new Viewer(un, plain, { split: null, context: 3, maxRows: 400 }).frame(220, 60).join("\n"),
    ])
      expect(s).toContain(`Unplanned  ${unLine}`);
    expect(renderHtml(un, { context: 2, maxRows: 60, brief: false })).toContain(
      `<li><span><b>Unplanned</b> 3 of 6 started within a day of creation (50%): <a href="https://example.atlassian.net/browse/ABC-3001" target="_blank" rel="noopener noreferrer"><code>ABC-3001</code></a>, `,
    );
    expect(JSON.parse(renderJson(un)).flow[0].unplanned.cards[1]).toMatchObject({
      issueKey: "ABC-3002",
      judgement: "ambiguous",
      created: "2026-11-25T14:00:00+00:00",
      startedAt: "2026-11-25T14:05:00+00:00",
    });
    // Working time changes durations, never the counts.
    const worked = sampleReport(
      [stalledIssue()],
      {
        stalledDays: 5,
        working: { days: parseWorkingDays("mon-fri"), hours: parseWorkingHours("9-17"), timezone: "UTC" },
      },
      true,
      trendCards(),
    );
    expect(JSON.parse(renderJson(worked)).flow[0].rework).toEqual(rj);
    // The plain sample's history is thin (a card done every few days): done and started are too few to show a drop.
    const thinText = renderText(r, { color: false, brief: true, textLines: 4, width: 300 });
    expect(thinText).toContain(
      "\nToo few to show a drop  done 1 (usual 0 to 1) · started 0 (usual 0 to 1): too few cards per 24h to show a drop; compare 7d for a trend\n",
    );
    expect(thinText).toMatch(/\. No notable change: reopened 0 \(usual 0\) · moved back 1 \(usual 0\) · in progress/);
    expect(renderHtml(r, { context: 2, maxRows: 60, brief: false })).toContain(
      "<b>Too few to show a drop:</b> done 1 (usual 0 to 1)",
    );
    const week = sampleReport([stalledIssue()], { stalledDays: 5, since: T0 + 24 * H - 7 * 24 * H }, true);
    expect(renderText(week, { color: false, brief: true, textLines: 4, width: 300 })).toContain(
      "too few cards per 7d to show a drop; compare a longer window for a trend",
    );
    // Without a history: no flow section and no change to the daily diff.
    const none = renderText(sampleReport(), { color: false, brief: false, textLines: 4, width: 160 });
    const risk = sampleReport().summary.risk.map((l) => l.text);
    expect(risk).toEqual([
      "unknown (no history read)",
      "no card became blocked or flagged in the window; slow for their column unknown (no history read); stalled not checked",
      "unknown (no history read)",
    ]);
    expect(none.split("\n").slice(6).join("\n")).not.toMatch(/Flow|Passed quickly|slow|[Dd]ue (dates|risk|at risk)/);
    expect(JSON.parse(renderJson(sampleReport()))).not.toHaveProperty("flow");
    expect(JSON.parse(renderJson(sampleReport())).summary).not.toHaveProperty("dueAtRisk");
    const noHistory = renderHtml(sampleReport(), { context: 2, maxRows: 60, brief: false });
    expect(noHistory).not.toMatch(/due-h|badge due/);
    // No section to lead to: the label is plain text, not a link to a missing id.
    expect(noHistory).toContain(`<span class="rl">At risk</span>`);
    expect(noHistory).toContain(`<span class="rl">Changed</span>`);
  });

  test("rework rows: capped columns and keys, a bounce mark, fewer in the change tone, the scope's title", () => {
    const base = sampleReport([stalledIssue()], { stalledDays: 5 }, true, trendCards());
    const row = (column: string, verdict: ReworkRow["verdict"], n: number): ReworkRow => {
      const r = {
        column,
        count: n,
        of: 10,
        share: n / 10,
        cards: Array.from({ length: n }, (_, i) => ({
          issueKey: `ABC-${300 + i}`,
          url: `https://example.atlassian.net/browse/ABC-${300 + i}`,
          moves: i === 0 ? 2 : 1,
        })),
        usual: { low: 0.1, median: 0.1, high: 0.1, windows: 8 },
        verdict,
        attention: verdict === "higher",
        text: "",
      };
      return { ...r, text: reworkDetail(r) };
    };
    const rework: ScopeRework = {
      windowMs: 24 * H,
      columns: [
        row("A", "higher", 6),
        row("E", "lower", 0),
        row("B", "higher", 4),
        row("C", "higher", 4),
        row("D", "higher", 4),
      ],
      reopened: null,
      earlier: [],
    };
    const r = {
      ...base,
      scopes: [...base.scopes, { ...base.scopes[0]!, id: "board:2", title: "Other board" }],
      flow: [{ ...base.flow![0]!, rework }],
    } as Report;
    const lines = flowLines(r);
    expect(lines.find((l) => l.label.startsWith("Rework"))?.label).toBe(`Rework · ${base.scopes[0]!.title}`);
    expect(lines.find((l) => l.label === "Back from E")).toEqual({
      label: "Back from E",
      text: "0 of 10 that left (0%); usual 10%: fewer than usual",
      tone: "change",
    });
    const text = renderText(r, { color: false, brief: true, textLines: 4, width: 300 });
    expect(text).toContain(
      "\nBack from A  6 of 10 that left (60%): ABC-300 ×2, ABC-301, ABC-302, ABC-303, ABC-304, and 1 more; usual 10%: more than usual\n",
    );
    expect(text).toContain("\nBack from  and 2 more columns (JSON has all)\n");
    expect(text).not.toContain("Back from C");
    const html = renderHtml(r, { context: 2, maxRows: 60, brief: false });
    const key = (n: number) => `<a href="https://example.atlassian.net/browse/ABC-${n}"`;
    expect(html).toContain(
      `${key(300)} target="_blank" rel="noopener noreferrer"><code>ABC-300</code></a> ×2, ${key(301)}`,
    );
    expect(html).toContain("<code>ABC-304</code></a>, and 1 more; usual 10%: more than usual");
    expect(html).not.toContain("ABC-305");
    expect(html).toContain(
      `<li class="chg"><span><b>Back from E</b> 0 of 10 that left (0%); usual 10%: fewer than usual</span></li>`,
    );
    expect(html).toContain(`<li class="muted">Back from and 2 more columns (JSON has all)</li>`);
    expect(html).toContain(`${esc(base.scopes[0]!.title, true)}: Rework: `);
  });

  test("due dates per group: 5 cards listed, then 10 keys folded, then how many more", () => {
    const due = (risk: DueCard["risk"], n: number, from: number): DueCard[] =>
      Array.from(
        { length: n },
        (_, i) => ({ issueKey: `ABC-${from + i}`, risk, message: `due ${i + 1} Dec` }) as DueCard,
      );
    const f = { historyDays: 84, due: [...due("overdue", 6, 1), ...due("unknown", 11, 20)] } as ScopeFlow;
    expect(dueLines(f).map((l) => `${l.label}  ${l.text}`)).toEqual([
      "Due dates  17 open cards with a due date, forecast from the cards done in the last 12w",
      "Overdue (6)  ABC-1 due 1 Dec · ABC-2 due 2 Dec · ABC-3 due 3 Dec · ABC-4 due 4 Dec · ABC-5 due 5 Dec · and 1 more (JSON has all)",
      "Unknown (11)  ABC-20, ABC-21, ABC-22, ABC-23, ABC-24, ABC-25, ABC-26, ABC-27, ABC-28, ABC-29, and 1 more (JSON has all)",
    ]);
  });

  test("due dates show in every output: the attention items, the flow section's part, D on the board", () => {
    const tricky = { ...dueCards()[0]!, summary: `<img src=x onerror="alert(1)">` };
    const r = sampleReport([], { untilIsNow: true, jiraTimeZone: "UTC" }, true, [tricky, ...dueCards().slice(1)]);
    const late = "ABC-112 due 27 Nov; half the comparable cards took until 28 Nov or later: likely late";
    const text = renderText(r, { color: false, brief: false, textLines: 4, width: 200 });
    expect(text).toContain("· 3 due at risk · ");
    expect(text).toMatch(/NEEDS ATTENTION \(\d+\)\n {2}ABC-111 {2}due 24 Nov; overdue {2}/);
    expect(text).toContain(
      [
        "Due dates  5 open cards with a due date, forecast from the cards done in the last 12w",
        "Overdue (1)  ABC-111 due 24 Nov; overdue",
        `Likely late (1)  ${late}`,
        "At risk (1)  ABC-115 due 29 Nov; half the comparable cards took until 28 Nov or later, the slowest of them until 30 Nov or later: at risk",
        "Unknown (2)  ABC-116, ABC-114",
      ].join("\n"),
    );
    expect(text).toMatch(/Due risk +due 27 Nov; half the comparable/);
    // The risk summary opens every output, in the same words.
    const atRisk = "1 overdue, 1 likely late, 1 at risk (of 5 open cards with a due date): ABC-111, ABC-112, ABC-115";
    expect(text).toContain(
      `(board 1)\n\nAt risk  ${atRisk}\nSlow     2 slow for their column (1 in Review, 1 in In Progress)`,
    );
    const md = renderMarkdown(r, { brief: false, textLines: 4 });
    expect(md).toContain(
      "**At risk:** 1 overdue, 1 likely late, 1 at risk (of 5 open cards with a due date): [ABC-111](https://example.atlassian.net/browse/ABC-111), [ABC-112]",
    );
    expect(md).toContain(`**Likely late (1):** ${late}`);
    expect(md).toContain("- **Due risk:** due 24 Nov; overdue");
    const plain = new Painter("none");
    const board = renderBoards(r, plain, { width: 130, brief: false });
    expect(board).toMatch(/ABC-111 +D !1\n.*\n.*\n +overdue · due 24 Nov · Bob/);
    expect(board).toContain(`\nAt risk  ${atRisk}\n`);
    expect(renderBoards(r, plain, { width: 160, brief: false })).toContain("T slow  D due\n");
    const split = renderVisual(r, plain, { width: 120, split: true, brief: false, context: 2, maxRows: 30 });
    expect(split).toMatch(/ D ABC-112 .* ! 1 {2}no change/);
    expect(split).toContain(`\nAt risk  ${atRisk}\n`);
    // Narrower than the line: it wraps at a space, under its text.
    expect(renderVisual(r, plain, { width: 100, split: false, brief: false, context: 2, maxRows: 30 })).toContain(
      `\nAt risk  ${atRisk.replace(" ABC-115", "\n         ABC-115")}\n`,
    );
    const viewer = new Viewer(r, plain, { split: null, context: 3, maxRows: 400 });
    expect(viewer.frame(200, 60).join("\n")).toContain(`Likely late (1)  ${late}`);
    expect(viewer.frame(200, 60)[2]).toContain(`  At risk  ${atRisk}`);
    // On a narrow screen each summary line wraps beside its label, every word kept.
    expect(
      new Viewer(r, plain, { split: null, context: 3, maxRows: 400 })
        .frame(70, 40)
        .slice(2, 8)
        .map((l) => l.trimEnd()),
    ).toEqual([
      "  At risk  1 overdue, 1 likely late, 1 at risk (of 5 open cards with a",
      "         │ due date): ABC-111, ABC-112, ABC-115",
      "  Slow     2 slow for their column (1 in Review, 1 in In Progress):",
      "         │ ABC-107, ABC-103; stalled not checked",
      "  Changed  against the earlier 24h windows: in progress at the end",
      "         │ more than usual (6; usual 0 to 2; as in the previous 24h)",
    ]);
    expect(new Viewer(r, plain, { split: null, context: 3, maxRows: 400, mode: "board" }).frame(160, 40)[1]).toContain(
      "T slow  D due",
    );
    const html = renderHtml(r, { context: 2, maxRows: 60, brief: false });
    expect(html).toContain(`<h2 id="due-dates">Due dates</h2><p class="due-h">5 open cards with a due date`);
    // A brief page has no issue articles: its keys link to Jira, not to a missing anchor.
    const brief = renderHtml(r, { context: 2, maxRows: 60, brief: true });
    expect(brief).not.toContain(`href="#issue-`);
    expect(brief).toContain(
      `<li><a href="https://example.atlassian.net/browse/ABC-111" target="_blank" rel="noopener noreferrer"><code>ABC-111</code> <span class="msg">due 24 Nov; overdue`,
    );
    expect(brief).toContain(`<a class="rl" href="#due-dates">At risk</a>`);
    expect(html).toContain(
      `<section class="summary" aria-label="Summary"><ul class="risk" aria-label="Risk summary"><li class="attention"><a class="rl" href="#due-dates">At risk</a><span class="rt">1 overdue, 1 likely late, 1 at risk (of 5 open cards with a due date): <a href="#issue-ABC-111"><code>ABC-111</code></a>, `,
    );
    expect(html).toContain(
      `<p class="due-g">Likely late (1)</p><ul class="due-l"><li><a href="#issue-ABC-112"><code>ABC-112</code></a> due 27 Nov; half`,
    );
    expect(html).toMatch(/<p class="due-f"><b>Unknown \(2\):<\/b> <a [^>]*><code>ABC-116<\/code><\/a>, /);
    expect(html).toContain(`<span class="letter D" title="Due date at risk: no change in the window">D</span>`);
    expect(html).toContain(`<span class="badge due" title="Due date at risk">due</span>`);
    expect(html).toContain(`<li><b>3</b><span>due at risk</span></li>`);
    expect(html).toContain("<style>\n.letter.D{"); // its styles only on pages that show it
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    const j = JSON.parse(renderJson(r));
    expect(j.schemaVersion).toBe(1);
    expect(j.summary.dueAtRisk).toBe(3);
    // Ordinary text: cleaning for print changes nothing (JSON keeps the raw text).
    expect(cleanReport(r).summary.risk).toEqual(r.summary.risk);
    expect(j.summary.risk[0]).toEqual({
      question: "at_risk",
      level: "attention",
      label: "At risk",
      text: atRisk,
      issueKeys: ["ABC-111", "ABC-112", "ABC-115"],
    });
    expect(j.flow[0].due.map((c: { risk: string }) => c.risk)).toEqual([
      "overdue",
      "likely_late",
      "at_risk",
      "unknown",
      "unknown",
    ]);
    expect(j.flow[0].due[0]).toMatchObject({
      dueDate: "2026-11-24",
      dueAt: "2026-11-25T00:00:00+00:00",
      risk: "overdue",
    });
    expect(j.issues.find((d: { key: string }) => d.key === "ABC-112").due).toMatchObject({ risk: "likely_late" });
    // A past window: one muted line instead, and dueJudged false.
    const past = sampleReport([], { jiraTimeZone: "UTC" }, true, dueCards());
    const line = "Due dates  judged only for a window that ends now";
    expect(renderMarkdown(past, { brief: true, textLines: 4 })).toContain(
      "**Due dates:** judged only for a window that ends now",
    );
    expect(renderHtml(past, { context: 2, maxRows: 60, brief: false })).toContain(
      `<h2>Flow</h2><p class="muted">Due dates: judged only for a window that ends now</p>`,
    );
    expect(new Viewer(past, plain, { split: null, context: 3, maxRows: 400 }).frame(200, 60).join("\n")).toContain(
      line,
    );
    expect(JSON.parse(renderJson(past)).flow[0]).toMatchObject({ dueJudged: false });
  });
});
