// Field catalogue, field groups and the include/exclude selector.

import { suggest } from "./suggest.ts";
import type { ChangeItem, FieldMeta } from "./types.ts";

export const FIELD_GROUPS = {
  workflow: "Status, resolution, flags, new issues",
  people: "Assignee, reporter and other user fields",
  dates: "Due date and other date fields",
  content: "Summary, description, long text fields, attachments, comments",
  planning: "Priority, sprint, labels, versions, components, parent, estimates in points",
  links: "Issue links and remote links",
  time: "Time tracking and work logs",
  other: "Everything else",
} as const;

export type FieldGroup = keyof typeof FIELD_GROUPS;

export const GROUP_NAMES = Object.keys(FIELD_GROUPS) as FieldGroup[];

/** Fields left out unless named explicitly in --fields. They are frequent and rarely useful. */
export const DEFAULT_EXCLUDE = ["Rank", "RemoteWorkItemLink", "RemoteIssueLink", "WorklogId"];

/** Changelog fields that are not in Jira's field list. */
export const CHANGELOG_ONLY: Array<{ name: string; group: FieldGroup }> = [
  { name: "Link", group: "links" },
  { name: "RemoteWorkItemLink", group: "links" },
  { name: "RemoteIssueLink", group: "links" },
  { name: "WorklogId", group: "time" },
  { name: "IssueParentAssociation", group: "planning" },
  { name: "Workflow", group: "workflow" },
  { name: "Key", group: "workflow" },
];

/** Pseudo-fields that are not in the changelog but can be selected like fields. */
export const PSEUDO_FIELDS = {
  created: { key: "created", name: "Created", group: "workflow" as FieldGroup },
  comment: { key: "comment", name: "Comment", group: "content" as FieldGroup },
  /** An issue joined or left a scope (board, filter, ...) during the window. */
  scope: { key: "scope", name: "Scope", group: "workflow" as FieldGroup },
  /** The "stalled" attention rule: in-progress issues with no activity for --stalled-days. */
  stalled: { key: "stalled", name: "Stalled", group: "workflow" as FieldGroup },
  /** The flow verdicts: the "slow_for_column" rule and the cards that passed a column quickly (needs --history). */
  slow: { key: "slow", name: "Slow", group: "workflow" as FieldGroup },
  /** The due-date risk: the "due_date_at_risk" rule and the flow section's due dates (needs --history and `slow`). */
  forecast: { key: "forecast", name: "Forecast", group: "workflow" as FieldGroup },
};

export function norm(s: string | undefined | null): string {
  return (s ?? "").toLowerCase().replace(/[\s_\-.]/g, "");
}

export class FieldCatalog {
  readonly byId = new Map<string, FieldMeta>();

  constructor(fields: FieldMeta[] = []) {
    for (const f of fields) this.byId.set(f.id, f);
  }

  get(id: string | undefined): FieldMeta | undefined {
    return id ? this.byId.get(id) : undefined;
  }
}

/** A field as seen in the changelog, resolved against the catalogue. */
export interface FieldRef {
  /** Stable grouping key: the field id, or the field name when Jira gives no id. */
  key: string;
  /** Human name, e.g. "Due date". */
  name: string;
  fieldId?: string;
  group: FieldGroup;
  meta?: FieldMeta;
}

// Fields whose changelog records each added or removed value as its own item.
const SET_FIELDS = new Set([
  "attachment",
  "link",
  "remoteworkitemlink",
  "remoteissuelink",
  "fixversion",
  "fixversions",
  "version",
  "versions",
  "affectsversions",
  "component",
  "components",
  "worklogid",
]);
const LIST_FIELDS: Record<string, RegExp> = { labels: /\s+/, sprint: /,\s*/ };

const WORKFLOW = new Set(["status", "resolution", "flagged", "workflow", "key", "project"]);
const PEOPLE = new Set(["assignee", "reporter", "creator"]);
const TIME = new Set([
  "timespent",
  "timeestimate",
  "timeoriginalestimate",
  "worklogid",
  "worklog",
  "aggregatetimespent",
]);
const LINKS = new Set(["link", "remoteworkitemlink", "remoteissuelink", "issuelinks"]);
const CONTENT = new Set(["summary", "description", "environment", "attachment", "comment"]);
const PLANNING = new Set([
  "priority",
  "labels",
  "sprint",
  "fixversion",
  "fixversions",
  "version",
  "versions",
  "component",
  "components",
  "issuetype",
  "parent",
  "issueparentassociation",
  "epiclink",
  "parentlink",
  "epicname",
  "storypoints",
  "storypointestimate",
]);

