// Rules that mark a change as needing the manager's attention. Each rule is simple and
// explainable; the code is in the JSON output so agents can filter on it.

import type { FieldChange, IssueDiff } from "./diff.ts";
import type { DueRiskKind } from "./forecast.ts";
import { norm } from "./fields.ts";
import { daysBetween, formatElapsed } from "./time.ts";
import { CALENDAR, type Clock } from "./workingtime.ts";
import { statusSteps } from "./timeinstatus.ts";
import type { BoardColumn, IssueRecord, StatusCategory, StatusInfo } from "./types.ts";

export const ATTENTION_RULES = {
  due_date_slipped: "A due date (or target end / deadline) moved later",
  due_date_removed: "A due date was cleared",
  reopened: "Moved out of a Done status, or the resolution was cleared",
  moved_back: "Moved to an earlier board column (or an earlier status category)",
  blocked: "Moved to a blocked / on-hold status, or got an 'is blocked by' link",
  flagged: "Flagged (impediment)",
  priority_raised: "Priority went up",
  unassigned: "Assignee removed from an issue that is not done",
  new_high_priority: "New issue with one of the two highest priorities",
  stalled:
    "In progress (status category In Progress) with no change or comment for --stalled-days days (default 5); checked only when the window ends now",
  slow_for_column:
    "In an in-progress column for longer than usual: its time there (all visits since it was last reopened) is above the 85th percentile and at least twice the median of the cards done in the --history period (default 12 weeks), and at least 4 hours; judged only where 10 or more done cards give a usual time. A stalled card that is also slow gets one stalled item, with the usual time added",
  due_date_at_risk:
    "Open with a due date that is over (overdue), before the time half of the comparable cards took (likely late), or before the time about 85% of them took (at risk); the comparable cards are those done in the --history period. Checked only when the window ends now",
} as const;

export type AttentionCode = keyof typeof ATTENTION_RULES;

export interface Attention {
  code: AttentionCode;
  message: string;
  field?: string;
  /** due_date_at_risk only: overdue, likely_late or at_risk. */
  risk?: DueRiskKind;
}

export interface AttentionContext {
  /** Priority ids, highest first. */
  priorityOrder: string[];
  priorityIdAtEnd: string | null;
}

const CATEGORY_RANK: Record<StatusCategory, number> = { new: 0, indeterminate: 1, done: 2, unknown: -1 };
const BLOCKED = /block|on hold|impediment/i;

// One definition of "blocked" and "flagged", shared by the attention rules and the card explanation.
/** A status whose name looks like blocked: blocked, on hold, impediment. */
export const looksBlocked = (statusName: string | null | undefined): boolean => BLOCKED.test(statusName ?? "");
/** The Flagged field (its name, normalised, is "flagged"). */
export const isFlaggedField = (field: string | null | undefined): boolean => norm(field) === "flagged";
/** The changelog's issue-link field. */
export const isLinkField = (field: string | null | undefined): boolean => norm(field) === "link";
/** A link text such as "This issue is blocked by XYZ-1". */
export const isBlockedByLink = (text: string | null | undefined): boolean => /is blocked by/i.test(text ?? "");
const DUE_LIKE = /due|deadline|target end|end date|release date/i;

function isDueLike(c: FieldChange): boolean {
  return c.group === "dates" && (c.fieldId === "duedate" || DUE_LIKE.test(c.field));
}

export function attentionFor(d: IssueDiff, ctx: AttentionContext): Attention[] {
  const out: Attention[] = [];
  const push = (a: Attention): void => {
    if (!out.some((x) => x.code === a.code)) out.push(a);
  };

  for (const c of d.changes) {
    if (c.reverted) continue;

    if (isDueLike(c) && c.fromId) {
      if (!c.toId) {
        push({ code: "due_date_removed", field: c.field, message: `${c.field} removed (was ${c.from})` });
      } else {
        const days = daysBetween(c.fromId, c.toId);
        if (days !== null && days > 0) {
          push({
            code: "due_date_slipped",
            field: c.field,
            message: `${c.field} slipped ${c.from} → ${c.to} (+${days}d)`,
          });
        }
      }
    }

    if (c.fieldId === "status") {
      const col = c.column;
      if (c.fromCategory === "done" && c.toCategory && c.toCategory !== "done") {
        push({ code: "reopened", field: c.field, message: `Reopened: ${c.from} → ${c.to}` });
      } else if (col && col.fromIndex !== null && col.toIndex !== null) {
        if (col.toIndex < col.fromIndex) {
          push({ code: "moved_back", field: c.field, message: `Moved back: ${col.from} → ${col.to}` });
        }
      } else if (
        c.fromCategory &&
        c.toCategory &&
        CATEGORY_RANK[c.toCategory] >= 0 &&
        CATEGORY_RANK[c.fromCategory] >= 0
      ) {
        if (CATEGORY_RANK[c.toCategory] < CATEGORY_RANK[c.fromCategory]) {
          push({ code: "moved_back", field: c.field, message: `Moved back: ${c.from} → ${c.to}` });
        }
      }
      if (looksBlocked(c.to) && !looksBlocked(c.from)) {
        push({ code: "blocked", field: c.field, message: `Status is now ${c.to}` });
      }
    }

    if (c.fieldId === "resolution" && c.fromId && !c.toId) {
      push({ code: "reopened", field: c.field, message: `Resolution cleared (was ${c.from})` });
    }

    if (isFlaggedField(c.field) && c.to) {
      push({ code: "flagged", field: c.field, message: `Flagged: ${c.to}` });
    }

    if (c.fieldId === "priority" && c.fromId && c.toId) {
      const fi = ctx.priorityOrder.indexOf(c.fromId);
      const ti = ctx.priorityOrder.indexOf(c.toId);
      if (fi >= 0 && ti >= 0 && ti < fi)
        push({ code: "priority_raised", field: c.field, message: `Priority raised: ${c.from} → ${c.to}` });
    }

    if (c.fieldId === "assignee" && c.fromId && !c.toId && d.statusCategory !== "done") {
      push({ code: "unassigned", field: c.field, message: `Unassigned (was ${c.from})` });
    }

    if (isLinkField(c.field)) {
      const blocker = c.added?.find(isBlockedByLink);
      if (blocker) push({ code: "blocked", field: c.field, message: blocker });
    }
  }

  if (d.isNew && ctx.priorityIdAtEnd && ctx.priorityOrder.length >= 3) {
    const i = ctx.priorityOrder.indexOf(ctx.priorityIdAtEnd);
    if (i >= 0 && i <= 1)
      push({ code: "new_high_priority", message: `New ${d.priority} priority ${d.issueType ?? "issue"}` });
  }
  return out;
}

