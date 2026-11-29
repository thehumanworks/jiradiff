import { describe, expect, test } from "bun:test";
import { briefing, briefingJson, briefingLimit, briefingText } from "../src/briefing.ts";
import type { Report } from "../src/report.ts";
import { ALL_CLEAR, type RiskLine } from "../src/risksummary.ts";
import { H, T0, hist, issue, item, statusItem } from "./helpers.ts";
import { dueCards, sampleReport, stalledIssue } from "./sample.ts";

/** In the window: ABC-120 moved to Blocked, ABC-121 flagged, ABC-122 reopened (Done before it). */
const events = [
  issue({
    id: "120",
    key: "ABC-120",
    summary: "Rotate the API keys",
    status: { id: "5", name: "Blocked", category: "indeterminate" },
    histories: [hist(T0 - 30 * H, [statusItem("1", "2")]), hist(T0 + 3 * H, [statusItem("2", "5")])],
  }),
  issue({
    id: "121",
    key: "ABC-121",
    summary: "Fix the \x1b[31mred\x1b[0m | report\nline",
    assignee: null,
    histories: [
      hist(T0 - 30 * H, [statusItem("1", "2")]),
      hist(T0 + 4 * H, [item("customfield_10003", null, "Impediment", { field: "Flagged" })]),
    ],
  }),
  issue({
    id: "122",
    key: "ABC-122",
    summary: "Send the welcome email",
    histories: [
      hist(T0 - 50 * H, [statusItem("1", "2")]),
      hist(T0 - 40 * H, [statusItem("2", "4")]),
      hist(T0 + 5 * H, [statusItem("4", "2")]),
    ],
  }),
  // Reopened and done again in the window: no attention item (done at both ends), but rework counts it.
  issue({
    id: "123",
    key: "ABC-123",
    summary: "Translate the help pages",
    status: { id: "4", name: "Done", category: "done" },
    histories: [
      hist(T0 - 50 * H, [statusItem("1", "2")]),
      hist(T0 - 40 * H, [statusItem("2", "4")]),
      hist(T0 + 5 * H, [statusItem("4", "2")]),
      hist(T0 + 8 * H, [statusItem("2", "4")]),
    ],
  }),
];

const rich = (): Report =>
  sampleReport(
    [stalledIssue(), ...events],
    { untilIsNow: true, jiraTimeZone: "UTC", stalledDays: 5 },
    true,
    dueCards(),
  );

