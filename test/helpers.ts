// Builders for test data.

import type { DiffContext } from "../src/diff.ts";
import { DEFAULT_EXCLUDE, FieldCatalog, makeSelector, type FieldSelection } from "../src/fields.ts";
import type { Author, ChangeHistory, ChangeItem, FieldMeta, IssueRecord, Scope, StatusInfo } from "../src/types.ts";

export const T0 = Date.parse("2026-11-25T12:00:00Z");
export const H = 3_600_000;

export const human = (name = "Ann"): Author => ({ accountId: name.toLowerCase(), displayName: name, isBot: false });
export const bot = (name = "Automation for Jira"): Author => ({ accountId: "bot", displayName: name, isBot: true });

export function item(
  field: string,
  from: string | null,
  to: string | null,
  extra: Partial<ChangeItem> = {},
): ChangeItem {
  return { field, fieldId: field, from, fromText: from, to, toText: to, ...extra };
}

let historyId = 1;
export function hist(at: number, items: ChangeItem[], author: Author = human()): ChangeHistory {
  return { id: String(historyId++), at, author, items };
}

export const STATUSES: StatusInfo[] = [
  { id: "1", name: "To Do", category: "new" },
  { id: "2", name: "In Progress", category: "indeterminate" },
  { id: "3", name: "Review", category: "indeterminate" },
  { id: "4", name: "Done", category: "done" },
  { id: "5", name: "Blocked", category: "indeterminate" },
  { id: "6", name: "Closed", category: "done" },
];

export function statusItem(fromId: string | null, toId: string | null): ChangeItem {
  const name = (id: string | null): string | null => (id ? STATUSES.find((s) => s.id === id)!.name : null);
  return { field: "status", fieldId: "status", from: fromId, fromText: name(fromId), to: toId, toText: name(toId) };
}

export const FIELDS: FieldMeta[] = [
  { id: "status", name: "Status", custom: false, schemaType: "status" },
  { id: "assignee", name: "Assignee", custom: false, schemaType: "user" },
  { id: "duedate", name: "Due date", custom: false, schemaType: "date" },
  { id: "priority", name: "Priority", custom: false, schemaType: "priority" },
  { id: "labels", name: "Labels", custom: false, schemaType: "array", itemsType: "string" },
  { id: "description", name: "Description", custom: false, schemaType: "string" },
  { id: "summary", name: "Summary", custom: false, schemaType: "string" },
  { id: "resolution", name: "Resolution", custom: false, schemaType: "resolution" },
  {
    id: "customfield_10012",
    name: "Rank",
    custom: true,
    schemaType: "any",
    schemaCustom: "com.pyxis.greenhopper.jira:gh-lexo-rank",
  },
  {
    id: "customfield_10020",
    name: "Sprint",
    custom: true,
    schemaType: "array",
    schemaCustom: "com.pyxis.greenhopper.jira:gh-sprint",
  },
  { id: "customfield_11159", name: "Date-InProgress", custom: true, schemaType: "datetime" },
  { id: "customfield_11113", name: "Start date", custom: true, schemaType: "date" },
  { id: "customfield_10003", name: "Flagged", custom: true, schemaType: "array", itemsType: "option" },
  {
    id: "customfield_11229",
    name: "Acceptance Criteria",
    custom: true,
    schemaType: "string",
    schemaCustom: "com.atlassian.jira.plugin.system.customfieldtypes:textarea",
  },
  { id: "customfield_10016", name: "Story Points", custom: true, schemaType: "number" },
  { id: "fixVersions", name: "Fix versions", custom: false, schemaType: "array", itemsType: "version" },
  { id: "components", name: "Components", custom: false, schemaType: "array", itemsType: "component" },
  { id: "issuetype", name: "Issue Type", custom: false, schemaType: "issuetype" },
];

export function issue(over: Partial<IssueRecord> = {}): IssueRecord {
  return {
    id: "1001",
    key: "ABC-1",
    url: "https://example.atlassian.net/browse/ABC-1",
    projectKey: "ABC",
    summary: "Make the thing",
    issueType: "Story",
    priority: { id: "3", name: "Medium" },
    status: STATUSES[1]!,
    assignee: "Ann",
    created: T0 - 30 * 24 * H,
    histories: [],
    comments: [],
    inScopeIds: ["board:1"],
    leftScopeCandidateIds: [],
    ...over,
  };
}

export const BOARD: Scope = {
  id: "board:1",
  kind: "board",
  label: "Team board",
  jql: "project = ABC AND status != Closed",
  baseJql: "project = ABC AND status != Closed",
  projectKeys: ["ABC"],
  boardId: 1,
  columns: [
    { name: "To Do", statusIds: ["1"] },
    { name: "In Progress", statusIds: ["2", "5"] },
    { name: "Review", statusIds: ["3"] },
    { name: "Done", statusIds: ["4"] },
  ],
};

export function context(over: Partial<DiffContext> = {}, sel: Partial<FieldSelection> = {}): DiffContext {
  return {
    since: T0,
    until: T0 + 24 * H,
    timezone: "UTC",
    catalog: new FieldCatalog(FIELDS),
    selector: makeSelector({ include: null, exclude: [], defaultExclude: DEFAULT_EXCLUDE, ...sel }),
    statuses: new Map(STATUSES.map((s) => [s.id, s])),
    priorityOrder: ["1", "2", "3", "4", "5"],
    scopes: [BOARD],
    ignoreBots: false,
    showReverted: false,
    untilIsNow: false,
    ...over,
  };
}
