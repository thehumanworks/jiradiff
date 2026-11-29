// Lookup commands: list the names and ids that the diff options accept
// (boards, filters, projects, versions, statuses, users, fields, views, rules).

import { ATTENTION_RULES } from "./attention.ts";
import { configPaths, type FileConfig } from "./config.ts";
import {
  CHANGELOG_ONLY,
  FIELD_GROUPS,
  PSEUDO_FIELDS,
  classify,
  makeSelector,
  norm,
  type FieldGroup,
} from "./fields.ts";
import { mapLimit, type Board, type JiraClient } from "./jira.ts";
import { sanitize } from "./render/ansi.ts";
import { truncate } from "./render/common.ts";

export type ListFormat = "text" | "markdown" | "json";

export interface Listing {
  title: string;
  columns: string[];
  rows: string[][];
  /** What --format json prints. */
  data: unknown;
  /** Shown under the table: how to use the values. */
  hint?: string;
  empty: string;
  /** Maximum width per column in text output (0 = no limit). */
  widths?: number[];
}

export function textTable(columns: string[], raw: string[][], widths: number[] = []): string {
  // Names from Jira, cleaned before they are measured.
  const rows = raw.map((r) => r.map((cell) => sanitize(cell ?? "", true)));
  const w = columns.map((c, i) => {
    const natural = Math.max(c.length, ...rows.map((r) => (r[i] ?? "").length));
    const cap = widths[i] ?? 0;
    return cap > 0 ? Math.min(cap, natural) : natural;
  });
  const line = (cells: string[]): string =>
    cells
      .map((cell, i) => {
        const v = truncate(cell ?? "", w[i]!);
        return i === cells.length - 1 ? v : v.padEnd(w[i]!);
      })
      .join("  ")
      .trimEnd();
  return [line(columns), ...rows.map(line)].join("\n");
}

/** A Markdown table cell: one cleaned line, with pipes, link brackets and HTML angle brackets escaped. */
const mdCell = (s: string): string => sanitize(s ?? "", true).replace(/([\\[\]|<>])/g, "\\$1");

export function renderListing(l: Listing, format: ListFormat): string {
  if (format === "json") return JSON.stringify(l.data, null, 2);
  if (format === "markdown") {
    const out = [`## ${l.title}`, ""];
    if (!l.rows.length) out.push(`_${l.empty}_`);
    else {
      out.push(`| ${l.columns.join(" | ")} |`, `| ${l.columns.map(() => "---").join(" | ")} |`);
      for (const r of l.rows) out.push(`| ${r.map(mdCell).join(" | ")} |`);
    }
    if (l.hint) out.push("", l.hint);
    return out.join("\n");
  }
  const out = [l.title, ""];
  out.push(l.rows.length ? textTable(l.columns, l.rows, l.widths) : l.empty);
  if (l.hint) out.push("", l.hint);
  return out.join("\n");
}

const has = (needle: string | undefined, ...hay: Array<string | undefined>): boolean =>
  !needle || hay.some((h) => (h ?? "").toLowerCase().includes(needle.toLowerCase()));

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

// ---------------------------------------------------------------------------

export interface BoardRow extends Board {
  filterId?: string;
  filterName?: string;
  jql?: string;
}