describe("briefing", () => {
  test("every risk, one item per card, most serious first, with its evidence; Jira text cleaned", () => {
    expect(briefingText(rich())).toBe(
      [
        "briefing | Team board (board 1) | 2026-11-25T12:00Z to 2026-11-26T12:00Z",
        "At risk | attention | 1 overdue, 1 likely late, 1 at risk (of 5 open cards with a due date): ABC-111, ABC-112, ABC-115",
        "Slow | attention | 3 slow for their column (2 in In Progress, 1 in Review): ABC-106, ABC-107, ABC-103; 1 stalled (named above); 2 blocked or flagged in the window: ABC-121, ABC-120",
        "Changed | attention | against the earlier 24h windows: in progress at the end more than usual (10; usual 0 to 3; as in the previous 24h)",
        "cards 10 with a risk, most serious first",
        "1 | ABC-111 | Renew the payment provider certificate | Bob Ray | due 24 Nov; overdue",
        "2 | ABC-112 | Ship the holiday banner | Ann Lee | due 27 Nov; half the comparable cards took until 28 Nov or later: likely late",
        "3 | ABC-115 | Export invoices for the auditors | Cara Diaz | due 29 Nov; half the comparable cards took until 27 Nov or later, the slowest of them until 1 Dec or later: at risk",
        "4 | ABC-121 | Fix the red report line | unassigned | Flagged: Impediment; since 2026-11-25T16:00Z",
        "5 | ABC-120 | Rotate the API keys | Ann | blocked: Status is now Blocked; since 2026-11-25T15:00Z",
        "6 | ABC-106 | Migrate the audit log to the new storage cluster | Dan Moss | stalled: No activity for 10d · 13d in column In Progress; usual 22h to 2d 10h; last activity 2026-11-16T12:00Z",
        "7 | ABC-107 | Retry failed payment webhooks | Ann Lee | slow: 6d 4h in Review over 2 visits; usual 1d to 2d",
        "8 | ABC-103 | Move billing jobs to the new queue | unassigned | slow: 4d 20h in In Progress over 2 visits; usual 22h to 2d 10h",
        "9 | ABC-122 | Send the welcome email | Ann | Reopened: Done → In Progress",
        // Not in the report's issues (no net change): rework gives its key, not its title or assignee.
        "10 | ABC-123 | - | - | reopened in the window; scope rework: 2 of 3 done or reopened (67%)",
        "",
      ].join("\n"),
    );
    // A card with several risks: one item, its worst risk first, ranked by it and its place in the
    // list. A blocking link has no "since": the Link field's last change may be another link.
    const r = rich();
    const d = r.issues.find((x) => x.key === "ABC-122")!;
    d.changes.push({ ...d.changes[0]!, field: "Link", fieldId: null, lastAt: T0 + 6 * H });
    const base = r.attention.find((a) => a.issueKey === "ABC-122")!;
    r.attention.push({ ...base, code: "blocked", field: "Link", message: "This issue is blocked by ABC-9" });
    const b = briefing(r);
    expect(b.items.map((x) => x.issueKey).slice(3, 6)).toEqual(["ABC-121", "ABC-120", "ABC-122"]);
    expect(b.items[5]!.risks).toEqual([
      { kind: "blocked", message: "This issue is blocked by ABC-9" },
      { kind: "reopened", message: "Reopened: Done → In Progress" },
    ]);
  });

  test("the cap: the first `limit` cards, then the rest counted by their worst risk; JSON the same", () => {
    const text = briefingText(rich(), 3);
    expect(text.split("\n").filter((l) => /^\d+ \| /.test(l))).toHaveLength(3);
    expect(text).toContain(
      "\nand 7 more cards (1 blocked, 1 flagged, 1 stalled, 2 slow, 2 reopened) | limit 3; raise it to list them\n",
    );
    // A slow card also flagged counts once, as flagged.
    const r = rich();
    r.attention.push({ ...r.attention.find((a) => a.issueKey === "ABC-107")!, code: "flagged", message: "Flagged" });
    expect(briefing(r, 3).more).toEqual({ blocked: 1, flagged: 2, stalled: 1, slow: 1, reopened: 2 });
    const j = JSON.parse(briefingJson(rich(), 3));
    expect(Object.keys(j)).toEqual([
      "schemaVersion",
      "site",
      "window",
      "scopes",
      "risk",
      "cards",
      "limit",
      "items",
      "more",
      "unknown",
      "reopenedUnknown",
      "reads",
      "warnings",
    ]);
    expect(j).toMatchObject({
      schemaVersion: 1,
      window: { since: "2026-11-25T12:00:00+00:00", timezone: "UTC" },
      cards: 10,
      limit: 3,
      more: { blocked: 1, flagged: 1, stalled: 1, slow: 2, reopened: 2 },
      unknown: [],
      reads: [],
    });
    expect(j.risk.map((l: { question: string }) => l.question)).toEqual(["at_risk", "slow", "changed"]);
    expect(j.items[1]).toEqual({
      issueKey: "ABC-112",
      summary: "Ship the holiday banner",
      url: "https://example.atlassian.net/browse/ABC-112",
      assignee: "Ann Lee",
      scopeId: "board:1",
      risks: [
        {
          kind: "likely_late",
          message: "due 27 Nov; half the comparable cards took until 28 Nov or later: likely late",
        },
      ],
    });
    // JSON keeps the raw Jira text and gives times in the report's zone.
    const all = JSON.parse(briefingJson(rich()));
    const flagged = all.items.find((x: { issueKey: string }) => x.issueKey === "ABC-121");
    expect(flagged.summary).toBe("Fix the \x1b[31mred\x1b[0m | report\nline");
    expect(flagged.risks[0]).toEqual({
      kind: "flagged",
      message: "Flagged: Impediment",
      since: "2026-11-25T16:00:00+00:00",
    });
    // A card only Rework names: title and assignee not known.
    const only = all.items.find((x: { issueKey: string }) => x.issueKey === "ABC-123");
    expect([only.summary, only.assignee, only.known]).toEqual(["", null, false]);
    expect(flagged).not.toHaveProperty("known");
    // Times in the report's zone when it is not UTC.
    const berlin = rich();
    berlin.window = { ...berlin.window, timezone: "Europe/Berlin" };
    const inBerlin = JSON.parse(briefingJson(berlin)).items.find((x: { issueKey: string }) => x.issueKey === "ABC-121");
    expect(inBerlin.risks[0].since).toBe("2026-11-25T17:00:00+01:00");
    expect([briefingLimit(undefined), briefingLimit(""), briefingLimit("4"), briefingLimit(2)]).toEqual([10, 10, 4, 2]);
    for (const bad of [0, "x", 1.5, -1, "0", "4.0", "1e1", " 4", true, [3]])
      expect(() => briefingLimit(bad)).toThrow("limit needs a whole number");
  });

  test("never all clear over what was not judged, or over a read that failed or was cut", () => {
    const none = briefingText(sampleReport());
    expect(none).toContain("\nAt risk | unknown | unknown (no history read)\n");
    expect(none).toContain("\ncards none found in what could be judged; see the lines above and below\n");
    expect(none).toContain(
      "\nnot judged | At risk, Slow, Changed | not fully judged (the line says why): cards may be missing\n",
    );
    expect(none).not.toContain("cards none with a risk");
    // Cards found, and reads that failed or were cut: named in words, per scope.
    const r = rich();
    const cut: Report = {
      ...r,
      reads: [
        { scopeId: "board:1", search: "truncated", left: "failed", stalled: "truncated", history: "truncated" },
        { scopeId: "board:1", left: "truncated", stalled: "failed", history: "failed" },
      ],
    };
    const text = briefingText(cut);
    for (const w of [
      "the window search was cut at --max-issues",
      "the read for cards that left the scope failed",
      "the stalled read was cut at --max-issues",
      "the history read was cut at --history-max",
      "the read for cards that left the scope was cut at --max-issues",
      "the stalled read failed",
      "the history read failed",
    ])
      expect(text).toContain(`\nread | Team board (board 1) | ${w}\n`);
    // No card found: the line says so only for what could be judged.
    const quiet = (rework?: NonNullable<Report["flow"]>[number]["rework"]): Report => ({
      ...r,
      attention: [],
      flow: r.flow!.map((f) => ({ ...f, rework })),
    });
    expect(briefingText({ ...quiet(), reads: [{ scopeId: "board:1", stalled: "failed" }] })).toContain(
      "\ncards none found in what could be judged;",
    );
    // A changelog gap leaves the reopened cards unknown: said, and no all-clear.
    const gap = quiet({ ...r.flow![0]!.rework!, reopened: null, gapCards: ["ABC-5"] });
    expect(briefingText(gap)).toContain(
      "\ncards none found in what could be judged; see the lines above and below\n" +
        "not judged | Reopened | Team board (board 1): a gap in the changelog of ABC-5 may hide a reopening\n",
    );
    expect(briefing(gap).reopenedUnknown).toEqual([{ scopeId: "board:1", issueKeys: ["ABC-5"] }]);
    // Only the single all-clear line, and every read whole: none with a risk.
    const clear: Report = {
      ...quiet(),
      summary: {
        ...r.summary,
        risk: [{ question: "all", level: "ok", label: "Risk", text: ALL_CLEAR, issueKeys: [] }],
      },
    };
    expect(briefingText(clear).split("\n").slice(1, 3)).toEqual([`Risk | ok | ${ALL_CLEAR}`, "cards none with a risk"]);
    // No card, but a scope-level line found something: not "none with a risk".
    const line = (question: RiskLine["question"], level: RiskLine["level"]): RiskLine => ({
      question,
      level,
      label: question,
      text: "x",
      issueKeys: [],
    });
    const changed = briefingText({
      ...quiet(),
      summary: { ...r.summary, risk: [line("at_risk", "ok"), line("slow", "ok"), line("changed", "attention")] },
    });
    expect(changed).not.toContain("\ncards none with a risk\n");
    expect(changed).toContain("\ncards none with a risk of their own; the lines above still apply\n");
    // One line that is not the all-clear one is not an all-clear either.
    const one = { ...quiet(), summary: { ...r.summary, risk: [line("changed", "attention")] } };
    expect(briefingText(one)).toContain("\ncards none with a risk of their own;");
  });

  test("assignees, scope titles and warnings from Jira cannot add a column or a line", () => {
    const r = rich();
    const hostile = "Ann | Lee\nwarning forged";
    const text = briefingText({
      ...r,
      scopes: [{ ...r.scopes[0]!, title: "Team | A\nB" }],
      attention: r.attention.map((a) => (a.issueKey === "ABC-111" ? { ...a, assignee: hostile } : a)),
      reads: [{ scopeId: "board:1", stalled: "failed" }],
      warnings: ["cut | short\nread | forged"],
    });
    expect(text).toStartWith("briefing | Team A B | ");
    expect(text).toContain(
      "\n1 | ABC-111 | Renew the payment provider certificate | Ann Lee warning forged | due 24 Nov",
    );
    expect(text).toContain("\nread | Team A B | the stalled read failed\n");
    expect(text).toEndWith("\nwarning cut short read forged\n");
  });
});
