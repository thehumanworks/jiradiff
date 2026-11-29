import { describe, expect, spyOn, test } from "bun:test";
import { main } from "../src/cli.ts";
import { type FetchLike, JiraClient } from "../src/jira.ts";
import { McpServer } from "../src/mcp.ts";
import { byText, checkBy, checkCards, countText, dateText, paceJson, paceText, scopePace } from "../src/pace.ts";
import { cardsByQuantiles, chi2Quantile99, dispersion, weeksToFinish } from "../src/pacemath.ts";
import { Painter } from "../src/render/ansi.ts";
import { rangeSvg, renderPacePage } from "../src/render/pacehtml.ts";
import { paceView } from "../src/render/paceview.ts";
import { PACE_UNTIL, paceCard, paceInput, paceSample } from "./pace-sample.ts";

const D = 86_400_000;
const W = 7 * D;
const U = PACE_UNTIL;
const QS = [0.15, 0.5, 0.85];

describe("the count by a day", () => {
  test("the negative binomial's 15%, 50% and 85% values, exact, for any length ahead", () => {
    // 1 card in 8 weeks, 8 weeks ahead: NB(1.5, 1/2), P(<= 0, 1, 2, 3) = 0.354, 0.619, 0.785, 0.881.
    expect(cardsByQuantiles(1, 8, 8, QS)).toEqual([0, 1, 3]);
    expect(cardsByQuantiles(1, 8, 0, QS)).toEqual([0, 0, 0]);
    // Fractional weeks lie between the whole ones; a long, fast history does not underflow.
    const mids = [3, 3.5, 4].map((t) => cardsByQuantiles(41, 12, t, [0.5])[0]!);
    expect(mids).toEqual([...mids].sort((x, y) => x - y));
    expect(mids[0]).toBeLessThan(mids[2]!);
    expect(cardsByQuantiles(2000, 10, 10, [0.5])).toEqual([2000]);
  });

  test("the sample: 41 cards in 12 weeks; the default questions; sub-tasks and epics not counted", () => {
    const s = paceSample();
    expect(s).toMatchObject({ method: "pace", reason: null, weeks: 12, done: 41, openCards: 31 });
    expect(s.weekly).toEqual([3, 4, 2, 5, 3, 1, 4, 6, 2, 3, 5, 3]);
    expect(s.counts.map((c) => [c.label, c.p15, c.p50, c.p85])).toEqual([
      ["2w", 4, 7, 10],
      ["4w", 9, 14, 18],
      ["8w", 21, 27, 35],
    ]);
    for (const c of s.counts) expect([c.p15, c.p50, c.p85]).toEqual(cardsByQuantiles(41, 12, c.weeks, QS));
    expect(s.dates).toEqual([
      expect.objectContaining({ cards: 31, source: "open", p15Weeks: 7, p50Weeks: 9, p85Weeks: 12, reason: null }),
    ]);
    expect(s.dates[0]!.p85At).toBe(U + 12 * W);
  });

  test("asked: a day (to its end) and several counts; the default questions then left out", () => {
    const s = paceSample({ by: [Date.parse("2027-01-01T00:00:00Z")], cards: [20, 5000] });
    expect(s.counts.map((c) => [c.label, c.p15, c.p50, c.p85])).toEqual([[null, 12, 17, 23]]);
    expect(s.dates.map((d) => [d.cards, d.p15Weeks, d.p50Weeks, d.p85Weeks])).toEqual([
      [20, ...weeksToFinish(41, 12, 20, QS)],
      [5000, null, null, null],
    ]);
    const text = paceText([s], "UTC");
    expect(text).toContain("\n  31 Dec | 35d | 12 | 17 | 23\n");
    expect(text).toContain("\n  20 | 31 Dec (5w) | 7 Jan 2027 (6w) | 21 Jan 2027 (8w)\n");
    expect(text).toContain("\n  5000 | not within 104w | not within 104w | not within 104w\n");
    expect(paceSample({ by: [U + W] }).dates).toEqual([]);
    expect(paceSample({ cards: [3] }).counts).toEqual([]);
  });
});

