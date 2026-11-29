// Working time: how much of a span falls on working days (and, optionally, within daily working
// hours) in one time zone. Pure, with no I/O. Durations under `--working-days` and
// `--working-hours` use it; calendar time (every hour counts) stays the default.
//
// The model: each local calendar day of the zone has at most one working period, from the
// first instant whose local wall-clock time is at or after the start of the hours to the first
// instant at or after their end (a whole day when no hours are given: from the day's first instant
// to the next day's). Working time between two instants is the real elapsed time (milliseconds)
// that lies inside working periods, so a daylight-saving day of 23 or 25 hours counts what it
// really has. Public holidays are not known.

import { UsageError } from "./errors.ts";
import { tzOffset } from "./time.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Day names, Sunday first (the index is the JavaScript weekday). */
export const WEEKDAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof WEEKDAY_NAMES)[number];
const WEEKDAY_LABEL = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const FULL_NAMES = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** A working week in a time zone: the serialisable form, as the JSON outputs carry it. */
export interface WorkingTime {
  /** The working days, Monday first. */
  days: Weekday[];
  /** Daily working hours as local wall-clock times "HH:MM" (end "24:00" for midnight); null: whole days. */
  hours: { start: string; end: string } | null;
  /** The IANA zone the days and hours are read in. */
  timezone: string;
}

/**
 * A clock that durations are measured with. `between` and `add` work in milliseconds: on the
 * calendar clock they are plain subtraction and addition.
 */
export interface Clock {
  /** Working milliseconds from `a` to `b`; negative when `b` is before `a` (between(b, a) = -between(a, b)). */
  between(a: number, b: number): number;
  /**
   * The earliest instant u at or after `t` with between(t, u) = ms (ms >= 0). So adding working
   * time that ends exactly at the close of a working period gives that close, not the next opening.
   */
  add(t: number, ms: number): number;
  /** Milliseconds in one "day" of the durations shown: 24 hours, or the length of the working hours. */
  dayMs: number;
  /** Null for calendar time. */
  working: WorkingTime | null;
}

/** Calendar time: every millisecond counts, a day is 24 hours. */
export const CALENDAR: Clock = {
  between: (a, b) => b - a,
  add: (t, ms) => t + ms,
  dayMs: DAY,
  working: null,
};

const parseClockTime = (s: string, what: string): number => {
  const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(s.trim());
  const h = m ? Number(m[1]) : Number.NaN;
  const min = m?.[2] === undefined ? 0 : Number(m[2]);
  if (!m || h > 24 || min > 59 || (h === 24 && min > 0))
    throw new UsageError(`${what}: cannot read the time "${s}". Use HH:MM, for example 09:00-17:00.`);
  return h * 60 + min;
};

/** "mon-fri", "sun-thu", "mon,tue,thu", "mon-thu,sat", "fri-mon" (a range may wrap past Sunday). Monday first. */
export function parseWorkingDays(spec: string): Weekday[] {
  const on = new Set<number>();
  const day = (s: string): number => {
    const t = s.trim().toLowerCase();
    const i = FULL_NAMES.findIndex((n) => t.length >= 2 && n.startsWith(t));
    if (i < 0)
      throw new UsageError(
        `--working-days: unknown day "${s.trim()}". Use day names or ranges, for example mon-fri, sun-thu or mon,tue,thu.`,
      );
    return i;
  };
  for (const part of spec.split(",")) {
    if (!part.trim()) continue;
    const range = part.split("-");
    if (range.length > 2)
      throw new UsageError(`--working-days: cannot read "${part.trim()}". Use a range such as mon-fri.`);
    const a = day(range[0]!);
    const b = range.length === 2 ? day(range[1]!) : a;
    for (let i = a; ; i = (i + 1) % 7) {
      on.add(i);
      if (i === b) break;
    }
  }
  if (!on.size) throw new UsageError("--working-days needs at least one day, for example mon-fri.");
  return [1, 2, 3, 4, 5, 6, 0].filter((i) => on.has(i)).map((i) => WEEKDAY_NAMES[i]!);
}

