import { describe, expect, test } from "bun:test";
import {
  atom,
  evaluate,
  parseJql,
  projectRefs,
  stateAt,
  stateFromFields,
  tryParseJql,
  type JqlState,
} from "../src/jql.ts";
import { STATUSES, T0, hist, item, statusItem } from "./helpers.ts";

const ctx = { statuses: new Map(STATUSES.map((s) => [s.id, s])), me: "acc-me" };

function state(over: Record<string, any> = {}): JqlState {
  return stateFromFields("1001", "SQUAD-1", {
    project: { id: "13030", key: "SQUAD", name: "FEATURE SQUAD" },
    issuetype: { id: "10001", name: "Story" },
    status: { id: "2", name: "In Progress" },
    fixVersions: [{ id: "13672", name: "AIOUT" }],
    labels: ["api", "quick_win"],
    priority: { id: "3", name: "Medium" },
    resolution: null,
    assignee: { accountId: "acc-me", displayName: "Me Myself" },
    components: [],
    ...over,
  });
}

const run = (jql: string, s: JqlState = state()): boolean | null => evaluate(parseJql(jql), s, ctx);

describe("JQL evaluation", () => {
  test("typical board filters", () => {
    expect(run("project in (SQUAD) AND fixVersion = AIOUT ORDER BY Rank ASC")).toBe(true);
    expect(run('project = SQUAD AND fixversion = "API2" AND issuetype in (Epic, Story, Defect)')).toBe(false);
    expect(run("project IN (13030) AND issuetype = Story")).toBe(true);
    expect(run('project = "feature squad" and type = story')).toBe(true);
    expect(run("project = SQUAD and issuetype not in (EPIC,Defect) and status != Closed")).toBe(true);
  });

  test("!= and NOT IN never match an empty field, as in Jira", () => {
    expect(run("resolution != Done")).toBe(false);
    expect(run("resolution is EMPTY")).toBe(true);
    expect(run("component not in (Backend)")).toBe(false);
    expect(run("fixVersion not in (API2)")).toBe(true);
    expect(run("fixVersion in (API2, EMPTY)", state({ fixVersions: [] }))).toBe(true);
  });

  test("labels, statusCategory, currentUser, NOT, OR, &&", () => {
    expect(run("labels = quick_win")).toBe(true);
    expect(run('statusCategory = "In Progress"')).toBe(true);
    expect(run("statusCategory != Done")).toBe(true);
    expect(run("assignee = currentUser()")).toBe(true);
    expect(run("NOT (fixVersion = AIOUT) OR labels = api")).toBe(true);
    expect(run("fixVersion = AIOUT && !(labels = api)")).toBe(false);
  });

  test("unknown parts give null, and three-valued logic still decides when it can", () => {
    expect(run("sprint in openSprints()")).toBeNull();
    expect(run('"Story Points" > 3')).toBeNull();
    expect(run("status WAS Done ON 2026-01-01")).toBeNull();
    expect(run("fixVersion = API2 AND sprint in openSprints()")).toBe(false);
    expect(run("fixVersion = AIOUT OR cf[10020] = 5")).toBe(true);
    expect(run("fixVersion in unreleasedVersions()")).toBeNull();
  });

  test("syntax it cannot parse returns null from tryParseJql", () => {
    expect(tryParseJql('project = "unclosed')).toBeNull();
    expect(tryParseJql("project = A ) B")).toBeNull();
  });

  test("projectRefs reads project = and project in", () => {
    expect(
      projectRefs(tryParseJql('project in (SQUAD, "Lead Manager") AND fixVersion = X OR project = 13030')),
    ).toEqual(["SQUAD", "Lead Manager", "13030"]);
    expect(projectRefs(tryParseJql("fixVersion = X"))).toEqual([]);
  });
});

describe("state at a time", () => {
  test("undoes later changes: versions, labels, status, assignee, parent", () => {
    const now = state({
      fixVersions: [{ id: "13202", name: "IN_CRM" }],
      labels: ["api"],
      status: { id: "4", name: "Done" },
      assignee: null,
      parent: { id: "9", key: "SQUAD-9" },
    });
    const histories = [
      hist(T0 + 1000, [
        { field: "Fix Version", fieldId: "fixVersions", from: "13672", fromText: "AIOUT", to: null, toText: null },
      ]),
      hist(T0 + 2000, [
        { field: "Fix Version", fieldId: "fixVersions", from: null, fromText: null, to: "13202", toText: "IN_CRM" },
      ]),
      hist(T0 + 3000, [item("labels", "api quick_win", "api"), statusItem("2", "4")]),
      hist(T0 + 4000, [item("assignee", "acc-me", null, { fromText: "Me Myself" })]),
      hist(T0 + 5000, [
        { field: "IssueParentAssociation", from: "8", fromText: "SQUAD-8", to: "9", toText: "SQUAD-9" },
      ]),
    ];
    const before = stateAt(now, histories, T0);
    expect(before.fixVersions).toEqual([atom("13672", "AIOUT")]);
    expect(before.labels.map((a) => a.names[0])).toEqual(["api", "quick_win"]);
    expect(before.status).toEqual([atom("2", "In Progress")]);
    expect(before.assignee).toEqual([atom("acc-me", "Me Myself")]);
    expect(before.parent).toEqual([atom("8", "SQUAD-8")]);
    const middle = stateAt(now, histories, T0 + 1500);
    expect(middle.fixVersions).toEqual([]);
    expect(stateAt(now, histories, T0 + 9999)).toEqual(now);
  });
});