export async function boardsListing(
  client: JiraClient,
  opts: { name?: string; project?: string; details: boolean },
): Promise<Listing> {
  const boards: BoardRow[] = (await client.findBoards(opts.name, opts.project)).sort(
    (a, b) =>
      (a.projectKey ?? "").localeCompare(b.projectKey ?? "") ||
      a.name.localeCompare(b.name, undefined, { sensitivity: "base", ignorePunctuation: true }),
  );
  if (opts.details) {
    await mapLimit(boards, 8, async (b) => {
      try {
        const config = await client.boardConfig(b.id);
        const filter = await client.filterJql(config.filterId);
        b.filterId = config.filterId;
        b.filterName = filter.name;
        b.jql = filter.jql;
      } catch (err) {
        b.jql = `(cannot read: ${(err as Error).message})`;
      }
    });
  }
  const where = [opts.project ? `in ${opts.project}` : "", opts.name ? `matching "${opts.name}"` : ""]
    .filter(Boolean)
    .join(" ");
  return {
    title: `${plural(boards.length, "board")}${where ? ` ${where}` : ""}`,
    columns: opts.details ? ["Id", "Type", "Project", "Name", "Filter", "JQL"] : ["Id", "Type", "Project", "Name"],
    rows: boards.map((b) => {
      const base = [String(b.id), b.type, b.projectKey ?? "", b.name];
      return opts.details ? [...base, b.filterName ?? "", b.jql ?? ""] : base;
    }),
    widths: opts.details ? [0, 0, 0, 36, 28, 90] : [],
    data: boards,
    empty: "No boards match. Try a shorter name, or leave the name out.",
    hint: `Use: jiradiff --board <id or name>${opts.details ? "" : "   (add --details to see each board's filter JQL)"}`,
  };
}

export async function filtersListing(client: JiraClient, opts: { name?: string }): Promise<Listing> {
  const filters = await client.findFilters(opts.name);
  return {
    title: `${plural(filters.length, "saved filter")}${opts.name ? ` matching "${opts.name}"` : ""}`,
    columns: ["Id", "Name", "Owner", "JQL"],
    rows: filters.map((f) => [f.id, f.name, f.owner ?? "", f.jql]),
    widths: [0, 36, 20, 90],
    data: filters,
    empty: "No saved filters match.",
    hint: "Use: jiradiff --filter <id or name>",
  };
}

export async function projectsListing(client: JiraClient, opts: { name?: string }): Promise<Listing> {
  const projects = (await client.findProjects(opts.name)).sort((a, b) => a.key.localeCompare(b.key));
  return {
    title: `${plural(projects.length, "project")}${opts.name ? ` matching "${opts.name}"` : ""}`,
    columns: ["Key", "Name", "Type", "Managed by", "Lead"],
    rows: projects.map((p) => [
      p.key,
      p.name,
      p.type ?? "",
      p.style === "next-gen" ? "team" : p.style === "classic" ? "company" : (p.style ?? ""),
      p.lead ?? "",
    ]),
    widths: [0, 40, 0, 0, 24],
    data: projects,
    empty: "No projects match.",
    hint: "Use: jiradiff --project <key or name>   ·   boards of a project: jiradiff boards -p <key>",
  };
}

export async function versionsListing(
  client: JiraClient,
  opts: { projects: string[]; name?: string; all: boolean },
): Promise<Listing> {
  const lists = await Promise.all(opts.projects.map((p) => client.versions(p.toUpperCase())));
  const versions = lists
    .flat()
    .filter((v) => (opts.all || (!v.released && !v.archived)) && has(opts.name, v.name, v.id))
    .sort(
      (a, b) =>
        a.projectKey.localeCompare(b.projectKey) ||
        a.name.localeCompare(b.name, undefined, { sensitivity: "base", ignorePunctuation: true }),
    );
  const state = (v: (typeof versions)[number]): string => (v.archived ? "archived" : v.released ? "released" : "open");
  return {
    title: `${plural(versions.length, opts.all ? "version" : "open version")} in ${opts.projects.join(", ")}${opts.name ? ` matching "${opts.name}"` : ""}`,
    columns: ["Project", "Id", "Name", "State", "Start", "Release"],
    rows: versions.map((v) => [v.projectKey, v.id, v.name, state(v), v.startDate ?? "", v.releaseDate ?? ""]),
    widths: [0, 0, 40],
    data: versions,
    empty: opts.all
      ? "No versions match."
      : "No open versions match. Add --all to include released and archived versions.",
    hint: `Use in JQL, e.g.: jiradiff --jql 'project = ${opts.projects[0] ?? "KEY"} AND fixVersion = "<name>"'${opts.all ? "" : "   (--all includes released and archived)"}`,
  };
}

