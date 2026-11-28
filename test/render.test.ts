import { describe, expect, test } from "bun:test";
import { renderJson } from "../src/render/json.ts";
import { renderMarkdown } from "../src/render/markdown.ts";
import { renderText } from "../src/render/text.ts";
import { buildReport, type Report } from "../src/report.ts";
import { H, T0, context, hist, human, issue, item, statusItem } from "./helpers.ts";

function sample(mode: "net" | "log" = "net"): Report {
  const ctx = context();
  return buildReport({
    site: "https://example.atlassian.net",
    mode,
    ctx,
    now: ctx.until,
    warnings: [],
    fields: { include: null, exclude: [] },
    issues: [
      issue({
        histories: [hist(T0 + 2 * H, [statusItem("2", "4")]), hist(T0 + 3 * H, [item("duedate", "2026-12-01", "2026-12-08")], human("Bob"))],
        comments: [{ id: "c", author: human("Bob"), created: T0 + 4 * H, updated: T0 + 4 * H, body: "Looks good to me" }],
      }),
      issue({ id: "1002", key: "ABC-2", summary: "Quiet one", histories: [] }),
      issue({ id: "1003", key: "ABC-3", summary: "Brand new", created: T0 + H, priority: { id: "1", name: "Highest" } }),
    ],
  });
}

describe("report", () => {
  test("summary counts and ordering", () => {
    const r = sample();
    expect(r.summary).toMatchObject({ issues: 2, newIssues: 1, movedToDone: 1, comments: 1, attention: 2 });
    // Equal attention counts: new issues come first.
    expect(r.attention.map((a) => a.code)).toEqual(["new_high_priority", "due_date_slipped"]);
    expect(r.issues.map((i) => i.key)).toEqual(["ABC-3", "ABC-1"]);
  });
});

describe("renderers", () => {
  test("text", () => {
    const out = renderText(sample(), { color: false, brief: false, textLines: 4, width: 120 });
    expect(out).toContain("2 issues changed · 1 new · 1 done · 1 comment · 2 need attention");
    expect(out).toContain("NEEDS ATTENTION (2)");
    expect(out).toContain("Due date slipped 2026-12-01 → 2026-12-08 (+7d)");
    expect(out).toMatch(/Status\s+In Progress \(30d 2h\) → Done\s+column In Progress → Done/);
    expect(out).toContain("Bob: “Looks good to me”");
    expect(out).not.toContain("\x1b[");
    const brief = renderText(sample(), { color: false, brief: true, textLines: 4, width: 120 });
    expect(brief).not.toContain("━━");
  });

  test("markdown", () => {
    const out = renderMarkdown(sample(), { brief: false, textLines: 4 });
    expect(out).toContain("## Needs attention");
    expect(out).toContain("### [ABC-1](https://example.atlassian.net/browse/ABC-1) Make the thing");
    expect(out).toContain("- **Status:** In Progress (30d 2h) → Done (column In Progress → Done)");
  });

  test("log mode lists events in time order", () => {
    const r = sample("log");
    expect(r.events!.map((e) => [e.issueKey, e.type, e.field ?? ""])).toEqual([
      ["ABC-3", "created", ""],
      ["ABC-1", "change", "Status"],
      ["ABC-1", "change", "Due date"],
      ["ABC-1", "comment", "Comment"],
    ]);
    expect(r.events![1]).toMatchObject({ enteredAt: T0 - 30 * 24 * H, seconds: (30 * 24 + 2) * 3600 });
    const text = renderText(r, { color: false, brief: false, textLines: 4, width: 120 });
    expect(text).toContain("Wed 25 Nov");
    expect(text).toMatch(/Status\s+In Progress \(30d 2h\) → Done/);
    expect(renderMarkdown(r, { brief: false, textLines: 4 })).toContain("Status: In Progress (30d 2h) → Done");
  });

  test("json uses ISO times and a stable shape", () => {
    const j = JSON.parse(renderJson(sample()));
    expect(j.schemaVersion).toBe(1);
    expect(j.window.since).toBe("2026-11-25T12:00:00+00:00");
    const abc1 = j.issues.find((i: { key: string }) => i.key === "ABC-1");
    expect(abc1.changes[0]).toMatchObject({ field: "Status", fieldId: "status", from: "In Progress", to: "Done", lastAt: "2026-11-25T14:00:00+00:00" });
    // Time in the status and column left: whole seconds, entry times in ISO.
    expect(abc1.changes[0].steps).toEqual([
      {
        at: "2026-11-25T14:00:00+00:00",
        from: "In Progress",
        fromId: "2",
        to: "Done",
        toId: "4",
        enteredAt: "2026-10-26T12:00:00+00:00",
        seconds: 2599200,
        column: "In Progress",
        columnEnteredAt: "2026-10-26T12:00:00+00:00",
        columnSeconds: 2599200,
      },
    ]);
    expect(j.attention[1]).toMatchObject({ issueKey: "ABC-1", code: "due_date_slipped" });
  });
});