export const DAY_MS = 86_400_000;

/** Why an issue counts as stalled at the end of the window. Times in epoch ms, durations in whole seconds. */
export interface StalledInfo {
  /** The last changelog entry or comment (created or edited), or the issue's creation. */
  lastActivityAt: number;
  /** From the last activity to the end of the window. */
  seconds: number;
  status: string | null;
  /** When the issue entered its current status, and the time in it; null when the changelog cannot tell. */
  statusEnteredAt: number | null;
  statusSeconds: number | null;
  /** Board scopes: the current column, when the issue entered it, and the time in it (null when unknown). */
  column?: string | null;
  columnEnteredAt?: number | null;
  columnSeconds?: number | null;
}

export interface StalledOptions {
  /** End of the window (epoch ms). */
  until: number;
  /**
   * No activity for at least this many days: of 24 hours, or with a working clock, working days
   * (24 working hours each on whole working days, or the length of the working hours).
   */
  days: number;
  /** The clock the quiet time and the times in status and column are measured with; calendar by default. */
  clock?: Clock;
  statuses: Map<string, StatusInfo>;
  /** Columns of the board the issue is listed on, for the time in its column. */
  columns?: BoardColumn[];
}

/**
 * The `stalled` rule: the issue's status category is In Progress at the end of the window, and
 * its last changelog entry or comment (or its creation) is at least `days` days old then.
 * Every changelog entry counts as activity, bots' too. Null when the issue is not stalled.
 */
export function stalledFor(issue: IssueRecord, o: StalledOptions): { info: StalledInfo; attention: Attention } | null {
  if (!(o.days > 0)) return null;
  const statusId = issue.status?.id ?? null;
  const category = (statusId ? o.statuses.get(statusId)?.category : undefined) ?? issue.status?.category;
  if (category !== "indeterminate") return null;
  const times = [
    issue.created,
    ...issue.histories.map((h) => h.at),
    ...issue.comments.flatMap((c) => [c.created, c.updated]),
  ].filter((t) => Number.isFinite(t) && t > 0 && t <= o.until);
  // No known time at all (no creation time, no history): the changelog cannot tell, so nothing is shown.
  if (!times.length) return null;
  const last = Math.max(...times);
  const clock = o.clock ?? CALENDAR;
  if (clock.between(last, o.until) < o.days * clock.dayMs) return null;

  const secs = (from: number | null): number | null =>
    from !== null && from > 0 && from <= o.until ? Math.floor(clock.between(from, o.until) / 1000) : null;
  const steps = statusSteps(issue.histories, issue.created, o.columns, clock);
  const lastStep = steps[steps.length - 1];
  // The current status was entered by the last status change, or at creation when there is none.
  const statusEnteredAt = lastStep
    ? lastStep.toId === statusId
      ? lastStep.at
      : null
    : issue.created > 0
      ? issue.created
      : null;
  const info: StalledInfo = {
    lastActivityAt: last,
    seconds: Math.floor(clock.between(last, o.until) / 1000),
    status: issue.status?.name ?? null,
    statusEnteredAt,
    statusSeconds: secs(statusEnteredAt),
  };
  let where = `in ${info.status ?? "an in-progress status"}`;
  let held = info.statusSeconds;
  if (o.columns?.length) {
    const columnOf = (id: string | null): string | null =>
      id ? (o.columns!.find((c) => c.statusIds.includes(id))?.name ?? null) : null;
    const column = columnOf(statusId);
    // Walk back through the status changes while they stay in the current column.
    let entered: number | null = null;
    if (column !== null && statusEnteredAt !== null) {
      let expect = statusId;
      entered = issue.created > 0 ? issue.created : null;
      for (let i = steps.length - 1; i >= 0; i--) {
        const s = steps[i]!;
        if (s.toId !== expect) {
          entered = null; // A gap in the changelog.
          break;
        }
        if (columnOf(s.fromId) !== column) {
          entered = s.at;
          break;
        }
        expect = s.fromId;
      }
    }
    info.column = column;
    info.columnEnteredAt = entered;
    info.columnSeconds = secs(entered);
    if (column !== null) {
      where = `in column ${column}`;
      held = info.columnSeconds;
    }
  }
  return {
    info,
    attention: { code: "stalled", message: stalledMessage(info.seconds, held, where, clock.dayMs / 1000) },
  };
}

/** "No activity for 10d · 13d in column In Progress": the stalled rule's message; `held` null when the time there is unknown. */
export function stalledMessage(quietSeconds: number, held: number | null, where: string, daySeconds?: number): string {
  return `No activity for ${formatElapsed(quietSeconds, daySeconds)}${held === null ? ` ${where}` : ` · ${formatElapsed(held, daySeconds)} ${where}`}`;
}