describe("unknown, with the reason, never a number", () => {
  const reasons: Array<[string, Parameters<typeof paceInput>[0], string]> = [
    ["no history", { history: null }, "no history was read"],
    ["cut", { history: { ...paceInput().history!, truncated: true } }, "history read cut at --history-max"],
    ["7 weeks", { history: { ...paceInput().history!, since: U - 7 * W - D } }, "history too short: 7 whole weeks"],
    [
      "none started",
      { history: { since: U - 12 * W, issues: [paceCard("X-1", U - 13 * W, undefined, 1)], truncated: false } },
      "none of the scope's cards started",
    ],
    [
      "first card late",
      {
        history: {
          since: U - 12 * W,
          issues: [
            paceCard("X-1", U - 7 * W, U - D),
            paceCard("X-2", U - 5 * W, U - D),
            paceCard("X-3", U - 3 * W, U - D),
          ],
          truncated: false,
        },
      },
      "first card started under 8 whole weeks ago",
    ],
    [
      "2 done",
      {
        history: {
          since: U - 12 * W,
          issues: [paceCard("X-1", U - 13 * W, U - D), paceCard("X-2", U - 9 * W, U - 2 * D)],
          truncated: false,
        },
      },
      "only 2 cards done in 12w (needs 3)",
    ],
  ];
  for (const [name, over, reason] of reasons)
    test(name, () => {
      const s = scopePace(paceInput(over));
      expect(s.method).toBe("none");
      expect(s.reason).toContain(reason);
      for (const c of s.counts) expect([c.p15, c.p50, c.p85, c.reason]).toEqual([null, null, null, s.reason]);
      for (const d of s.dates) expect([d.p15At, d.p85At, d.reason]).toEqual([null, null, s.reason]);
      const text = paceText([s], "UTC");
      expect(text).toContain(`\npace unknown | ${s.reason}\n`);
      expect(text).not.toMatch(/\| \d+ \| \d+ \| \d+\n/);
    });

  test("a failed or cut read gives no weekly zeros or done count", () => {
    for (const s of [
      paceSample({ history: null }),
      paceSample({ history: { ...paceInput().history!, truncated: true } }),
    ]) {
      expect([s.weekly, s.done]).toEqual([null, null]);
      expect(paceText([s], "UTC")).toContain("\nweekly unknown\n");
    }
  });

  test("the open cards not known: their date unknown, the counts still given", () => {
    for (const [openRead, words] of [
      ["failed", "the open cards could not be read"],
      ["truncated", "open-card read cut at --history-max"],
    ] as const) {
      const s = paceSample({ open: null, openRead });
      expect(s.counts[0]!.p50).toBe(7);
      expect(s.dates).toEqual([
        expect.objectContaining({ source: "open", p15At: null, reason: expect.stringContaining(words) }),
      ]);
      expect(paceText([s], "UTC")).toContain(`\n  open | unknown | ${s.dates[0]!.reason}\n`);
    }
  });

  test("the least evidence: 3 cards in 8 weeks gives a range, 2 do not", () => {
    const issues = (n: number) => [
      paceCard("X-0", U - 9 * W),
      ...Array.from({ length: n }, (_, i) => paceCard(`X-${i + 1}`, U - 6 * W, U - (i + 1) * W)),
    ];
    const at = (n: number) =>
      scopePace(paceInput({ history: { since: U - 8 * W, issues: issues(n), truncated: false } }));
    expect(at(3).counts.map((c) => [c.p15, c.p50, c.p85])).toEqual([
      [0, 1, 2],
      [0, 1, 3],
      [1, 3, 6],
    ]);
    expect(at(2).reason).toBe("only 2 cards done in 8w (needs 3)");
  });
});

