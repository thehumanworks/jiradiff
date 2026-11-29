// Properties of working time (src/workingtime.ts), on generated weeks, zones and instants.

import { expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { tzOffset, zonedParts } from "../../src/time.ts";
import { type Clock, WEEKDAY_NAMES, type WorkingTime, workingClock } from "../../src/workingtime.ts";
import { settings } from "./settings.ts";

const H = 3_600_000;
const D = 24 * H;
/** Zones far from UTC, with half-hour and 45-minute offsets, daylight saving at midnight, and a skipped day (Apia, 2011). */
const ZONES = [
  "UTC",
  "Europe/London",
  "America/New_York",
  "America/Santiago",
  "America/Havana",
  "Asia/Kolkata",
  "Asia/Tehran",
  "Australia/Lord_Howe",
  "Pacific/Chatham",
  "Pacific/Kiritimati",
  "Pacific/Apia",
  "America/St_Johns",
];
const FROM = Date.UTC(2011, 0, 1);
const TO = Date.UTC(2027, 0, 1);

function drawWeek(tc: hegel.TestCase): WorkingTime {
  const mask = tc.draw(gs.integers({ minValue: 1, maxValue: 127 }));
  const days = WEEKDAY_NAMES.filter((_, i) => mask & (1 << i));
  let hours: WorkingTime["hours"] = null;
  if (tc.draw(gs.booleans())) {
    const start = tc.draw(gs.integers({ minValue: 0, maxValue: 1439 }));
    const end = tc.draw(gs.integers({ minValue: start + 1, maxValue: 1440 }));
    const hhmm = (m: number): string =>
      `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
    hours = { start: hhmm(start), end: hhmm(end) };
  }
  return { days, hours, timezone: tc.draw(gs.sampledFrom(ZONES)) };
}

/** An instant, and up to 60 days after it: often whole hours, so that spans start and end on boundaries. */
const drawInstant = (tc: hegel.TestCase): number =>
  tc.draw(
    gs.oneOf(
      gs.integers({ minValue: FROM / H, maxValue: TO / H }).map((h) => h * H),
      gs.integers({ minValue: FROM, maxValue: TO }),
    ),
  );
const drawSpan = (tc: hegel.TestCase): number =>
  tc.draw(
    gs.oneOf(
      gs.integers({ minValue: 0, maxValue: 60 * 24 }).map((h) => h * H),
      gs.integers({ minValue: 0, maxValue: 60 * D }),
    ),
  );

function drawClock(tc: hegel.TestCase): { w: WorkingTime; c: Clock } {
  const w = drawWeek(tc);
  return { w, c: workingClock(w) };
}

test("additive over adjacent spans in any order, never above calendar time, and monotone", () =>
  hegel.test((tc) => {
    const { c } = drawClock(tc);
    const a = drawInstant(tc);
    const b = a + drawSpan(tc);
    const e = b + drawSpan(tc);
    const ab = c.between(a, b);
    const be = c.between(b, e);
    expect(ab + be).toBe(c.between(a, e));
    expect(c.between(e, a)).toBe(0 - (ab + be));
    expect(c.between(b, a) + c.between(a, e)).toBe(be);
    expect(ab).toBeGreaterThanOrEqual(0);
    expect(ab).toBeLessThanOrEqual(b - a);
    expect(c.between(a, e)).toBeGreaterThanOrEqual(ab); // monotone in the end
    expect(c.between(a, e)).toBeGreaterThanOrEqual(be); // and in the start
  }, settings(400)));

test("zero inside a day off; at most a day's hours on any one day", () =>
  hegel.test((tc) => {
    const { w, c } = drawClock(tc);
    const a = drawInstant(tc);
    const b = a + tc.draw(gs.integers({ minValue: 0, maxValue: 6 * H }));
    const [pa, pb] = [zonedParts(a, w.timezone), zonedParts(b, w.timezone)];
    const sameDay = pa.year === pb.year && pa.month === pb.month && pa.day === pb.day;
    // No change of offset in between, so the local time runs straight from a to b within one day.
    if (sameDay && tzOffset(a, w.timezone) === tzOffset(b, w.timezone)) {
      if (!w.days.includes(WEEKDAY_NAMES[pa.weekday]!)) expect(c.between(a, b)).toBe(0);
      expect(c.between(a, b)).toBeLessThanOrEqual(c.dayMs);
      const minute = (p: typeof pa): number => p.hour * 60 + p.minute;
      const start = w.hours ? Number(w.hours.start.slice(0, 2)) * 60 + Number(w.hours.start.slice(3)) : 0;
      if (minute(pb) < start) expect(c.between(a, b)).toBe(0); // before the day's hours begin
    }
  }, settings(400)));

test("adding working time is the inverse: the earliest instant with that much working time since", () =>
  hegel.test((tc) => {
    const { c } = drawClock(tc);
    const a = drawInstant(tc);
    const ms = tc.draw(
      gs.oneOf(
        gs.integers({ minValue: 0, maxValue: 30 }).map((k) => k * c.dayMs),
        gs.integers({ minValue: 0, maxValue: 30 * D }),
      ),
    );
    const u = c.add(a, ms);
    expect(u).toBeGreaterThanOrEqual(a);
    expect(c.between(a, u)).toBe(ms);
    if (ms > 0) expect(c.between(a, u - 1)).toBeLessThan(ms);
    // And back: adding the working time of a span never passes its end.
    const b = a + drawSpan(tc);
    const back = c.add(a, c.between(a, b));
    expect(back).toBeLessThanOrEqual(b);
    expect(c.between(back, b)).toBe(0);
  }, settings(400)));
