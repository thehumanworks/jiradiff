// Properties of blocked time by cause (src/blocked.ts), on generated changelogs.

import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { blockedTime } from "../../src/blocked.ts";
import type { ChangeHistory, ChangeItem, IssueRecord } from "../../src/types.ts";
import { clockOf, parseWorkingDays } from "../../src/workingtime.ts";
import { H, hist, issue, item, STATUSES, statusItem, T0 } from "../helpers.ts";
import { settings } from "./settings.ts";

const STATUS_IDS = ["1", "2", "3", "4", "5", "6"]; // "5" is Blocked; "4" and "6" are done
const statuses = new Map(STATUSES.map((s) => [s.id, s]));
const BLOCKERS = ["X-1", "X-2", "X-3"];

/** A changelog of status moves (with gaps), flags and blocking links, from `start`. */
function changelog(
  tc: hegel.TestCase,
  start: number,
  n: number,
  withLinks: boolean,
): { histories: ChangeHistory[]; status: string; end: number } {
  let at = start;
  let status = tc.draw(gs.sampledFrom(STATUS_IDS));
  const first = status;
  let flagged = tc.draw(gs.booleans());
  const links = new Set<string>();
  const histories: ChangeHistory[] = [];
  for (let i = 0; i < n; i++) {
    // Often no time passes, so a gap (a move from another status) is often of no length.
    at += tc.draw(gs.oneOf(gs.just(0), gs.integers({ minValue: 1, maxValue: 3 * 24 * H })));
    const kind = tc.draw(
      gs.sampledFrom(withLinks ? (["status", "status", "flag", "link"] as const) : (["status"] as const)),
    );
    let it: ChangeItem;
    if (kind === "status") {
      const from = tc.draw(gs.weightedBooleans(0.1)) ? tc.draw(gs.sampledFrom(STATUS_IDS)) : status;
      status = tc.draw(gs.sampledFrom(STATUS_IDS));
      it = statusItem(from, status);
    } else if (kind === "flag") {
      flagged = !flagged;
      it = item("Flagged", flagged ? null : "Impediment", flagged ? "Impediment" : null);
    } else {
      const key = tc.draw(gs.sampledFrom(BLOCKERS));
      const text = `This issue is blocked by ${key}`;
      // Sometimes a removal the changelog never recorded the addition of.
      const add = !links.has(key) && !tc.draw(gs.weightedBooleans(0.1));
      if (add) links.add(key);
      else links.delete(key);
      it = add
        ? { field: "Link", from: null, fromText: null, to: key, toText: text }
        : { field: "Link", from: key, fromText: text, to: null, toText: null };
    }
    histories.push(hist(at, [it]));
  }
  return { histories, status: n ? status : first, end: at };
}

/**
 * A model of a card's work seconds in (since, until], written apart from src/blocked.ts: walk the
 * status items; a gap (a move from another status than the last, of any length, or no creation time)
 * forgets whether work had started; In Progress starts it, Done ends it.
 */
function modelWork(
  c: IssueRecord,
  since: number,
  until: number,
  clock: { between(a: number, z: number): number } | undefined,
): number {
  const moves = [...c.histories]
    .sort((a, b) => a.at - b.at || Number(a.id) - Number(b.id))
    .flatMap((h) => h.items.filter((it) => it.fieldId === "status").map((it) => ({ at: h.at, it })));
  let cur = moves.length ? moves[0]!.it.from : (c.status?.id ?? null);
  let t: number | null = typeof c.created === "number" && c.created > 0 ? c.created : null;
  let started = false;
  let ms = 0;
  const run = (a: number, z: number): void => {
    const cat = statuses.get(cur ?? "")?.category;
    if (cat === "indeterminate") started = true;
    else if (cat !== "new") started = false;
    const lo = Math.max(a, since);
    const hi = Math.min(z, until);
    if (started && hi > lo) ms += clock ? clock.between(lo, hi) : hi - lo;
  };
  for (const { at, it } of moves) {
    if (t === null || it.from !== cur) started = false;
    else run(t, at);
    cur = it.to;
    t = at;
  }
  if (t !== null) run(t, Number.POSITIVE_INFINITY);
  return Math.floor(ms / 1000);
}

