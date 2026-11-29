// Properties of unplanned work (src/unplanned.ts) over random changelogs, some with gaps.

import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { cardEvents, countWindow, scopeTrend } from "../../src/trend.ts";
import type { ChangeHistory, IssueRecord } from "../../src/types.ts";
import { countUnplanned, scopeUnplanned, startEvents } from "../../src/unplanned.ts";
import { CALENDAR } from "../../src/workingtime.ts";
import { BOARD, H, hist, human, issue, STATUSES, statusItem, T0 } from "../helpers.ts";
import { settings } from "./settings.ts";

const STATUS_IDS = ["1", "2", "3", "4", "5", "6"];
const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const D = 24 * H;

/** Up to 8 cards, created up to 3 days before their first change, with up to 6 status changes each (some with gaps). */
function drawCards(tc: hegel.TestCase): IssueRecord[] {
  const n = tc.draw(gs.integers({ minValue: 0, maxValue: 8 }));
  return Array.from({ length: n }, (_, k) => {
    let at = T0 - 6 * D + tc.draw(gs.integers({ minValue: 0, maxValue: 6 * D }));
    const created = at - tc.draw(gs.oneOf(gs.just(0), gs.integers({ minValue: 0, maxValue: 3 * D })));
    let cur = tc.draw(gs.sampledFrom(STATUS_IDS));
    const first = cur;
    const histories: ChangeHistory[] = [];
    const m = tc.draw(gs.integers({ minValue: 0, maxValue: 6 }));
    for (let i = 0; i < m; i++) {
      if (i)
        at += tc.draw(
          gs.oneOf(
            gs.integers({ minValue: 0, maxValue: 4 }).map((h) => h * 12 * H),
            gs.integers({ minValue: 1, maxValue: 2 * D }),
          ),
        );
      const from = tc.draw(gs.weightedBooleans(0.1)) ? tc.draw(gs.sampledFrom(STATUS_IDS)) : cur;
      cur = tc.draw(gs.sampledFrom(STATUS_IDS));
      histories.push(hist(at, [statusItem(from, cur)], human(tc.draw(gs.sampledFrom(["Ann", "Bob"])))));
    }
    return issue({
      id: String(k),
      key: `ABC-${k}`,
      created,
      histories,
      reporter: human("Ann"),
      status: statuses.get(m ? cur : first)!,
    });
  });
}

test("unplanned: candidates are cards started in the window, first started there within a day of creation; end-to-end windows add up", () =>
  hegel.test((tc) => {
    const cards = drawCards(tc);
    const until = T0 + tc.draw(gs.integers({ minValue: 0, maxValue: 4 })) * 12 * H;
    const length = tc.draw(gs.integers({ minValue: 1, maxValue: 4 })) * 12 * H;
    const n = tc.draw(gs.integers({ minValue: 1, maxValue: 6 }));
    const ev = cards.map((c) => startEvents(c, BOARD.columns, until, statuses));
    const parts = Array.from({ length: n }, (_, k) =>
      countUnplanned(ev, until - (k + 1) * length, until - k * length, CALENDAR),
    );
    const whole = countUnplanned(ev, until - n * length, until, CALENDAR);
    const trend = cards.map((c) => cardEvents(c, BOARD.columns, until, statuses));
    for (const w of [...parts, whole]) {
      if (w.count === null) continue; // a gap may hide a start: unknown
      expect(w.count).toBeLessThanOrEqual(w.of!);
      // Of: each card once, so never more than the starts Compared with before counts.
      expect(w.of!).toBeLessThanOrEqual(countWindow(trend, w.since, w.until).started);
    }
    // A card's first start is in one window only: the parts add up to the whole.
    if (whole.count !== null && parts.every((w) => w.count !== null))
      expect(parts.reduce((s, w) => s + w.count!, 0)).toBe(whole.count);
    // The report's row agrees with the counts, and each candidate with the definition.
    const t = scopeTrend(cards, BOARD.columns, {
      since: until - length,
      until,
      historySince: until - 12 * 7 * D,
      truncated: false,
      statuses,
    });
    const u = scopeUnplanned(cards, BOARD.columns, t, { statuses, priorityOrder: ["1", "2", "3"] });
    const now = parts[0]!;
    if (now.count !== null)
      expect({ count: u.count, of: u.of, gap: u.gapCards }).toEqual({ count: now.count, of: now.of!, gap: undefined });
    else expect(u.gapCards?.length).toBeGreaterThan(0);
    // Never dropped: a card whose first visible move into In Progress is in the window, within a
    // day of its creation, is a candidate or names the window unknown.
    for (const e of ev)
      if (
        e.visible !== undefined &&
        e.visible > until - length &&
        e.visible <= until &&
        e.visible - e.issue.created <= D
      )
        expect([...u.cards.map((c) => c.issueKey), ...(u.gapCards ?? [])]).toContain(e.issue.key);
    for (const c of u.cards) {
      expect(c.startedAt).toBeGreaterThan(until - length);
      expect(c.startedAt).toBeLessThanOrEqual(until);
      expect(c.delaySeconds).toBeGreaterThanOrEqual(0);
      expect(c.delaySeconds).toBeLessThanOrEqual(86_400);
      expect(c.judgement).toBe(c.planned.length ? "ambiguous" : "clear");
      // Started in the window by Compared with before's rule too.
      const e = trend[cards.findIndex((x) => x.key === c.issueKey)]!;
      expect(e.started).toContain(c.startedAt);
    }
  }, settings(500)));