describe("cases the simulation shrank to", () => {
  // test/sim-pace.ts (seed 20261129): a steady team's true count falls inside the range about 70 to
  // 83% of the time; a bursty one's often not. These fix the model's answer for both.
  test("a bursty team: one week in three does all the work; the range is a steady team's, too narrow", () => {
    // 30 cards in 8 weeks, in a burst every third week (about 11 each): the next two weeks hold
    // one burst or none, so the true count is about 11 or 0, at the range's top or below it.
    expect(cardsByQuantiles(30, 8, 2, QS)).toEqual([4, 7, 11]);
    expect(weeksToFinish(30, 8, 30, QS)).toEqual([7, 8, 11]);
  });

  test("a slow steady team: few cards, wide ranges that start at 0", () => {
    expect(cardsByQuantiles(8, 8, 2, QS)).toEqual([0, 2, 4]);
    expect(cardsByQuantiles(8, 12, 2, QS)).toEqual([0, 1, 3]);
  });
});

describe("the questions", () => {
  test("--by: a day to its end in the Jira profile's zone, a time ahead, an ISO time; refused when past, too far or not a time", () => {
    expect(checkBy("2026-12-31", U, "UTC")).toBe(Date.parse("2027-01-01T00:00:00Z"));
    expect(checkBy("2026-12-31", U, "Europe/Berlin")).toBe(Date.parse("2026-12-31T23:00:00Z"));
    expect(checkBy("6w", U, "UTC")).toBe(U + 6 * W);
    expect(checkBy("30d", U, "UTC")).toBe(U + 30 * D);
    expect(checkBy("2026-12-01T09:00:00Z", U, "UTC")).toBe(Date.parse("2026-12-01T09:00:00Z"));
    expect(() => checkBy("2026-11-25", U, "UTC")).toThrow("not after now");
    expect(() => checkBy("2026-11-26", U, "UTC")).not.toThrow();
    expect(() => checkBy("0w", U, "UTC")).toThrow("not after now");
    expect(() => checkBy("105w", U, "UTC")).toThrow("more than 104 weeks");
    expect(() => checkBy("friday", U, "UTC")).toThrow("--by takes a day");
    expect(() => checkBy("2026-02-30", U, "UTC")).toThrow("--by takes a day");
  });

  test("--cards: a whole number from 1 to 100000", () => {
    expect(checkCards("20")).toBe(20);
    for (const bad of ["0", "-1", "1.5", "abc", "", "100001"]) expect(() => checkCards(bad)).toThrow("--cards needs");
  });

  test("the terminal view: bars per week and a bar per range, at 60 and 160 columns", () => {
    for (const width of [60, 160]) {
      const lines = paceView([paceSample()], new Painter("none"), { width });
      expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(width);
      expect(lines.filter((l) => /^ {2}to \d+ \w+ +\d+ █/.test(l))).toHaveLength(12);
      expect(lines.join("\n")).toContain("by 24 Dec (4w)");
      expect(lines.filter((l) => l.includes("●"))).toHaveLength(4);
    }
  });
});

