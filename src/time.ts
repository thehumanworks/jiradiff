// Time parsing and formatting in an explicit IANA time zone.

import { UsageError } from "./errors.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const UNITS: Array<[RegExp, number]> = [
  [/^(m|min|mins|minute|minutes)$/, MINUTE],
  [/^(h|hr|hrs|hour|hours)$/, HOUR],
  [/^(d|day|days)$/, DAY],
  [/^(w|wk|wks|week|weeks)$/, 7 * DAY],
];

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

const dtfCache = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    dtfCache.set(tz, f);
  }
  return f;
}

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

export function assertTimeZone(tz: string): string {
  try {
    partsFormatter(tz);
    return tz;
  } catch {
    throw new UsageError(`Unknown time zone "${tz}". Use an IANA name such as Europe/London.`);
  }
}

export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function zonedParts(instant: number, tz: string): ZonedParts {
  const parts = partsFormatter(tz).formatToParts(new Date(instant));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0");
  const year = get("year");
  const month = get("month");
  const day = get("day");
  return {
    year,
    month,
    day,
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

/** Offset of the zone from UTC at an instant, in milliseconds (positive east of UTC). */
export function tzOffset(instant: number, tz: string): number {
  const p = zonedParts(instant, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - (instant - (((instant % 1000) + 1000) % 1000));
}

/** Convert a wall-clock time in a zone to an instant. */
export function zonedToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  tz: string,
): number {
  // Two passes settle the offset, also next to a daylight-saving change.
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const firstPass = guess - tzOffset(guess, tz);
  return guess - tzOffset(firstPass, tz);
}

/** Midnight in `tz` of the day of `instant`, `dayDelta` days later. */
export function startOfDay(instant: number, tz: string, dayDelta = 0): number {
  const p = zonedParts(instant, tz);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + dayDelta));
  return zonedToInstant(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 0, 0, 0, tz);
}

/**
 * Parse a time expression relative to `now`.
 * Accepted: now, 24h, 3d, 2w, 90m (optionally followed by "ago"), today, yesterday,
 * weekday names (most recent one, at 00:00), YYYY-MM-DD, YYYY-MM-DD HH:mm[:ss],
 * and full ISO timestamps with Z or an offset.
 */
export function parseTime(spec: string, now: number, tz: string): number {
  const s = spec.trim().toLowerCase();
  if (s === "" || s === "now") return now;

  const rel = /^-?(\d+(?:\.\d+)?)\s*([a-z]+)(?:\s+ago)?$/.exec(s);
  if (rel) {
    const unit = UNITS.find(([re]) => re.test(rel[2] ?? ""));
    if (unit) return now - Number(rel[1]) * unit[1];
  }

  if (s === "today") return startOfDay(now, tz);
  if (s === "yesterday") return startOfDay(now, tz, -1);

  const wd = WEEKDAYS.findIndex((w) => w === s || w.slice(0, 3) === s);
  if (wd >= 0) {
    const today = zonedParts(now, tz).weekday;
    const back = (today - wd + 7) % 7;
    return startOfDay(now, tz, -back);
  }

  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (date) return zonedToInstant(Number(date[1]), Number(date[2]), Number(date[3]), 0, 0, 0, tz);

  const local = /^(\d{4})-(\d{2})-(\d{2})[t ](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (local) {
    return zonedToInstant(
      Number(local[1]),
      Number(local[2]),
      Number(local[3]),
      Number(local[4]),
      Number(local[5]),
      Number(local[6] ?? "0"),
      tz,
    );
  }

  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(spec.trim())) {
    const t = Date.parse(spec.trim());
    if (!Number.isNaN(t)) return t;
  }

  throw new Error(
    `Cannot read the time "${spec}". Examples: now, 24h, 3d, yesterday, monday, 2026-11-25, "2026-11-25 09:00", 2026-11-25T09:00:00Z`,
  );
}

/** A length of time such as 12w, 84d or 36h, in milliseconds. "0" is 0. */
export function parseDuration(spec: string): number {
  const s = spec.trim().toLowerCase();
  if (/^0+(\.0*)?$/.test(s)) return 0;
  const m = /^(\d+(?:\.\d+)?)\s*([a-z]+)$/.exec(s);
  const unit = m && UNITS.find(([re]) => re.test(m[2]!));
  if (!m || !unit) throw new Error(`Cannot read the duration "${spec}". Examples: 12w, 84d, 36h, or 0 for off.`);
  return Number(m[1]) * unit[1];
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** Format for JQL date clauses, which Jira reads in the API user's profile time zone. */
export function formatJqlDate(instant: number, jiraTz: string): string {
  const p = zonedParts(instant, jiraTz);
  return `${p.year}/${pad(p.month)}/${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WD_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Wed 25 Nov 2026 20:56" */
export function formatDateTime(instant: number, tz: string, withYear = true): string {
  const p = zonedParts(instant, tz);
  const year = withYear ? ` ${p.year}` : "";
  return `${WD_SHORT[p.weekday]} ${p.day} ${MONTHS[p.month - 1]}${year} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** "Wed 25 Nov" */
export function formatDay(instant: number, tz: string): string {
  const p = zonedParts(instant, tz);
  return `${WD_SHORT[p.weekday]} ${p.day} ${MONTHS[p.month - 1]}`;
}

/** "14:02" */
export function formatClock(instant: number, tz: string): string {
  const p = zonedParts(instant, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** "2026-11-25" in the given zone. */
export function formatIsoDay(instant: number, tz: string): string {
  const p = zonedParts(instant, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** "24h", "3d", "3d 4h", "45m" */
export function formatDuration(ms: number): string {
  const abs = Math.abs(ms);
  if (abs < HOUR) return `${Math.round(abs / MINUTE)}m`;
  if (abs < 2 * DAY) return `${Math.round(abs / HOUR)}h`;
  const days = Math.floor(abs / DAY);
  const hours = Math.round((abs - days * DAY) / HOUR);
  return hours ? `${days}d ${hours}h` : `${days}d`;
}

/**
 * Time spent somewhere, compact: "45m", "3h 20m", "6d 4h". Rounds down, so it never overstates.
 * `daySeconds` is the length of a day "d": 24 hours, or one working day under --working-hours
 * (8 hours for 09:00 to 17:00), so "1d 2h" is then 10 working hours.
 */
export function formatElapsed(seconds: number, daySeconds = 86_400): string {
  if (daySeconds !== 86_400) {
    const s = Math.floor(seconds);
    if (s < daySeconds) return formatElapsed(s);
    const d = Math.floor(s / daySeconds);
    const h = Math.floor((s - d * daySeconds) / 3600);
    return h ? `${d}d ${h}h` : `${d}d`;
  }
  const m = Math.floor(seconds / 60);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return h % 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
}

/** ISO timestamp with the zone's offset, e.g. 2026-11-25T20:56:00+00:00 */
export function formatIsoInZone(instant: number, tz: string): string {
  const p = zonedParts(instant, tz);
  const off = Math.round(tzOffset(instant, tz) / MINUTE);
  const sign = off >= 0 ? "+" : "-";
  const oh = pad(Math.floor(Math.abs(off) / 60));
  const om = pad(Math.abs(off) % 60);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${sign}${oh}:${om}`;
}

/** Whole days between two calendar dates given as YYYY-MM-DD (b - a). */
export function daysBetween(a: string, b: string): number | null {
  const pa = Date.parse(`${a.slice(0, 10)}T00:00:00Z`);
  const pb = Date.parse(`${b.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(pa) || Number.isNaN(pb)) return null;
  return Math.round((pb - pa) / DAY);
}
