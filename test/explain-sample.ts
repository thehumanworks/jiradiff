// The design's example card for the explanation tests and previews: APP-311 against a board
// with 12 done cards in its history.

import { explainCard, type CardExplanation } from "../src/explain.ts";
import { baseline } from "../src/flow.ts";
import { forecastCard } from "../src/forecast.ts";
import type { ChangeItem, IssueRecord } from "../src/types.ts";
import { BOARD, H, hist, human, issue, item, STATUSES, statusItem } from "./helpers.ts";

export const statuses = new Map(STATUSES.map((s) => [s.id, s]));
export const D = 24 * H;
export const t = (iso: string): number => Date.parse(iso);
export const UNTIL = t("2026-11-28T09:00:00Z");
export const [sam, jo, alex] = [human("Sam Lee"), human("Jo Park"), human("Alex Kim")];
export const flag = (on: boolean): ChangeItem =>
  item("Flagged", on ? null : "Impediment", on ? "Impediment" : null, { fieldId: "customfield_10003" });
export const link = (key: string, added: boolean): ChangeItem => {
  const text = `This issue is blocked by ${key}`;
  return added
    ? { field: "Link", from: null, fromText: null, to: key, toText: text }
    : { field: "Link", from: key, fromText: text, to: null, toText: null };
};
export const assign = (from: string | null, to: string | null): ChangeItem =>
  item("assignee", from?.toLowerCase() ?? null, to?.toLowerCase() ?? null, { fromText: from, toText: to });

/** 12 done cards in the history: In Progress 2d to 6d, Review 1d to 2d. */
export function history(): IssueRecord[] {
  return Array.from({ length: 12 }, (_, i) => {
    const start = t("2026-11-01T09:00:00Z") + i * D;
    const ip = start + H;
    const rv = ip + (48 + i * 8) * H;
    const done = rv + (24 + i * 2) * H;
    return issue({
      id: `h${i}`,
      key: `APP-${200 + i}`,
      created: start,
      status: statuses.get("4")!,
      histories: [
        hist(ip, [statusItem("1", "2")]),
        hist(rv, [statusItem("2", "3")]),
        hist(done, [statusItem("3", "4")]),
      ],
    });
  });
}
export const base = () => baseline(history(), BOARD, UNTIL, { statuses, since: UNTIL - 12 * 7 * D });

/**
 * The design's example card: started unassigned, flagged and then blocked by APP-290 in Review,
 * moved back once, and still in Review.
 */
export function app311(): IssueRecord {
  return issue({
    id: "311",
    key: "APP-311",
    summary: "Checkout fails on retry",
    issueType: "Bug",
    priority: { id: "2", name: "High" },
    status: statuses.get("3")!,
    assignee: "Sam Lee",
    created: t("2026-11-13T09:10:00Z"),
    dueDate: "2026-12-01",
    histories: [
      hist(t("2026-11-13T12:00:00Z"), [statusItem("1", "2")], sam),
      hist(t("2026-11-14T01:00:00Z"), [assign(null, "Sam Lee")], jo),
      hist(t("2026-11-17T14:02:00Z"), [statusItem("2", "3")], sam),
      hist(t("2026-11-18T10:00:00Z"), [flag(true)], jo),
      hist(t("2026-11-21T16:30:00Z"), [statusItem("3", "2")], alex),
      hist(t("2026-11-22T09:00:00Z"), [link("APP-290", true)], sam),
      hist(t("2026-11-23T09:00:00Z"), [statusItem("2", "3")], sam),
      hist(t("2026-11-26T14:00:00Z"), [flag(false)], jo),
    ],
    comments: [
      {
        id: "c1",
        author: jo,
        created: t("2026-11-26T15:00:00Z"),
        updated: t("2026-11-26T15:00:00Z"),
        body: "Waiting on payments",
      },
    ],
  });
}

/** APP-311 explained at UNTIL (or `until`) on the sample board. */
export const sampleExplanation = (card: IssueRecord = app311(), until = UNTIL): CardExplanation =>
  explainCard(card, base(), BOARD.columns, until, statuses, { scopeLabel: "Team board" });

/**
 * APP-312: younger than APP-311, in In Progress for 3d at UNTIL and due soon, so it has a
 * forecast from look-alike cards and a risk to its due date.
 */
export function app312(dueDate = "2026-11-30"): IssueRecord {
  return issue({
    id: "312",
    key: "APP-312",
    summary: "Refund email shows the wrong amount",
    issueType: "Bug",
    priority: { id: "2", name: "High" },
    status: statuses.get("2")!,
    assignee: "Jo Park",
    created: t("2026-11-19T09:00:00Z"),
    dueDate,
    histories: [
      hist(t("2026-11-23T10:00:00Z"), [assign(null, "Jo Park")], sam),
      hist(t("2026-11-25T09:00:00Z"), [statusItem("1", "2")], jo),
      hist(t("2026-11-26T09:00:00Z"), [flag(true)], jo),
      hist(t("2026-11-27T09:00:00Z"), [flag(false)], jo),
    ],
  });
}

/** APP-312 explained at UNTIL with its forecast and due-date risk, as `loadExplanation` gives it. */
export function dueSample(dueDate?: string): CardExplanation {
  const card = app312(dueDate);
  const b = base();
  return explainCard(card, b, BOARD.columns, UNTIL, statuses, {
    scopeLabel: "Team board",
    forecast: forecastCard(card, b, BOARD.columns, UNTIL, statuses),
    jiraTimeZone: "UTC",
  });
}
