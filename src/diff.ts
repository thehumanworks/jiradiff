// The diff engine: replay each issue's changelog inside the window and reduce it to
// the net change per field (state at the start vs state at the end of the window).

import { attentionFor, type Attention } from "./attention.ts";
import {
  FieldCatalog,
  PSEUDO_FIELDS,
  isDateField,
  jqlFieldTokens,
  jqlReferences,
  kindOf,
  listSeparator,
  resolveField,
  type ChangeKind,
  type FieldGroup,
  type FieldRef,
  type FieldSelector,
} from "./fields.ts";
import { lineDiff, type TextDiff } from "./textdiff.ts";
import { formatDateTime, zonedParts } from "./time.ts";
import type { Author, ChangeItem, IssueRecord, Scope, StatusCategory, StatusInfo } from "./types.ts";

export interface ColumnMove {
  from: string | null;
  to: string | null;
  fromIndex: number | null;
  toIndex: number | null;
}

export interface FieldChange {
  key: string;
  field: string;
  /** Jira field id; null for changelog-only fields such as Link or WorklogId. */
  fieldId: string | null;
  group: FieldGroup;
  kind: ChangeKind;
  /** Display value at the start and at the end of the window. */
  from: string | null;
  to: string | null;
  /** Raw values (ids, ISO dates) at the start and the end. */
  fromId: string | null;
  toId: string | null;
  /** Set fields (links, versions, attachments) and list values (labels, sprints). */
  added?: string[];
  removed?: string[];
  /** Long text fields: changed lines. Full texts are in from/to. */
  text?: TextDiff;
  /** Every value the field took, in order, when it changed more than once. */
  path?: string[];
  /** Status only. */
  fromCategory?: StatusCategory;
  toCategory?: StatusCategory;
  column?: ColumnMove;
  /** Number of changelog items for this field in the window. */
  count: number;
  authors: string[];
  firstAt: number;
  lastAt: number;
  /** True when the field changed and then went back to its start value. Shown only with --show-reverted. */
  reverted: boolean;
}

export interface CommentChange {
  id: string;
  author: string;
  authorIsBot: boolean;
  created: number;
  updated: number;
  edited: boolean;
  body: string;
}

export interface IssueDiff {
  key: string;
  id: string;
  url: string;
  projectKey: string;
  /** Values at the end of the window. */
  summary: string;
  issueType: string | null;
  priority: string | null;
  status: string | null;
  statusCategory: StatusCategory | null;
  assignee: string | null;
  created: number;
  isNew: boolean;
  scopeIds: string[];
  /** Scopes the issue was in at the start of the window and is not in at the end. */
  leftScopeIds: string[];
  primaryScopeId: string;
  changes: FieldChange[];
  comments: CommentChange[];
  attention: Attention[];
  lastChangeAt: number;
}

export interface LogEvent {
  at: number;
  issueKey: string;
  summary: string;
  author: string;
  authorIsBot: boolean;
  type: "change" | "comment" | "created";
  field?: string;
  fieldId?: string | null;
  group?: FieldGroup;
  from?: string | null;
  to?: string | null;
  text?: string;
}

export interface DiffContext {
  since: number;
  until: number;
  timezone: string;
  catalog: FieldCatalog;
  selector: FieldSelector;
  statuses: Map<string, StatusInfo>;
  /** Priority ids, highest first. */
  priorityOrder: string[];
  scopes: Scope[];
  ignoreBots: boolean;
  showReverted: boolean;
}

interface TimedItem {
  at: number;
  author: Author;
  item: ChangeItem;
  ref: FieldRef;
}

const blank = (v: string | null | undefined): string | null => (v === undefined || v === null || v.trim() === "" ? null : v);

function timedItems(issue: IssueRecord, catalog: FieldCatalog): TimedItem[] {
  const out: TimedItem[] = [];
  const histories = [...issue.histories].sort((a, b) => a.at - b.at || Number(a.id) - Number(b.id));
  for (const h of histories) for (const item of h.items) out.push({ at: h.at, author: h.author, item, ref: resolveField(item, catalog) });
  return out;
}

