// Shared data shapes. Raw Jira payloads are normalised into these types in jira.ts.

import type { JqlState } from "./jql.ts";

export type StatusCategory = "new" | "indeterminate" | "done" | "unknown";

export interface StatusInfo {
  id: string;
  name: string;
  category: StatusCategory;
}

export interface Author {
  accountId?: string;
  displayName: string;
  /** "app" for bots and integrations (Automation for Jira, Zendesk, ...). */
  isBot: boolean;
}

/** One field change inside a Jira change history entry. */
export interface ChangeItem {
  field: string;
  fieldId?: string;
  fieldType?: string;
  /** Raw value before the change (an id, an ISO date, ...). */
  from: string | null;
  /** Display value before the change. */
  fromText: string | null;
  to: string | null;
  toText: string | null;
}

/** One entry of an issue's changelog: who changed what, and when. */
export interface ChangeHistory {
  id: string;
  /** Epoch milliseconds. */
  at: number;
  author: Author;
  items: ChangeItem[];
}

export interface IssueComment {
  id: string;
  author: Author;
  created: number;
  updated: number;
  body: string;
}

/** Everything the diff engine needs about one issue. */
export interface IssueRecord {
  id: string;
  key: string;
  url: string;
  projectKey: string;
  summary: string;
  issueType: string | null;
  priority: { id: string; name: string } | null;
  status: StatusInfo | null;
  assignee: string | null;
  created: number;
  histories: ChangeHistory[];
  comments: IssueComment[];
  /** Field values now, for evaluating scope JQL at other times. Absent in some tests. */
  stateNow?: JqlState;
  /** Scopes whose JQL matches the issue now. */
  inScopeIds: string[];
  /** Scopes whose JQL does not match now, but which the issue may have left during the window. */
  leftScopeCandidateIds: string[];
  /** Scopes whose stalled-work read found the issue (in progress, no recent update). */
  stalledScopeIds?: string[];
  /** Due date now (YYYY-MM-DD), or null when it has none. Set by the Jira reads; absent in some tests. */
  dueDate?: string | null;
  /** The reporter, labels and parent's key now, and whether the type is a sub-task. Set by the Jira reads; absent in some tests. */
  reporter?: Author | null;
  labels?: string[];
  /** The parent's key (upper case): an epic for a standard card, a story for a sub-task; null without one. Absent in some tests. */
  parentKey?: string | null;
  /** The parent's issue type as the card's own `parent` field gives it (name, and hierarchy level when Jira sends it). */
  parentType?: { name: string | null; level: number | null } | null;
  subtask?: boolean;
  /** The issue type's hierarchy level: -1 a sub-task, 0 a standard card, 1 an epic, more above. Absent when unknown. */
  hierarchyLevel?: number;
}

export interface BoardColumn {
  name: string;
  statusIds: string[];
}

export type ScopeKind = "board" | "filter" | "project" | "jql";

export interface Scope {
  id: string;
  kind: ScopeKind;
  label: string;
  /** JQL that selects the scope's issues now (base JQL AND --where), without ORDER BY or time window. */
  jql: string;
  /** The board filter, project clause or user JQL, without --where. */
  baseJql: string;
  /** The --where clause, if any. */
  where?: string;
  /** Project keys, names or ids, used to look for issues that left the scope during the window. */
  projectKeys: string[];
  boardId?: number;
  filterId?: string;
  /** Board columns in left-to-right order. Only for boards. */
  columns?: BoardColumn[];
  /** "scrum", "kanban" or "simple". Only for boards. */
  boardType?: string;
  /** Kanban boards: the board's sub-filter, which hides old done cards. */
  subQuery?: string;
}

export interface FieldMeta {
  id: string;
  name: string;
  custom: boolean;
  schemaType?: string;
  schemaCustom?: string;
  itemsType?: string;
}

export interface TimeWindow {
  since: number;
  until: number;
  timezone: string;
}
