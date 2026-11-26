// Turn --board / --filter / --project / --jql arguments into scopes with plain JQL.

import type { JiraClient } from "./jira.ts";
import { projectRefs, tryParseJql } from "./jql.ts";
import type { Scope } from "./types.ts";

export function stripOrderBy(jql: string): string {
  return jql.replace(/\s+order\s+by\s+[\s\S]*$/i, "").replace(/^\s*order\s+by\s+[\s\S]*$/i, "").trim();
}

export function andJql(...parts: Array<string | undefined>): string {
  const clean = parts.map((p) => p?.trim()).filter((p): p is string => !!p);
  if (clean.length === 1) return clean[0]!;
  return clean.map((p) => `(${p})`).join(" AND ");
}

export function quoteJql(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** A JQL value: numbers (ids) as they are, everything else quoted. */
export function jqlValue(value: string): string {
  return /^\d+$/.test(value) ? value : quoteJql(value);
}

/** Projects named in the JQL (project = X, project in (...)). */
export function projectsInJql(jql: string): string[] {
  return projectRefs(tryParseJql(jql));
}

export interface ScopeRequest {
  boards: Array<string | number>;
  filters?: Array<string | number>;
  projects: string[];
  jqls: string[];
  /** Extra JQL added to every scope, e.g. "assignee = currentUser()". */
  where?: string;
}

async function resolveBoardId(client: JiraClient, token: string | number): Promise<number> {
  if (typeof token === "number" || /^\d+$/.test(String(token).trim())) return Number(token);
  const name = String(token).trim();
  const found = await client.findBoards(name);
  const exact = found.filter((b) => b.name.trim().toLowerCase() === name.toLowerCase());
  if (exact.length === 1) return exact[0]!.id;
  if (exact.length === 0 && found.length === 1) return found[0]!.id;
  const list = (exact.length ? exact : found)
    .slice(0, 10)
    .map((b) => `  ${b.id}  ${b.name}${b.projectKey ? ` (${b.projectKey})` : ""}`)
    .join("\n");
  if (!found.length) throw new Error(`No board matches "${name}". Run "jiradiff boards" to list boards.`);
  throw new Error(`More than one board matches "${name}". Use the board id:\n${list}`);
}

async function resolveFilter(client: JiraClient, token: string | number): Promise<{ id: string; name: string; jql: string }> {
  const raw = String(token).trim();
  if (/^\d+$/.test(raw)) {
    const f = await client.filterJql(raw);
    return { id: raw, ...f };
  }
  const found = await client.findFilters(raw, 100);
  const exact = found.filter((f) => f.name.trim().toLowerCase() === raw.toLowerCase());
  if (exact.length === 1) return exact[0]!;
  if (exact.length === 0 && found.length === 1) return found[0]!;
  if (!found.length) throw new Error(`No saved filter matches "${raw}". Run "jiradiff filters" to list filters.`);
  const list = (exact.length ? exact : found)
    .slice(0, 10)
    .map((f) => `  ${f.id}  ${f.name}${f.owner ? ` (${f.owner})` : ""}`)
    .join("\n");
  throw new Error(`More than one saved filter matches "${raw}". Use the filter id:\n${list}`);
}

export async function resolveScopes(client: JiraClient, req: ScopeRequest): Promise<Scope[]> {
  const scopes: Scope[] = [];

  for (const token of req.boards) {
    const id = await resolveBoardId(client, token);
    const [config, projects] = await Promise.all([client.boardConfig(id), client.boardProjects(id)]);
    const filter = await client.filterJql(config.filterId);
    const base = stripOrderBy(filter.jql);
    const projectKeys = projects.length ? projects : config.projectKey ? [config.projectKey] : projectsInJql(base);
    scopes.push({
      id: `board:${id}`,
      kind: "board",
      label: config.name,
      jql: andJql(stripOrderBy(filter.jql), req.where),
      baseJql: stripOrderBy(filter.jql),
      where: req.where,
      projectKeys,
      boardId: id,
      filterId: config.filterId,
      columns: config.columns,
    });
  }

  for (const token of req.filters ?? []) {
    const f = await resolveFilter(client, token);
    const base = stripOrderBy(f.jql);
    scopes.push({
      id: `filter:${f.id}`,
      kind: "filter",
      label: f.name,
      jql: andJql(base, req.where),
      baseJql: base,
      where: req.where,
      projectKeys: projectsInJql(base),
      filterId: f.id,
    });
  }

  for (const raw of req.projects) {
    const key = raw.trim().toUpperCase();
    const p = await client.project(key);
    scopes.push({
      id: `project:${p.key}`,
      kind: "project",
      label: p.name,
      jql: andJql(`project = ${quoteJql(p.key)}`, req.where),
      baseJql: `project = ${quoteJql(p.key)}`,
      where: req.where,
      projectKeys: [p.key],
    });
  }

  req.jqls.forEach((jql, i) => {
    const clean = stripOrderBy(jql);
    scopes.push({
      id: `jql:${i + 1}`,
      kind: "jql",
      label: clean.length > 60 ? `${clean.slice(0, 57)}...` : clean,
      jql: andJql(clean, req.where),
      baseJql: clean,
      where: req.where,
      projectKeys: projectsInJql(clean),
    });
  });

  return scopes;
}

/** Short label used in headings: "Team Board (board 42)". */
export function scopeTitle(scope: Scope): string {
  if (scope.kind === "board") return `${scope.label} (board ${scope.boardId})`;
  if (scope.kind === "filter") return `${scope.label} (filter ${scope.filterId})`;
  if (scope.kind === "project") return `${scope.label} (${scope.projectKeys[0]})`;
  return `JQL: ${scope.label}`;
}
