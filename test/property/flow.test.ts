// Properties of column stays and baselines (src/flow.ts), on generated changelogs.

import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import {
  type ColumnTime,
  columnStats,
  judgeColumnTime,
  MIN_SLOW_SECONDS,
  type Stay,
  staysFor,
} from "../../src/flow.ts";
import { statusSteps } from "../../src/timeinstatus.ts";
import type { ChangeHistory } from "../../src/types.ts";
import { parseWorkingDays, workingClock } from "../../src/workingtime.ts";
import { BOARD, H, hist, issue, STATUSES, statusItem, T0 } from "../helpers.ts";
import { settings } from "./settings.ts";

const STATUS_IDS = ["1", "2", "3", "4", "5", "6"]; // "2" and "5" share a column; "6" is on none
const statuses = new Map(STATUSES.map((s) => [s.id, s]));

test("stays: never overlap, match statusSteps, the open stay is never guessed, and a later until only adds", () =>
  hegel.test((tc) => {
    const n = tc.draw(gs.integers({ minValue: 0, maxValue: 10 }));
    const created = tc.draw(
      gs.oneOf(
        gs.just(T0),
        gs.just(0),
        gs.integers({ minValue: 0, maxValue: 5 * H }).map((d) => T0 + d),
      ),
    );
    let at = T0;
    let cur = tc.draw(gs.sampledFrom(STATUS_IDS));
    const first = cur;
    const histories: ChangeHistory[] = [];
    let gaps = false;
    for (let i = 0; i < n; i++) {
      at += tc.draw(gs.oneOf(gs.just(0), gs.integers({ minValue: 1, maxValue: 3 * 24 * H })));
      const skip = tc.draw(gs.weightedBooleans(0.1));
      const from = skip ? tc.draw(gs.sampledFrom(STATUS_IDS.filter((s) => s !== cur))) : cur;
      gaps ||= skip;
      cur = tc.draw(gs.sampledFrom(STATUS_IDS));
      histories.push(hist(at, [statusItem(from, cur)]));
    }
    const until = at + tc.draw(gs.integers({ minValue: 0, maxValue: 2 * 24 * H }));
    const board = tc.draw(gs.booleans());
    const columns = board ? BOARD.columns : undefined;
    const card = issue({ created, histories, status: statuses.get(n ? cur : first)! });
    const stays = staysFor(card, columns, until, statuses);
    // A working clock changes how long, never which: the same stays, each with its working time, never more.
    const working = workingClock({
      days: parseWorkingDays(tc.draw(gs.sampledFrom(["mon-fri", "sun-thu", "sat"]))),
      hours: tc.draw(gs.booleans()) ? { start: "09:00", end: "17:30" } : null,
      timezone: tc.draw(gs.sampledFrom(["UTC", "Pacific/Kiritimati", "America/New_York"])),
    });
    const ws = staysFor(card, columns, until, statuses, working);
    expect(ws.map(({ seconds, ...s }) => s)).toEqual(stays.map(({ seconds, ...s }) => s));
    ws.forEach((s, i) => {
      expect(s.seconds).toBe(Math.floor(working.between(s.enteredAt, s.leftAt ?? until) / 1000));
      expect(s.seconds).toBeLessThanOrEqual(stays[i]!.seconds);
    });

    stays.forEach((s, i) => {
      const end = s.leftAt ?? until;
      expect(s.seconds).toBe(Math.floor((end - s.enteredAt) / 1000));
      expect(s.seconds).toBeGreaterThanOrEqual(0);
      if (i > 0) expect(s.enteredAt).toBeGreaterThanOrEqual(stays[i - 1]!.leftAt!);
      if (s.leftAt === null) expect(i).toBe(stays.length - 1);
    });
    // Every ended stay is the column time statusSteps gives the step leaving the column.
    const cols = board ? BOARD.columns! : STATUSES.map((s) => ({ name: s.name, statusIds: [s.id] }));
    const leaves = statusSteps(histories, created, cols).filter((s) => typeof s.columnSeconds === "number");
    expect(
      stays.filter((s) => s.leftAt !== null).map((s): unknown[] => [s.column, s.enteredAt, s.leftAt, s.seconds]),
    ).toEqual(leaves.map((s) => [s.column, s.columnEnteredAt, s.at, s.columnSeconds]));
    // The open stay, with or without gaps: in the column at until, from the last change of column
    // (or creation), and only when no change since then has an unknown start (a gap).
    const colOf = (id: string | null) => cols.find((c) => c.statusIds.includes(id ?? ""))?.name ?? null;
    const steps = statusSteps(histories, created, cols);
    const j = steps.findLastIndex((s) => colOf(s.fromId) !== colOf(s.toId));
    const entry = j >= 0 ? steps[j]!.at : created > 0 ? created : null;
    const nowColumn = colOf(n ? cur : first);
    const known = entry !== null && entry <= until && steps.slice(j + 1).every((s) => s.seconds !== null);
    expect(stays.filter((s) => s.leftAt === null).map((s) => [s.column, s.enteredAt])).toEqual(
      nowColumn !== null && known ? [[nowColumn, entry]] : [],
    );
    // Without gaps, a usable creation time and statuses off the board, the stays cover creation to until.
    const offBoard = board && [first, ...histories.map((h) => h.items[0]!.to)].includes("6");
    if (!gaps && created === T0 && !offBoard) {
      expect(stays[0]?.enteredAt).toBe(created);
      for (let i = 1; i < stays.length; i++) expect(stays[i]!.enteredAt).toBe(stays[i - 1]!.leftAt!);
      expect(stays.at(-1)?.leftAt).toBeNull();
    }
    // At an earlier until, the stays ended by then are the same, and only the open one differs.
    const cut = tc.draw(gs.integers({ minValue: T0, maxValue: until }));
    const ended = (xs: Stay[]) => xs.filter((s) => s.leftAt !== null && s.leftAt <= cut);
    expect(ended(staysFor(card, columns, cut, statuses))).toEqual(ended(stays));
  }, settings(1000)));

