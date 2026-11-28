// Properties of the changelog replay (src/diff.ts): the net change per field in a window, checked
// against a model that replays generated changelogs forwards and reads each field's value at a time.

import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { diffIssue, type FieldChange, type IssueDiff } from "../../src/diff.ts";
import type { ChangeHistory, ChangeItem } from "../../src/types.ts";
import { H, STATUSES, T0, context, hist, issue, statusItem } from "../helpers.ts";
import { settings } from "./settings.ts";

const SINCE = T0;
const UNTIL = T0 + 24 * H;
const PEOPLE = ["ann", "bob", "cy", null];
const LINKS = ["ABC-2", "ABC-3", "ABC-4", "ABC-5"];
const linkText = (k: string): string => `This issue blocks ${k}`;
const person = (id: string | null): string | null => (id === null ? null : id[0]!.toUpperCase() + id.slice(1));

interface Model {
  histories: ChangeHistory[];
  /** The values after each history, oldest first, starting with the values before the first one. */
  states: Array<{ at: number; status: string; assignee: string | null; links: Set<string> }>;
}

/** Status, assignee and link changes that follow on from each other, before, inside and after the window. */
function drawChangelog(tc: hegel.TestCase): Model {
  const n = tc.draw(gs.integers({ minValue: 0, maxValue: 14 }));
  // Times on the window's edges matter: a change at `since` is before the window, one at `until` inside it.
  const time = gs.oneOf(
    gs.sampledFrom([SINCE, UNTIL, SINCE + 1, UNTIL + 1]),
    gs.integers({ minValue: SINCE - 12 * H, maxValue: UNTIL + 12 * H }),
  );
  const times = tc.draw(gs.arrays(time, { minSize: n, maxSize: n })).sort((a, b) => a - b);
  let cur = {
    at: -Infinity,
    status: tc.draw(gs.sampledFrom(STATUSES.map((s) => s.id))),
    assignee: tc.draw(gs.sampledFrom(PEOPLE)),
    links: new Set(tc.draw(gs.subsequences(LINKS))),
  };
  const states = [cur];
  const histories: ChangeHistory[] = [];
  for (const at of times) {
    const next = { ...cur, at, links: new Set(cur.links) };
    const items: ChangeItem[] = [];
    for (const field of tc.draw(gs.subsequences(["status", "assignee", "link"], { minSize: 1 }))) {
      if (field === "status") {
        next.status = tc.draw(gs.sampledFrom(STATUSES.map((s) => s.id)));
        items.push(statusItem(cur.status, next.status));
      } else if (field === "assignee") {
        next.assignee = tc.draw(gs.sampledFrom(PEOPLE));
        items.push({
          field: "assignee",
          fieldId: "assignee",
          from: cur.assignee,
          fromText: person(cur.assignee),
          to: next.assignee,
          toText: person(next.assignee),
        });
      } else {
        // One item adds or removes a link; Jira's changelog has no item that does both.
        const k = tc.draw(gs.sampledFrom(LINKS));
        const had = next.links.has(k);
        if (had) next.links.delete(k);
        else next.links.add(k);
        items.push({
          field: "Link",
          from: had ? k : null,
          fromText: had ? linkText(k) : null,
          to: had ? null : k,
          toText: had ? null : linkText(k),
        });
      }
    }
    histories.push(hist(at, items));
    cur = next;
    states.push(cur);
  }
  return { histories, states };
}

/** The values at time `t`: after every change at or before it. */
const at = (m: Model, t: number): Model["states"][number] => m.states.filter((s) => s.at <= t).pop()!;

function diffOf(m: Model, since: number, until: number): IssueDiff | null {
  const now = m.states[m.states.length - 1]!;
  const rec = issue({
    histories: m.histories,
    status: STATUSES.find((s) => s.id === now.status)!,
    assignee: person(now.assignee),
  });
  return diffIssue(rec, context({ since, until, showReverted: true }));
}

const field = (d: IssueDiff | null, name: string): FieldChange | undefined => d?.changes.find((c) => c.field === name);
const sorted = (xs: Iterable<string>): string[] => [...xs].sort();

test("net change per field: the values at the start and the end of the window", () =>
  hegel.test((tc) => {
    const m = drawChangelog(tc);
    const d = diffOf(m, SINCE, UNTIL);
    const inWindow = m.histories.filter((h) => h.at > SINCE && h.at <= UNTIL);
    expect(d === null).toBe(inWindow.length === 0);
    if (!d) return;
    const start = at(m, SINCE);
    const end = at(m, UNTIL);
    // Where the issue stood at the end of the window, undoing changes made after it.
    expect(d.statusId).toBe(end.status);
    expect(d.assignee).toBe(person(end.assignee));

    const count = (f: string): number => inWindow.flatMap((h) => h.items).filter((i) => i.field === f).length;
    const status = field(d, "Status");
    expect(status?.count ?? 0).toBe(count("status"));
    if (status) {
      expect<unknown[]>([status.fromId, status.toId, status.reverted]).toEqual([
        start.status,
        end.status,
        start.status === end.status,
      ]);
      if (status.path) expect<unknown[]>([status.path[0], status.path.at(-1)]).toEqual([status.from, status.to]);
      expect(status.steps?.length).toBe(status.count);
    }
    const assignee = field(d, "Assignee");
    expect(assignee?.count ?? 0).toBe(count("assignee"));
    if (assignee)
      expect<unknown[]>([assignee.fromId, assignee.toId, assignee.reverted]).toEqual([
        start.assignee,
        end.assignee,
        start.assignee === end.assignee,
      ]);
    const link = field(d, "Link");
    expect(link?.count ?? 0).toBe(count("Link"));
    if (link) {
      expect(sorted(link.added!)).toEqual(sorted([...end.links].filter((k) => !start.links.has(k)).map(linkText)));
      expect(sorted(link.removed!)).toEqual(sorted([...start.links].filter((k) => !end.links.has(k)).map(linkText)));
      expect(link.reverted).toBe(sorted(start.links).join() === sorted(end.links).join());
    }
  }, settings(300)));

test("net change per field: two halves of a window compose to the whole", () =>
  hegel.test((tc) => {
    const m = drawChangelog(tc);
    const mid = tc.draw(
      gs.oneOf(
        gs.sampledFrom([SINCE + 1, ...m.histories.map((h) => h.at)]),
        gs.integers({ minValue: SINCE + 1, maxValue: UNTIL - 1 }),
      ),
    );
    tc.assume(mid > SINCE && mid < UNTIL);
    const [whole, first, second] = [diffOf(m, SINCE, UNTIL), diffOf(m, SINCE, mid), diffOf(m, mid, UNTIL)];
    for (const name of ["Status", "Assignee"]) {
      const [w, a, b] = [field(whole, name), field(first, name), field(second, name)];
      expect(w === undefined).toBe(a === undefined && b === undefined);
      if (!w) continue;
      expect(w.fromId).toBe((a ?? b)!.fromId);
      expect(w.toId).toBe((b ?? a)!.toId);
      expect(w.count).toBe((a?.count ?? 0) + (b?.count ?? 0));
    }
    const [w, a, b] = [field(whole, "Link"), field(first, "Link"), field(second, "Link")];
    if (w) {
      const minus = (xs: string[] = [], ys: string[] = []): string[] => xs.filter((x) => !ys.includes(x));
      expect(sorted(w.added!)).toEqual(sorted([...minus(a?.added, b?.removed), ...minus(b?.added, a?.removed)]));
      expect(sorted(w.removed!)).toEqual(sorted([...minus(a?.removed, b?.added), ...minus(b?.removed, a?.added)]));
    }
  }, settings(200)));
