// A varied, made-up report for renderer tests and for previews of the visual views.

import type { DiffContext } from "../src/diff.ts";
import { buildReport, type Report } from "../src/report.ts";
import type { IssueRecord } from "../src/types.ts";
import { H, T0, context, hist, human, issue, item, statusItem } from "./helpers.ts";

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

/** `extra` adds issues, for previews that need more kinds of change; `over` changes the context (e.g. `{ stalledDays: 5 }`). */
export function sampleReport(extra: IssueRecord[] = [], over: Partial<DiffContext> = {}): Report {
  const ctx = context(over);
  const ann = human("Ann Lee");
  const bob = human("Bob Ray");
  return buildReport({
    site: "https://example.atlassian.net",
    mode: "net",
    ctx,
    now: ctx.until,
    warnings: [],
    fields: { include: null, exclude: [] },
    issues: [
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
    ],
  });
}
