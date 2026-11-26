// Turn --board / --project / --jql arguments into scopes with plain JQL.

import type { JiraClient } from "./jira.ts";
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

export interface ScopeRequest {
  boards: Array<string | number>;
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

export async function resolveScopes(client: JiraClient, req: ScopeRequest): Promise<Scope[]> {
  const scopes: Scope[] = [];

  for (const token of req.boards) {
    const id = await resolveBoardId(client, token);
    const [config, projects] = await Promise.all([client.boardConfig(id), client.boardProjects(id)]);
    const filter = await client.filterJql(config.filterId);
    const projectKeys = projects.length ? projects : config.projectKey ? [config.projectKey] : [];
    scopes.push({
      id: `board:${id}`,
      kind: "board",
      label: config.name,
      jql: andJql(stripOrderBy(filter.jql), req.where),
      baseJql: stripOrderBy(filter.jql),
      where: req.where,
      projectKeys,
      boardId: id,
      columns: config.columns,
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
      projectKeys: [],
    });
  });

  return scopes;
}

/** Short label used in headings: "Team Board (board 42)". */
export function scopeTitle(scope: Scope): string {
  if (scope.kind === "board") return `${scope.label} (board ${scope.boardId})`;
  if (scope.kind === "project") return `${scope.label} (${scope.projectKeys[0]})`;
  return `JQL: ${scope.label}`;
}
