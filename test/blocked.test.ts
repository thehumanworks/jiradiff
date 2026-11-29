import { describe, expect, test } from "bun:test";
import {
  blockedJson,
  blockedText,
  blockedTime,
  blockedTop,
  blockerKeys,
  blockedNotes,
  cardDays,
  KEYS_SHOWN,
  keysText,
  LINES_SHOWN,
  linkHistories,
  type BlockedOptions,
} from "../src/blocked.ts";
import type { ChangeItem, IssueRecord } from "../src/types.ts";
import { blockedLine } from "../src/render/text.ts";
import type { ScopeFlow } from "../src/flowreport.ts";
import { clockOf, parseWorkingDays } from "../src/workingtime.ts";
import { blockedByKeys } from "../src/collect.ts";
import { Painter } from "../src/render/ansi.ts";
import { renderBlockedPage } from "../src/render/blockedhtml.ts";
import { blockedView } from "../src/render/blockedview.ts";
import { buildReport } from "../src/report.ts";
import { BOARD, context, H, hist, issue, STATUSES, statusItem, T0, item } from "./helpers.ts";

const D = 24 * H;
const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const link = (key: string, on: boolean): ChangeItem =>
  on
    ? { field: "Link", from: null, fromText: null, to: key, toText: `This issue is blocked by ${key}` }
    : { field: "Link", from: key, fromText: `This issue is blocked by ${key}`, to: null, toText: null };
const flag = (on: boolean): ChangeItem =>
  item("Flagged", on ? null : "Impediment", on ? "Impediment" : null, { fieldId: "customfield_10003" });

let n = 0;
/** A card created in To Do 30 days before T0, started (In Progress) 20 days before T0, with more history. */
function card(key: string, more: ReturnType<typeof hist>[] = [], over: Partial<IssueRecord> = {}): IssueRecord {
  return issue({
    id: String(++n),
    key,
    created: T0 - 30 * D,
    histories: [hist(T0 - 20 * D, [statusItem("1", "2")]), ...more],
    ...over,
  });
}
/** A blocking issue, open (In Progress) since its creation. */
const blocker = (key: string, more: ReturnType<typeof hist>[] = []): IssueRecord =>
  issue({ id: String(++n), key, created: T0 - 40 * D, histories: more, inScopeIds: [] });

const opts = (records: IssueRecord[] = [], over: Partial<BlockedOptions> = {}): BlockedOptions => ({
  scopeId: "board:1",
  scopeLabel: "Team board",
  since: T0 - 14 * D,
  until: T0,
  statuses,
  records: new Map(records.map((r) => [r.key, r])),
  ...over,
});
const days = (s: number): number => Math.round((s / 86_400) * 100) / 100;
const summary = (b: ReturnType<typeof blockedTime>) =>
  b.lines.map((l) => [l.kind, l.cause, days(l.seconds), l.cards.map((c) => c.issueKey)]);

