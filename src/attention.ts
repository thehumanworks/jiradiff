// Rules that mark a change as needing the manager's attention. Each rule is simple and
// explainable; the code is in the JSON output so agents can filter on it.

import type { FieldChange, IssueDiff } from "./diff.ts";
import { norm } from "./fields.ts";
import { daysBetween } from "./time.ts";
import type { StatusCategory } from "./types.ts";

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
} as const;

export type AttentionCode = keyof typeof ATTENTION_RULES;

export interface Attention {
  code: AttentionCode;
  message: string;
  field?: string;
}

export interface AttentionContext {
  /** Priority ids, highest first. */
  priorityOrder: string[];
  priorityIdAtEnd: string | null;
}

const CATEGORY_RANK: Record<StatusCategory, number> = { new: 0, indeterminate: 1, done: 2, unknown: -1 };
const BLOCKED = /block|on hold|impediment/i;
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
          push({ code: "due_date_slipped", field: c.field, message: `${c.field} slipped ${c.from} → ${c.to} (+${days}d)` });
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
      } else if (c.fromCategory && c.toCategory && CATEGORY_RANK[c.toCategory] >= 0 && CATEGORY_RANK[c.fromCategory] >= 0) {
        if (CATEGORY_RANK[c.toCategory] < CATEGORY_RANK[c.fromCategory]) {
          push({ code: "moved_back", field: c.field, message: `Moved back: ${c.from} → ${c.to}` });
        }
      }
      if (BLOCKED.test(c.to ?? "") && !BLOCKED.test(c.from ?? "")) {
        push({ code: "blocked", field: c.field, message: `Status is now ${c.to}` });
      }
    }

    if (c.fieldId === "resolution" && c.fromId && !c.toId) {
      push({ code: "reopened", field: c.field, message: `Resolution cleared (was ${c.from})` });
    }

    if (norm(c.field) === "flagged" && c.to) {
      push({ code: "flagged", field: c.field, message: `Flagged: ${c.to}` });
    }

    if (c.fieldId === "priority" && c.fromId && c.toId) {
      const fi = ctx.priorityOrder.indexOf(c.fromId);
      const ti = ctx.priorityOrder.indexOf(c.toId);
      if (fi >= 0 && ti >= 0 && ti < fi) push({ code: "priority_raised", field: c.field, message: `Priority raised: ${c.from} → ${c.to}` });
    }

    if (c.fieldId === "assignee" && c.fromId && !c.toId && d.statusCategory !== "done") {
      push({ code: "unassigned", field: c.field, message: `Unassigned (was ${c.from})` });
    }

    if (norm(c.field) === "link") {
      const blocker = c.added?.find((l) => /is blocked by/i.test(l));
      if (blocker) push({ code: "blocked", field: c.field, message: blocker });
    }
  }

  if (d.isNew && ctx.priorityIdAtEnd && ctx.priorityOrder.length >= 3) {
    const i = ctx.priorityOrder.indexOf(ctx.priorityIdAtEnd);
    if (i >= 0 && i <= 1) push({ code: "new_high_priority", message: `New ${d.priority} priority ${d.issueType ?? "issue"}` });
  }
  return out;
}
