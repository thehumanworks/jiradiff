// A small JQL evaluator. It answers "did this issue match the scope's JQL at time T?"
// from field values rebuilt with the changelog. It covers the fields that board filters
// usually use. Anything else evaluates to "unknown", with three-valued logic, so that
// callers can fall back to a heuristic instead of guessing.

import { norm } from "./fields.ts";
import type { ChangeHistory, ChangeItem, StatusInfo } from "./types.ts";

// ---------------------------------------------------------------------------
// Issue state

/** One value of a field, with every name JQL may use for it (id, key, name, ...), lower case. */
export interface Atom {
  names: string[];
}

export const STATE_KEYS = [
  "project",
  "issuetype",
  "status",
  "fixVersions",
  "versions",
  "components",
  "labels",
  "priority",
  "resolution",
  "assignee",
  "reporter",
  "parent",
  "key",
] as const;

export type StateKey = (typeof STATE_KEYS)[number];

/** Field values of one issue. An empty list means the field is empty. */
export type JqlState = Record<StateKey, Atom[]>;

export function atom(...aliases: Array<string | number | null | undefined>): Atom {
  const names = aliases
    .filter((a) => a !== null && a !== undefined && String(a).trim() !== "")
    .map((a) => String(a).trim().toLowerCase());
  return { names: [...new Set(names)] };
}

const one = (a: Atom): Atom[] => (a.names.length ? [a] : []);

/** State from the `fields` of a JQL search result. */
export function stateFromFields(issueId: string, issueKey: string, f: Record<string, any>): JqlState {
  const named = (v: any): Atom => atom(v?.id, v?.key, v?.name);
  const user = (v: any): Atom[] => (v ? one(atom(v.accountId, v.displayName, v.emailAddress)) : []);
  const list = (v: any): Atom[] => (Array.isArray(v) ? v.map(named).filter((a) => a.names.length) : []);
  return {
    project: f.project ? one(named(f.project)) : [],
    issuetype: f.issuetype ? one(named(f.issuetype)) : [],
    status: f.status ? one(named(f.status)) : [],
    fixVersions: list(f.fixVersions),
    versions: list(f.versions),
    components: list(f.components),
    labels: Array.isArray(f.labels) ? f.labels.map((l: string) => atom(l)) : [],
    priority: f.priority ? one(named(f.priority)) : [],
    resolution: f.resolution ? one(named(f.resolution)) : [],
    assignee: user(f.assignee),
    reporter: user(f.reporter),
    parent: f.parent ? one(atom(f.parent.id, f.parent.key)) : [],
    key: one(atom(issueId, issueKey)),
  };
}

/** The fields a search must return for stateFromFields. */
export const STATE_SEARCH_FIELDS = [
  "project",
  "issuetype",
  "status",
  "fixVersions",
  "versions",
  "components",
  "labels",
  "priority",
  "resolution",
  "assignee",
  "reporter",
  "parent",
];

const ITEM_KEYS: Record<string, StateKey> = {
  status: "status",
  issuetype: "issuetype",
  priority: "priority",
  resolution: "resolution",
  assignee: "assignee",
  reporter: "reporter",
  fixversions: "fixVersions",
  fixversion: "fixVersions",
  versions: "versions",
  version: "versions",
  components: "components",
  component: "components",
  labels: "labels",
  project: "project",
  parent: "parent",
  issueparentassociation: "parent",
  epiclink: "parent",
  parentlink: "parent",
  key: "key",
};

function stateKeyOf(item: ChangeItem): StateKey | undefined {
  return ITEM_KEYS[norm(item.fieldId)] ?? ITEM_KEYS[norm(item.field)];
}

const SET_KEYS = new Set<StateKey>(["fixVersions", "versions", "components"]);

