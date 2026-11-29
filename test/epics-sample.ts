// A sample scope for the epics view (`jiradiff epics`): eleven epics on a 12-week history, with
// findings of every kind, an overdue epic, one likely late, one at risk, one with too few done
// cards for a verdict, one with cards outside the scope, one with too few for a range, one with a
// card in a column slow is not judged in, a long summary, and cards with no epic. For the terminal
// screenshot, the mobile layout check and the server tests.

import { type CardNote, type EpicInfo, epicRollup, type OpenCard, type ScopeEpics } from "../src/epics.ts";
import type { ChangeItem, IssueRecord, StatusInfo } from "../src/types.ts";

const H = 3_600_000;
const D = 24 * H;
export const EPICS_UNTIL = Date.parse("2026-11-26T17:00:00Z");
const U = EPICS_UNTIL;

const STATUSES: StatusInfo[] = [
  { id: "1", name: "To Do", category: "new" },
  { id: "2", name: "In Progress", category: "indeterminate" },
  { id: "3", name: "Review", category: "indeterminate" },
  { id: "4", name: "Done", category: "done" },
  { id: "5", name: "Blocked", category: "indeterminate" },
  { id: "6", name: "QA", category: "indeterminate" },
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
/** A card of `epic` started at `start` and, when `doneAt` is given, done then. */
function card(key: string, epic: string | null, start: number, doneAt?: number): IssueRecord {
  const log: Array<[number, ChangeItem[]]> = [[start, [st("1", "2")]]];
  if (doneAt !== undefined) log.push([doneAt, [st("2", "4")]]);
  return {
    id: String(hid++),
    key,
    url: `https://example.atlassian.net/browse/${key}`,
    projectKey: key.split("-")[0]!,
    summary: `Card ${key}`,
    issueType: "Story",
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
    parentKey: epic,
    hierarchyLevel: 0,
  };
}

const open = (key: string, epic: string | null, statusId = "1", extra: Partial<OpenCard> = {}): OpenCard => ({
  key,
  summary: `Card ${key}`,
  url: `https://example.atlassian.net/browse/${key}`,
  status: status(statusId),
  parentKey: epic,
  level: 0,
  flagged: false,
  blockers: [],
  ...extra,
});

const epic = (key: string, summary: string, dueDate: string | null = null): EpicInfo => ({
  key,
  summary,
  url: `https://example.atlassian.net/browse/${key}`,
  status: "In Progress",
  statusCategory: "indeterminate",
  dueDate,
});

/** The sample: done cards spread over the weeks, open cards with findings. */
export function epicsSample(): ScopeEpics {
  const history: IssueRecord[] = [];
  const opens: OpenCard[] = [];
  const done = (e: string, n: number, weeks: number, prefix: string): void => {
    for (let i = 0; i < n; i++) {
      const at = U - Math.floor(((i + 0.5) * weeks * 7 * D) / n);
      history.push(card(`${prefix}-${100 + i}`, e, at - 3 * D, at));
    }
  };
  // PAY-1: 10 done over 8 weeks, 6 open with findings, due before the range.
  done("PAY-1", 10, 8, "PAY1");
  history.push(card("PAY-11", "PAY-1", U - 20 * D), card("PAY-12", "PAY-1", U - 9 * D));
  opens.push(
    open("PAY-11", "PAY-1", "3"),
    open("PAY-12", "PAY-1", "2"),
    open("PAY-13", "PAY-1", "5"),
    open("PAY-14", "PAY-1", "2", { blockers: [{ key: "OPS-7", done: false }], flagged: true }),
    open("PAY-15", "PAY-1"),
    open("PAY-16", "PAY-1"),
  );
  // PAY-2: overdue, 2 open.
  done("PAY-2", 5, 10, "PAY2");
  opens.push(open("PAY-21", "PAY-2", "2"), open("PAY-22", "PAY-2"));
  // PAY-3: open cards outside the scope.
  done("PAY-3", 6, 12, "PAY3");
  opens.push(open("PAY-31", "PAY-3", "2"), open("PAY-32", "PAY-3"));
  // PAY-4: too few done cards; a long summary.
  done("PAY-4", 2, 4, "PAY4");
  opens.push(open("PAY-41", "PAY-4"), open("PAY-42", "PAY-4"), open("PAY-43", "PAY-4"));
  // PAY-5: all done. PAY-60: at risk. PAY-70 to PAY-110: quiet epics, PAY-70 with a card in QA.
  done("PAY-5", 4, 6, "PAY5");
  done("PAY-60", 12, 10, "PAY60");
  opens.push(open("PAY-601", "PAY-60"), open("PAY-602", "PAY-60", "2"), open("PAY-603", "PAY-60"));
  for (let k = 7; k <= 11; k++) {
    done(`PAY-${k}0`, 4 + (k % 3), 9, `PAY${k}0`);
    opens.push(open(`PAY-${k}01`, `PAY-${k}0`), open(`PAY-${k}02`, `PAY-${k}0`, k === 7 ? "6" : "2"));
  }
  // No epic: 4 open, 3 done; one sub-task.
  for (let i = 0; i < 3; i++) {
    const at = U - (i + 1) * 9 * D;
    history.push(card(`OPS-${10 + i}`, null, at - 2 * D, at));
  }
  opens.push(open("OPS-1", null), open("OPS-2", null, "2"), open("OPS-3", null), open("OPS-4", null, "3"));
  opens.push(open("PAY-111", "PAY-11", "2", { level: -1 }));

  const epics = new Map<string, EpicInfo>([
    ["PAY-1", epic("PAY-1", "Payments rework", "2026-12-10")],
    ["PAY-2", epic("PAY-2", "Mobile login", "2026-11-20")],
    ["PAY-3", epic("PAY-3", "Search revamp", "2027-01-15")],
    [
      "PAY-4",
      epic(
        "PAY-4",
        "Reporting for the finance team's quarterly close, with exports to the data warehouse and audit trail",
      ),
    ],
    ["PAY-5", { ...epic("PAY-5", "Card vault"), status: "Done", statusCategory: "done" }],
    ["PAY-60", epic("PAY-60", "Refunds", "2026-12-14")],
  ]);
  for (let k = 7; k <= 11; k++)
    epics.set(`PAY-${k}0`, epic(`PAY-${k}0`, `Quiet epic ${k}`, k === 8 ? "2027-01-08" : null));
  const notes = new Map<string, CardNote[]>([
    ["PAY-11", [{ kind: "slow", text: "9d in Review; usual 1d to 3d" }]],
    [
      "PAY-12",
      [
        { kind: "stalled", text: "No activity for 6d in In Progress" },
        { kind: "due", text: "due 1 Dec; likely done 4 Dec to 9 Dec: likely late", risk: "likely_late" },
      ],
    ],
    ["PAY-21", [{ kind: "slow", text: "12d in In Progress; usual 2d to 4d" }]],
  ]);
  return epicRollup({
    scopeId: "board:1",
    scopeLabel: "Payments board",
    until: U,
    timeZone: "UTC",
    statuses: new Map(STATUSES.map((s) => [s.id, s])),
    history: { since: U - 84 * D, issues: history, truncated: false },
    open: opens,
    openTruncated: false,
    epics,
    outside: new Map([
      ["PAY-3", { open: ["WEB-5"], done: 2 }],
      ["PAY-60", { open: [], done: 1 }],
    ]),
    notes,
    unchecked: ["slow not judged in QA: fewer than 10 done cards"],
    notJudged: { kinds: {}, cards: new Map([["PAY-702", ["slow in QA"]]]) },
  });
}
