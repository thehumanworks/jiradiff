import { describe, expect, test } from "bun:test";
import { daysBetween, formatElapsed, formatIsoInZone, formatJqlDate, parseTime, zonedToInstant } from "../src/time.ts";

// Thursday 26 Nov 2026, 20:56 UTC
const NOW = Date.parse("2026-11-26T20:56:00Z");

describe("parseTime", () => {
  test("relative durations", () => {
    expect(parseTime("now", NOW, "UTC")).toBe(NOW);
    expect(parseTime("24h", NOW, "UTC")).toBe(NOW - 24 * 3_600_000);
    expect(parseTime("3d ago", NOW, "UTC")).toBe(NOW - 3 * 86_400_000);
    expect(parseTime("-2w", NOW, "UTC")).toBe(NOW - 14 * 86_400_000);
    expect(parseTime("90m", NOW, "UTC")).toBe(NOW - 90 * 60_000);
  });

  test("calendar words are midnight in the zone", () => {
    expect(new Date(parseTime("today", NOW, "UTC")).toISOString()).toBe("2026-11-26T00:00:00.000Z");
    expect(new Date(parseTime("yesterday", NOW, "UTC")).toISOString()).toBe("2026-11-25T00:00:00.000Z");
    expect(new Date(parseTime("monday", NOW, "UTC")).toISOString()).toBe("2026-11-23T00:00:00.000Z");
    expect(new Date(parseTime("thu", NOW, "UTC")).toISOString()).toBe("2026-11-26T00:00:00.000Z");
    // 20:56 UTC is already Friday 07:56 in Sydney (UTC+11).
    expect(new Date(parseTime("today", NOW, "Australia/Sydney")).toISOString()).toBe("2026-11-26T13:00:00.000Z");
  });

  test("dates and local times", () => {
    expect(new Date(parseTime("2026-11-20", NOW, "Europe/Berlin")).toISOString()).toBe("2026-11-19T23:00:00.000Z");
    expect(new Date(parseTime("2026-07-01 09:30", NOW, "Europe/London")).toISOString()).toBe(
      "2026-07-01T08:30:00.000Z",
    );
    expect(new Date(parseTime("2026-07-01T09:30:00Z", NOW, "Europe/London")).toISOString()).toBe(
      "2026-07-01T09:30:00.000Z",
    );
    expect(new Date(parseTime("2026-07-01T09:30:00+02:00", NOW, "UTC")).toISOString()).toBe("2026-07-01T07:30:00.000Z");
  });

  test("bad input explains the accepted forms", () => {
    expect(() => parseTime("next blue moon", NOW, "UTC")).toThrow(/Examples/);
  });
});

describe("zones and formats", () => {
  test("wall clock to instant across daylight saving", () => {
    expect(new Date(zonedToInstant(2026, 3, 29, 12, 0, 0, "Europe/London")).toISOString()).toBe(
      "2026-03-29T11:00:00.000Z",
    );
    expect(new Date(zonedToInstant(2026, 3, 28, 12, 0, 0, "Europe/London")).toISOString()).toBe(
      "2026-03-28T12:00:00.000Z",
    );
  });

  test("JQL dates are in the Jira profile zone", () => {
    expect(formatJqlDate(Date.parse("2026-07-01T08:30:00Z"), "Europe/London")).toBe("2026/07/01 09:30");
  });

  test("ISO with offset", () => {
    expect(formatIsoInZone(Date.parse("2026-07-01T08:30:00Z"), "Europe/London")).toBe("2026-07-01T09:30:00+01:00");
    expect(formatIsoInZone(Date.parse("2026-07-01T08:30:00Z"), "America/New_York")).toBe("2026-07-01T04:30:00-04:00");
  });

  test("formatElapsed rounds down and drops zero parts", () => {
    expect([0, 59, 45 * 60, 3600, 12_000, 86_400, 6 * 86_400 + 4 * 3600 + 3599].map((s) => formatElapsed(s))).toEqual([
      "<1m",
      "<1m",
      "45m",
      "1h",
      "3h 20m",
      "1d",
      "6d 4h",
    ]);
    // A working day of 8 hours: "1d 2h" is 10 working hours; under a day as before.
    expect([3600 * 7 + 1800, 8 * 3600, 10 * 3600 + 3599, 3 * 8 * 3600].map((s) => formatElapsed(s, 8 * 3600))).toEqual([
      "7h 30m",
      "1d",
      "1d 2h",
      "3d",
    ]);
  });

  test("daysBetween", () => {
    expect(daysBetween("2026-12-01", "2026-12-08")).toBe(7);
    expect(daysBetween("2026-12-08", "2026-12-01 00:00:00.0")).toBe(-7);
    expect(daysBetween("x", "2026-12-01")).toBeNull();
  });
});