export async function statusesListing(
  client: JiraClient,
  opts: { projects: string[]; name?: string },
): Promise<Listing> {
  type Row = { id: string; name: string; category: string; projects: string[]; issueTypes: string[] };
  const rows = new Map<string, Row>();
  if (opts.projects.length) {
    for (const p of opts.projects) {
      for (const s of await client.projectStatuses(p.toUpperCase())) {
        const r = rows.get(s.id) ?? { id: s.id, name: s.name, category: s.category, projects: [], issueTypes: [] };
        r.projects.push(p.toUpperCase());
        r.issueTypes.push(...s.issueTypes);
        rows.set(s.id, r);
      }
    }
  } else {
    for (const s of await client.statuses())
      rows.set(s.id, { id: s.id, name: s.name, category: s.category, projects: [], issueTypes: [] });
  }
  const categoryName: Record<string, string> = { new: "To Do", indeterminate: "In Progress", done: "Done" };
  const order: Record<string, number> = { new: 0, indeterminate: 1, done: 2 };
  const list = [...rows.values()]
    .filter((r) => has(opts.name, r.name, r.id))
    .sort(
      (a, b) =>
        (order[a.category] ?? 3) - (order[b.category] ?? 3) ||
        a.name.localeCompare(b.name, undefined, { sensitivity: "base", ignorePunctuation: true }),
    );
  return {
    title: `${plural(list.length, "status", "statuses")}${opts.projects.length ? ` in ${opts.projects.join(", ")}` : ""}${opts.name ? ` matching "${opts.name}"` : ""}`,
    columns: opts.projects.length ? ["Id", "Name", "Category", "Issue types"] : ["Id", "Name", "Category"],
    rows: list.map((r) => {
      const base = [r.id, r.name, categoryName[r.category] ?? r.category];
      return opts.projects.length ? [...base, [...new Set(r.issueTypes)].join(", ")] : base;
    }),
    widths: [0, 32, 0, 80],
    data: list,
    empty: "No statuses match.",
    hint: `Use in --where or --jql, e.g.: --where 'status != "Done"' or --where 'statusCategory = "In Progress"'${opts.projects.length ? "" : "   (-p <key> shows one project's statuses)"}`,
  };
}

export async function usersListing(client: JiraClient, opts: { query: string }): Promise<Listing> {
  const users = await client.findUsers(opts.query);
  return {
    title: `${plural(users.length, "user")} matching "${opts.query}"`,
    columns: ["Account id", "Name", "Kind", "Active", "Email"],
    rows: users.map((u) => [
      u.accountId,
      u.displayName,
      u.isBot ? "app" : "person",
      u.active ? "yes" : "no",
      u.email ?? "",
    ]),
    data: users,
    empty: "No users match.",
    hint: 'Use the account id in JQL, e.g.: --where "assignee = <account id>"   (for yourself: --where "assignee = currentUser()")',
  };
}