/** Undo one change item: give the field its value from before the change. */
function undo(state: JqlState, item: ChangeItem): void {
  const key = stateKeyOf(item);
  if (!key) return;
  if (SET_KEYS.has(key)) {
    const list = state[key];
    if (item.to || item.toText) {
      const gone = atom(item.to, item.toText).names;
      state[key] = list.filter((a) => !a.names.some((n) => gone.includes(n)));
    }
    if (item.from || item.fromText) state[key] = [...state[key], atom(item.from, item.fromText)];
    return;
  }
  if (key === "labels") {
    state.labels = (item.fromText ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((l) => atom(l));
    return;
  }
  if (key === "key") {
    // The issue moved; its old key also tells the old project key.
    const oldKey = item.fromText ?? item.from;
    const id = state.key[0]?.names.find((n) => /^\d+$/.test(n));
    if (oldKey) state.key = one(atom(id, oldKey));
    return;
  }
  state[key] = one(atom(item.from, item.fromText));
}

/** State at time `t`: start from the state now and undo every change made after `t`. */
export function stateAt(now: JqlState, histories: ChangeHistory[], t: number): JqlState {
  const state = Object.fromEntries(STATE_KEYS.map((k) => [k, [...now[k]]])) as JqlState;
  const later = histories.filter((h) => h.at > t).sort((a, b) => b.at - a.at || Number(b.id) - Number(a.id));
  for (const h of later) for (let i = h.items.length - 1; i >= 0; i--) undo(state, h.items[i]!);
  return state;
}

// ---------------------------------------------------------------------------
// Tokens and syntax tree

type Token =
  | { t: "word"; v: string }
  | { t: "str"; v: string }
  | { t: "op"; v: string }
  | { t: "("; v: "(" }
  | { t: ")"; v: ")" }
  | { t: ","; v: "," };

export function tokenize(jql: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < jql.length) {
    const c = jql[i]!;
    if (/\s/.test(c)) {
      i++;
    } else if (c === '"' || c === "'") {
      let v = "";
      i++;
      while (i < jql.length && jql[i] !== c) {
        if (jql[i] === "\\" && i + 1 < jql.length) i++;
        v += jql[i++];
      }
      if (i >= jql.length) throw new Error("Unclosed quote in JQL");
      i++;
      out.push({ t: "str", v });
    } else if (c === "(" || c === ")" || c === ",") {
      out.push({ t: c, v: c } as Token);
      i++;
    } else {
      const op = /^(!=|!~|>=|<=|&&|\|\||=|~|>|<|!)/.exec(jql.slice(i));
      if (op) {
        out.push({ t: "op", v: op[1]! });
        i += op[1]!.length;
      } else {
        const w = /^[^\s=!~<>(),"'&|]+/.exec(jql.slice(i));
        if (!w) throw new Error(`Unexpected character "${c}" in JQL`);
        out.push({ t: "word", v: w[0] });
        i += w[0].length;
      }
    }
  }
  return out;
}

export type Value = { kind: "lit"; text: string } | { kind: "empty" } | { kind: "func"; name: string; args: string[] };

export type Node =
  | { type: "and"; items: Node[] }
  | { type: "or"; items: Node[] }
  | { type: "not"; item: Node }
  | { type: "clause"; field: string; op: string; values: Value[] }
  | { type: "unknown"; field: string };

class Parser {
  private i = 0;
  private readonly tokens: Token[];

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token | undefined {
    return this.tokens[this.i];
  }

  private kw(word: string, at = 0): boolean {
    const t = this.tokens[this.i + at];
    return t?.t === "word" && t.v.toLowerCase() === word;
  }

  private take(): Token {
    const t = this.tokens[this.i++];
    if (!t) throw new Error("Unexpected end of JQL");
    return t;
  }

  parse(): Node {
    const node = this.or();
    if (this.kw("order") && this.kw("by", 1)) this.i = this.tokens.length;
    if (this.i < this.tokens.length) throw new Error(`Unexpected "${this.peek()!.v}" in JQL`);
    return node;
  }

  private or(): Node {
    const items = [this.and()];
    while (this.kw("or") || (this.peek()?.t === "op" && this.peek()!.v === "||")) {
      this.i++;
      items.push(this.and());
    }
    return items.length === 1 ? items[0]! : { type: "or", items };
  }

  private and(): Node {
    const items = [this.not()];
    while (this.kw("and") || (this.peek()?.t === "op" && this.peek()!.v === "&&")) {
      this.i++;
      items.push(this.not());
    }
    return items.length === 1 ? items[0]! : { type: "and", items };
  }

  private not(): Node {
    if (this.kw("not") || (this.peek()?.t === "op" && this.peek()!.v === "!")) {
      this.i++;
      return { type: "not", item: this.not() };
    }
    if (this.peek()?.t === "(") {
      this.i++;
      const node = this.or();
      if (this.take().t !== ")") throw new Error("Missing ) in JQL");
      return node;
    }
    return this.clause();
  }

  private value(): Value {
    const t = this.take();
    if (t.t === "str") return { kind: "lit", text: t.v };
    if (t.t !== "word") throw new Error(`Expected a value, got "${t.v}"`);
    const lower = t.v.toLowerCase();
    if (lower === "empty" || lower === "null") return { kind: "empty" };
    if (this.peek()?.t === "(") {
      this.i++;
      const args: string[] = [];
      while (this.peek() && this.peek()!.t !== ")") {
        const a = this.take();
        if (a.t !== ",") args.push(a.v);
      }
      this.take();
      return { kind: "func", name: lower, args };
    }
    return { kind: "lit", text: t.v };
  }

  private list(): Value[] {
    if (this.peek()?.t !== "(") return [this.value()]; // e.g. "in openSprints()"
    this.i++;
    const values: Value[] = [];
    while (this.peek() && this.peek()!.t !== ")") {
      if (this.peek()!.t === ",") {
        this.i++;
        continue;
      }
      values.push(this.value());
    }
    if (this.take().t !== ")") throw new Error("Missing ) in JQL list");
    return values;
  }

  /** Skip the rest of a clause we cannot evaluate (WAS, CHANGED, ...), up to AND / OR / ) / end. */
  private skipClause(field: string): Node {
    let depth = 0;
    while (this.peek()) {
      const t = this.peek()!;
      if (depth === 0 && (t.t === ")" || this.kw("and") || this.kw("or") || (this.kw("order") && this.kw("by", 1))))
        break;
      if (depth === 0 && t.t === "op" && (t.v === "&&" || t.v === "||")) break;
      if (t.t === "(") depth++;
      if (t.t === ")") depth--;
      this.i++;
    }
    return { type: "unknown", field };
  }

  private clause(): Node {
    const f = this.take();
    if (f.t !== "word" && f.t !== "str") throw new Error(`Expected a field, got "${f.v}"`);
    const field = f.v;
    const next = this.peek();
    if (!next) throw new Error("Unexpected end of JQL");
    if (next.t === "op") {
      this.i++;
      if (["=", "!="].includes(next.v)) return { type: "clause", field, op: next.v, values: [this.value()] };
      this.value();
      return { type: "unknown", field };
    }
    if (this.kw("in")) {
      this.i++;
      return { type: "clause", field, op: "in", values: this.list() };
    }
    if (this.kw("not") && this.kw("in", 1)) {
      this.i += 2;
      return { type: "clause", field, op: "not in", values: this.list() };
    }
    if (this.kw("is")) {
      this.i++;
      const negate = this.kw("not");
      if (negate) this.i++;
      const v = this.value();
      if (v.kind !== "empty") return { type: "unknown", field };
      return { type: "clause", field, op: negate ? "is not" : "is", values: [v] };
    }
    return this.skipClause(field);
  }
}

export function parseJql(jql: string): Node {
  return new Parser(tokenize(jql)).parse();
}

// ---------------------------------------------------------------------------
// Evaluation

export type Tri = boolean | null;

const FIELD_KEYS: Record<string, StateKey | "statusCategory"> = {
  project: "project",
  issuetype: "issuetype",
  type: "issuetype",
  status: "status",
  statuscategory: "statusCategory",
  fixversion: "fixVersions",
  affectedversion: "versions",
  component: "components",
  labels: "labels",
  label: "labels",
  priority: "priority",
  resolution: "resolution",
  assignee: "assignee",
  reporter: "reporter",
  parent: "parent",
  key: "key",
  issuekey: "key",
  issue: "key",
  id: "key",
};

const CATEGORY_ATOMS: Record<string, Atom> = {
  new: atom("new", "To Do", 2),
  indeterminate: atom("indeterminate", "In Progress", 4),
  done: atom("done", "Done", 3),
};

export interface EvalContext {
  statuses: Map<string, StatusInfo>;
  /** Account id of the API user, for currentUser(). */
  me?: string;
}

function valuesOf(state: JqlState, field: string, ctx: EvalContext): Atom[] | undefined {
  const key = FIELD_KEYS[norm(field)];
  if (!key) return undefined;
  if (key !== "statusCategory") return state[key];
  const out: Atom[] = [];
  for (const s of state.status) {
    const id = s.names.find((n) => ctx.statuses.has(n));
    const category = id ? ctx.statuses.get(id)!.category : undefined;
    if (!category || category === "unknown") return undefined;
    out.push(CATEGORY_ATOMS[category]!);
  }
  return out;
}

/** Does one JQL value match one of the field's values? null when it cannot tell (functions). */
function matches(atoms: Atom[], v: Value, ctx: EvalContext): Tri {
  if (v.kind === "empty") return atoms.length === 0;
  if (v.kind === "func") {
    if (v.name === "currentuser" && ctx.me) return atoms.some((a) => a.names.includes(ctx.me!.toLowerCase()));
    return null;
  }
  const want = v.text.trim().toLowerCase();
  return atoms.some((a) => a.names.includes(want));
}

function anyOf(results: Tri[]): Tri {
  if (results.includes(true)) return true;
  return results.includes(null) ? null : false;
}

function clause(node: Extract<Node, { type: "clause" }>, state: JqlState, ctx: EvalContext): Tri {
  const atoms = valuesOf(state, node.field, ctx);
  if (!atoms) return null;
  const empty = atoms.length === 0;
  switch (node.op) {
    case "is":
      return empty;
    case "is not":
      return !empty;
    case "=":
    case "in":
      return anyOf(node.values.map((v) => matches(atoms, v, ctx)));
    case "!=":
    case "not in": {
      // In JQL, != and NOT IN never match an empty field (unless EMPTY is in the list).
      if (empty) return false;
      const hit = anyOf(node.values.filter((v) => v.kind !== "empty").map((v) => matches(atoms, v, ctx)));
      return hit === null ? null : !hit;
    }
  }
  return null;
}

export function evaluate(node: Node, state: JqlState, ctx: EvalContext): Tri {
  switch (node.type) {
    case "clause":
      return clause(node, state, ctx);
    case "unknown":
      return null;
    case "not": {
      const r = evaluate(node.item, state, ctx);
      return r === null ? null : !r;
    }
    case "and": {
      let unknown = false;
      for (const item of node.items) {
        const r = evaluate(item, state, ctx);
        if (r === false) return false;
        if (r === null) unknown = true;
      }
      return unknown ? null : true;
    }
    case "or": {
      let unknown = false;
      for (const item of node.items) {
        const r = evaluate(item, state, ctx);
        if (r === true) return true;
        if (r === null) unknown = true;
      }
      return unknown ? null : false;
    }
  }
}

/** Parse, or null when the JQL uses syntax this evaluator does not know. */
export function tryParseJql(jql: string): Node | null {
  try {
    return parseJql(jql);
  } catch {
    return null;
  }
}

/** Values of `project = X` and `project in (...)` clauses, to search a scope's projects. */
export function projectRefs(node: Node | null): string[] {
  const out: string[] = [];
  const walk = (n: Node): void => {
    if (n.type === "clause" && norm(n.field) === "project" && (n.op === "=" || n.op === "in")) {
      for (const v of n.values) if (v.kind === "lit") out.push(v.text);
    } else if (n.type === "and" || n.type === "or") n.items.forEach(walk);
    else if (n.type === "not") walk(n.item);
  };
  if (node) walk(node);
  return [...new Set(out)];
}
