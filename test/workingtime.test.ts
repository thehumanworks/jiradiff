import { describe, expect, test } from "bun:test";
import { settingsFrom, workingFrom } from "../src/service.ts";
import { formatIsoInZone, zonedToInstant } from "../src/time.ts";
import {
  CALENDAR,
  daysLabel,
  parseWorkingDays,
  parseWorkingHours,
  type WorkingTime,
  workingClock,
  workingLabel,
} from "../src/workingtime.ts";

const H = 3_600_000;
const D = 24 * H;
const at = (iso: string, zone: string): number => {
  const m = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d)$/.exec(iso)!;
  return zonedToInstant(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, 0, zone);
};
const week = (zone: string, hours: WorkingTime["hours"] = null, days = parseWorkingDays("mon-fri")) =>
  workingClock({ days, hours, timezone: zone });
const nineToFive = { start: "09:00", end: "17:00" };

describe("working time", () => {
  test("whole working days: weekends do not count, on either end; zero and negative spans", () => {
    const c = week("Europe/London");
    // Fri 27 Nov 2026 15:00 to Mon 30 Nov 10:00: 9h on Friday, 10h on Monday.
    expect(c.between(at("2026-11-27 15:00", "Europe/London"), at("2026-11-30 10:00", "Europe/London"))).toBe(19 * H);
    // Starting or ending on a weekend.
    expect(c.between(at("2026-11-28 12:00", "Europe/London"), at("2026-11-30 06:00", "Europe/London"))).toBe(6 * H);
    expect(c.between(at("2026-11-27 18:00", "Europe/London"), at("2026-11-29 23:00", "Europe/London"))).toBe(6 * H);
    // Inside a weekend, nothing; a span and its reverse; an empty span.
    const sat = at("2026-11-28 01:00", "Europe/London");
    expect(c.between(sat, sat + 40 * H)).toBe(0);
    expect(c.between(sat + 70 * H, sat)).toBe(-(70 - 47) * H);
    expect(c.between(sat, sat)).toBe(0);
    // A whole week is five days.
    expect(c.between(sat, sat + 7 * D)).toBe(5 * D);
    expect(c.dayMs).toBe(D);
  });

  test("working hours: inside and outside them, and the length of a day", () => {
    const z = "America/New_York";
    const c = week(z, nineToFive);
    expect(c.dayMs).toBe(8 * H);
    expect(c.between(at("2026-11-27 15:00", z), at("2026-11-30 10:00", z))).toBe(3 * H);
    expect(c.between(at("2026-11-30 07:00", z), at("2026-11-30 08:59", z))).toBe(0);
    expect(c.between(at("2026-11-30 07:00", z), at("2026-11-30 20:00", z))).toBe(8 * H);
    expect(c.between(at("2026-11-30 12:00", z), at("2026-12-01 12:00", z))).toBe(8 * H);
  });

  test("adding working time lands on a working instant: 3 working days from a Friday are on Wednesday", () => {
    const z = "Europe/London";
    const iso = (t: number): string => formatIsoInZone(t, z);
    expect(iso(week(z).add(at("2026-11-27 12:00", z), 3 * D))).toBe("2026-12-02T12:00:00+00:00");
    expect(iso(week(z, nineToFive).add(at("2026-11-27 10:00", z), 3 * 8 * H))).toBe("2026-12-02T10:00:00+00:00");
    // Ending exactly at a close gives the close, not the next morning; from a weekend, the next opening counts.
    expect(iso(week(z, nineToFive).add(at("2026-11-27 10:00", z), 7 * H))).toBe("2026-11-27T17:00:00+00:00");
    expect(iso(week(z, nineToFive).add(at("2026-11-28 10:00", z), 1 * H))).toBe("2026-11-30T10:00:00+00:00");
    expect(week(z).add(at("2026-11-28 10:00", z), 0)).toBe(at("2026-11-28 10:00", z));
    expect(() => week(z).add(0, -1)).toThrow(RangeError);
    expect(CALENDAR.add(5, 7)).toBe(12);
  });

  test("daylight saving: a working day has the hours it really has; hours are wall-clock times", () => {
    // London: Sunday 29 March 2026 has 23 hours, Sunday 25 October 25.
    const all = parseWorkingDays("mon-sun");
    const london = week("Europe/London", null, all);
    expect(london.between(at("2026-03-29 00:00", "Europe/London"), at("2026-03-30 00:00", "Europe/London"))).toBe(
      23 * H,
    );
    expect(london.between(at("2026-10-25 00:00", "Europe/London"), at("2026-10-26 00:00", "Europe/London"))).toBe(
      25 * H,
    );
    // 09:00 to 17:00 stays 8 hours on the days after the change, in local time.
    const hours = week("Europe/London", nineToFive, all);
    expect(hours.between(at("2026-03-28 12:00", "Europe/London"), at("2026-03-30 12:00", "Europe/London"))).toBe(
      16 * H,
    );
    // Hours that the change skips (01:00 to 02:00 does not exist on 29 March) are not there.
    const night = week("Europe/London", { start: "00:00", end: "03:00" }, all);
    expect(night.between(at("2026-03-29 00:00", "Europe/London"), at("2026-03-29 12:00", "Europe/London"))).toBe(2 * H);
    expect(night.between(at("2026-10-25 00:00", "Europe/London"), at("2026-10-25 12:00", "Europe/London"))).toBe(4 * H);
  });

  test("zones far from UTC: the days are the zone's, not UTC's", () => {
    // Pacific/Kiritimati is UTC+14: its Monday 00:00 is Sunday 10:00 UTC.
    const c = week("Pacific/Kiritimati");
    const sunUtc = Date.parse("2026-11-29T10:00:00Z");
    expect(c.between(sunUtc - 2 * H, sunUtc + 2 * H)).toBe(2 * H);
    // Pacific/Apia skipped Friday 30 December 2011: Thursday 29 runs straight into Saturday 31.
    const apia = week("Pacific/Apia", null, parseWorkingDays("mon-sun"));
    expect(apia.between(at("2011-12-29 00:00", "Pacific/Apia"), at("2011-12-31 12:00", "Pacific/Apia"))).toBe(36 * H);
    // The skipped Friday has no working time; Thursday keeps its 24 hours.
    const apiaOn = (d: string) => week("Pacific/Apia", null, parseWorkingDays(d));
    const [a29, a31] = [at("2011-12-29 00:00", "Pacific/Apia"), at("2011-12-31 12:00", "Pacific/Apia")];
    expect([apiaOn("thu").between(a29, a31), apiaOn("fri").between(a29, a31)]).toEqual([24 * H, 0]);
    // Santiago skips midnight: Sunday 6 Sep 2026 begins at 01:00 (04:00 UTC), not at Saturday 23:00.
    const santiagoSunday = week("America/Santiago", null, parseWorkingDays("sun"));
    expect(santiagoSunday.between(Date.parse("2026-09-05T16:00:00Z"), Date.parse("2026-09-06T15:00:00Z"))).toBe(11 * H);
    // Sunday to Thursday, as in Israel.
    const il = week("Asia/Jerusalem", null, parseWorkingDays("sun-thu"));
    expect(il.between(at("2026-11-27 00:00", "Asia/Jerusalem"), at("2026-11-30 00:00", "Asia/Jerusalem"))).toBe(D);
  });

  test("days, hours and labels are read and shown", () => {
    expect(parseWorkingDays("mon-fri")).toEqual(["mon", "tue", "wed", "thu", "fri"]);
    expect(parseWorkingDays("fri-mon")).toEqual(["mon", "fri", "sat", "sun"]);
    expect(parseWorkingDays("Monday, tues,thu")).toEqual(["mon", "tue", "thu"]);
    expect(() => parseWorkingDays("mon-xyz")).toThrow(/unknown day "xyz"/);
    expect(() => parseWorkingDays(" , ")).toThrow(/at least one day/);
    expect(parseWorkingHours("9-17:30")).toEqual({ start: "09:00", end: "17:30" });
    expect(parseWorkingHours("00:00-24:00")).toEqual({ start: "00:00", end: "24:00" });
    expect(() => parseWorkingHours("17:00-09:00")).toThrow(/across midnight/);
    expect(() => parseWorkingHours("9:75-17")).toThrow(/cannot read the time/);
    expect(daysLabel(parseWorkingDays("sun-thu"))).toBe("Sun to Thu");
    expect(daysLabel(parseWorkingDays("mon,tue,thu"))).toBe("Mon, Tue, Thu");
    expect(daysLabel(parseWorkingDays("mon-sun"))).toBe("every day");
    expect(workingLabel({ days: parseWorkingDays("mon-fri"), hours: nineToFive, timezone: "Europe/London" })).toBe(
      "working time: Mon to Fri, 09:00 to 17:00 Europe/London; 1d = 8h of working time; holidays not known",
    );
  });

  test("options: calendar by default; days, hours (alone: Mon to Fri), zone, off; the config as fallback", () => {
    const s = (args: Record<string, string>, config = {}) =>
      settingsFrom({ board: ["1"], ...args }, config, true).working;
    expect(s({})).toBeUndefined();
    expect(s({ "working-days": "mon-fri" })).toEqual({ days: ["mon", "tue", "wed", "thu", "fri"], hours: null });
    expect(s({ "working-hours": "09:00-17:00", "working-tz": "Asia/Tokyo" })).toEqual({
      days: ["mon", "tue", "wed", "thu", "fri"],
      hours: nineToFive,
      timezone: "Asia/Tokyo",
    });
    expect(s({}, { workingDays: "sun-thu" })?.days).toEqual(["mon", "tue", "wed", "thu", "sun"]);
    expect(s({ "working-days": "off" }, { workingDays: "sun-thu", workingHours: "9-17" })).toBeUndefined();
    // The zone: the option, then the config; without either the Jira profile's (set in load).
    const zoned = { workingTimezone: "Europe/Paris" };
    expect(s({ "working-days": "mon-fri", "working-tz": "Asia/Tokyo" }, zoned)?.timezone).toBe("Asia/Tokyo");
    expect(s({ "working-days": "mon-fri", tz: "Asia/Tokyo" }, zoned)?.timezone).toBe("Europe/Paris");
    expect(
      workingFrom({ "working-tz": "Asia/Tokyo" }, { workingTimezone: "UTC" }, { workingDays: "mon-fri" })?.timezone,
    ).toBe("Asia/Tokyo");
    // "off" on the command line wins over hours given with it.
    expect(workingFrom({ "working-days": "off", "working-hours": "09:00-17:00" }, {}, {})).toBeUndefined();
    // Hours or days on the command line win over "off" in the config or the view.
    expect(s({ "working-hours": "9-17" }, { workingDays: "off" })).toEqual({
      days: parseWorkingDays("mon-fri"),
      hours: nineToFive,
    });
    expect(s({ "working-days": "mon-fri" }, { workingHours: "off" })?.hours).toBeNull();
    const offView = { views: { v: { boards: [1], workingDays: "off" } } };
    expect(s({ view: "v", "working-hours": "9-17" }, offView)?.hours).toEqual(nineToFive);
    expect(s({ view: "v" }, { ...offView, workingHours: "9-17" })).toBeUndefined();
    expect(() => s({ "working-days": "mon-fri", "working-tz": "Mars/Base" })).toThrow(/Unknown time zone/);
  });
});