describe("blocked time by cause", () => {
  test("a blocker counts while linked and open; it closes and reopens; the link is removed", () => {
    const a = card("ABC-1", [hist(T0 - 8 * D, [link("XYZ-9", true)]), hist(T0 - 4 * D, [link("XYZ-9", false)])]);
    const b = card("ABC-2", [hist(T0 - 6 * D, [link("XYZ-9", true)])]);
    // Done for a day: the link time then does not count.
    const x = blocker("XYZ-9", [hist(T0 - 7 * D, [statusItem("2", "4")]), hist(T0 - 6 * D, [statusItem("4", "2")])]);
    const r = blockedTime([a, b], opts([x]));
    // ABC-1: 8d..7d and 6d..4d = 3d; ABC-2: 6d..now = 6d.
    expect(summary(r)).toEqual([["blocker", "XYZ-9", 9, ["ABC-2", "ABC-1"]]]);
    expect(r.lines[0]!.blocker).toMatchObject({ key: "XYZ-9", status: "In Progress", statusCategory: "indeterminate" });
    expect(blockedText([r])).toContain("XYZ-9 open: 9.0 card-days while 2 cards were linked as blocked by it");
    expect(r.total).toMatchObject({ seconds: 9 * 86_400 });
    // The whole period of both cards is work time: 14 days each.
    expect(r.workSeconds).toBe(28 * 86_400);
  });

  test("flags and waiting statuses overlap: each line counts its time, the total each instant once", () => {
    const a = card("ABC-1", [
      hist(T0 - 5 * D, [flag(true)]),
      hist(T0 - 4 * D, [statusItem("2", "5")]),
      hist(T0 - 2 * D, [flag(false)]),
      hist(T0 - 1 * D, [statusItem("5", "2")]),
    ]);
    const r = blockedTime([a], opts());
    expect(summary(r)).toEqual([
      ["flagged", "Flagged", 3, ["ABC-1"]],
      ["status", "Blocked", 3, ["ABC-1"]],
    ]);
    expect(days(r.total.seconds)).toBe(4);
    const text = blockedText([r]);
    expect(text).toContain("| Flagged: 3.0 card-days while 1 card was flagged");
    expect(text).toContain("| Status Blocked: 3.0 card-days while 1 card was in it");
    expect(text).toContain(
      "total 4.0 card-days while 1 card was linked as blocked by an open issue, flagged or in a waiting status (each card's time counted once), of 14 card-days of work in the period",
    );
  });

  test("whole seconds: each line rounds down on its own, the total over the union (a property's shrunk case)", () => {
    const a = issue({
      key: "ABC-1",
      created: T0,
      histories: [hist(T0, [statusItem("1", "2"), flag(true)]), hist(T0 + 1, [statusItem("2", "5"), flag(false)])],
    });
    const r = blockedTime([a], opts([], { since: T0, until: T0 + 29_000 }));
    // Flagged for 1 ms: no line; Blocked for 28.999 s: 28; the union of both: 29.
    expect(r.lines.map((l) => [l.cause, l.seconds])).toEqual([["Blocked", 28]]);
    expect(r.total.seconds).toBe(29);
  });

  test("only work time counts: not before the start, not after done; back in To Do still counts", () => {
    // Flagged in To Do (not started), then started, then done.
    const a = issue({
      key: "ABC-1",
      created: T0 - 13 * D,
      histories: [
        hist(T0 - 12 * D, [flag(true)]),
        hist(T0 - 10 * D, [statusItem("1", "2")]),
        hist(T0 - 8 * D, [statusItem("2", "1")]),
        hist(T0 - 6 * D, [statusItem("1", "4")]),
      ],
    });
    const r = blockedTime([a], opts());
    // Flagged from 12d on; work from 10d to done at 6d.
    expect(summary(r)).toEqual([["flagged", "Flagged", 4, ["ABC-1"]]]);
    expect(days(r.workSeconds)).toBe(4);
    // A flag set before the first recorded change (the "from" of its first item) holds since creation.
    const b = card("ABC-2", [hist(T0 - 3 * D, [flag(false)])], { created: T0 - 30 * D });
    expect(summary(blockedTime([b], opts()))).toEqual([["flagged", "Flagged", 11, ["ABC-2"]]]);
  });

  test("period edges: clipped to the period, and nothing after --until counts", () => {
    const a = card("ABC-1", [hist(T0 - 20 * D, [link("XYZ-9", true)]), hist(T0 - 2 * D, [link("XYZ-9", false)])]);
    const x = blocker("XYZ-9");
    expect(summary(blockedTime([a], opts([x])))).toEqual([["blocker", "XYZ-9", 12, ["ABC-1"]]]);
    // A past --until: the link time after it does not count.
    const past = blockedTime([a], opts([x], { since: T0 - 14 * D, until: T0 - 10 * D }));
    expect(summary(past)).toEqual([["blocker", "XYZ-9", 4, ["ABC-1"]]]);
    // A card created after --until has no time.
    const later = card("ABC-3", [hist(T0 - 1 * D, [link("XYZ-9", true)])], { created: T0 - 5 * D, histories: [] });
    expect(blockedTime([later], opts([x], { until: T0 - 6 * D })).lines).toEqual([]);
  });

  test("unknown starts and ends are listed, never counted", () => {
    // The first record is a removal: linked since a time the changelog does not show.
    const a = card("ABC-1", [hist(T0 - 3 * D, [link("XYZ-9", false)])]);
    // Jira holds a link now with no recorded addition.
    const b = card("ABC-2");
    // Recorded as added, but Jira no longer holds it: removed at an unknown time.
    const c = card("ABC-3", [hist(T0 - 5 * D, [link("XYZ-9", true)])]);
    const x = blocker("XYZ-9");
    const now = new Map([["ABC-2", ["XYZ-9"]]]);
    const r = blockedTime([a, b, c], opts([x], { currentLinks: now }));
    expect(r.lines).toEqual([]);
    expect(r.unknown.sinceUnknown).toEqual([
      { issueKey: "ABC-1", blocker: "XYZ-9" },
      { issueKey: "ABC-2", blocker: "XYZ-9" },
    ]);
    expect(r.unknown.endUnknown).toEqual([{ issueKey: "ABC-3", blocker: "XYZ-9" }]);
    expect(r.currentLinksRead).toBe(true);
    const text = blockedText([r]);
    expect(text).toContain(
      "unknown 2 links since a time the changelog does not show, not counted: ABC-1 by XYZ-9, ABC-2 by XYZ-9",
    );
    expect(text).toContain("unknown 1 link removed at a time the changelog does not show, not counted: ABC-3 by XYZ-9");
    // Without the links Jira holds now, the recorded addition counts, and the outputs say what was not read.
    const without = blockedTime([a, b, c], opts([x]));
    expect(summary(without)).toEqual([["blocker", "XYZ-9", 5, ["ABC-3"]]]);
    expect(without.unknown.sinceUnknown).toEqual([{ issueKey: "ABC-1", blocker: "XYZ-9" }]);
    expect(blockedText([without])).toContain("note links Jira holds now were not read");
    // A link of unknown start to a blocker done throughout the card's work is not listed.
    const done = issue({ key: "XYZ-9", created: T0 - 40 * D, status: STATUSES[3]!, inScopeIds: [] });
    expect(blockedTime([b], opts([done], { currentLinks: now })).unknown.sinceUnknown).toEqual([]);
    expect(blockerKeys([a, b, c], now)).toEqual(["XYZ-9"]);
  });

  test("a blocker that could not be read is listed, not counted", () => {
    const a = card("ABC-1", [hist(T0 - 5 * D, [link("XYZ-9", true)])]);
    const r = blockedTime([a], opts());
    expect(r.lines).toEqual([]);
    expect(r.unknown.unread).toEqual([{ blocker: "XYZ-9", cards: ["ABC-1"] }]);
    expect(blockedText([r])).toContain(
      "unknown 1 blocking issue not read, so whether open is unknown, not counted: XYZ-9 (1 card)",
    );
  });

  test("a changelog gap hides the status: not counted there, the card listed", () => {
    // In Progress at 20d; the next change leaves Review, which no change entered; then Blocked.
    const a = card("ABC-1", [hist(T0 - 6 * D, [statusItem("3", "5")])]);
    const r = blockedTime([a], opts());
    expect(summary(r)).toEqual([["status", "Blocked", 6, ["ABC-1"]]]);
    expect(r.unknown.gaps).toEqual(["ABC-1"]);
    expect(days(r.workSeconds)).toBe(6);
    // After a gap into a To Do status, whether the card had started is unknown: not work time.
    const b = card("ABC-2", [hist(T0 - 6 * D, [statusItem("3", "1")]), hist(T0 - 5 * D, [flag(true)])]);
    expect(blockedTime([b], opts()).lines).toEqual([]);
    // Without a creation time, the status before the first change is unknown.
    const c = issue({
      key: "ABC-3",
      created: 0,
      histories: [hist(T0 - 10 * D, [statusItem("1", "2")]), hist(T0 - 3 * D, [flag(true)])],
    });
    const rc = blockedTime([c], opts());
    expect(summary(rc)).toEqual([["flagged", "Flagged", 3, ["ABC-3"]]]);
    expect(rc.unknown.gaps).toEqual(["ABC-3"]);
  });

  test("lines sorted by time, ties by kind and name; capped in text, all in JSON", () => {
    const cards: IssueRecord[] = [];
    const records: IssueRecord[] = [];
    // 12 blockers, XYZ-1 blocking 1 card for 1 day, ..., XYZ-12 for 12 days; XYZ-3 also blocks 6 more cards.
    for (let i = 1; i <= 12; i++) {
      records.push(blocker(`XYZ-${i}`));
      cards.push(card(`ABC-${i}`, [hist(T0 - i * D, [link(`XYZ-${i}`, true)])]));
    }
    for (let i = 0; i < 6; i++) cards.push(card(`ABC-${20 + i}`, [hist(T0 - D / 2, [link("XYZ-3", true)])]));
    // A flag of 5 days ties with XYZ-5: the blocker comes first.
    cards.push(card("ABC-30", [hist(T0 - 5 * D, [flag(true)])]));
    const r = blockedTime(cards, opts(records));
    expect(r.lines.map((l) => l.cause)).toEqual([
      "XYZ-12",
      "XYZ-11",
      "XYZ-10",
      "XYZ-9",
      "XYZ-8",
      "XYZ-7",
      "XYZ-3",
      "XYZ-6",
      "XYZ-5",
      "Flagged",
      "XYZ-4",
      "XYZ-2",
      "XYZ-1",
    ]);
    const xyz3 = r.lines.find((l) => l.cause === "XYZ-3")!;
    expect(xyz3.cards.map((c) => c.issueKey)).toEqual([
      "ABC-3",
      "ABC-20",
      "ABC-21",
      "ABC-22",
      "ABC-23",
      "ABC-24",
      "ABC-25",
    ]);
    const text = blockedText([r]);
    const shown = text.split("\n").filter((l) => /^ {2}(blocker|flagged|status) \|/.test(l));
    expect(shown).toHaveLength(LINES_SHOWN);
    expect(text).toContain("  and 3 more causes (7.0 card-days; JSON has all)\n");
    expect(text).toContain(
      `| 7: ABC-3 3.0, ABC-20 0.5, ABC-21 0.5, ABC-22 0.5, ABC-23 0.5 and ${7 - KEYS_SHOWN} more |`,
    );
    const json = JSON.parse(blockedJson([r], "UTC", ["w"]));
    expect(json.scopes[0].lines).toHaveLength(13);
    expect(json.scopes[0].lines.find((l: any) => l.cause === "XYZ-3").cards).toHaveLength(7);
    expect(json.scopes[0].lines[0]).toMatchObject({
      kind: "blocker",
      cause: "XYZ-12",
      text: "XYZ-12 open: 12 card-days while 1 card was linked as blocked by it",
      seconds: 12 * 86_400,
      cardDays: 12,
      blocker: { key: "XYZ-12", status: "In Progress" },
      cards: [{ issueKey: "ABC-12", seconds: 12 * 86_400 }],
    });
    expect(json).toMatchObject({ schemaVersion: 1, timezone: "UTC", rules: { linesShown: 10 }, warnings: ["w"] });
    expect(json.scopes[0]).toMatchObject({ since: "2026-11-11T12:00:00+00:00", clock: null, daySeconds: 86_400 });
    // Exactly LINES_SHOWN lines: no "more".
    expect(blockedText([{ ...r, lines: r.lines.slice(0, LINES_SHOWN) }])).not.toContain("more causes");
  });

  test("working clock: working time, its label and its day", () => {
    const fri15 = Date.parse("2026-11-20T15:00:00Z");
    const mon10 = Date.parse("2026-11-23T10:00:00Z");
    const a = issue({
      key: "ABC-1",
      created: fri15 - 10 * D,
      histories: [
        hist(fri15 - 9 * D, [statusItem("1", "2")]),
        hist(fri15, [statusItem("2", "5")]),
        hist(mon10, [statusItem("5", "2")]),
      ],
    });
    const clock = clockOf({
      days: parseWorkingDays("mon-fri"),
      hours: { start: "09:00", end: "17:00" },
      timezone: "UTC",
    });
    const r = blockedTime([a], opts([], { since: fri15 - D, until: mon10 + H, clock }));
    // Fri 15:00 to 17:00 and Mon 09:00 to 10:00: 3 working hours, of 8 a day.
    expect(r.lines[0]!.seconds).toBe(3 * 3600);
    expect(r.clock).toMatchObject({ daySeconds: 28_800 });
    const text = blockedText([r]);
    expect(text).toContain("| unit working card-days, 1d = 8h");
    expect(text).toContain("clock working mon,tue,wed,thu,fri 09:00-17:00 UTC | 1d = 8h (holidays not known)");
    expect(text).toContain("Status Blocked: 0.4 working card-days while 1 card was in it");
    expect(JSON.parse(blockedJson([r], "UTC")).scopes[0]).toMatchObject({
      daySeconds: 28_800,
      clock: { hours: "09:00-17:00" },
    });
  });

  test("card-days: one decimal under 10, whole above, a sliver below 0.1", () => {
    expect(cardDays(14 * 86_400)).toBe("14");
    expect(cardDays(9.96 * 86_400)).toBe("10");
    expect(cardDays(9.94 * 86_400)).toBe("9.9");
    expect(cardDays(3600)).toBe("<0.1");
    expect(cardDays(0)).toBe("0.0");
    expect(cardDays(4 * 3600, 8 * 3600)).toBe("0.5");
  });

  test("links: keys from the value or the text, a card's link to itself ignored, other link types ignored", () => {
    const a = card("ABC-1", [
      hist(T0 - 5 * D, [
        { field: "Link", from: null, fromText: null, to: null, toText: "This issue is blocked by XYZ-7" },
        { field: "Link", from: null, fromText: null, to: "XYZ-8", toText: "This issue relates to XYZ-8" },
        link("ABC-1", true),
      ]),
    ]);
    expect([...linkHistories(a).keys()]).toEqual(["XYZ-7", "ABC-1"]);
    const r = blockedTime([a], opts([blocker("XYZ-7"), blocker("XYZ-8")]));
    expect(summary(r)).toEqual([["blocker", "XYZ-7", 5, ["ABC-1"]]]);
    // The link to itself is skipped, not taken for an unread blocker.
    expect(r.unknown.unread).toEqual([]);
    // Jira text in the text for agents is cleaned to one line, without escapes or column separators.
    const evil = blocker("XYZ-7");
    evil.summary = "Fix\x1b[2J | the\nthing";
    expect(blockedText([blockedTime([a], opts([evil]))])).toContain("| now In Progress: Fix the thing\n");
  });

  test("no cards: an empty table, and no history at all", () => {
    expect(blockedText([blockedTime([], opts())])).toContain("lines none\nunknown none\n");
    expect(blockedText([])).toBe("blocked none | no history was read (see the warnings)\n");
  });

  test("the report's line: the costliest cause, unread blockers, nothing when nothing was blocked", () => {
    const a = card("ABC-1", [hist(T0 - 3 * D, [flag(true)]), hist(T0 - 2 * D, [link("XYZ-9", true)])]);
    const top = blockedTop(blockedTime([a], opts()))!;
    expect(top).toEqual({
      top: {
        kind: "flagged",
        cause: "Flagged",
        text: "Flagged: 3.0 card-days while 1 card was flagged",
        seconds: 3 * 86_400,
        cards: 1,
      },
      unreadBlockers: 1,
    });
    const flow = { historyDays: 84, blocked: top } as ScopeFlow;
    expect(blockedLine(flow)).toBe(
      "most in the last 12w, from the history: Flagged: 3.0 card-days while 1 card was flagged (1 blocking issue outside the history not read here) · links Jira holds now not checked here; all causes: jiradiff blocked (MCP jira_blocked)",
    );
    expect(blockedLine({ ...flow, blocked: { ...top, unreadBlockers: 0 } })).toBe(
      "most in the last 12w, from the history: Flagged: 3.0 card-days while 1 card was flagged · links Jira holds now not checked here; all causes: jiradiff blocked (MCP jira_blocked)",
    );
    expect(blockedTop(blockedTime([card("ABC-2")], opts()))).toBeNull();
    // A sliver (under 0.1 card-days) is too little for the report's line; 0.1 is enough.
    const sliver = (m: number) => card("ABC-4", [hist(T0 - m * 60_000, [flag(true)])]);
    expect(blockedTop(blockedTime([sliver(60)], opts()))).toBeNull();
    expect(blockedTop(blockedTime([sliver(72)], opts()))?.top?.text).toBe(
      "Flagged: 0.1 card-days while 1 card was flagged",
    );
    // Only unread blockers: no costliest cause, but the line still says what was not read.
    const only = blockedTop(blockedTime([card("ABC-3", [hist(T0 - 2 * D, [link("XYZ-9", true)])])], opts()));
    expect(only).toEqual({ top: null, unreadBlockers: 1 });
    expect(blockedLine({ historyDays: 84, blocked: only } as ScopeFlow)).toBe(
      "1 blocking issue outside the history not read here · links Jira holds now not checked here; all causes: jiradiff blocked (MCP jira_blocked)",
    );
    expect(blockedLine({ historyDays: 84 } as ScopeFlow)).toBeNull();
  });

  test("a gap of no length still hides whether the card had started; a later one too; gaps outside the period are not listed", () => {
    // The reviewer's case: In Progress, Review, then at the same instant a change from Done, which
    // no change entered, to To Do. Whether the card had started is unknown: no work time.
    const zero = issue({
      key: "ABC-1",
      created: T0 - 72 * H,
      histories: [
        hist(T0 - 72 * H, [flag(true)]),
        hist(T0 - 48 * H, [statusItem("1", "2")]),
        hist(T0 - 24 * H, [statusItem("2", "3")]),
        hist(T0 - 24 * H, [statusItem("4", "1")]),
      ],
    });
    const p = { since: T0 - 24 * H, until: T0 + 24 * H };
    const r = blockedTime([zero], opts([], p));
    expect([r.workSeconds, r.lines, r.unknown.gaps]).toEqual([0, [], ["ABC-1"]]);
    // The same a minute later, with a gap of a minute.
    const later = {
      ...zero,
      histories: [...zero.histories.slice(0, 3), hist(T0 - 24 * H + 60_000, [statusItem("4", "1")])],
    };
    const rl = blockedTime([later], opts([], p));
    expect([rl.workSeconds, rl.lines, rl.unknown.gaps]).toEqual([0, [], ["ABC-1"]]);
    // A gap before the period is not listed.
    expect(blockedTime([zero], opts([], { since: T0, until: T0 + 24 * H })).unknown.gaps).toEqual([]);
  });

  test("unknown status categories never count: not as work, not as an open blocker", () => {
    // The card moves to a status the site does not list: work stops there.
    const a = card("ABC-1", [
      hist(T0 - 4 * D, [flag(true)]),
      hist(T0 - 2 * D, [{ ...statusItem("2", "2"), to: "99", toText: "Mystery" }]),
    ]);
    expect(summary(blockedTime([a], opts()))).toEqual([["flagged", "Flagged", 2, ["ABC-1"]]]);
    // A blocker in a status of unknown category is not counted as open, and not listed as unread (it was
    // read), but listed as of unknown category.
    const odd = issue({
      key: "XYZ-9",
      created: T0 - 40 * D,
      status: { id: "99", name: "Mystery", category: "unknown" },
      inScopeIds: [],
    });
    const b = card("ABC-2", [hist(T0 - 5 * D, [link("XYZ-9", true)])]);
    const r = blockedTime([b], opts([odd]));
    expect([r.lines, r.unknown.unread]).toEqual([[], []]);
    expect(r.unknown.unknownCategory).toEqual([{ blocker: "XYZ-9", cards: ["ABC-2"] }]);
    expect(blockedText([r])).toContain(
      "unknown 1 blocking issue in a status of unknown category, so whether open is unknown, not counted: XYZ-9 (1 card)\n",
    );
  });

  test("links: removed in the changelog but held now; unread blockers in the unknown lists; unread only when touching work", () => {
    // Recorded as added and removed, but Jira holds it now: re-added at a time the changelog does not show.
    const a = card("ABC-1", [hist(T0 - 6 * D, [link("XYZ-9", true)]), hist(T0 - 5 * D, [link("XYZ-9", false)])]);
    const r = blockedTime([a], opts([blocker("XYZ-9")], { currentLinks: new Map([["ABC-1", ["XYZ-9"]]]) }));
    expect(summary(r)).toEqual([["blocker", "XYZ-9", 1, ["ABC-1"]]]);
    expect(r.unknown.sinceUnknown).toEqual([{ issueKey: "ABC-1", blocker: "XYZ-9" }]);
    // A blocker that could not be read: its unknown-start and unknown-end links are still listed.
    const b = card("ABC-2", [hist(T0 - 3 * D, [link("NOPE-1", false)])]);
    const c = card("ABC-3", [hist(T0 - 3 * D, [link("NOPE-2", true)])]);
    const u = blockedTime([b, c], opts([], { currentLinks: new Map() }));
    expect(u.unknown.sinceUnknown).toEqual([{ issueKey: "ABC-2", blocker: "NOPE-1" }]);
    expect(u.unknown.endUnknown).toEqual([{ issueKey: "ABC-3", blocker: "NOPE-2" }]);
    // Unread only when the link touched work time: linked and unlinked before the start, or for no time at all.
    const before = card("ABC-4", [
      hist(T0 - 25 * D, [link("NOPE-3", true)]),
      hist(T0 - 22 * D, [link("NOPE-3", false)]),
    ]);
    const instant = card("ABC-5", [
      hist(T0 - 2 * D, [link("NOPE-4", true)]),
      hist(T0 - 2 * D, [link("NOPE-4", false)]),
    ]);
    expect(blockedTime([before, instant], opts()).unknown.unread).toEqual([]);
    // A key in lower case is the same issue.
    const lower = card("ABC-6", [hist(T0 - 2 * D, [{ ...link("XYZ-9", true), to: "xyz-9" }])]);
    expect(summary(blockedTime([lower], opts([blocker("XYZ-9")])))).toEqual([["blocker", "XYZ-9", 2, ["ABC-6"]]]);
  });

  test("Jira's current links: the inward and the outward 'is blocked by' side", () => {
    const type = (inward: string, outward: string) => ({ name: "t", inward, outward });
    expect(
      blockedByKeys([
        { type: type("is blocked by", "blocks"), inwardIssue: { key: "abc-1" } },
        { type: type("blocks", "is blocked by"), outwardIssue: { key: "ABC-2" } },
        { type: type("is blocked by", "blocks"), outwardIssue: { key: "ABC-3" } },
        { type: type("relates to", "relates to"), inwardIssue: { key: "ABC-4" } },
      ]),
    ).toEqual(["ABC-1", "ABC-2"]);
    expect(blockedByKeys(undefined)).toEqual([]);
  });

  test("keys: five shown, then the rest counted; the capped-history note", () => {
    expect(keysText(["A-1", "A-2", "A-3", "A-4", "A-5", "A-6"])).toBe("A-1, A-2, A-3, A-4, A-5 and 1 more");
    expect(keysText(["A-1", "A-2", "A-3", "A-4", "A-5"])).toBe("A-1, A-2, A-3, A-4, A-5");
    const b = blockedTime([], opts([], { truncated: true }));
    expect(blockedNotes(b)).toContain("history cut at --history-max: older cards are missing");
    expect(blockedNotes(blockedTime([], opts()))).not.toContain(
      "history cut at --history-max: older cards are missing",
    );
  });

  test("Jira text is cleaned in the text, the terminal and the page", () => {
    const evil = "On Hold\x1b[2J\x07 <img src=x>";
    const evilItem = (from: string, to: string): ChangeItem => ({
      ...statusItem(from, to),
      toText: to === "5" ? evil : statusItem(from, to).toText,
    });
    const a = card("ABC-1\x1b[31m", [hist(T0 - 2 * D, [evilItem("2", "5")])]);
    const st = new Map(statuses);
    st.set("5", { id: "5", name: evil, category: "indeterminate" });
    const r = blockedTime([a], opts([], { statuses: st }));
    expect(r.lines[0]!.cause).toBe(evil); // raw in the model and the JSON
    for (const out of [blockedText([r]), blockedView([r], new Painter("none"), { width: 100 }).join("\n")]) {
      expect(out).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f]/);
      expect(out).toContain("Status On Hold");
    }
    const page = renderBlockedPage([r]);
    expect(page).not.toContain("<img");
    expect(page).not.toMatch(/[\x07\x1b]/);
    expect(page).toContain("Status On Hold &lt;img src=x&gt;");
  });

  test("the report uses the window's cards as blockers, with no other read", () => {
    const blk = issue({ id: "9", key: "XYZ-9", created: T0 - 40 * D, inScopeIds: ["board:1"] });
    const a = card("ABC-1", [hist(T0 - 2 * D, [link("XYZ-9", true)])]);
    const ctx = context({ since: T0 - D, until: T0 });
    const history = [
      { scopeId: BOARD.id, since: T0 - 14 * D, until: T0, issues: [a], truncated: false, issuesRead: 1, requests: 0 },
    ];
    const r = buildReport({
      site: "x",
      mode: "net",
      ctx,
      issues: [blk],
      warnings: [],
      fields: { include: null, exclude: [] },
      now: T0,
      history,
    });
    expect(r.flow![0]!.blocked).toEqual({
      top: {
        kind: "blocker",
        cause: "XYZ-9",
        text: "XYZ-9 open: 2.0 card-days while 1 card was linked as blocked by it",
        seconds: 2 * 86_400,
        cards: 1,
      },
      unreadBlockers: 0,
    });
  });
});