/** "09:00-17:00" (also "9-17"): a start before the end, both within one day; "24:00" is the end of the day. */
export function parseWorkingHours(spec: string): { start: string; end: string } {
  const parts = spec.split("-");
  if (parts.length !== 2)
    throw new UsageError(`--working-hours: cannot read "${spec}". Use a start and an end, for example 09:00-17:00.`);
  const [a, b] = [parseClockTime(parts[0]!, "--working-hours"), parseClockTime(parts[1]!, "--working-hours")];
  if (a >= 1440 || b <= a)
    throw new UsageError(
      `--working-hours: the start must be before the end on the same day, got "${spec}" (hours across midnight are not supported).`,
    );
  const hhmm = (m: number): string =>
    `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return { start: hhmm(a), end: hhmm(b) };
}

/** The length of one working day in milliseconds: the working hours, or 24 hours. */
export function workingDayMs(w: Pick<WorkingTime, "hours">): number {
  if (!w.hours) return DAY;
  return (parseClockTime(w.hours.end, "hours") - parseClockTime(w.hours.start, "hours")) * MINUTE;
}

/** "Mon to Fri", "Sun to Thu", "Mon, Tue, Thu", "every day". */
export function daysLabel(days: Weekday[]): string {
  const on = WEEKDAY_NAMES.map((n) => days.includes(n));
  if (on.every(Boolean)) return "every day";
  // Runs on the circular week, starting after a day that is off, so no run is split.
  const off = on.indexOf(false);
  const runs: number[][] = [];
  for (let k = 1; k <= 7; k++) {
    const i = (off + k) % 7;
    if (!on[i]) continue;
    const last = runs[runs.length - 1];
    if (last && (last[last.length - 1]! + 1) % 7 === i) last.push(i);
    else runs.push([i]);
  }
  return runs
    .map((r) =>
      r.length === 1
        ? WEEKDAY_LABEL[r[0]!]
        : r.length === 2
          ? `${WEEKDAY_LABEL[r[0]!]}, ${WEEKDAY_LABEL[r[1]!]}`
          : `${WEEKDAY_LABEL[r[0]!]} to ${WEEKDAY_LABEL[r[r.length - 1]!]}`,
    )
    .join(", ");
}

/** A duration of whole hours and minutes: "8h", "7h 30m", "24h". */
const hoursLabel = (ms: number): string => {
  const m = Math.round(ms / MINUTE);
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`;
};

/**
 * The clock in words, for the outputs that show durations: "working time: Mon to Fri, 09:00 to
 * 17:00 Europe/London; 1d = 8h of working time". Without hours: "working time: Mon to Fri, whole
 * days, Europe/London; 1d = 24h of working time".
 */
export function workingLabel(w: WorkingTime): string {
  const when = w.hours ? `${w.hours.start} to ${w.hours.end} ${w.timezone}` : `whole days, ${w.timezone}`;
  return `working time: ${daysLabel(w.days)}, ${when}; 1d = ${hoursLabel(workingDayMs(w))} of working time; holidays not known`;
}

/** The JSON form (`clock` in the report and the explanation): the working week, the day length, and the label. */
export interface WorkingJson {
  kind: "working";
  days: Weekday[];
  /** "09:00-17:00", or null for whole days. */
  hours: string | null;
  timezone: string;
  /** The length of a day "d" in the durations shown. */
  daySeconds: number;
  /** The label the outputs print (workingLabel). */
  text: string;
}

/** The compact form of the agent text: "working mon,tue,wed,thu,fri 09:00-17:00 Europe/London | 1d = 8h". */
export function workingSpec(j: WorkingJson): string {
  return `working ${j.days.join(",")} ${j.hours ?? "whole-days"} ${j.timezone} | 1d = ${hoursLabel(j.daySeconds * 1000)}`;
}

/** The working week back from its JSON form, for a renderer that measures spans itself; null for calendar time. */
export function workingFromJson(j: WorkingJson | null | undefined): WorkingTime | null {
  if (!j) return null;
  const [start, end] = j.hours ? j.hours.split("-") : [];
  return { days: j.days, hours: start && end ? { start, end } : null, timezone: j.timezone };
}

/** Short, for a status bar, where the full label (workingLabel) would be cut: "working time, 1d = 8h". */
export function workingShort(j: WorkingJson): string {
  return `durations in working time, 1d = ${hoursLabel(j.daySeconds * 1000)}`;
}

export function workingJson(w: WorkingTime): WorkingJson {
  return {
    kind: "working",
    days: w.days,
    hours: w.hours ? `${w.hours.start}-${w.hours.end}` : null,
    timezone: w.timezone,
    daySeconds: workingDayMs(w) / 1000,
    text: workingLabel(w),
  };
}

const clocks = new Map<string, Clock>();

/** The clock of a working week; the calendar clock for null or undefined. Clocks are cached per week. */
export function clockOf(w: WorkingTime | null | undefined): Clock {
  if (!w) return CALENDAR;
  const key = JSON.stringify([w.days, w.hours, w.timezone]);
  let c = clocks.get(key);
  if (!c) {
    c = workingClock(w);
    if (clocks.size > 32) clocks.clear();
    clocks.set(key, c);
  }
  return c;
}

