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
  const tz = report.window.timezone;
  return JSON.stringify(
    report,
    (key, value) =>
      TIME_KEYS.has(key) && typeof value === "number" && Number.isFinite(value) ? formatIsoInZone(value, tz) : value,
    2,
  );
}