export function classify(name: string, fieldId: string | undefined, meta: FieldMeta | undefined): FieldGroup {
  const n = norm(name);
  const id = norm(fieldId);
  const has = (set: Set<string>): boolean => set.has(n) || set.has(id);
  if (has(WORKFLOW)) return "workflow";
  if (has(PEOPLE) || meta?.schemaType === "user" || meta?.itemsType === "user") return "people";
  if (has(TIME)) return "time";
  if (has(LINKS)) return "links";
  if (id === "duedate" || meta?.schemaType === "date" || meta?.schemaType === "datetime") return "dates";
  if (has(CONTENT) || meta?.schemaCustom?.endsWith(":textarea")) return "content";
  if (has(PLANNING) || id === "child" || meta?.schemaCustom?.includes("gh-sprint") || meta?.schemaType === "number") {
    return "planning";
  }
  return "other";
}

export function resolveField(item: ChangeItem, catalog: FieldCatalog): FieldRef {
  const meta = catalog.get(item.fieldId);
  // "child" entries share one id but name the child's type (Epic, Increment, ...): keep them apart.
  if (item.fieldId === "child") {
    return { key: `child:${item.field}`, name: `Child ${item.field}`, fieldId: "child", group: "planning", meta };
  }
  const key = item.fieldId ?? item.field;
  const name = meta?.name ?? prettyName(item.field);
  return { key, name, fieldId: item.fieldId, group: classify(item.field, item.fieldId, meta), meta };
}

function prettyName(field: string): string {
  const known: Record<string, string> = {
    status: "Status",
    assignee: "Assignee",
    reporter: "Reporter",
    priority: "Priority",
    resolution: "Resolution",
    summary: "Summary",
    description: "Description",
    duedate: "Due date",
    labels: "Labels",
    issuetype: "Issue type",
    issueparentassociation: "Parent",
    timespent: "Time spent",
    timeestimate: "Remaining estimate",
    timeoriginalestimate: "Original estimate",
    remoteworkitemlink: "RemoteWorkItemLink",
  };
  return known[norm(field)] ?? field;
}

export type ChangeKind = "scalar" | "set" | "text";

export function kindOf(ref: FieldRef, items: ChangeItem[]): ChangeKind {
  const n = norm(ref.meta?.name ?? ref.name);
  if (ref.fieldId === "child" || SET_FIELDS.has(n) || SET_FIELDS.has(norm(ref.key))) return "set";
  if (ref.fieldId === "description" || ref.fieldId === "environment") return "text";
  if (ref.meta?.schemaCustom?.endsWith(":textarea")) return "text";
  const long = (s: string | null): boolean => !!s && (s.includes("\n") || s.length > 200);
  if (items.some((i) => long(i.fromText) || long(i.toText))) return "text";
  return "scalar";
}

/** Separator for fields whose single value is a list, such as labels ("a b") and Sprint ("S1, S2"). */
export function listSeparator(ref: FieldRef): RegExp | undefined {
  if (ref.meta?.schemaCustom?.includes("gh-sprint")) return LIST_FIELDS.sprint;
  return LIST_FIELDS[norm(ref.fieldId ?? ref.name)] ?? LIST_FIELDS[norm(ref.name)];
}

export function isDateField(ref: FieldRef): "date" | "datetime" | null {
  if (ref.fieldId === "duedate") return "date";
  if (ref.meta?.schemaType === "date") return "date";
  if (ref.meta?.schemaType === "datetime") return "datetime";
  return null;
}

// ---------------------------------------------------------------------------
// Selection

export interface FieldSelection {
  /** null = all fields. Tokens are field names, ids, cf[123], globs (Date-In*), or @group. */
  include: string[] | null;
  exclude: string[];
  defaultExclude: string[];
}

export type FieldSelector = (ref: Pick<FieldRef, "key" | "name" | "fieldId" | "group" | "meta">) => boolean;