function formatValue(id: string | null, text: string | null, ref: FieldRef, tz: string, refTime: number): string | null {
  const dateKind = isDateField(ref);
  if (dateKind === "date" && id) return id.slice(0, 10);
  if (dateKind === "datetime" && id) {
    const t = Date.parse(id.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
    if (!Number.isNaN(t)) return formatDateTime(t, tz, zonedParts(t, tz).year !== zonedParts(refTime, tz).year);
  }
  return blank(text) ?? blank(id);
}

const SHORT_TEXT = 120;
const isShortLine = (s: string | null): boolean => !s || (!s.includes("\n") && s.length <= SHORT_TEXT);

function columnIndex(scope: Scope | undefined, statusId: string | null): number | null {
  if (!scope?.columns || !statusId) return null;
  const i = scope.columns.findIndex((c) => c.statusIds.includes(statusId));
  return i >= 0 ? i : null;
}

function unique<T>(xs: T[]): T[] {
  return [...new Set(xs)];
}

export function buildChange(ref: FieldRef, items: TimedItem[], ctx: DiffContext, scope: Scope | undefined): FieldChange {
  const first = items[0]!;
  const last = items[items.length - 1]!;
  let kind = kindOf(
    ref,
    items.map((t) => t.item),
  );
  // A "text" field that holds one short line reads better as a plain value.
  if (kind === "text" && isShortLine(blank(first.item.fromText)) && isShortLine(blank(last.item.toText))) kind = "scalar";
  const fmt = (id: string | null, text: string | null): string | null => formatValue(id, text, ref, ctx.timezone, ctx.until);
  const base = {
    key: ref.key,
    field: ref.name,
    fieldId: ref.fieldId ?? null,
    group: ref.group,
    kind,
    count: items.length,
    authors: unique(items.map((t) => t.author.displayName)),
    firstAt: first.at,
    lastAt: last.at,
  };

  if (kind === "set") {
    // Count adds and removes per value; an add then a remove of the same value cancels out.
    const state = new Map<string, number>();
    const bump = (v: string, d: 1 | -1): void => {
      const cur = state.get(v) ?? 0;
      state.set(v, cur + d === 0 ? 0 : d);
    };
    for (const t of items) {
      const f = blank(t.item.fromText) ?? blank(t.item.from);
      const to = blank(t.item.toText) ?? blank(t.item.to);
      if (f) bump(f, -1);
      if (to) bump(to, 1);
    }
    const added = [...state].filter(([, v]) => v > 0).map(([k]) => k);
    const removed = [...state].filter(([, v]) => v < 0).map(([k]) => k);
    return { ...base, from: null, to: null, fromId: null, toId: null, added, removed, reverted: !added.length && !removed.length };
  }

  const fromId = blank(first.item.from);
  const toId = blank(last.item.to);
  const fromText = blank(first.item.fromText);
  const toText = blank(last.item.toText);
  const from = kind === "text" ? fromText : fmt(fromId, fromText);
  const to = kind === "text" ? toText : fmt(toId, toText);
  let reverted = fromId !== null || toId !== null ? fromId === toId : (fromText ?? "") === (toText ?? "");
  // Date-time values can differ in seconds or format only; equal display values mean no visible change.
  if (isDateField(ref) && from === to) reverted = true;
  const change: FieldChange = { ...base, from, to, fromId, toId, reverted };

  if (kind === "text") {
    change.text = lineDiff(fromText ?? "", toText ?? "");
    return change;
  }

  if (items.length > 1) {
    const path: string[] = [];
    for (const v of [change.from ?? "—", ...items.map((t) => fmt(blank(t.item.to), blank(t.item.toText)) ?? "—")]) {
      if (path[path.length - 1] !== v) path.push(v);
    }
    if (path.length > 2) change.path = path;
  }

  const sep = listSeparator(ref);
  if (sep) {
    const a = new Set((fromText ?? "").split(sep).filter(Boolean));
    const b = new Set((toText ?? "").split(sep).filter(Boolean));
    change.added = [...b].filter((x) => !a.has(x));
    change.removed = [...a].filter((x) => !b.has(x));
  }

  if (ref.fieldId === "status") {
    change.fromCategory = fromId ? ctx.statuses.get(fromId)?.category ?? "unknown" : undefined;
    change.toCategory = toId ? ctx.statuses.get(toId)?.category ?? "unknown" : undefined;
    if (scope?.columns?.length) {
      const fi = columnIndex(scope, fromId);
      const ti = columnIndex(scope, toId);
      change.column = {
        from: fi === null ? null : scope.columns[fi]!.name,
        to: ti === null ? null : scope.columns[ti]!.name,
        fromIndex: fi,
        toIndex: ti,
      };
    }
  }
  return change;
}

/** Value of a standard field at the end of the window, undoing changes made after it. */
function valueAtEnd(after: TimedItem[], fieldId: string): { id: string | null; text: string | null } | undefined {
  const first = after.find((t) => t.item.fieldId === fieldId);
  return first ? { id: blank(first.item.from), text: blank(first.item.fromText) } : undefined;
}

export function diffIssue(issue: IssueRecord, ctx: DiffContext): IssueDiff | null {
  const all = timedItems(issue, ctx.catalog);
  const inWindow = all.filter((t) => t.at > ctx.since && t.at <= ctx.until);
  const after = all.filter((t) => t.at > ctx.until);
  const scopeById = new Map(ctx.scopes.map((s) => [s.id, s]));

  // State at the end of the window.
  const statusEnd = valueAtEnd(after, "status");
  const statusId = statusEnd ? statusEnd.id : issue.status?.id ?? null;
  const statusName = statusEnd ? statusEnd.text : issue.status?.name ?? null;
  const assigneeEnd = valueAtEnd(after, "assignee");
  const summaryEnd = valueAtEnd(after, "summary");
  const priorityEnd = valueAtEnd(after, "priority");
  const typeEnd = valueAtEnd(after, "issuetype");

  // Did the issue leave a scope during the window? Only if a field used by the scope's JQL changed,
  // and (for boards) its status at the start was on a board column.
  const statusAtStart = inWindow.find((t) => t.item.fieldId === "status");
  const startStatusId = statusAtStart ? blank(statusAtStart.item.from) : statusId;
  const leftScopeIds = issue.leftScopeCandidateIds.filter((id) => {
    const scope = scopeById.get(id);
    if (!scope) return false;
    const tokens = jqlFieldTokens(scope.baseJql);
    if (!inWindow.some((t) => jqlReferences(tokens, t.ref))) return false;
    if (scope.columns?.length && columnIndex(scope, startStatusId) === null) return false;
    return true;
  });
  if (!issue.inScopeIds.length && !leftScopeIds.length) return null;

  const orderedScopeIds = ctx.scopes.map((s) => s.id);
  const primaryScopeId =
    orderedScopeIds.find((id) => issue.inScopeIds.includes(id)) ?? orderedScopeIds.find((id) => leftScopeIds.includes(id))!;
  const primaryScope = scopeById.get(primaryScopeId);

  // Net change per field. Bot changes stay in the replay so start and end values are right;
  // --ignore-bots only hides fields that bots alone changed (status and resolution always stay).
  const groups = new Map<string, TimedItem[]>();
  for (const t of inWindow) {
    if (!ctx.selector(t.ref)) continue;
    const list = groups.get(t.ref.key) ?? [];
    list.push(t);
    groups.set(t.ref.key, list);
  }
  const changes: FieldChange[] = [];
  for (const items of groups.values()) {
    const ref = items[0]!.ref;
    const botsOnly = items.every((t) => t.author.isBot);
    if (ctx.ignoreBots && botsOnly && ref.fieldId !== "status" && ref.fieldId !== "resolution") continue;
    const change = buildChange(ref, items, ctx, primaryScope);
    if (!change.reverted || ctx.showReverted) changes.push(change);
  }

  const comments: CommentChange[] = [];
  if (ctx.selector(PSEUDO_FIELDS.comment)) {
    for (const c of issue.comments) {
      if (ctx.ignoreBots && c.author.isBot) continue;
      const createdIn = c.created > ctx.since && c.created <= ctx.until;
      const editedIn = !createdIn && c.updated > ctx.since && c.updated <= ctx.until && c.updated - c.created > 60_000;
      if (!createdIn && !editedIn) continue;
      comments.push({
        id: c.id,
        author: c.author.displayName,
        authorIsBot: c.author.isBot,
        created: c.created,
        updated: c.updated,
        edited: editedIn,
        body: c.body,
      });
    }
  }

  const isNew = issue.created > ctx.since && issue.created <= ctx.until;
  const showNew = isNew && ctx.selector(PSEUDO_FIELDS.created);
  if (!changes.length && !comments.length && !showNew) return null;

  const times = [
    ...changes.map((c) => c.lastAt),
    ...comments.map((c) => (c.edited ? c.updated : c.created)),
    ...(isNew ? [issue.created] : []),
  ];
  const diff: IssueDiff = {
    key: issue.key,
    id: issue.id,
    url: issue.url,
    projectKey: issue.projectKey,
    summary: summaryEnd ? summaryEnd.text ?? "" : issue.summary,
    issueType: typeEnd ? typeEnd.text : issue.issueType,
    priority: priorityEnd ? priorityEnd.text : issue.priority?.name ?? null,
    status: statusName,
    statusCategory: statusId ? ctx.statuses.get(statusId)?.category ?? issue.status?.category ?? null : null,
    assignee: assigneeEnd ? assigneeEnd.text : issue.assignee,
    created: issue.created,
    isNew,
    scopeIds: issue.inScopeIds,
    leftScopeIds,
    primaryScopeId,
    changes: sortChanges(changes),
    comments,
    attention: [],
    lastChangeAt: Math.max(...times),
  };
  diff.attention = attentionFor(diff, {
    priorityOrder: ctx.priorityOrder,
    priorityIdAtEnd: priorityEnd ? priorityEnd.id : issue.priority?.id ?? null,
  });
  return diff;
}

const GROUP_ORDER: FieldGroup[] = ["workflow", "people", "dates", "planning", "content", "links", "time", "other"];

function sortChanges(changes: FieldChange[]): FieldChange[] {
  return [...changes].sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group) || a.firstAt - b.firstAt);
}

