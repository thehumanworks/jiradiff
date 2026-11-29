// A varied, made-up report for renderer tests and for previews of the visual views.

import type { ScopeHistory } from "../src/collect.ts";
import type { DiffContext } from "../src/diff.ts";
import { buildReport, type Report } from "../src/report.ts";
import type { IssueRecord } from "../src/types.ts";
import { H, STATUSES, T0, context, hist, human, issue, item, statusItem } from "./helpers.ts";

/**
 * A stalled card (with `{ stalledDays: 5 }`): In Progress since 12 days before the window's start,
 * last comment 9 days before it, nothing in the window. At the end of the window (T0 + 24 h):
 * "No activity for 10d · 13d in column In Progress".
 */
export function stalledIssue(over: Partial<IssueRecord> = {}): IssueRecord {
  return issue({
    id: "106",
    key: "ABC-106",
    summary: "Migrate the audit log to the new storage cluster",
    url: "https://example.atlassian.net/browse/ABC-106",
    assignee: "Dan Moss",
    created: T0 - 20 * 24 * H,
    histories: [hist(T0 - 12 * 24 * H, [statusItem("1", "2")], human("Dan Moss"))],
    comments: [
      {
        id: "c6",
        author: human("Dan Moss"),
        created: T0 - 9 * 24 * H,
        updated: T0 - 9 * 24 * H,
        body: "Waiting for the new cluster.",
      },
    ],
    stalledScopeIds: ["board:1"],
    ...over,
  });
}

const DESCRIPTION_BEFORE = [
  "Customers with more than 50 items in the cart see a timeout on the checkout page.",
  "",
  "Steps:",
  "1. Add 60 items to the cart",
  "2. Open checkout",
  "3. Wait 30 seconds",
  "",
  "Expected: the page loads in under 2 seconds.",
].join("\n");

const DESCRIPTION_AFTER = [
  "Customers with more than 40 items in the cart see a timeout on the checkout page.",
  "",
  "Steps:",
  "1. Add 60 items to the cart",
  "2. Open checkout",
  "3. Wait 30 seconds",
  "",
  "Expected: the page loads in under 1 second.",
  "Root cause: the tax service is called once per item.",
].join("\n");

/**
 * Twelve cards done in the weeks before the window. With ABC-108 (done in the window), the usual
 * time per column: In Progress 1d to 3d (median 1d 16h), Review 1d to 2d (median 1d 12h).
 */
export function doneCards(): IssueRecord[] {
  const progress = [12, 20, 24, 24, 30, 36, 40, 44, 72, 72, 80, 96];
  const review = [44, 18, 60, 24, 30, 36, 12, 40, 48, 24, 56, 48];
  const who = [human("Ann Lee"), human("Bob Ray"), human("Cara Diaz")];
  return progress.map((p, i) => {
    const start = T0 - (20 + 4 * i) * 24 * H;
    return issue({
      id: String(201 + i),
      key: `ABC-${201 + i}`,
      summary: `Done card ${i + 1}`,
      url: `https://example.atlassian.net/browse/ABC-${201 + i}`,
      status: { id: "4", name: "Done", category: "done" },
      created: start - 48 * H,
      histories: [
        hist(start, [statusItem("1", "2")], who[i % 3]),
        hist(start + p * H, [statusItem("2", "3")], who[i % 3]),
        hist(start + (p + review[i]!) * H, [statusItem("3", "4")], who[(i + 1) % 3]),
      ],
    });
  });
}

/** Slow for its column, with no change in the window: 6d 4h in Review over 2 visits at the end of the window. */
export function slowIssue(): IssueRecord {
  const ann = human("Ann Lee");
  return issue({
    id: "107",
    key: "ABC-107",
    summary: "Retry failed payment webhooks",
    url: "https://example.atlassian.net/browse/ABC-107",
    status: { id: "3", name: "Review", category: "indeterminate" },
    assignee: "Ann Lee",
    created: T0 - 12 * 24 * H,
    histories: [
      hist(T0 - 216 * H, [statusItem("1", "2")], ann),
      hist(T0 - 144 * H, [statusItem("2", "3")], ann),
      hist(T0 - 96 * H, [statusItem("3", "2")], human("Bob Ray")),
      hist(T0 - 76 * H, [statusItem("2", "3")], ann),
    ],
  });
}

/** Passed Review quickly in the window: 3 minutes there, then Done. */
export function fastIssue(): IssueRecord {
  const cara = human("Cara Diaz");
  return issue({
    id: "108",
    key: "ABC-108",
    summary: "Bump the logging library to 2.4",
    url: "https://example.atlassian.net/browse/ABC-108",
    status: { id: "4", name: "Done", category: "done" },
    assignee: "Cara Diaz",
    created: T0 - 6 * 24 * H,
    histories: [
      hist(T0 - 40 * H, [statusItem("1", "2")], cara),
      hist(T0 + 4 * H, [statusItem("2", "3")], cara),
      hist(T0 + 4 * H + 180_000, [statusItem("3", "4")], cara),
    ],
  });
}