test("column stats: percentiles are ordered and within the range; a longer time is never less slow", () =>
  hegel.test((tc) => {
    const seconds = tc.draw(
      gs.arrays(gs.integers({ minValue: 0, maxValue: 90 * 86_400 }), { minSize: 1, maxSize: 40 }),
    );
    const s = columnStats("Review", seconds)!;
    const order = [s.minSeconds, s.p15Seconds, s.p25Seconds, s.medianSeconds, s.p75Seconds, s.p85Seconds, s.maxSeconds];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(s.minSeconds).toBe(Math.min(...seconds));
    expect(s.maxSeconds).toBe(Math.max(...seconds));
    expect(s.meanSeconds).toBeGreaterThanOrEqual(s.minSeconds);
    expect(s.meanSeconds).toBeLessThanOrEqual(s.maxSeconds);

    const b = {
      scopeId: "b",
      since: 0,
      until: T0,
      issues: 0,
      truncated: false,
      minCards: 10,
      columns: [s],
      toDone: new Map(),
      startToDone: [],
    };
    const time = (sec: number): ColumnTime => ({
      column: "Review",
      seconds: sec,
      visits: 1,
      complete: true,
      open: true,
      firstEnteredAt: T0 - sec * 1000,
      enteredAt: T0 - sec * 1000,
      leftAt: null,
      final: false,
    });
    const a = tc.draw(gs.integers({ minValue: 0, maxValue: 200 * 86_400 }));
    const longer = a + tc.draw(gs.integers({ minValue: 0, maxValue: 30 * 86_400 }));
    const kinds = [judgeColumnTime(time(a), b).kind, judgeColumnTime(time(longer), b).kind];
    if (s.n < 10) expect(kinds).toEqual(["unknown", "unknown"]);
    else if (kinds[0] === "slow") expect(kinds[1]).toBe("slow");
    if (kinds[0] === "slow") expect(a).toBeGreaterThanOrEqual(Math.max(MIN_SLOW_SECONDS, s.p85Seconds + 1));
  }, settings(500)));