/** Every selected change in the window, in time order. */
export function buildLog(issues: IssueRecord[], diffs: Map<string, IssueDiff>, ctx: DiffContext): LogEvent[] {
  const events: LogEvent[] = [];
  for (const issue of issues) {
    const d = diffs.get(issue.id);
    if (!d) continue;
    if (d.isNew && ctx.selector(PSEUDO_FIELDS.created)) {
      events.push({ at: issue.created, issueKey: issue.key, summary: d.summary, author: "", authorIsBot: false, type: "created" });
    }
    for (const t of timedItems(issue, ctx.catalog)) {
      if (t.at <= ctx.since || t.at > ctx.until) continue;
      if (ctx.ignoreBots && t.author.isBot) continue;
      if (!ctx.selector(t.ref)) continue;
      const kind = kindOf(t.ref, [t.item]);
      events.push({
        at: t.at,
        issueKey: issue.key,
        summary: d.summary,
        author: t.author.displayName,
        authorIsBot: t.author.isBot,
        type: "change",
        field: t.ref.name,
        fieldId: t.ref.fieldId ?? null,
        group: t.ref.group,
        from: kind === "text" ? blank(t.item.fromText) : formatValue(blank(t.item.from), blank(t.item.fromText), t.ref, ctx.timezone, ctx.until),
        to: kind === "text" ? blank(t.item.toText) : formatValue(blank(t.item.to), blank(t.item.toText), t.ref, ctx.timezone, ctx.until),
      });
    }
    for (const c of d.comments) {
      events.push({
        at: c.edited ? c.updated : c.created,
        issueKey: issue.key,
        summary: d.summary,
        author: c.author,
        authorIsBot: c.authorIsBot,
        type: "comment",
        field: c.edited ? "Comment (edited)" : "Comment",
        text: c.body,
      });
    }
  }
  return events.sort((a, b) => a.at - b.at || a.issueKey.localeCompare(b.issueKey));
}