test("blocked time: a card's total never exceeds its work time in the period, nor any line its total; lines add up their cards", () =>
  hegel.test((tc) => {
    const since = T0;
    const until = T0 + tc.draw(gs.integers({ minValue: 1, maxValue: 20 * 24 * H }));
    const cards: IssueRecord[] = [];
    const count = tc.draw(gs.integers({ minValue: 1, maxValue: 4 }));
    for (let c = 0; c < count; c++) {
      const created = tc.draw(gs.oneOf(gs.just(0), gs.integers({ minValue: T0 - 10 * 24 * H, maxValue: until })));
      const log = changelog(
        tc,
        Math.max(created, T0 - 10 * 24 * H),
        tc.draw(gs.integers({ minValue: 0, maxValue: 12 })),
        true,
      );
      cards.push(
        issue({ id: String(c), key: `ABC-${c}`, created, histories: log.histories, status: statuses.get(log.status)! }),
      );
    }
    const records = new Map<string, IssueRecord>();
    for (const key of BLOCKERS.slice(0, tc.draw(gs.integers({ minValue: 0, maxValue: 3 })))) {
      const log = changelog(tc, T0 - 12 * 24 * H, tc.draw(gs.integers({ minValue: 0, maxValue: 6 })), false);
      records.set(
        key,
        issue({
          key,
          created: T0 - 12 * 24 * H,
          histories: log.histories,
          status: statuses.get(log.status)!,
          inScopeIds: [],
        }),
      );
    }
    const now = tc.draw(gs.booleans())
      ? new Map(cards.map((c) => [c.key, BLOCKERS.filter(() => tc.draw(gs.booleans()))]))
      : undefined;
    const working = tc.draw(gs.booleans());
    const clock = working
      ? clockOf({ days: parseWorkingDays("mon-fri"), hours: { start: "09:00", end: "17:00" }, timezone: "UTC" })
      : undefined;
    const b = blockedTime(cards, {
      scopeId: "board:1",
      since,
      until,
      statuses,
      records,
      ...(now ? { currentLinks: now } : {}),
      ...(clock ? { clock } : {}),
    });
    const periodSeconds = Math.floor(
      (clock ?? { between: (a: number, z: number) => z - a }).between(since, until) / 1000,
    );
    const total = new Map(b.total.cards.map((c) => [c.issueKey, c.seconds]));
    expect(b.total.seconds).toBe(b.total.cards.reduce((s, c) => s + c.seconds, 0));
    expect(b.total.seconds).toBeLessThanOrEqual(b.workSeconds);
    expect(b.workSeconds).toBeLessThanOrEqual(cards.length * periodSeconds);
    let sum = 0;
    for (const l of b.lines) {
      expect(l.seconds).toBe(l.cards.reduce((s, c) => s + c.seconds, 0));
      expect(l.seconds).toBeGreaterThan(0);
      sum += l.seconds;
      for (const c of l.cards) {
        expect(c.seconds).toBeLessThanOrEqual(total.get(c.issueKey) ?? 0);
        expect(c.seconds).toBeLessThanOrEqual(periodSeconds);
      }
      // A blocker line only for a blocker that was read.
      if (l.kind === "blocker") expect(records.has(l.cause)).toBe(true);
    }
    // Lines overlap, so a card's total is at most the sum of its lines, give or take the whole-second
    // rounding of each line (at most 5 per card: Flagged, Blocked and three blockers).
    for (const [key, t] of total) {
      const lines = b.lines.flatMap((l) => l.cards.filter((c) => c.issueKey === key).map((c) => c.seconds));
      expect(t).toBeLessThanOrEqual(lines.reduce((x, y) => x + y, 0) + 5);
      expect(t).toBeGreaterThanOrEqual(Math.max(0, ...lines));
    }
    expect(sum).toBeGreaterThanOrEqual(0);
    // Each card on its own: its total never exceeds its work time in the period, and is what it is among the others.
    for (const c of cards) {
      const alone = blockedTime([c], {
        scopeId: "board:1",
        since,
        until,
        statuses,
        records,
        ...(now ? { currentLinks: now } : {}),
        ...(clock ? { clock } : {}),
      });
      expect(alone.total.seconds).toBeLessThanOrEqual(alone.workSeconds);
      expect(alone.workSeconds).toBeLessThanOrEqual(periodSeconds);
      expect(alone.total.seconds).toBe(total.get(c.key) ?? 0);
      expect(alone.workSeconds).toBe(modelWork(c, since, until, clock));
    }
    // Most time first.
    for (let i = 1; i < b.lines.length; i++) expect(b.lines[i]!.seconds).toBeLessThanOrEqual(b.lines[i - 1]!.seconds);
    // A blocker that was not read is never counted, and is listed when its link touched work time.
    for (const u of b.unknown.unread) expect(records.has(u.blocker)).toBe(false);
    // Cards with no total time are in no line.
    for (const l of b.lines) for (const c of l.cards) expect(total.has(c.issueKey)).toBe(true);
  }, settings(500)));