describe("weekly counts that vary more than Poisson allows", () => {
  test("the 99% value of χ²(k), by Wilson–Hilferty, against known values", () => {
    for (const [k, exact, tol] of [
      [7, 18.475, 0.05],
      [11, 24.725, 0.05],
      [30, 50.892, 0.05],
      [1, 6.635, 0.06],
    ] as const)
      expect(Math.abs(chi2Quantile99(k) - exact)).toBeLessThan(tol);
    expect(chi2Quantile99(0)).toBeNaN();
  });

  test("bursts of 60 every third week: widened, with the line on every output; a steady 3 a week is not", () => {
    const burst = scopePace(
      paceInput(
        {},
        Array.from({ length: 12 }, (_, k) => (k % 3 === 2 ? 60 : 0)),
      ),
    );
    // D = (8 × 20² + 4 × 40²) / 20 = 480 over a limit of 24.7 at 11 degrees of freedom; φ = 480 / 11.
    expect(burst.dispersion).toBeCloseTo(480, 6);
    expect(burst.dispersionLimit!).toBeCloseTo(24.75, 1);
    expect(burst.widened).toBe(true);
    expect(burst.widenedBy).toBeCloseTo(480 / 11, 6);
    const phi = 480 / 11;
    const [a, b, c] = cardsByQuantiles(240 / phi, 12, 2, QS);
    const [sa, , sc] = cardsByQuantiles(240, 12, 2, QS);
    expect(burst.counts[0]).toMatchObject({
      p15: Math.min(sa!, Math.floor(phi * a!)),
      p50: Math.round(phi * b!),
      p85: Math.max(sc!, Math.ceil(phi * c!)),
    });
    // Wider than the steady range for the same 240 cards.
    expect(burst.counts[0]!.p85! - burst.counts[0]!.p15!).toBeGreaterThan(sc! - sa!);
    const [wa, , wc] = weeksToFinish(240 / phi, 12, Math.ceil(31 / phi), QS);
    const [pa, , pc] = weeksToFinish(240, 12, 31, QS);
    expect(burst.dates[0]).toMatchObject({ p15Weeks: Math.min(pa!, wa!), p85Weeks: Math.max(pc!, wc!) });
    const line = "weekly counts vary 43.6 times as much as this method assumes; range widened";
    expect(paceText([burst], "UTC")).toContain(`\ndispersion 480.0 | limit 24.8 | ${line}\n`);
    expect(paceView([burst], new Painter("none"), { width: 100 }).join("\n")).toContain(
      "Weekly counts vary 43.6 times as much as this method assumes; range widened.",
    );
    expect(renderPacePage([burst])).toContain(
      "Weekly counts vary 43.6 times as much as this method assumes; range widened.",
    );
    expect(JSON.parse(paceJson([burst], "UTC", "UTC")).scopes[0]).toMatchObject({ widened: true, widenedText: line });
    const steady = scopePace(paceInput({}, Array(12).fill(3)));
    expect([steady.dispersion, steady.widened, steady.widenedBy]).toEqual([0, false, null]);
    expect(steady.counts[0]).toMatchObject(
      Object.fromEntries(["p15", "p50", "p85"].map((k, i) => [k, cardsByQuantiles(36, 12, 2, QS)[i]])),
    );
    expect(paceText([steady], "UTC")).toContain("| within what the method assumes; range not widened\n");
    expect(renderPacePage([steady])).not.toContain("range widened");
  });

  test("the threshold: 12 weeks widen just above the limit of 24.75, not just below", () => {
    expect(dispersion([0, 12, ...Array(10).fill(3)])).toMatchObject({ widened: true }); // D 24.86
    expect(dispersion([0, 7, ...Array(10).fill(1)])).toMatchObject({ widened: false }); // D 24.65
  });

  test("a widened range takes in the unwidened one: 3 cards in one week of 12, when 1 is done", () => {
    // D = 33, φ = 3: widened alone, the dates are those for 1 card at 1 done (2w to 31w);
    // unwidened, for 1 card at 3 done (1w to 9w). The range is the union: 1w to 31w. The count by a
    // week ahead: widened alone 0 to 0, unwidened 0 to 1, so 0 to 1.
    const s = scopePace(paceInput({ cards: [1], by: [U + W] }, [0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0]));
    expect([s.widened, s.widenedBy]).toEqual([true, 3]);
    expect(s.dates.find((d) => d.cards === 1)).toMatchObject({ p15Weeks: 1, p50Weeks: 8, p85Weeks: 31 });
    expect(s.counts[0]).toMatchObject({ p15: 0, p50: 0, p85: 1 });
  });

  test("an unknown pace has no dispersion and no line for it", () => {
    // 7 weeks of history: too short, so unknown (the counts vary enough to widen were it known).
    const base = paceInput({}, [3, 0, 0, 9, 0, 0, 9]);
    const s = scopePace({ ...base, history: { ...base.history!, since: U - 7 * W - D } });
    expect(s.reason).toContain("7 whole weeks");
    expect([s.dispersion, s.widened]).toEqual([null, false]);
    expect(paceText([s], "UTC")).not.toContain("dispersion");
  });

  test("a count too large to work out is refused with a reason, never a hang", () => {
    expect(() => cardsByQuantiles(10_000_000, 1, 1, QS)).toThrow("too many to count");
    const s = paceSample({ by: [U + 104 * W] });
    expect(s.counts[0]!.reason).toBeNull();
    // 120,000 cards in 12 weeks, counted 104 weeks ahead: a mean over a million, so unknown, not a crash.
    const fast = scopePace(paceInput({ by: [U + 104 * W] }, Array(12).fill(10_000)));
    expect(fast.counts[0]).toMatchObject({ p15: null, p85: null });
    expect(fast.counts[0]!.reason).toContain("too many to count");
  });
});

