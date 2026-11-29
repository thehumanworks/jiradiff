// Properties of the forecast and the due-date risk (src/forecast.ts), on generated changelogs.

import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { baseline, type ToDone } from "../../src/flow.ts";
import { type DueRiskKind, dueRisk, type Forecast, forecastCard } from "../../src/forecast.ts";
import type { ChangeHistory, IssueRecord } from "../../src/types.ts";
import { BOARD, H, hist, issue, STATUSES, statusItem, T0 } from "../helpers.ts";
import { settings } from "./settings.ts";

const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const D = 24 * H;
const NOW = T0;
const NEXT: Record<string, string[]> = {
  "1": ["2", "2", "2", "3"],
  "2": ["3", "3", "3", "5", "1", "4"],
  "3": ["4", "4", "4", "2", "6"],
  "4": ["2", "3"],
  "5": ["2", "3"],
  "6": ["1"],
};

/** A card created up to 80 days before NOW, moving mostly forward through the board, often to done. */
function drawCard(tc: hegel.TestCase, id: string, doneShare: number): IssueRecord {
  const created = NOW - tc.draw(gs.integers({ minValue: 1, maxValue: 80 * 24 })) * H;
  let at = created;
  let cur = "1";
  const histories: ChangeHistory[] = [];
  const n = tc.draw(gs.integers({ minValue: 0, maxValue: 8 }));
  for (let i = 0; i < n; i++) {
    at += tc.draw(gs.integers({ minValue: 0, maxValue: 5 * 24 })) * H;
    if (at > NOW) break;
    const to = tc.draw(gs.sampledFrom(NEXT[cur]!));
    histories.push(hist(at, [statusItem(cur, to)]));
    cur = to;
  }
  // Most cards in a real history are done.
  at += tc.draw(gs.integers({ minValue: 1, maxValue: 5 * 24 })) * H;
  if (cur !== "4" && at <= NOW && doneShare > 0 && tc.draw(gs.weightedBooleans(doneShare))) {
    histories.push(hist(at, [statusItem(cur, "4")]));
    cur = "4";
  }
  return issue({ id, key: `ABC-${id}`, created, histories, status: statuses.get(cur)! });
}

/** Later is larger; an unknown percentile is later than any date. */
const later = (t: number | null): number => t ?? Number.POSITIVE_INFINITY;

function checkShape(f: Forecast, now: number): void {
  if (f.method === "none") {
    expect([f.p50At, f.p85At, f.p50LowAt, f.p85LowAt]).toEqual([null, null, null, null]);
    return;
  }
  expect(later(f.p50At)).toBeLessThanOrEqual(later(f.p85At));
  // A rough forecast is only made for a card still under the column's median: never "done now".
  if (f.method === "rough") expect(f.p50At!).toBeGreaterThan(now);
  if (f.p50At !== null) expect(f.p50At).toBeGreaterThanOrEqual(now);
  if (f.p85At !== null) expect(f.p85At).toBeGreaterThanOrEqual(now);
  if (f.p50At === null || f.p85At === null) {
    expect(f.method).toBe("look_alike");
    expect(f.stillOpen).toBeGreaterThan(0);
    expect(f.laterThanAt!).toBeGreaterThanOrEqual(now);
    if (f.p50At !== null) expect(f.p50At).toBeLessThanOrEqual(f.laterThanAt!);
  }
  // Each percentile's interval: the earliest possible value, never before now, at most the latest
  // (+infinity convention), in order, and equal to it without still-open look-alikes.
  expect(f.p50LowAt!).toBeGreaterThanOrEqual(now);
  expect(f.p50LowAt!).toBeLessThanOrEqual(f.p85LowAt!);
  expect(f.p50LowAt!).toBeLessThanOrEqual(later(f.p50At));
  expect(f.p85LowAt!).toBeLessThanOrEqual(later(f.p85At));
  if (f.stillOpen === 0) expect([f.p50LowAt, f.p85LowAt]).toEqual([f.p50At, f.p85At]);
  expect(f.elapsedSeconds).toBeGreaterThanOrEqual(0);
}

// Unknown lies between at_risk and on_track: the p85 could fall either side of the due day.
const RANK: Record<DueRiskKind, number> = { on_track: 0, unknown: 0.5, at_risk: 1, likely_late: 2, overdue: 3 };