/**
 * The working clock (see the top of the file). Internally W(t), the working milliseconds before
 * t counted from a base day, is kept as a prefix sum per local day, so between(a, b) = W(b) - W(a)
 * is additive by construction and costs a few time-zone lookups.
 */
export function workingClock(w: WorkingTime): Clock {
  const zone = w.timezone;
  const days = new Set(w.days.map((d) => WEEKDAY_NAMES.indexOf(d)));
  const startMin = w.hours ? parseClockTime(w.hours.start, "hours") : 0;
  const endMin = w.hours ? parseClockTime(w.hours.end, "hours") : 1440;
  if (!days.size || endMin <= startMin) throw new RangeError("a working week needs a day and hours of positive length");

  const offset = (t: number): number => tzOffset(t, zone);
  /** The local calendar day of an instant, as days since 1970-01-01. */
  const localDay = (t: number): number => Math.floor((t + offset(t)) / DAY);
  /**
   * The first instant whose local wall-clock time is at or after `minute` of local day `day`
   * (`minute` 0 to 1440). This is monotone in (day, minute). Assumes at most one offset change
   * within 15 hours either side, which holds for every zone of the tz database.
   */
  const firstAt = (day: number, minute: number): number => {
    const x = day * DAY + minute * MINUTE; // the wall-clock time, read as UTC
    const lo = x - 15 * HOUR;
    const hi = x + 15 * HOUR;
    const [oLo, oHi] = [offset(lo), offset(hi)];
    if (oLo === oHi) return x - oLo;
    // The change: the first instant with the later offset, to the millisecond.
    let [a, b] = [lo, hi];
    while (b - a > 1) {
      const mid = Math.floor((a + b) / 2);
      if (offset(mid) === oHi) b = mid;
      else a = mid;
    }
    const change = b;
    const before = x - oLo; // valid only if before the change
    const after = x - oHi; // valid only at or after it
    if (before < change) return before;
    if (after >= change) return after;
    return change; // the wall-clock time was skipped: the first instant after it is the change
  };

  const periods = new Map<number, [number, number] | null>();
  const period = (day: number): [number, number] | null => {
    let p = periods.get(day);
    if (p !== undefined) return p;
    const weekday = (((day + 4) % 7) + 7) % 7; // 1970-01-01 was a Thursday
    if (!days.has(weekday)) p = null;
    else {
      const s = firstAt(day, startMin);
      const e = endMin === 1440 ? firstAt(day + 1, 0) : firstAt(day, endMin);
      p = e > s ? [s, e] : null;
    }
    periods.set(day, p);
    return p;
  };
  const len = (day: number): number => {
    const p = period(day);
    return p ? p[1] - p[0] : 0;
  };

  // cum(d): working ms of every period of the days before d, from the first day asked about.
  const cum = new Map<number, number>();
  let lowDay = Number.NaN;
  let highDay = Number.NaN;
  const cumAt = (d: number): number => {
    if (Number.isNaN(lowDay)) {
      lowDay = highDay = d;
      cum.set(d, 0);
    }
    while (d > highDay) {
      cum.set(highDay + 1, cum.get(highDay)! + len(highDay));
      highDay++;
    }
    while (d < lowDay) {
      cum.set(lowDay - 1, cum.get(lowDay)! - len(lowDay - 1));
      lowDay--;
    }
    return cum.get(d)!;
  };
  /**
   * W(t). The periods of days before localDay(t) - 1 end by t, and those after localDay(t) + 1
   * begin after it (a local day never steps back by a whole day), so three days decide the rest.
   */
  const W = (t: number): number => {
    const k = localDay(t) - 1;
    let sum = cumAt(k);
    for (let d = k; d <= k + 2; d++) {
      const p = period(d);
      if (p) sum += Math.min(Math.max(t - p[0], 0), p[1] - p[0]);
    }
    return sum;
  };

  return {
    between: (a, b) => (a === b ? 0 : W(b) - W(a)),
    add(t, ms) {
      if (!(ms >= 0) || !Number.isFinite(ms)) throw new RangeError(`cannot add ${ms} ms of working time`);
      if (ms === 0) return t;
      const target = W(t) + ms;
      let d = localDay(t) - 1;
      // cum(d) <= W(t) < target; find the day whose period reaches the target.
      while (cumAt(d) + len(d) < target) d++;
      return period(d)![0] + (target - cumAt(d));
    },
    dayMs: (endMin - startMin) * MINUTE,
    working: w,
  };
}

/** Whole seconds of working (or calendar) time from `a` to `b`, rounded down. */
export const clockSeconds = (clock: Clock, a: number, b: number): number => Math.floor(clock.between(a, b) / 1000);