describe("words and drawings", () => {
  test("ranges in words: a single value, none to finish, or later, both reasons, one card", () => {
    expect(countText({ at: U, weeks: 1, label: null, p15: 3, p50: 3, p85: 3, reason: null })).toBe("3 cards");
    expect(dateText(paceSample({ open: 0 }).dates[0]!, "UTC", U)).toBe("none to finish");
    const late = {
      cards: 9,
      source: "asked",
      p15Weeks: 90,
      p50Weeks: null,
      p85Weeks: null,
      p15At: U + 90 * W,
      p50At: null,
      p85At: null,
      reason: null,
    } as const;
    expect(dateText(late, "UTC", U)).toBe("17 Aug 2028 (90w) or later; 85% not within 104w");
    const both = paceSample({ history: null, open: null, openRead: "failed" });
    expect(both.dates[0]!.reason).toBe("no history was read; the open cards could not be read");
    const one = scopePace(
      paceInput({ history: { since: U - 12 * W, issues: [paceCard("X-1", U - 13 * W, U - D)], truncated: false } }),
    );
    expect(one.reason).toBe("only 1 card done in 12w (needs 3)");
  });

  test("a time ahead prints the day it ends on in the Jira profile's zone", () => {
    // 08:00 on 27 Nov in Tokyo is still 26 Nov in UTC; 4 weeks on is 25 Dec there.
    const until = Date.parse("2026-11-26T23:00:00Z");
    const c = { at: checkBy("4w", until, "Asia/Tokyo"), weeks: 4, label: null, p15: 1, p50: 2, p85: 3, reason: null };
    expect(byText(c, "Asia/Tokyo", until)).toBe("by 25 Dec (4w)");
    expect(byText(c, "UTC", until)).toBe("by 24 Dec (4w)");
    // A day given ends at its midnight: that day, not the next.
    expect(byText({ ...c, at: checkBy("2026-12-31", until, "Asia/Tokyo") }, "Asia/Tokyo", until)).toStartWith(
      "by 31 Dec",
    );
  });

  test("the page: scope names escaped, the range before its middle, the bands where the sample puts them", () => {
    const two = renderPacePage([paceSample({ scopeLabel: "<b>x</b>" }), paceSample({ scopeLabel: "<b>x</b>" })]);
    expect(two).toContain("<h2>&lt;b&gt;x&lt;/b&gt;</h2>");
    expect(two).not.toContain("<b>x");
    expect(two).toContain('<span class="pd">4–10</span><span class="pt">4 to 10 cards (middle 7)</span>');
    expect(two).toContain('<span class="pd">7w–12w</span>');
    expect(two).not.toMatch(/~\d/);
    expect(two).toContain("Bar scale: 0 at the left edge, 35 cards at the right edge");
    expect(rangeSvg(4, 7, 10, 35, "x")).toContain(
      '<rect x="11.4" y="1" width="17.1" height="8" class="us"></rect><line x1="20" y1="0" x2="20" y2="10" class="p85">',
    );
  });

  test("the terminal: range bars at most 40 columns wide, with their scale", () => {
    const lines = paceView([paceSample()], new Painter("none"), { width: 160 });
    const bars = lines.filter((l) => l.includes("●")).map((l) => l.slice(2 + 19 + 2));
    expect(Math.max(...bars.map((l) => l.length))).toBe(40);
    expect(lines.map((l) => l.trim())).toContain(`0${" ".repeat(31)}35 cards`);
    expect(lines.map((l) => l.trim())).toContain(`0${" ".repeat(31)}12 weeks`);
    const wide = paceView([paceSample()], new Painter("none"), { width: 200 });
    expect(Math.max(...wide.map((l) => l.length))).toBeLessThanOrEqual(160);
  });
});

