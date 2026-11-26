import { describe, expect, test } from "bun:test";
import { diffIssue } from "../src/diff.ts";
import { H, T0, context, hist, issue, item, statusItem } from "./helpers.ts";

const at = (h: number): number => T0 + h * H;
const codes = (rec: ReturnType<typeof issue>, ctx = context()): string[] => diffIssue(rec, ctx)!.attention.map((a) => a.code);

describe("attention rules", () => {
  test("due date moved later, and due date removed", () => {
    const slipped = diffIssue(issue({ histories: [hist(at(1), [item("duedate", "2026-12-01", "2026-12-08")])] }), context())!;
    expect(slipped.attention).toEqual([{ code: "due_date_slipped", field: "Due date", message: "Due date slipped 2026-12-01 → 2026-12-08 (+7d)" }]);
    expect(codes(issue({ histories: [hist(at(1), [item("duedate", "2026-12-01", null)])] }))).toEqual(["due_date_removed"]);
    expect(codes(issue({ histories: [hist(at(1), [item("duedate", "2026-12-08", "2026-12-01")])] }))).toEqual([]);
  });

  test("a start date moving later is not a slip", () => {
    expect(codes(issue({ histories: [hist(at(1), [item("Start date", "2026-12-01", "2026-12-08", { fieldId: "customfield_11113" })])] }))).toEqual([]);
  });

  test("reopened: out of a done status", () => {
    expect(codes(issue({ histories: [hist(at(1), [statusItem("4", "2")])] }))).toEqual(["reopened"]);
  });

  test("moved back uses board columns when known, else status categories", () => {
    expect(codes(issue({ histories: [hist(at(1), [statusItem("3", "2")])] }))).toEqual(["moved_back"]);
    expect(codes(issue({ histories: [hist(at(1), [statusItem("2", "3")])] }))).toEqual([]);
    const noBoard = context({ scopes: [{ id: "project:ABC", kind: "project", label: "ABC", jql: "project = ABC", baseJql: "project = ABC", projectKeys: ["ABC"] }] });
    const rec = issue({ inScopeIds: ["project:ABC"], histories: [hist(at(1), [statusItem("2", "1")])] });
    expect(codes(rec, noBoard)).toEqual(["moved_back"]);
  });

  test("blocked by status name or by a new 'is blocked by' link", () => {
    expect(codes(issue({ histories: [hist(at(1), [statusItem("2", "5")])] }))).toEqual(["blocked"]);
    const link = { field: "Link", from: null, fromText: null, to: "XYZ-1", toText: "This issue is blocked by XYZ-1" };
    expect(codes(issue({ histories: [hist(at(1), [link])] }))).toEqual(["blocked"]);
  });

  test("flagged, priority raised, unassigned", () => {
    expect(codes(issue({ histories: [hist(at(1), [item("Flagged", null, "Impediment", { fieldId: "customfield_10003" })])] }))).toEqual(["flagged"]);
    const prio = item("priority", "3", "1", { fromText: "Medium", toText: "Highest" });
    expect(codes(issue({ histories: [hist(at(1), [prio])] }))).toEqual(["priority_raised"]);
    const unassign = item("assignee", "ann", null, { fromText: "Ann", toText: null });
    expect(codes(issue({ assignee: null, histories: [hist(at(1), [unassign])] }))).toEqual(["unassigned"]);
    expect(codes(issue({ assignee: null, status: { id: "4", name: "Done", category: "done" }, histories: [hist(at(1), [unassign])] }))).toEqual([]);
  });

  test("new issue with a top-two priority", () => {
    expect(codes(issue({ created: at(2), priority: { id: "2", name: "High" } }))).toEqual(["new_high_priority"]);
    expect(codes(issue({ created: at(2), priority: { id: "3", name: "Medium" } }))).toEqual([]);
  });
});
