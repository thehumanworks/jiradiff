// JSON output for coding agents and scripts. Times are ISO 8601 strings in the report's time zone.

import type { Report } from "../report.ts";
import { formatIsoInZone } from "../time.ts";

const TIME_KEYS = new Set([
  "since",
  "until",
  "generatedAt",
  "created",
  "updated",
  "firstAt",
  "lastAt",
  "lastChangeAt",
  "at",
  "startedAt",
  "enteredAt",
  "columnEnteredAt",
  "lastActivityAt",
  "statusEnteredAt",
  "dueAt",
  "p50At",
  "p85At",
  "p50LowAt",
  "p85LowAt",
]);

export function renderJson(report: Report): string {
  return jsonWithTimes(report, report.window.timezone);
}

/** Any value as JSON, with the times (by their key, see TIME_KEYS) as ISO 8601 strings in `tz`. */
export function jsonWithTimes(value: unknown, tz: string): string {
  return JSON.stringify(
    value,
    (key, v) => (TIME_KEYS.has(key) && typeof v === "number" && Number.isFinite(v) ? formatIsoInZone(v, tz) : v),
    2,
  );
}
