// Time in status: how long an issue stayed in each status (and board column) before it moved on.
// Computed from the full changelog, so time spent before a report's window counts too.

import type { BoardColumn, ChangeHistory } from "./types.ts";
import { CALENDAR, type Clock } from "./workingtime.ts";

/** One status change, with the time spent in the status it left. */
export interface StatusStep {
  /** When the issue left `from` for `to` (epoch ms). */
  at: number;
  from: string | null;
  fromId: string | null;
  to: string | null;
  toId: string | null;
  /** When the issue entered `from`: the previous status change, or the issue's creation. Null when unknown. */
  enteredAt: number | null;
  /** Elapsed whole seconds spent in `from`, rounded down. Null when unknown. */
  seconds: number | null;
  /** With board columns: the column of `from`, null when `from` is on no column. */
  column?: string | null;
  /** Only when the step leaves its column: when the issue entered that column, and whole seconds in it. Null when unknown. */
  columnEnteredAt?: number | null;
  columnSeconds?: number | null;
}

const blank = (v: string | null | undefined): string | null =>
  v === undefined || v === null || v.trim() === "" ? null : v;

/**
 * Every status change in an issue's changelog, oldest first, with the time the issue spent in
 * the status it left: from the change that entered it (or the issue's creation, for the first
 * one) to the change that left it. With board columns, a step that leaves a column also gets
 * the time in that column: the unbroken time across the statuses of that column.
 *
 * The result never guesses: when the creation time is unknown, or the changelog has a gap (a
 * change leaves a status that the previous change did not enter), the times are null.
 * A step depends only on earlier changes, so later changes never alter it. Times are measured with
 * `clock`: calendar time by default, or working time (see workingtime.ts).
 */
export function statusSteps(
  histories: ChangeHistory[],
  created: number | null,
  columns?: BoardColumn[],
  clock: Clock = CALENDAR,
): StatusStep[] {
  const sorted = [...histories].sort((a, b) => a.at - b.at || Number(a.id) - Number(b.id));
  const columnOf = (id: string | null): string | null =>
    id ? (columns?.find((c) => c.statusIds.includes(id))?.name ?? null) : null;
  const known = (t: number | null | undefined): t is number => typeof t === "number" && Number.isFinite(t) && t > 0;
  const span = (from: number | null, to: number): number | null =>
    from !== null && to >= from ? Math.floor(clock.between(from, to) / 1000) : null;

  const out: StatusStep[] = [];
  let enteredAt: number | null = known(created) ? created : null;
  let columnEnteredAt = enteredAt;
  let prevToId: string | null | undefined;
  for (const h of sorted) {
    for (const item of h.items) {
      if (item.fieldId !== "status") continue;
      const fromId = blank(item.from);
      const toId = blank(item.to);
      if (prevToId !== undefined && prevToId !== fromId) enteredAt = columnEnteredAt = null; // A gap in the changelog.
      const seconds = span(enteredAt, h.at);
      // A change before the entry time (a creation time later than the history): the column's start is unknown too.
      if (seconds === null) columnEnteredAt = null;
      const step: StatusStep = {
        at: h.at,
        from: blank(item.fromText),
        fromId,
        to: blank(item.toText),
        toId,
        enteredAt: seconds === null ? null : enteredAt,
        seconds,
      };
      if (columns) {
        const col = columnOf(fromId);
        step.column = col;
        if (col !== columnOf(toId)) {
          const colSeconds = col === null ? null : span(columnEnteredAt, h.at);
          if (col !== null) {
            step.columnEnteredAt = colSeconds === null ? null : columnEnteredAt;
            step.columnSeconds = colSeconds;
          }
          columnEnteredAt = h.at;
        }
      }
      out.push(step);
      enteredAt = h.at;
      prevToId = toId;
    }
  }
  return out;
}