/**
 * Open cards with a due date, history only (with `{ untilIsNow: true, jiraTimeZone: "UTC" }`): at
 * the end of the window ABC-111 is overdue, ABC-112 likely late, ABC-115 at risk, and ABC-114 and
 * ABC-116 (To Do) unknown, since comparable cards are still open.
 */
export function dueCards(): IssueRecord[] {
  const card = (id: string, summary: string, who: string, dueDate: string, startedHoursAgo?: number) =>
    issue({
      id,
      key: `ABC-${id}`,
      summary,
      url: `https://example.atlassian.net/browse/ABC-${id}`,
      status: STATUSES[startedHoursAgo === undefined ? 0 : 1]!,
      assignee: who,
      dueDate,
      created: T0 - 20 * 24 * H,
      histories:
        startedHoursAgo === undefined ? [] : [hist(T0 - startedHoursAgo * H, [statusItem("1", "2")], human(who))],
    });
  return [
    card("111", "Renew the payment provider certificate", "Bob Ray", "2026-11-24", 24),
    card("112", "Ship the holiday banner", "Ann Lee", "2026-11-27", 30),
    card("115", "Export invoices for the auditors", "Cara Diaz", "2026-11-29", 20),
    card("116", "Add the December price list", "Ann Lee", "2026-12-04"),
    card("114", "Archive last year's reports", "Bob Ray", "2026-12-20"),
  ];
}

/**
 * For previews of "Compared with before", history only: 5 to 8 cards done on each of the 83 days
 * before the window (start to done 1 to 3 days), and none in the window. Against the same weekday
 * before, the window then has fewer done, fewer started and less in progress than usual. Every
 * third day one card goes back from Review to In Progress once before it is done (rework).
 */
export function trendCards(): IssueRecord[] {
  const out: IssueRecord[] = [];
  for (let day = 1; day <= 83; day++) {
    const n = 5 + (Math.floor(day / 7) % 4);
    for (let j = 0; j < n; j++) {
      const id = 1000 + out.length;
      const doneAt = T0 - (day - 1) * 24 * H - (2 + 4 * j) * H;
      const cycle = (24 + ((day + j) % 3) * 24) * H;
      out.push(
        issue({
          id: String(id),
          key: `ABC-${id}`,
          summary: `Earlier card ${id}`,
          url: `https://example.atlassian.net/browse/ABC-${id}`,
          status: { id: "4", name: "Done", category: "done" },
          created: doneAt - cycle - 24 * H - (j % 4 === 0 ? 0 : 24 * H),
          histories: [
            hist(doneAt - cycle, [statusItem("1", "2")]),
            hist(doneAt - cycle / 3, [statusItem("2", "3")]),
            ...(j === 1 && day % 3 === 0
              ? [hist(doneAt - cycle / 4, [statusItem("3", "2")]), hist(doneAt - cycle / 6, [statusItem("2", "3")])]
              : []),
            hist(doneAt, [statusItem("3", "4")]),
          ],
        }),
      );
    }
  }
  return out;
}

/**
 * For previews of rework, history only: 4 cards that went back from Review to In Progress in the
 * window (and are still there), so that with trendCards, Back from Review is more than usual.
 */
export function reworkCards(): IssueRecord[] {
  return [0, 1, 2, 3].map((i) => {
    const id = 2001 + i;
    return issue({
      id: String(id),
      key: `ABC-${id}`,
      summary: `Reworked card ${id}`,
      url: `https://example.atlassian.net/browse/ABC-${id}`,
      status: { id: "2", name: "In Progress", category: "indeterminate" },
      created: T0 - 5 * 24 * H,
      histories: [
        hist(T0 - 30 * H, [statusItem("1", "2")]),
        hist(T0 - 24 * H + i * H, [statusItem("2", "3")]),
        hist(T0 + (2 + i) * H, [statusItem("3", "2")]),
      ],
    });
  });
}

/**
 * For previews of unplanned work, history only: 3 cards created in the window and started within
 * hours, one a bug, one created and started by its reporter at once (ambiguous); and 3 cards made
 * long ago and started in the window. With trendCards, whose cards start a day after creation.
 */
export function unplannedCards(): IssueRecord[] {
  const ann = human("Ann Lee");
  const bob = human("Bob Ray");
  return [0, 1, 2, 3, 4, 5].map((i) => {
    const id = 3001 + i;
    const fresh = i < 3;
    const created = fresh ? T0 + (1 + i) * H : T0 - 20 * 24 * H;
    const start = T0 + (2 + i) * H + (i === 1 ? -55 * 60_000 : 0);
    return issue({
      id: String(id),
      key: `ABC-${id}`,
      summary: fresh ? `Hotfix ${id}` : `Planned card ${id}`,
      url: `https://example.atlassian.net/browse/ABC-${id}`,
      issueType: i === 0 ? "Bug" : "Story",
      status: { id: "2", name: "In Progress", category: "indeterminate" },
      created,
      reporter: ann,
      histories: [hist(start, [statusItem("1", "2")], i === 1 ? ann : bob)],
    });
  });
}

