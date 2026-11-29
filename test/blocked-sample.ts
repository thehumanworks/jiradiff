// A sample scope for the blocked view (`jiradiff blocked`): blockers, flags and waiting statuses on
// a 12-week history, with a since-unknown link, an unread blocker and a changelog gap. For the
// terminal screenshot, the mobile layout check and the server tests.

import { blockedTime, type ScopeBlocked } from "../src/blocked.ts";
import type { ChangeItem, IssueRecord, StatusInfo } from "../src/types.ts";
import { clockOf, parseWorkingDays } from "../src/workingtime.ts";

const H = 3_600_000;
const D = 24 * H;
export const BLOCKED_UNTIL = Date.parse("2026-11-26T17:00:00Z");
const U = BLOCKED_UNTIL;

const STATUSES: StatusInfo[] = [
  { id: "1", name: "To Do", category: "new" },
  { id: "2", name: "In Progress", category: "indeterminate" },
  { id: "3", name: "Review", category: "indeterminate" },
  { id: "4", name: "Done", category: "done" },
  { id: "5", name: "Blocked", category: "indeterminate" },
  { id: "6", name: "On Hold — waiting for the vendor's security review", category: "indeterminate" },
];
const name = (id: string): string => STATUSES.find((s) => s.id === id)!.name;
const st = (from: string, to: string): ChangeItem => ({
  field: "status",
  fieldId: "status",
  from,
  fromText: name(from),
  to,
  toText: name(to),
});
const link = (key: string, on: boolean): ChangeItem =>
  on
    ? { field: "Link", from: null, fromText: null, to: key, toText: `This issue is blocked by ${key}` }
    : { field: "Link", from: key, fromText: `This issue is blocked by ${key}`, to: null, toText: null };
const flag = (on: boolean): ChangeItem => ({
  field: "Flagged",
  fieldId: "customfield_10003",
  from: on ? null : "Impediment",
  fromText: on ? null : "Impediment",
  to: on ? "Impediment" : null,
  toText: on ? "Impediment" : null,
});

let hid = 1;
function rec(
  key: string,
  summary: string,
  statusId: string,
  created: number,
  log: Array<[number, ChangeItem[]]>,
): IssueRecord {
  return {
    id: String(hid++),
    key,
    url: `https://example.atlassian.net/browse/${key}`,
    projectKey: key.split("-")[0]!,
    summary,
    issueType: "Story",
    priority: null,
    status: STATUSES.find((s) => s.id === statusId)!,
    assignee: "Ann",
    created,
    histories: log.map(([at, items]) => ({
      id: String(hid++),
      at,
      author: { accountId: "ann", displayName: "Ann", isBot: false },
      items,
    })),
    comments: [],
    inScopeIds: ["board:1"],
    leftScopeCandidateIds: [],
  };
}
const ago = (days: number): number => U - days * D;

function sampleCards(): { cards: IssueRecord[]; records: IssueRecord[] } {
  const records = [
    rec("PLAT-88", "Upgrade the payments SDK to the version with the new token API", "2", ago(120), []),
    rec("PLAT-91", "Staging database migration", "4", ago(100), [[ago(9), [st("2", "4")]]]),
  ];
  const cards = [
    rec("APP-311", "Checkout: pay with a saved card", "5", ago(60), [
      [ago(40), [st("1", "2")]],
      [ago(30), [link("PLAT-88", true)]],
      [ago(30), [st("2", "5")]],
    ]),
    rec("APP-318", "Refunds over the new token API", "2", ago(50), [
      [ago(35), [st("1", "2")]],
      [ago(28), [link("PLAT-88", true)]],
      [ago(12), [link("PLAT-88", false)]],
    ]),
    rec("APP-322", "Receipt e-mails for saved cards", "3", ago(45), [
      [ago(30), [st("1", "2")]],
      [ago(25), [link("PLAT-88", true), flag(true)]],
      [ago(18), [flag(false)]],
      [ago(10), [st("2", "3")]],
    ]),
    rec("APP-330", "Import last year's orders", "4", ago(70), [
      [ago(60), [st("1", "2")]],
      [ago(50), [link("PLAT-91", true)]],
      [ago(30), [st("2", "4")]],
    ]),
    rec("APP-333", "Order search on staging", "2", ago(40), [
      [ago(32), [st("1", "2")]],
      [ago(31), [link("PLAT-91", true)]],
    ]),
    rec("APP-340", "Address autocomplete", "2", ago(40), [
      [ago(35), [st("1", "2")]],
      [ago(20), [flag(true)]],
      [ago(11), [flag(false)]],
    ]),
    rec("APP-341", "Tax rules for the EU", "2", ago(40), [
      [ago(30), [st("1", "2")]],
      [ago(16), [flag(true)]],
      [ago(4), [flag(false)]],
    ]),
    rec("APP-344", "Delivery slots", "6", ago(40), [
      [ago(33), [st("1", "2")]],
      [ago(22), [st("2", "6")]],
    ]),
    rec("APP-350", "Gift cards", "5", ago(30), [
      [ago(25), [st("1", "2")]],
      [ago(9), [st("2", "5")]],
      [ago(3), [st("5", "2")]],
      [ago(2), [st("2", "5")]],
    ]),
    rec("APP-352", "Loyalty points", "2", ago(30), [
      [ago(20), [st("1", "2")]],
      [ago(14), [link("VEND-7", true)]],
    ]),
    rec("APP-355", "Store pickup", "2", ago(40), [
      [ago(30), [st("1", "2")]],
      [ago(6), [link("PLAT-88", false)]],
    ]),
    rec("APP-360", "Wish lists", "5", ago(40), [
      [ago(30), [st("1", "2")]],
      [ago(10), [st("3", "5")]],
    ]),
  ];
  return { cards, records };
}

/** The sample scope; `working` measures it in working hours (Mon to Fri, 09:00 to 17:00 UTC). */
export function blockedSample(working = false): ScopeBlocked {
  const { cards, records } = sampleCards();
  const all = [...records, ...cards];
  return blockedTime(cards, {
    scopeId: "board:1",
    scopeLabel: "Team board",
    since: U - 84 * D,
    until: U,
    statuses: new Map(STATUSES.map((s) => [s.id, s])),
    records: new Map(all.map((r) => [r.key, r])),
    currentLinks: new Map([
      ["APP-311", ["PLAT-88"]],
      ["APP-322", ["PLAT-88"]],
      ["APP-330", ["PLAT-91"]],
      ["APP-333", ["PLAT-91"]],
      ["APP-352", ["VEND-7"]],
    ]),
    ...(working
      ? {
          clock: clockOf({
            days: parseWorkingDays("mon-fri"),
            hours: { start: "09:00", end: "17:00" },
            timezone: "UTC",
          }),
        }
      : {}),
  });
}
