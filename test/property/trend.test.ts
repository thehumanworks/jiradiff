// Properties of the window comparison (src/trend.ts), on generated changelogs.

import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { countRework, reworkEvents, scopeRework } from "../../src/rework.ts";
import { cardEvents, countWindow, scopeTrend } from "../../src/trend.ts";
import type { ChangeHistory, IssueRecord } from "../../src/types.ts";
import { BOARD, H, hist, issue, STATUSES, statusItem, T0 } from "../helpers.ts";
import { settings } from "./settings.ts";

const STATUS_IDS = ["1", "2", "3", "4", "5", "6"];
const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const D = 24 * H;

/** Up to 8 cards with up to 8 status changes each (some with gaps) over the 30 days before T0. */
function drawCards(tc: hegel.TestCase): IssueRecord[] {
  const n = tc.draw(gs.integers({ minValue: 0, maxValue: 8 }));
  return Array.from({ length: n }, (_, k) => {
    let at = T0 - 30 * D + tc.draw(gs.integers({ minValue: 0, maxValue: 10 * D }));
    const created = at - tc.draw(gs.integers({ minValue: 0, maxValue: 3 * D }));
    let cur = tc.draw(gs.sampledFrom(STATUS_IDS));
    const first = cur;
    const histories: ChangeHistory[] = [];
    const m = tc.draw(gs.integers({ minValue: 0, maxValue: 8 }));
    for (let i = 0; i < m; i++) {
      // Often a whole number of hours, so that changes fall exactly on window boundaries.
      at += tc.draw(
        gs.oneOf(
          gs.integers({ minValue: 0, maxValue: 6 }).map((h) => h * 12 * H),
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

test("windows end to end partition the time: per-window counts sum to the total, a boundary counts once", () =>
  hegel.test((tc) => {
    const cards = drawCards(tc);
    const board = tc.draw(gs.booleans());
    const until = T0 + tc.draw(gs.integers({ minValue: 0, maxValue: 4 })) * 12 * H;
    const length = tc.draw(gs.integers({ minValue: 1, maxValue: 6 })) * 12 * H;
    const n = tc.draw(gs.integers({ minValue: 1, maxValue: 8 }));
    const ev = cards.map((c) => cardEvents(c, board ? BOARD.columns : undefined, until, statuses));
    const parts = Array.from({ length: n }, (_, k) => countWindow(ev, until - (k + 1) * length, until - k * length));
    const whole = countWindow(ev, until - n * length, until);
    for (const key of ["done", "reopened", "movedBack", "started"] as const) {
      expect(parts.reduce((s, w) => s + w[key], 0)).toBe(whole[key]);
    }
    for (const e of ev) {
      for (const d of e.done) if (typeof d.cycleSeconds === "number") expect(d.cycleSeconds).toBeGreaterThanOrEqual(0);
    }
  }, settings(500)));

test("shifting every time shifts the windows and changes nothing else", () =>
  hegel.test((tc) => {
    const cards = drawCards(tc);
    const shift = tc.draw(gs.integers({ minValue: -400, maxValue: 400 })) * 37 * 60_000;
    const moved = cards.map((c) => ({
      ...c,
      created: c.created + shift,
      histories: c.histories.map((h) => ({ ...h, at: h.at + shift })),
    }));
    const length = tc.draw(gs.sampledFrom([D, 2 * D, 7 * D]));
    const o = { since: T0 - length, until: T0, historySince: T0 - 12 * 7 * D, truncated: false, statuses };
    const plus = (t: number): number => t + shift;
    const a = scopeTrend(cards, BOARD.columns, o);
    const b = scopeTrend(moved, BOARD.columns, {
      ...o,
      since: plus(o.since),
      until: plus(o.until),
      historySince: plus(o.historySince),
    });
    const strip = (t: typeof a) => JSON.stringify(t, (k, v) => (k === "since" || k === "until" ? undefined : v));
    expect(strip(b)).toBe(strip(a));
    expect(b.earlier.map((w) => w.until - shift)).toEqual(a.earlier.map((w) => w.until));
  }, settings(300)));

test("rework: cards back never exceed cards out, nor the moves back that Compared with before counts; reopened cards match its reopenings", () =>
  hegel.test((tc) => {
    const cards = drawCards(tc);
    const until = T0 + tc.draw(gs.integers({ minValue: 0, maxValue: 4 })) * 12 * H;
    const length = tc.draw(gs.integers({ minValue: 1, maxValue: 6 })) * 12 * H;
    const ev = cards.map((c) => cardEvents(c, BOARD.columns, until, statuses));
    const rw = cards.map((c) => reworkEvents(c, BOARD.columns, until, statuses));
    const w = countRework(rw, until - length, until, ["In Progress", "Review"]);
    const t = countWindow(ev, until - length, until);
    if (w.columns === null) return; // a gap may hide a move: unknown
    const back = rw.flatMap((c) => c.out.filter((o) => o.back && o.at > until - length && o.at <= until));
    for (const c of w.columns) expect(c.count).toBeLessThanOrEqual(c.of);
    expect(w.columns.reduce((n, c) => n + c.count, 0)).toBeLessThanOrEqual(back.length);
    expect(back.length).toBeLessThanOrEqual(t.movedBack);
    // Reopened: the cards whose reopenings Compared with before counts in the same window, each once.
    const inside = (x: number): boolean => x > until - length && x <= until;
    expect(w.reopened!.count).toBe(ev.filter((e) => e.reopened.some(inside)).length);
    expect(w.reopened!.count).toBeLessThanOrEqual(Math.min(w.reopened!.of, t.reopened));
    // The report's rows agree with the window counts.
    const trend = scopeTrend(cards, BOARD.columns, {
      since: until - length,
      until,
      historySince: until - 12 * 7 * D,
      truncated: false,
      statuses,
    });
    const r = scopeRework(cards, BOARD.columns, trend, statuses);
    for (const c of w.columns) {
      const row = r.columns.find((x) => x.column === c.column)!;
      expect([row.count, row.of, row.cards.length]).toEqual([c.count, c.of, c.count]);
    }
  }, settings(500)));