/** A fake Jira: 12 weeks of history with 3 cards done a week, 5 open cards, a sub-task and an epic open. */
function fakeJira(o: { fail?: "history" | "open" } = {}) {
  const now = Date.now();
  const iso = (t: number): string => new Date(t).toISOString().replace("Z", "+0000");
  const st = (id: string) =>
    ({
      "1": { id: "1", name: "To Do", statusCategory: { key: "new" } },
      "2": { id: "2", name: "In Progress", statusCategory: { key: "indeterminate" } },
      "3": { id: "3", name: "Done", statusCategory: { key: "done" } },
    })[id]!;
  const mv = (at: number, from: string, to: string) => ({
    id: `h${at}`,
    created: iso(at),
    author: { accountId: "a", displayName: "Ann" },
    items: [{ field: "status", fieldId: "status", from, fromString: st(from).name, to, toString: st(to).name }],
  });
  const story = { name: "Story", hierarchyLevel: 0 };
  const done = Array.from({ length: 36 }, (_, k) => {
    const at = now - Math.floor((k + 0.5) * (W / 3));
    return { id: `${100 + k}`, key: `ABC-${100 + k}`, logs: [mv(at - 2 * D, "1", "2"), mv(at, "2", "3")] };
  });
  const raw = (c: { id: string; key: string }, status: string, type = story) => ({
    id: c.id,
    key: c.key,
    fields: { summary: `Card ${c.key}`, status: st(status), created: iso(now - 100 * D), issuetype: type },
  });
  const open = [
    ...Array.from({ length: 5 }, (_, k) => raw({ id: `${k + 1}`, key: `ABC-${k + 1}` }, "1")),
    raw({ id: "8", key: "ABC-8" }, "1", { name: "Sub-task", hierarchyLevel: -1 } as typeof story),
    raw({ id: "9", key: "ABC-9" }, "2", { name: "Epic", hierarchyLevel: 1 }),
  ];
  const calls: string[] = [];
  const jqls: string[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    const path = url.replace("https://x.atlassian.net", "");
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push(path);
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (path === "/rest/api/3/myself") return json({ accountId: "me", timeZone: "UTC" });
    if (path === "/rest/api/3/status") return json(["1", "2", "3"].map(st));
    if (path === "/rest/api/3/search/jql") {
      const jql = String(body.jql);
      jqls.push(jql);
      if (jql.includes("CHANGED AFTER"))
        return o.fail === "history"
          ? new Response("boom", { status: 500 })
          : json({ issues: [...done.map((c) => raw(c, "3")), { ...raw({ id: "0", key: "ABC-0" }, "2") }] });
      if (jql.includes('statusCategory != "Done"') && !jql.includes("CHANGED"))
        return o.fail === "open" ? new Response("boom", { status: 500 }) : json({ issues: open });
      return json({ issues: [] });
    }
    if (path === "/rest/api/3/changelog/bulkfetch")
      return json({
        issueChangeLogs: [...done, { id: "0", logs: [mv(now - 90 * D, "1", "2")] }]
          .filter((c) => body.issueIdsOrKeys.includes(c.id))
          .map((c) => ({ issueId: c.id, changeHistories: c.logs })),
      });
    return json([]);
  };
  const call = async (name: string, args: Record<string, unknown>) =>
    (
      (await new McpServer({
        config: {},
        configPath: null,
        makeClient: () =>
          new JiraClient(
            { baseUrl: "https://x.atlassian.net/", email: "me@x.com", token: "t" },
            { fetch: fetchFn, sleep: async () => {} },
          ),
        log: () => {},
      }).handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: { jql: ["project = ABC"], ...args } },
      })) as any
    ).result;
  return { call, calls, jqls, now };
}

