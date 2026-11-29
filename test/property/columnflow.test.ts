// Properties of cards per column per day (src/columnflow.ts), on generated changelogs.

import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { chartDays, columnFlow } from "../../src/columnflow.ts";
import type { ChangeHistory, IssueRecord } from "../../src/types.ts";
import { BOARD, H, hist, issue, STATUSES, statusItem, T0 } from "../helpers.ts";
import { settings } from "./settings.ts";

const STATUS_IDS = ["1", "2", "3", "4", "5", "6"];
const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const D = 24 * H;

/**
 * Up to 8 cards with up to 8 status changes each (some with gaps) around a 20-day history; some are
 * created exactly at `midnight` (the chart's first), where a card is in the start count and is no arrival.
 */
function drawCards(tc: hegel.TestCase, midnight: number | undefined): IssueRecord[] {
  const n = tc.draw(gs.integers({ minValue: 0, maxValue: 8 }));
  return Array.from({ length: n }, (_, k) => {
    let at = T0 - 30 * D + tc.draw(gs.integers({ minValue: 0, maxValue: 25 * D }));
    const atMidnight = midnight !== undefined && tc.draw(gs.weightedBooleans(0.2));
    if (atMidnight) at = midnight + tc.draw(gs.integers({ minValue: 0, maxValue: 2 * D }));
    const created = atMidnight ? midnight : at - tc.draw(gs.integers({ minValue: 0, maxValue: 3 * D }));
    let cur = tc.draw(gs.sampledFrom(STATUS_IDS));
    const first = cur;
    const histories: ChangeHistory[] = [];
    const m = tc.draw(gs.integers({ minValue: 0, maxValue: 8 }));
    for (let i = 0; i < m; i++) {
      // Often whole hours, so that changes fall exactly on midnights.
      at += tc.draw(
        gs.oneOf(
          gs.integers({ minValue: 0, maxValue: 8 }).map((h) => h * 6 * H),
          gs.integers({ minValue: 1, maxValue: 3 * D }),
        ),
      );
      const from = tc.draw(gs.weightedBooleans(0.1)) ? tc.draw(gs.sampledFrom(STATUS_IDS)) : cur;
      cur = tc.draw(gs.sampledFrom(STATUS_IDS));
      histories.push(hist(at, [statusItem(from, cur)]));
    }
    return issue({ id: String(k), key: `ABC-${k}`, created, histories, status: statuses.get(m ? cur : first)! });
  });
}

test("each known day's count is the day before plus arrivals minus departures; counts are never negative", () =>
  hegel.test((tc) => {
    const tz = tc.draw(gs.sampledFrom(["UTC", "Pacific/Auckland", "America/New_York", "Asia/Kolkata"]));
    const truncated = tc.draw(gs.weightedBooleans(0.2));
    const until = T0 + tc.draw(gs.integers({ minValue: -5 * D, maxValue: 2 * D }));
    const historySince = T0 - 20 * D + tc.draw(gs.integers({ minValue: 0, maxValue: 2 * D }));
    const cards = drawCards(tc, chartDays(historySince, until, tz)[0]?.start);
    const f = columnFlow(cards, {
      scopeId: "board:1",
      columns: tc.draw(gs.booleans()) ? BOARD.columns : undefined,
      statuses,
      historySince,
      until,
      timezone: tz,
      truncated,
      ...(truncated ? { completeSince: T0 - tc.draw(gs.integers({ minValue: 0, maxValue: 25 * D })) } : {}),
    });
    for (let d = 1; d < f.days.length; d++) expect(f.days[d]!.start).toBe(f.days[d - 1]!.end);
    for (const c of f.columns) {
      if (!c.counted) expect(c.counts.every((x) => x === null)).toBe(true);
      c.counts.forEach((v, d) => {
        if (v !== null) expect(v).toBeGreaterThanOrEqual(0);
        const prev = d ? c.counts[d - 1] : c.startCount;
        const [a, l] = [c.arrived[d], c.left[d]];
        if (v === null || prev === null || prev === undefined || a === null || l === null) return;
        expect(v).toBe(prev + a! - l!);
      });
    }
    // A cut history keeps no count.
    if (truncated) expect(f.columns.every((c) => c.counts.every((x) => x === null))).toBe(true);
  }, settings(500)));