test("forecast: p50 <= p85, never before now; an extra still-open look-alike never makes it earlier", () =>
  hegel.test((tc) => {
    const doneShare = tc.draw(gs.sampledFrom([0.6, 0.9, 0.99]));
    const cards = Array.from({ length: tc.draw(gs.integers({ minValue: 0, maxValue: 40 })) }, (_, i) =>
      drawCard(tc, String(i + 1), doneShare),
    );
    const target = drawCard(tc, "T", 0);
    const minCards = tc.draw(gs.integers({ minValue: 1, maxValue: 10 }));
    const board = tc.draw(gs.booleans());
    const columns = board ? BOARD.columns : undefined;
    const scope = board ? BOARD : { ...BOARD, columns: undefined };
    const b = baseline([...cards, target], scope, NOW, { statuses, since: NOW - 84 * D, minCards });
    const f = forecastCard(target, b, columns, NOW, statuses);
    if (f === null) return;
    checkShape(f, NOW);

    // The same card, later, with the same history: still never before that moment.
    const wait = tc.draw(gs.integers({ minValue: 0, maxValue: 30 * 24 })) * H;
    const f2 = forecastCard(target, b, columns, NOW + wait, statuses);
    if (f2) checkShape(f2, NOW + wait);

    // One more card still open, already longer in the column than the card (or started, for a card in To Do).
    if (f.method === "look_alike") {
      // In To Do the look-alikes are timed from the start of work, at 0 elapsed.
      const toDo = f.notStarted || f.backInToDo;
      const more = tc.draw(gs.integers({ minValue: 0, maxValue: 20 * 24 })) * 3600;
      const extra = {
        issueId: "extra",
        staySeconds: 0,
        toDoneSeconds: null,
        openSeconds: (toDo ? 0 : f.elapsedSeconds) + more,
      };
      const b2 = toDo
        ? { ...b, startToDone: [...b.startToDone, extra] }
        : { ...b, toDone: new Map([...b.toDone, [f.column, [...(b.toDone.get(f.column) ?? []), extra]]]) };
      const g = forecastCard(target, b2, columns, NOW, statuses)!;
      expect(g.method).toBe("look_alike");
      expect(g.stillOpen).toBe(f.stillOpen + 1);
      expect(later(g.p50At)).toBeGreaterThanOrEqual(later(f.p50At));
      expect(later(g.p85At)).toBeGreaterThanOrEqual(later(f.p85At));
    }

    // Each still-open look-alike done exactly when it was last seen open: the percentiles become
    // known and equal the former lower bounds (by construction: the same values, interpolated alike).
    // One of them done some time after it was seen open: each interval only shrinks, the latest
    // end never moves later and the earliest never earlier.
    if (f.method === "look_alike" && f.stillOpen > 0) {
      const toDo = f.notStarted || f.backInToDo;
      const e = toDo ? 0 : f.elapsedSeconds;
      const looks = (x: ToDone): boolean =>
        x.toDoneSeconds === null &&
        x.issueId !== target.id &&
        (x.openSeconds ?? 0) >= e &&
        b.until - (x.openSeconds ?? 0) * 1000 + e * 1000 > b.since;
      const finish = (list: ToDone[], only?: string, after = 0): ToDone[] =>
        list.map((x) =>
          looks(x) && (only === undefined || x.issueId === only)
            ? { issueId: x.issueId, staySeconds: 0, toDoneSeconds: x.openSeconds! + after }
            : x,
        );
      const withB = (fin: (l: ToDone[]) => ToDone[]) =>
        toDo
          ? { ...b, startToDone: fin(b.startToDone) }
          : { ...b, toDone: new Map([...b.toDone, [f.column, fin(b.toDone.get(f.column) ?? [])]]) };
      const h = forecastCard(target, withB(finish), columns, NOW, statuses)!;
      expect([h.method, h.stillOpen, h.lookAlikes]).toEqual(["look_alike", 0, f.lookAlikes + f.stillOpen]);
      expect([h.p50At, h.p85At]).toEqual([f.p50LowAt, f.p85LowAt]);

      const one = (toDo ? b.startToDone : (b.toDone.get(f.column) ?? [])).find(looks)!;
      const after = tc.draw(gs.integers({ minValue: 0, maxValue: 60 * 24 })) * 3600;
      const k = forecastCard(
        target,
        withB((l) => finish(l, one.issueId, after)),
        columns,
        NOW,
        statuses,
      )!;
      expect(k.stillOpen).toBe(f.stillOpen - 1);
      expect(later(k.p50At)).toBeLessThanOrEqual(later(f.p50At));
      expect(later(k.p85At)).toBeLessThanOrEqual(later(f.p85At));
      expect(k.p50LowAt!).toBeGreaterThanOrEqual(f.p50LowAt!);
      expect(k.p85LowAt!).toBeGreaterThanOrEqual(f.p85LowAt!);
    }

    // A later due day never gives a higher risk.
    const day = (n: number): string => new Date(NOW + n * D).toISOString().slice(0, 10);
    const d1 = tc.draw(gs.integers({ minValue: -5, maxValue: 120 }));
    const d2 = d1 + tc.draw(gs.integers({ minValue: 0, maxValue: 30 }));
    const zone = tc.draw(gs.sampledFrom(["UTC", "Europe/Berlin", "America/Los_Angeles", "Pacific/Kiritimati"]));
    const [r1, r2] = [dueRisk(f, day(d1), zone)!, dueRisk(f, day(d2), zone)!];
    if (f.method === "none") expect([r1.risk, r2.risk].filter((r) => r !== "overdue" && r !== "unknown")).toEqual([]);
    else expect(RANK[r2.risk]).toBeLessThanOrEqual(RANK[r1.risk]);
    expect(r1.dueAt!).toBeLessThanOrEqual(r2.dueAt!);
  }, settings(300)));
