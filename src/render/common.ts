// Helpers shared by the text and Markdown renderers.

import type { FieldChange, IssueDiff } from "../diff.ts";
import type { Report } from "../report.ts";
import { formatClock, formatDateTime, formatElapsed } from "../time.ts";
import { sanitize } from "./ansi.ts";

/** Scope tags for an issue: "joined" and "left", naming the scope when the report has more than one. */
export function scopeTags(d: IssueDiff, r: Report): { joined: string[]; left: string[] } {
  const label = (id: string): string =>
    r.scopes.length > 1 ? (r.scopes.find((s) => s.id === id)?.title.replace(/ \((board|filter) \d+\)$/, "") ?? id) : "";
  return { joined: d.joinedScopeIds.map(label), left: d.leftScopeIds.map(label) };
}

/** The length of a day "d" in the report's durations: one working day under working time, else undefined (24 hours). */
export const dayOf = (r: Pick<Report, "clock">): number | undefined => r.clock?.daySeconds;

/** "Clock      working time: Mon to Fri, ...": the header line under working time; null for calendar time. */
export function clockLine(r: Pick<Report, "clock">): string | null {
  return r.clock ? r.clock.text : null;
}

/** Time of a change: the clock time for windows up to 36 hours, otherwise the date too. */
export function when(at: number, r: Report): string {
  const short = r.window.until - r.window.since <= 36 * 3_600_000;
  return short ? formatClock(at, r.window.timezone) : formatDateTime(at, r.window.timezone, false);
}

export function truncate(s: string, max: number): string {
  // Control characters in Jira text (escape sequences included) must not reach the terminal.
  const one = sanitize(s).replace(/\s+/g, " ").trim();
  // A cut never splits a character in two (a lone surrogate).
  return one.length > max ? `${one.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…` : one;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const dash = (v: string | null | undefined): string => (v === null || v === undefined || v === "" ? "—" : v);

/** One-line description of a field change, without the field name. `day` as formatElapsed's daySeconds. */
export function describeChange(c: FieldChange, maxValue = 60, day?: number): string {
  if (c.kind === "set") {
    const parts = [
      ...(c.added ?? []).map((v) => `+ ${truncate(v, maxValue)}`),
      ...(c.removed ?? []).map((v) => `− ${truncate(v, maxValue)}`),
    ];
    return parts.length ? parts.join(", ") : "no net change";
  }
  if (c.kind === "text") {
    const t = c.text ?? { added: [], removed: [] };
    if (!c.from && c.to) return `set (${plural(t.added.length, "line")})`;
    if (c.from && !c.to) return "cleared";
    if (!t.added.length && !t.removed.length) return "formatting changed";
    return `edited (+${t.added.length} −${t.removed.length} lines)`;
  }
  if (c.added?.length || c.removed?.length) {
    return [...(c.added ?? []).map((v) => `+ ${v}`), ...(c.removed ?? []).map((v) => `− ${v}`)].join(", ");
  }
  const path =
    timedPath(c, maxValue, day) ??
    (c.path && c.path.length > 2 ? compressPath(c.path.map((v) => truncate(v, maxValue))) : null);
  const base = path ?? `${truncate(dash(c.from), maxValue)} → ${truncate(dash(c.to), maxValue)}`;
  return c.reverted ? `${base} (reverted)` : base;
}

/** "A → B → C"; long paths keep the ends: "A → B → … → Y → Z (7 steps)". */
export function compressPath(path: string[], max = 6): string {
  if (path.length <= max) return path.join(" → ");
  return `${[...path.slice(0, 2), "…", ...path.slice(-2)].join(" → ")} (${path.length - 1} steps)`;
}

/** " (6d 4h)" after a status, for the time spent in it; empty when unknown. */
export const timeSuffix = (seconds: number | null | undefined, day?: number): string =>
  typeof seconds === "number" ? ` (${formatElapsed(seconds, day)})` : "";

/**
 * A status change with the time spent in each status it left: "Review (6d 4h) → Done",
 * "To Do (2d) → In Progress (3h 20m) → Done". Null when no time is known.
 */
export function timedPath(c: FieldChange, maxValue = 60, day?: number): string | null {
  const steps = c.steps;
  if (!steps?.length || steps.every((s) => s.seconds === null)) return null;
  const parts = steps.map((s) => `${truncate(dash(s.from), maxValue)}${timeSuffix(s.seconds, day)}`);
  parts.push(truncate(dash(steps[steps.length - 1]!.to), maxValue));
  return compressPath(parts);
}

/** Board columns left with their time, where it differs from the time in the status: "8d in column In Progress". */
export function columnTimes(c: FieldChange, day?: number): string[] {
  return (c.steps ?? [])
    .filter((s) => s.column && typeof s.columnSeconds === "number" && s.columnEnteredAt !== s.enteredAt)
    .map((s) => `${formatElapsed(s.columnSeconds!, day)} in column ${s.column}`);
}

/** Board column move as a suffix, only when the column changed. */
export function describeColumn(c: FieldChange, day?: number): string | null {
  if (!c.column) return null;
  if (c.column.from === c.column.to) return null;
  const left = (c.steps ?? []).find(
    (s) => s.column === c.column!.from && typeof s.columnSeconds === "number" && s.columnEnteredAt !== s.enteredAt,
  );
  const time = typeof left?.columnSeconds === "number" ? ` after ${formatElapsed(left.columnSeconds, day)}` : "";
  return `column ${dash(c.column.from ?? "off board")} → ${dash(c.column.to ?? "off board")}${time}`;
}

/** Changed lines of a text field, at most `max` lines. */
export function textLines(c: FieldChange, max: number, width = 100): string[] {
  if (c.kind !== "text" || !c.text) return [];
  const lines = [
    ...c.text.removed.map((l) => `− ${truncate(l, width)}`),
    ...c.text.added.map((l) => `+ ${truncate(l, width)}`),
  ];
  if (lines.length > max) return [...lines.slice(0, max), `… ${lines.length - max} more lines`];
  return lines;
}
