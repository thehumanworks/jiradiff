// Turn --board / --filter / --project / --jql arguments into scopes with plain JQL.

import { UsageError } from "./errors.ts";
import { JiraError, type JiraClient } from "./jira.ts";
import { projectRefs, tryParseJql } from "./jql.ts";
import { didYouMean, sameName, suggest } from "./suggest.ts";
import type { Scope } from "./types.ts";

export function stripOrderBy(jql: string): string {
  return jql
    .replace(/\s+order\s+by\s+[\s\S]*$/i, "")
    .replace(/^\s*order\s+by\s+[\s\S]*$/i, "")
    .trim();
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

/**
 * Find one item by name. Order: an exact name (case ignored), the only partial match, the only
 * name that is equal when spaces and punctuation are ignored. Otherwise fail with the candidates,
 * or with "did you mean" suggestions from the full list.
 */
async function pickByName<T>(
  kind: string,
  listCommand: string,
  token: string,
  search: () => Promise<T[]>,
  all: () => Promise<T[]>,
  names: (item: T) => string[],
  describe: (item: T) => string,
  short: (item: T) => string,
): Promise<T> {
  const lower = token.toLowerCase();
  const found = await search();
  const exact = found.filter((t) => names(t).some((n) => n.trim().toLowerCase() === lower));
  if (exact.length === 1) return exact[0]!;
  const candidates = exact.length ? exact : found;
  if (candidates.length === 1) return candidates[0]!;
  if (candidates.length > 1) {
    const same = sameName(token, candidates, names);
    if (same.length === 1) return same[0]!;
    const more = candidates.length > 10 ? `\n  ... and ${candidates.length - 10} more` : "";
    throw new UsageError(
      `More than one ${kind} matches "${token}". Use the id:\n${candidates
        .slice(0, 10)
        .map((c) => `  ${describe(c)}`)
        .join("\n")}${more}`,
    );
  }
  const everything = await all();
  const same = sameName(token, everything, names);
  if (same.length === 1) return same[0]!;
  const hints = suggest(token, everything, names).map(short);
  throw new UsageError(
    `No ${kind} matches "${token}".${didYouMean(hints)} Run "jiradiff ${listCommand}" to list them.`,
  );
}

async function resolveBoardId(client: JiraClient, token: string | number): Promise<number> {
  if (typeof token === "number" || /^\d+$/.test(String(token).trim())) return Number(token);
  const name = String(token).trim();
  const board = await pickByName(
    "board",
    "boards",
    name,
    () => client.findBoards(name),
    () => client.findBoards(),
    (b) => [b.name],
    (b) => `${b.id}  ${b.name}${b.projectKey ? ` (${b.projectKey})` : ""}`,
    (b) => `${b.name} (${b.id})`,
  );
  return board.id;
}

async function resolveFilter(
  client: JiraClient,
  token: string | number,
): Promise<{ id: string; name: string; jql: string }> {
  const raw = String(token).trim();
  if (/^\d+$/.test(raw)) {
    const f = await client.filterJql(raw);
    return { id: raw, ...f };
  }
  return pickByName(
    "saved filter",
    "filters",
    raw,
    () => client.findFilters(raw, 100),
    () => client.findFilters(),
    (f) => [f.name],
    (f) => `${f.id}  ${f.name}${f.owner ? ` (${f.owner})` : ""}`,
    (f) => `${f.name} (${f.id})`,
  );
}

async function resolveProject(client: JiraClient, token: string): Promise<{ key: string; name: string }> {
  const raw = token.trim();
  if (/^[A-Za-z0-9_]+$/.test(raw)) {
    try {
      return await client.project(raw.toUpperCase());
    } catch (err) {
      if (!(err instanceof JiraError) || err.status !== 404) throw err;
    }
  }
  return pickByName(
    "project",
    "projects",
    raw,
    () => client.findProjects(raw),
    () => client.findProjects(),
    (p) => [p.key, p.name],
    (p) => `${p.key}  ${p.name}`,
    (p) => `${p.name} (${p.key})`,
  );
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
      subQuery: config.subQuery,
      boardType: config.type,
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
    const p = await resolveProject(client, raw);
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
