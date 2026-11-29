// Properties of the card explanation (src/explain.ts), on generated changelogs.

import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { explainCard, MAIN_SHARE, type Span } from "../../src/explain.ts";
import { baseline } from "../../src/flow.ts";
import { cardTimeline } from "../../src/render/timeline.ts";
import type { ChangeHistory, ChangeItem } from "../../src/types.ts";
import { BOARD, H, hist, human, issue, item, STATUSES, statusItem, T0 } from "../helpers.ts";
import { settings } from "./settings.ts";

const STATUS_IDS = ["1", "2", "3", "4", "5", "6"]; // "5" is Blocked; "4" and "6" are done; "6" is on no column
const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const people = [human("Ann"), human("Bob")];

test("explanation: spans never overlap and lie in the cycle; condition totals fit the elapsed time; shares match totals", () =>
  hegel.test((tc) => {
    const n = tc.draw(gs.integers({ minValue: 0, maxValue: 14 }));
    const created = tc.draw(gs.oneOf(gs.just(T0), gs.just(0)));
    let at = T0;
    let status = tc.draw(gs.sampledFrom(STATUS_IDS));
    const first = status;
    let flagged = false;
    let assignee: string | null = tc.draw(gs.sampledFrom([null, "Ann"]));
    const links = new Set<string>();
    const histories: ChangeHistory[] = [];
    for (let i = 0; i < n; i++) {
      at += tc.draw(gs.oneOf(gs.just(0), gs.integers({ minValue: 1, maxValue: 4 * 24 * H })));
      const kind = tc.draw(gs.sampledFrom(["status", "status", "flag", "assignee", "link"] as const));
      let it: ChangeItem;
      if (kind === "status") {
        const skip = tc.draw(gs.weightedBooleans(0.1)); // a gap in the changelog
        const from = skip ? tc.draw(gs.sampledFrom(STATUS_IDS)) : status;
        status = tc.draw(gs.sampledFrom(STATUS_IDS));
        it = statusItem(from, status);
      } else if (kind === "flag") {
        flagged = !flagged;
        it = item("Flagged", flagged ? null : "Impediment", flagged ? "Impediment" : null);
      } else if (kind === "assignee") {
        const to = tc.draw(gs.sampledFrom([null, "Ann", "Bob"]));
        it = item("assignee", assignee, to);
        assignee = to;
      } else {
        const key = tc.draw(gs.sampledFrom(["X-1", "X-2"]));
        const text = `This issue is blocked by ${key}`;
        const add = !links.has(key);
        if (add) links.add(key);
        else links.delete(key);
        it = add
          ? { field: "Link", from: null, fromText: null, to: key, toText: text }
          : { field: "Link", from: key, fromText: text, to: null, toText: null };
      }
      histories.push(hist(at, [it], tc.draw(gs.sampledFrom(people))));
    }
    const until = at + tc.draw(gs.integers({ minValue: 0, maxValue: 3 * 24 * H }));
    const columns = tc.draw(gs.booleans()) ? BOARD.columns : undefined;
    const card = issue({ created, histories, assignee, status: statuses.get(n ? status : first)! });
    const b = baseline([], BOARD, until, { statuses, since: until - 7 * 24 * H });
    const e = explainCard(card, b, columns, until, statuses);

    const from = e.cycle.from ?? Number.NEGATIVE_INFINITY;
    const inCycle = ([s, end]: Span): void => {
      expect(s).toBeLessThanOrEqual(end);
      expect(s).toBeGreaterThanOrEqual(from);
      expect(end).toBeLessThanOrEqual(until);
    };
    // Column spans: one card is in one column at a time.
    const spans = e.columns.flatMap((c) => c.spans).sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    spans.forEach((s, i) => {
      inCycle(s);
      if (i > 0) expect(s[0]).toBeGreaterThanOrEqual(spans[i - 1]![1]);
    });
    const shares = e.columns.reduce((sum, c) => sum + (c.share ?? 0), 0);
    expect(shares).toBeLessThanOrEqual(1 + 1e-9);

    // The elapsed time lies in the cycle.
    if (e.cycle.elapsedFrom !== null) {
      expect(e.cycle.elapsedFrom).toBeGreaterThanOrEqual(from);
      expect(e.cycle.elapsedFrom + e.cycle.elapsedSeconds * 1000).toBeLessThanOrEqual(until);
    } else expect(e.cycle.elapsedSeconds).toBe(0);

    for (const c of e.conditions) {
      c.periods.forEach((p, i) => {
        inCycle(p.span);
        if (i > 0) expect(p.span[0]).toBeGreaterThanOrEqual(c.periods[i - 1]!.span[1]);
        if (p.setAt !== null) expect(p.span[0]).toBeGreaterThanOrEqual(p.setAt);
        if (p.clearedAt !== null) expect(p.span[1]).toBeLessThanOrEqual(p.clearedAt);
      });
      expect(c.seconds).toBe(c.periods.reduce((sum, p) => sum + p.seconds, 0));
      expect(c.seconds).toBeLessThanOrEqual(e.cycle.elapsedSeconds);
      if (e.cycle.elapsedSeconds === 0) expect(c.share).toBeNull();
      else expect(c.share! * e.cycle.elapsedSeconds).toBeCloseTo(c.seconds, 6);
    }
    // The drawn timeline: visits and gaps in time order cover the axis exactly once.
    const tl = cardTimeline(e);
    if (tl) {
      const parts = [...tl.visits, ...tl.gaps].sort((x, y) => x.start - y.start);
      let cursor = tl.from;
      for (const part of parts) {
        expect(part.start).toBe(cursor);
        expect(part.end).toBeGreaterThanOrEqual(part.start);
        cursor = part.end;
      }
      expect(cursor).toBe(tl.to);
    } else expect(spans).toEqual([]);

    // The main condition covers at least 40% and is the largest; without one, none does.
    const top = Math.max(0, ...e.conditions.map((c) => c.seconds));
    if (e.main?.kind === "condition") {
      expect(e.main.seconds).toBe(top);
      expect(e.main.seconds).toBeGreaterThanOrEqual(MAIN_SHARE * e.cycle.elapsedSeconds);
    } else if (e.cycle.elapsedSeconds > 0) expect(top).toBeLessThan(MAIN_SHARE * e.cycle.elapsedSeconds);
  }, settings(1000)));
