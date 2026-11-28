import { describe, expect, test } from "bun:test";
import {
  DEFAULT_EXCLUDE,
  FieldCatalog,
  classify,
  jqlFieldTokens,
  jqlReferences,
  makeSelector,
  parseList,
  resolveField,
} from "../src/fields.ts";
import { lineDiff } from "../src/textdiff.ts";
import { adfToText } from "../src/adf.ts";
import { FIELDS, item } from "./helpers.ts";

const catalog = new FieldCatalog(FIELDS);
const ref = (field: string, fieldId?: string) => resolveField({ ...item(field, null, "x"), fieldId }, catalog);

describe("field groups", () => {
  test("standard and custom fields land in the expected group", () => {
    expect(ref("status", "status").group).toBe("workflow");
    expect(ref("assignee", "assignee").group).toBe("people");
    expect(ref("duedate", "duedate").group).toBe("dates");
    expect(ref("Date-InProgress", "customfield_11159").group).toBe("dates");
    expect(ref("Sprint", "customfield_10020").group).toBe("planning");
    expect(ref("Story Points", "customfield_10016").group).toBe("planning");
    expect(ref("Acceptance Criteria", "customfield_11229").group).toBe("content");
    expect(ref("Link").group).toBe("links");
    expect(ref("WorklogId").group).toBe("time");
    expect(ref("Flagged", "customfield_10003").group).toBe("workflow");
    expect(classify("Something odd", "customfield_99999", undefined)).toBe("other");
  });

  test("child entries keep the child type apart and use catalogue names", () => {
    expect(ref("Epic", "child")).toMatchObject({ key: "child:Epic", name: "Child Epic", group: "planning" });
    expect(ref("duedate", "duedate").name).toBe("Due date");
  });
});

describe("field selection", () => {
  const sel = (include: string[] | null, exclude: string[] = []) =>
    makeSelector({ include, exclude, defaultExclude: DEFAULT_EXCLUDE });

  test("include by name, id, cf[] and group; names ignore case and spaces", () => {
    expect(sel(["due date"])(ref("duedate", "duedate"))).toBe(true);
    expect(sel(["DUEDATE"])(ref("duedate", "duedate"))).toBe(true);
    expect(sel(["cf[11159]"])(ref("Date-InProgress", "customfield_11159"))).toBe(true);
    expect(sel(["@people"])(ref("assignee", "assignee"))).toBe(true);
    expect(sel(["@people"])(ref("status", "status"))).toBe(false);
  });

  test("exclude wins, globs work, defaults hide noise unless named", () => {
    expect(sel(null, ["Date-In*"])(ref("Date-InProgress", "customfield_11159"))).toBe(false);
    expect(sel(null, ["@dates"])(ref("duedate", "duedate"))).toBe(false);
    expect(sel(null)(ref("Rank", "customfield_10012"))).toBe(false);
    expect(sel(["Rank"])(ref("Rank", "customfield_10012"))).toBe(true);
    expect(sel(["@other"])(ref("Rank", "customfield_10012"))).toBe(false);
  });

  test("parseList splits commas and repeats", () => {
    expect(parseList(["a, b", "c"])).toEqual(["a", "b", "c"]);
    expect(parseList(undefined)).toEqual([]);
  });
});

describe("JQL references", () => {
  test("fields named in a JQL filter are found, with aliases", () => {
    const tokens = jqlFieldTokens(
      'project = APP and issuetype not in (EPIC,Defect) and status != Closed and cf[10020] in openSprints() and "Story Points" > 3',
    );
    expect(jqlReferences(tokens, ref("status", "status"))).toBe(true);
    expect(jqlReferences(tokens, ref("issuetype", "issuetype"))).toBe(true);
    expect(jqlReferences(tokens, ref("Sprint", "customfield_10020"))).toBe(true);
    expect(jqlReferences(tokens, ref("Story Points", "customfield_10016"))).toBe(true);
    expect(jqlReferences(tokens, ref("duedate", "duedate"))).toBe(false);
    expect(jqlReferences(jqlFieldTokens("type = Bug"), ref("issuetype", "issuetype"))).toBe(true);
  });
});

describe("text helpers", () => {
  test("lineDiff ignores blank lines and keeps order", () => {
    expect(lineDiff("a\nb\n\nc", "a\nB\nc\nd\n")).toEqual({ added: ["B", "d"], removed: ["b"] });
    expect(lineDiff("same", "same")).toEqual({ added: [], removed: [] });
  });

  test("adfToText flattens a comment body", () => {
    const doc = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "mention", attrs: { text: "@Ann" } },
            { type: "text", text: " please check" },
          ],
        },
        {
          type: "bulletList",
          content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] }],
        },
      ],
    };
    expect(adfToText(doc)).toBe("@Ann please check\none");
  });
});
