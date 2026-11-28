// Properties of time in status and column (src/timeinstatus.ts), on generated changelogs.

import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { statusSteps } from "../../src/timeinstatus.ts";
import type { ChangeHistory } from "../../src/types.ts";
import { BOARD, T0, hist, item, statusItem } from "../helpers.ts";
import { settings } from "./settings.ts";

const STATUS_IDS = ["1", "2", "3", "4", "5", "6"]; // "2" and "5" share a column; "6" is on none
const columnOf = (id: string): string | null => BOARD.columns!.find((c) => c.statusIds.includes(id))?.name ?? null;

interface Log {
  histories: ChangeHistory[];
  created: number | null;
  /** Per status change: whether it leaves a status other than the one the previous change entered. */
  gap: boolean[];
}

/** Up to two hours, in minutes plus milliseconds: creation offsets and most steps share this scale. */
const minutes = gs
  .tuples(gs.integers({ minValue: 0, maxValue: 120 }), gs.integers({ minValue: 0, maxValue: 999 }))
  .map(([m, ms]) => m * 60_000 + ms);

/** A changelog of status changes at non-decreasing millisecond times, sometimes with gaps. */
function drawLog(tc: hegel.TestCase): Log {
  const n = tc.draw(gs.integers({ minValue: 1, maxValue: 12 }));
  // Usually the creation time; sometimes unknown, or later than the first changes (seen in imported issues).
  const created = tc.draw(
    gs.oneOf(
      gs.just(T0),
      gs.sampledFrom([null, 0]),
      minutes.map((m) => T0 + m),
    ),
  );
  let at = T0;
  let cur = tc.draw(gs.sampledFrom(STATUS_IDS));
  const histories: ChangeHistory[] = [];
  const gap: boolean[] = [];
  for (let i = 0; i < n; i++) {
    // Equal times happen: Jira automation often moves an issue twice in the same millisecond.
    at += tc.draw(gs.oneOf(gs.just(0), minutes, gs.integers({ minValue: 1, maxValue: 3 * 86_400_000 })));
    const skip = i > 0 && tc.draw(gs.weightedBooleans(0.15));
    const from = skip ? tc.draw(gs.sampledFrom(STATUS_IDS.filter((s) => s !== cur))) : cur;
    const to = tc.draw(gs.sampledFrom(STATUS_IDS));
    const extra = tc.draw(gs.booleans()) ? [item("assignee", "ann", "bob")] : [];
    histories.push(hist(at, [...extra, statusItem(from, to)]));
    gap.push(skip);
    cur = to;
  }
  return { histories, created, gap };
}

test("time in status: no negative or guessed durations, and the times add up", () =>
  hegel.test((tc) => {
    const { histories, created, gap } = drawLog(tc);
    const steps = statusSteps(histories, created, BOARD.columns);
    expect(steps.length).toBe(histories.length);
    const startKnown = created !== null && created > 0 && created <= histories[0]!.at;
    steps.forEach((s, i) => {
      // Unknown exactly when the changelog has a gap here, or for the first step, when the creation time is unusable.
      expect(s.seconds === null).toBe(gap[i]! || (i === 0 && !startKnown));
      if (s.seconds === null) {
        expect(s.enteredAt).toBeNull();
      } else {
        expect(s.enteredAt).toBe(i === 0 ? created! : steps[i - 1]!.at);
        expect(s.seconds).toBeGreaterThanOrEqual(0);
        expect(s.seconds).toBe(Math.floor((s.at - s.enteredAt!) / 1000));
      }
    });
    // Without gaps, the time spent in each status covers creation to the last change, exactly.
    if (startKnown && !gap.includes(true)) {
      const ms = steps.reduce((sum, s) => sum + (s.at - s.enteredAt!), 0);
      expect(ms).toBe(steps[steps.length - 1]!.at - created!);
    }
  }, settings(1000)));

test("time in column: the unbroken time across the statuses of the column", () =>
  hegel.test((tc) => {
    const { histories, created } = drawLog(tc);
    const steps = statusSteps(histories, created, BOARD.columns);
    let runStart = 0; // first step since the issue last changed column
    steps.forEach((s, i) => {
      const leaves = columnOf(s.fromId!) !== columnOf(s.toId!);
      expect(s.column).toBe(columnOf(s.fromId!));
      if (!leaves || s.column === null) {
        expect(s.columnSeconds).toBeUndefined();
      } else {
        const run = steps.slice(runStart, i + 1);
        if (run.some((r) => r.seconds === null)) {
          expect([s.columnEnteredAt, s.columnSeconds]).toEqual([null, null]);
        } else {
          expect(s.columnEnteredAt).toBe(run[0]!.enteredAt);
          expect(s.columnSeconds).toBe(Math.floor(run.reduce((sum, r) => sum + (r.at - r.enteredAt!), 0) / 1000));
          expect(s.columnSeconds).toBeGreaterThanOrEqual(run.reduce((sum, r) => sum + r.seconds!, 0));
        }
      }
      if (leaves) runStart = i + 1;
    });
  }, settings(1000)));

test("time in status: input order does not matter, and later changes never alter earlier steps", () =>
  hegel.test((tc) => {
    const { histories, created } = drawLog(tc);
    const all = statusSteps(histories, created, BOARD.columns);
    const shuffled = tc.draw(gs.permutations(histories));
    expect(statusSteps(shuffled, created, BOARD.columns)).toEqual(all);
    const cut = tc.draw(gs.integers({ minValue: 0, maxValue: histories.length }));
    expect(statusSteps(histories.slice(0, cut), created, BOARD.columns)).toEqual(all.slice(0, cut));
  }, settings(100)));