describe("jira_pace on a fake Jira", () => {
  test("the report's reads with the history but no stalled search, then one search for the open cards", async () => {
    const f = fakeJira();
    const j = JSON.parse((await f.call("jira_pace", { format: "json" })).content[0].text);
    expect(f.calls).toEqual([
      "/rest/api/3/myself",
      "/rest/api/3/field",
      "/rest/api/3/status",
      "/rest/api/3/priority",
      "/rest/api/3/search/jql", // the window
      "/rest/api/3/search/jql", // issues that left the scope
      "/rest/api/3/search/jql", // the history
      "/rest/api/3/changelog/bulkfetch",
      "/rest/api/3/search/jql", // the open cards
    ]);
    expect(f.jqls.at(-1)).toBe('(project = ABC) AND (statusCategory != "Done")');
    // 36 cards a third of a week apart: 3 a week. The sub-task and the epic are not open cards.
    expect(j.scopes[0]).toMatchObject({ method: "pace", weeks: 12, done: 36, openCards: 5 });
    expect(j.scopes[0].weekly).toEqual(Array(12).fill(3));
    expect(j.scopes[0].counts.map((c: any) => c.p50)).toEqual(
      cardsByQuantiles(36, 12, 2, [0.5]).concat(cardsByQuantiles(36, 12, 4, [0.5]), cardsByQuantiles(36, 12, 8, [0.5])),
    );
    const text = (await f.call("jira_pace", { by: ["4w"], cards: [9] })).content[0].text as string;
    expect(text).toStartWith("pace jql:1 project = ABC | asof ");
    expect(text).toContain("| done 36 in 12w | open cards 5 | dates in UTC\n");
    expect(text).toMatch(
      /\ncount: by \| ahead \| cards done 15% \| 50% \| 85%\n {2}\d+ \w+ \| 4w \| \d+ \| \d+ \| \d+\ndate: /,
    );
    expect(text).toContain("\n  9 | ");
  });

  test("a read that failed: unknown, never zero", async () => {
    const h = (await fakeJira({ fail: "history" }).call("jira_pace", {})).content;
    expect(h[0].text).toContain("\npace unknown | no history was read\n");
    expect(h[0].text).toContain("\nweekly unknown\n");
    expect(h[1].text).toContain("warning ");
    const o = JSON.parse((await fakeJira({ fail: "open" }).call("jira_pace", { format: "json" })).content[0].text);
    expect(o.scopes[0]).toMatchObject({ method: "pace", openCards: null });
    expect(o.scopes[0].dates[0]).toMatchObject({
      cards: null,
      p50At: null,
      reason: "the open cards could not be read",
    });
    // No zeros in the JSON where a read failed or was cut.
    const hj = JSON.parse((await fakeJira({ fail: "history" }).call("jira_pace", { format: "json" })).content[0].text);
    expect(hj.scopes[0]).toMatchObject({ historyWeeks: null, weeks: null, done: null, weekly: null, dispersion: null });
    const cut = paceSample({ history: { ...paceInput().history!, truncated: true } });
    expect([cut.historyWeeks, cut.weeks, cut.done]).toEqual([12, null, null]);
  });

  test("two scopes over the same cards: each card, done or open, in the first only", async () => {
    const f = fakeJira();
    const j = JSON.parse(
      (await f.call("jira_pace", { format: "json", jql: ["project = ABC", "project = ABC AND x = 1"] })).content[0]
        .text,
    );
    expect(j.scopes.map((s: any) => [s.done, s.openCards])).toEqual([
      [36, 5],
      [0, 0],
    ]);
    expect(j.scopes[1].reason).toBe("none of the scope's cards started in the history");
  });

  test("refused before Jira: a past --until, a bad --by or --cards; MCP and the command line", async () => {
    const f = fakeJira();
    for (const [args, words] of [
      [{ until: "2026-01-01" }, "it takes no --until"],
      [{ by: ["2020-01-01"] }, "not after now"],
      [{ by: ["soon"] }, "--by takes a day"],
      [{ cards: [0] }, "--cards needs"],
    ] as const) {
      const r = await f.call("jira_pace", args);
      expect([r.isError, r.content[0].text]).toEqual([true, expect.stringContaining(words)]);
    }
    expect(f.calls).toEqual([]);
    const err = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await main(["pace", "-b", "42", "--until", "2026-01-01"])).toBe(2);
      expect(String(err.mock.calls.at(-2)![0])).toContain("it takes no --until");
      expect(await main(["pace", "-b", "42", "--cards", "x"])).toBe(2);
      expect(await main(["epics", "-b", "42", "--by", "4w"])).toBe(2);
      expect(String(err.mock.calls.at(-2)![0])).toContain("--by and --cards are for jiradiff pace");
    } finally {
      err.mockRestore();
    }
  });
});