/**
 * `extra` adds issues, for previews that need more kinds of change; `historyOnly` adds cards to
 * the history read alone (with `flow`); `over` changes the context
 * (e.g. `{ stalledDays: 5 }`). `flow` adds a history read: the done cards, a slow card that did
 * not change (ABC-107), a card that passed Review quickly (ABC-108), and every issue of the report
 * in the board. ABC-103 is then slow in In Progress, and a stalled ABC-106 slow too.
 */
export function sampleReport(
  extra: IssueRecord[] = [],
  over: Partial<DiffContext> = {},
  flow = false,
  historyOnly: IssueRecord[] = [],
): Report {
  const ctx = context(over);
  const ann = human("Ann Lee");
  const bob = human("Bob Ray");
  const issues = sampleIssues(ann, bob, [...extra, ...(flow ? [fastIssue()] : [])]);
  const history: ScopeHistory[] | undefined = flow
    ? [
        {
          scopeId: "board:1",
          since: ctx.until - 12 * 7 * 24 * H,
          until: ctx.until,
          issues: [...issues, slowIssue(), ...doneCards(), ...historyOnly].filter((i) =>
            i.inScopeIds.includes("board:1"),
          ),
          truncated: false,
          issuesRead: 0,
          requests: 0,
        },
      ]
    : undefined;
  return buildReport({
    site: "https://example.atlassian.net",
    mode: "net",
    ctx,
    now: ctx.until,
    warnings: [],
    fields: { include: null, exclude: [] },
    issues,
    history,
  });
}

function sampleIssues(
  ann: ReturnType<typeof human>,
  bob: ReturnType<typeof human>,
  extra: IssueRecord[],
): IssueRecord[] {
  return [
    issue({
      id: "101",
      key: "ABC-101",
      summary: "Checkout page times out for large carts",
      url: "https://example.atlassian.net/browse/ABC-101",
      status: { id: "3", name: "Review", category: "indeterminate" },
      // Status history before the window counts for the time in each status and column.
      histories: [
        hist(T0 - 76 * H, [statusItem("1", "2")], ann),
        hist(T0 + 0.5 * H, [statusItem("2", "5")], ann),
        hist(T0 + 1.5 * H, [statusItem("5", "2")], bob),
        hist(T0 + 2 * H, [statusItem("2", "3")], ann),
        hist(T0 + 3 * H, [item("duedate", "2026-12-01", "2026-12-08")], bob),
        hist(T0 + 4 * H, [item("description", DESCRIPTION_BEFORE, DESCRIPTION_AFTER)], ann),
        hist(T0 + 5 * H, [item("labels", "backend payments", "backend checkout payments")], ann),
      ],
      comments: [
        {
          id: "c1",
          author: bob,
          created: T0 + 6 * H,
          updated: T0 + 6 * H,
          body: "Found it: one tax call per item.\nA batch call fixes it.",
        },
      ],
    }),
    issue({
      id: "102",
      key: "ABC-102",
      summary: "Add CSV export to the orders report",
      url: "https://example.atlassian.net/browse/ABC-102",
      created: T0 + 1 * H,
      status: { id: "1", name: "To Do", category: "new" },
      priority: { id: "1", name: "Highest" },
      assignee: "Cara Diaz",
      histories: [hist(T0 + 1.5 * H, [item("assignee", null, "cara", { fromText: null, toText: "Cara Diaz" })], ann)],
    }),
    issue({
      id: "103",
      key: "ABC-103",
      summary: "Move billing jobs to the new queue",
      url: "https://example.atlassian.net/browse/ABC-103",
      assignee: null,
      histories: [
        hist(T0 - 240 * H, [statusItem("1", "2")], bob),
        hist(T0 - 141 * H, [statusItem("2", "3")], bob),
        hist(T0 + 7 * H, [statusItem("3", "2")], bob),
        hist(
          T0 + 7 * H,
          [
            item("fixVersions", "10", null, { fromText: "Release 4.2", toText: null }),
            item("fixVersions", null, "11", { fromText: null, toText: "Release 4.3" }),
          ],
          bob,
        ),
        hist(T0 + 8 * H, [item("assignee", "dan", null, { fromText: "Dan Moss", toText: null })], bob),
        hist(
          T0 + 8 * H,
          [item("customfield_10016", "5", "8", { field: "Story Points", fieldId: "customfield_10016" })],
          bob,
        ),
      ],
    }),
    issue({
      id: "104",
      key: "ABC-104",
      summary: "Update the onboarding emails",
      url: "https://example.atlassian.net/browse/ABC-104",
      status: { id: "6", name: "Closed", category: "done" },
      inScopeIds: [],
      leftScopeCandidateIds: ["board:1"],
      histories: [hist(T0 - 39 * H, [statusItem("1", "2")], ann), hist(T0 + 9 * H, [statusItem("2", "6")], ann)],
    }),
    ...extra,
  ];
}