export async function fieldCatalogListing(
  client: JiraClient,
  opts: { name?: string; defaultExclude: string[] },
): Promise<Listing> {
  const fields = await client.fields();
  const shown = makeSelector({ include: null, exclude: [], defaultExclude: opts.defaultExclude });
  type Row = { name: string; id: string; group: FieldGroup; type: string; note: string };
  const rows: Row[] = [];
  for (const f of fields) {
    const group = classify(f.name, f.id, f);
    const hidden = !shown({ key: f.id, name: f.name, fieldId: f.id, group, meta: f });
    rows.push({
      name: f.name,
      id: f.id,
      group,
      type: f.schemaType ?? "",
      note: [f.custom ? "custom" : "system", hidden ? "hidden by default" : ""].filter(Boolean).join(", "),
    });
  }
  for (const c of CHANGELOG_ONLY) {
    const hidden = !shown({ key: c.name, name: c.name, group: c.group });
    rows.push({
      name: c.name,
      id: "",
      group: c.group,
      type: "",
      note: ["changelog only", hidden ? "hidden by default" : ""].filter(Boolean).join(", "),
    });
  }
  for (const p of Object.values(PSEUDO_FIELDS))
    rows.push({ name: p.key, id: "", group: p.group, type: "", note: "pseudo-field" });
  const order = Object.keys(FIELD_GROUPS);
  const list = rows
    .filter((r) => !opts.name || norm(r.name).includes(norm(opts.name)) || norm(r.id).includes(norm(opts.name)))
    .sort(
      (a, b) =>
        order.indexOf(a.group) - order.indexOf(b.group) ||
        a.name.localeCompare(b.name, undefined, { sensitivity: "base", ignorePunctuation: true }),
    );
  return {
    title: `${plural(list.length, "field")}${opts.name ? ` matching "${opts.name}"` : ""}`,
    columns: ["Field", "Id", "Group", "Type", "Note"],
    rows: list.map((r) => [r.name, r.id, `@${r.group}`, r.type, r.note]),
    widths: [44, 0, 0, 0, 0],
    data: list,
    empty: "No fields match.",
    hint:
      `Use: --fields / --exclude with a name, id, cf[123], a glob ("Date-In*") or a group (${Object.keys(FIELD_GROUPS)
        .map((g) => `@${g}`)
        .join(" ")}).\n` + "To see which fields changed recently: jiradiff fields --board <board> --since 7d",
  };
}

export function viewsListing(config: FileConfig, path: string | null, explicit?: string): Listing {
  const views = Object.entries(config.views ?? {});
  const scope = (v: (typeof views)[number][1]): string =>
    [
      v.boards?.length ? `boards ${v.boards.join(", ")}` : "",
      v.filters?.length ? `filters ${v.filters.join(", ")}` : "",
      v.projects?.length ? `projects ${v.projects.join(", ")}` : "",
      v.jql ? `jql ${Array.isArray(v.jql) ? v.jql.join(" | ") : v.jql}` : "",
      v.where ? `where ${v.where}` : "",
    ]
      .filter(Boolean)
      .join("; ");
  const fields = (v: (typeof views)[number][1]): string =>
    [
      v.fields?.length ? `only ${v.fields.join(", ")}` : "",
      v.exclude?.length ? `not ${v.exclude.join(", ")}` : "",
      v.ignoreBots ? "no bots" : "",
    ]
      .filter(Boolean)
      .join("; ");
  const searched = configPaths(explicit).join(", then ");
  return {
    title: path ? `${plural(views.length, "view")} in ${path}` : "No config file found",
    columns: ["View", "Default", "Scope", "Since", "Fields"],
    rows: views.map(([name, v]) => [
      name,
      name === config.defaultView ? "yes" : "",
      scope(v),
      v.since ?? "24h",
      fields(v),
    ]),
    widths: [0, 0, 70, 0, 50],
    data: {
      path,
      defaultView: config.defaultView ?? null,
      timezone: config.timezone ?? null,
      exclude: config.exclude ?? [],
      views: config.views ?? {},
    },
    empty: path
      ? "The config file has no views."
      : `jiradiff looks for ${searched}. Copy jiradiff.example.json there to start.`,
    hint: path ? "Use: jiradiff --view <name>   (no scope at all runs the default view)" : undefined,
  };
}

export function rulesListing(): Listing {
  const rules = Object.entries(ATTENTION_RULES);
  return {
    title: `${rules.length} "needs attention" rules`,
    columns: ["Code", "Rule"],
    rows: rules.map(([code, text]) => [code, text]),
    data: Object.fromEntries(rules),
    empty: "",
    hint: 'The rules look only at the fields you select; "stalled" and "slow_for_column" are the pseudo-fields stalled and slow (in @workflow; hide them with --exclude stalled or --exclude slow). In JSON output, attention[].code holds these codes.',
  };
}