export function tokenMatches(
  token: string,
  ref: Pick<FieldRef, "key" | "name" | "fieldId" | "group" | "meta">,
): boolean {
  const t = token.trim();
  if (!t) return false;
  if (t.startsWith("@")) {
    const g = norm(t.slice(1));
    return g === "all" || g === ref.group;
  }
  const names = [ref.key, ref.name, ref.fieldId, ref.meta?.name, ref.meta?.id].filter((x): x is string => !!x);
  if (t.includes("*")) {
    const re = new RegExp(
      `^${t
        .split("*")
        .map((p) => escapeRe(norm(p)))
        .join(".*")}$`,
    );
    return names.some((n) => re.test(norm(n)));
  }
  const cf = /^cf\[(\d+)\]$/i.exec(t);
  const want = norm(cf ? `customfield_${cf[1]}` : t);
  return names.some((n) => norm(n) === want);
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function makeSelector(sel: FieldSelection): FieldSelector {
  return (ref) => {
    if (sel.include && !sel.include.some((t) => tokenMatches(t, ref))) return false;
    if (sel.exclude.some((t) => tokenMatches(t, ref))) return false;
    const namedExplicitly = sel.include?.some((t) => !t.startsWith("@") && tokenMatches(t, ref)) ?? false;
    if (!namedExplicitly && sel.defaultExclude.some((t) => tokenMatches(t, ref))) return false;
    return true;
  };
}

export function parseList(values: string | string[] | undefined): string[] {
  if (values === undefined) return [];
  const arr = Array.isArray(values) ? values : [values];
  return arr
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// JQL field references (used to decide whether an issue may have left a scope)

const JQL_ALIASES: Record<string, string[]> = {
  status: ["status", "statuscategory"],
  issuetype: ["issuetype", "type"],
  resolution: ["resolution", "resolved", "resolutiondate"],
  fixversion: ["fixversion"],
  fixversions: ["fixversion"],
  version: ["affectedversion"],
  versions: ["affectedversion"],
  affectsversions: ["affectedversion"],
  component: ["component"],
  components: ["component"],
  issueparentassociation: ["parent", "epiclink", "parentepic"],
  parent: ["parent", "epiclink", "parentepic"],
  sprint: ["sprint"],
  key: ["key", "issuekey", "issue", "id"],
  project: ["project"],
};

export function jqlFieldTokens(jql: string): Set<string> {
  const tokens = new Set<string>();
  const re = /"([^"]+)"|'([^']+)'|cf\[(\d+)\]|([A-Za-z_][\w.]*)/g;
  for (const m of jql.matchAll(re)) {
    if (m[3]) tokens.add(norm(`customfield_${m[3]}`));
    else tokens.add(norm(m[1] ?? m[2] ?? m[4] ?? ""));
  }
  return tokens;
}

export function jqlReferences(tokens: Set<string>, ref: FieldRef): boolean {
  const candidates = new Set<string>([norm(ref.name), norm(ref.key)]);
  if (ref.fieldId) candidates.add(norm(ref.fieldId));
  if (ref.meta?.name) candidates.add(norm(ref.meta.name));
  for (const c of [...candidates]) for (const a of JQL_ALIASES[c] ?? []) candidates.add(a);
  for (const c of candidates) if (tokens.has(c)) return true;
  return false;
}

type SelectableRef = Pick<FieldRef, "key" | "name" | "fieldId" | "group" | "meta">;

/** Every field a --fields / --exclude token can match: Jira's fields, changelog-only fields, pseudo-fields. */
export function selectableFields(catalog: FieldMeta[]): SelectableRef[] {
  return [
    ...catalog.map((m) => ({ key: m.id, name: m.name, fieldId: m.id, group: classify(m.name, m.id, m), meta: m })),
    ...CHANGELOG_ONLY.map((c) => ({ key: c.name, name: c.name, group: c.group })),
    ...Object.values(PSEUDO_FIELDS),
  ];
}

/** Tokens that match no field (or name no group), each with up to five close names. */
export function unknownFieldTokens(
  tokens: string[],
  fields: SelectableRef[],
): Array<{ token: string; suggestions: string[] }> {
  const out: Array<{ token: string; suggestions: string[] }> = [];
  for (const token of tokens) {
    if (token.startsWith("@")) {
      const g = norm(token.slice(1));
      if (g !== "all" && !GROUP_NAMES.includes(g as FieldGroup)) {
        out.push({ token, suggestions: suggest(g, GROUP_NAMES, (n) => [n]).map((n) => `@${n}`) });
      }
      continue;
    }
    if (fields.some((f) => tokenMatches(token, f))) continue;
    const close = suggest(token.replace(/\*/g, ""), fields, (f) => [f.name, f.fieldId ?? ""].filter(Boolean));
    out.push({
      token,
      suggestions: close.map((f) => (f.fieldId && f.fieldId !== f.name ? `${f.name} (${f.fieldId})` : f.name)),
    });
  }
  return out;
}
