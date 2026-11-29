// A sample scope for the pace (`jiradiff pace`): 12 weeks of history with an uneven weekly count of
// done cards (41 in all), a sub-task and an epic done (not counted), 31 open cards. For the
// terminal screenshot, the mobile layout check and the server tests.

import { type PaceInput, type ScopePace, scopePace } from "../src/pace.ts";
import type { ChangeItem, IssueRecord, StatusInfo } from "../src/types.ts";

const H = 3_600_000;
const D = 24 * H;
const W = 7 * D;
export const PACE_UNTIL = Date.parse("2026-11-26T17:00:00Z");
const U = PACE_UNTIL;

const STATUSES: StatusInfo[] = [
  { id: "1", name: "To Do", category: "new" },
  { id: "2", name: "In Progress", category: "indeterminate" },
  { id: "4", name: "Done", category: "done" },
];
const status = (id: string): StatusInfo => STATUSES.find((s) => s.id === id)!;
const st = (from: string, to: string): ChangeItem => ({
  field: "status",
  fieldId: "status",
  from,
  fromText: status(from).name,
  to,
  toText: status(to).name,
});

let hid = 1;
/** A card started at `start` and done at `doneAt`. */
export function paceCard(key: string, start: number, doneAt?: number, level = 0): IssueRecord {
  const log: Array<[number, ChangeItem[]]> = [[start, [st("1", "2")]]];
  if (doneAt !== undefined) log.push([doneAt, [st("2", "4")]]);
  return {
    id: String(hid++),
    key,
    url: `https://example.atlassian.net/browse/${key}`,
    projectKey: key.split("-")[0]!,
    summary: `Card ${key}`,
    issueType: level < 0 ? "Sub-task" : level > 0 ? "Epic" : "Story",
    priority: null,
    status: status(doneAt === undefined ? "2" : "4"),
    assignee: null,
    created: start - D,
    histories: log.map(([at, items]) => ({
      id: String(hid++),
      at,
      author: { displayName: "Ann", isBot: false },
      items,
    })),
    comments: [],
    inScopeIds: ["board:1"],
    leftScopeCandidateIds: [],
    parentKey: null,
    hierarchyLevel: level,
  };
}

/** Cards done per week, oldest first: 41 in 12 weeks. */
export const SAMPLE_WEEKLY = [3, 4, 2, 5, 3, 1, 4, 6, 2, 3, 5, 3];

export function paceInput(over: Partial<PaceInput> = {}, weekly = SAMPLE_WEEKLY): PaceInput {
  const issues: IssueRecord[] = [];
  weekly.forEach((n, k) => {
    const end = U - (weekly.length - 1 - k) * W;
    for (let i = 0; i < n; i++) {
      const at = end - Math.floor(((i + 0.5) * W) / n);
      issues.push(paceCard(`PAY-${100 + issues.length}`, at - 3 * D, at));
    }
  });
  // The first card started before the history: all 12 weeks count.
  issues.push(
    paceCard("PAY-1", U - 13 * W),
    paceCard("PAY-2", U - 2 * D, U - D, -1),
    paceCard("PAY-3", U - 9 * W, U - D, 1),
  );
  return {
    scopeId: "board:1",
    scopeLabel: "Payments board",
    until: U,
    timeZone: "UTC",
    statuses: new Map(STATUSES.map((s) => [s.id, s])),
    history: { since: U - 12 * W, issues, truncated: false },
    open: 31,
    ...over,
  };
}

export function paceSample(over: Partial<PaceInput> = {}): ScopePace {
  return scopePace(paceInput(over));
}
