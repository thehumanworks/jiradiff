// Why a card took so long: one card's current cycle, explained from its changelog (feature C of
// the flow design). Pure, with no I/O. It reports what Jira recorded and how sure it is: time per
// column against what is usual there, moves back, and the conditions the card was in (flagged,
// in a blocked status, blocked by a link, unassigned). It names a main condition only when it
// covers at least 40% of the time since the card started, and says "while", never "because":
// the changelog tells what was true, not why the card waited.

import { isBlockedByLink, isFlaggedField, isLinkField, looksBlocked } from "./attention.ts";
import {
  type Baseline,
  cardColumnTimes,
  cycleStart,
  flowColumns,
  hasGap,
  inProgressColumns,
  judgeColumnTime,
  staysFor,
  type VerdictKind,
} from "./flow.ts";
import { type DueRisk, dueRisk, type Forecast } from "./forecast.ts";
import { sanitize } from "./render/ansi.ts";
import { formatIsoInZone } from "./time.ts";
import { statusSteps } from "./timeinstatus.ts";
import type { BoardColumn, ChangeHistory, ChangeItem, IssueRecord, StatusInfo } from "./types.ts";
import { CALENDAR, type WorkingJson, workingJson, workingSpec } from "./workingtime.ts";

/** A condition is the main one only when it covers at least this share of the elapsed time. */
export const MAIN_SHARE = 0.4;

/** A time span [start, end] in epoch ms. */
export type Span = [start: number, end: number];

export type ConditionKind = "flagged" | "blocked_status" | "blocked_link" | "unassigned";
const CONDITION_ORDER: ConditionKind[] = ["flagged", "blocked_status", "blocked_link", "unassigned"];

/** The column's usual time: from the baseline's done cards. */
export interface Usual {
  n: number;
  p25Seconds: number;
  medianSeconds: number;
  p75Seconds: number;
  p85Seconds: number;
}

/** The card's time in one column in its current cycle. */
export interface ColumnExplanation {
  column: string;
  /** Visits in the cycle, including any whose time a changelog gap hides. */
  visits: number;
  /** Whole seconds in the column over the visits whose time is known (as `cardColumnTimes`). */
  seconds: number;
  /** Every visit's time is known, so `seconds` is the whole time; else it is a lower bound. */
  complete: boolean;
  /** The card is in the column at `asof`. */
  open: boolean;
  /** Share of the elapsed time (since the card started) spent in this column; null when none of it. */
  share: number | null;
  /** Null for a column that is not in progress (To Do, Done): such columns are not judged. */
  verdict: VerdictKind | null;
  /** The time as a multiple of the column's median; null without a baseline or a 0 median. */
  ratio: number | null;
  usual: Usual | null;
  /** Timeline: each visit's [entered, left] (left = `asof` for the open visit), oldest first. */
  spans: Span[];
}

/** One stretch of time while a condition held. */
export interface ConditionPeriod {
  /** When it began; null when it held before the first recorded change (since creation). */
  setAt: number | null;
  /** When it ended; null when it still holds at `asof`. */
  clearedAt: number | null;
  /** Who made the change that began or ended it (changelog author); null when not recorded. */
  setBy: string | null;
  clearedBy: string | null;
  /** blocked_status: the status's name when the period began. */
  status?: string;
  /** Timeline: the period clipped to the cycle, [max(setAt, cycle.from), min(clearedAt, asof)]. */
  span: Span;
  /** Whole seconds of the period within the elapsed time (since the card started). */
  seconds: number;
}

export interface CardCondition {
  kind: ConditionKind;
  /** blocked_link: the key of the blocking issue. */
  blocker?: string;
  /** blocked_link with more than one blocker: the time while any of them was linked (no `blocker`). */
  any?: true;
  /** Whole seconds within the elapsed time, over all periods. At most `cycle.elapsedSeconds`. */
  seconds: number;
  /** `seconds` / elapsed; null when the elapsed time is 0. Conditions overlap, so shares can add up to more than 1. */
  share: number | null;
  periods: ConditionPeriod[];
}

export interface MoveBack {
  at: number;
  /** The column it left; null when the changelog does not tell (a gap). */
  from: string | null;
  to: string;
  by: string | null;
}

export interface LastActivity {
  at: number;
  kind: "change" | "comment" | "created";
  /** For changes: the fields changed. */
  fields?: string[];
  by: string | null;
  secondsAgo: number;
}

export type MainCause =
  | { kind: "condition"; condition: ConditionKind; blocker?: string; any?: true; seconds: number; share: number }
  | { kind: "column"; column: string; seconds: number; share: number };

/**
 * The forecast (look-alike cards, see `forecastCard`) and the risk to the due date, when the
 * caller passes a forecast to explainCard. explainText prints its lines only when it is there.
 */
export interface CardForecast extends Forecast {
  /** Set when the card has a due date and explainCard was given the time zone to read it in. */
  due?: DueRisk;
}

export interface CardExplanation {
  key: string;
  id: string;
  url: string;
  summary: string;
  issueType: string | null;
  priority: string | null;
  /** At `asof`, from the changelog. */
  assignee: string | null;
  dueDate: string | null;
  scopeId: string;
  scopeLabel: string | null;
  /** The time the card is explained at (--until). */
  asof: number;
  baseline: { since: number; until: number; cards: number; truncated: boolean; minCards: number };
  /**
   * Only under working time: the clock every duration and share here is measured with (the
   * baseline's), with the length of a day "d" (`daySeconds`). Absent: calendar time.
   */
  clock?: WorkingJson;
  /** Where the card is at `asof`: status, column, since when (column entry) and who moved it there. */
  now: {
    status: string | null;
    /** When the card entered its status (the last status change, or the creation), and who moved it. */
    statusSince: number | null;
    statusSeconds: number | null;
    statusBy: string | null;
    /** The column of the status, when it entered the column (unbroken), and who moved it. */
    column: string | null;
    columnSince: number | null;
    columnSeconds: number | null;
    columnBy: string | null;
  };
  cycle: {
    /** Start of the current cycle: the creation, or the done that a reopening followed. Timelines start here. */
    from: number | null;
    /** Reopened cards: when and by whom the card left done to begin this cycle. */
    reopenedAt: number | null;
    reopenedBy: string | null;
    /** First entry into an in-progress column in the cycle; null when not started. */
    startedAt: number | null;
    startedBy: string | null;
    /** When the card was done, if it is done at `asof`. */
    doneAt: number | null;
    /** Elapsed: from `startedAt` (or `from` when not started) to `doneAt` (or `asof`). Shares are of this. */
    elapsedFrom: number | null;
    elapsedSeconds: number;
  };
  /** The column the verdict line is about: the slowest judged one, else the current one, else the one with most time. */
  verdict: { column: string; kind: VerdictKind } | null;
  /** The condition covering at least 40% of the elapsed time, else the column with the most of it. */
  main: MainCause | null;
  /** In board order. */
  columns: ColumnExplanation[];
  conditions: CardCondition[];
  movesBack: MoveBack[];
  lastActivity: LastActivity | null;
  /** What the changelog cannot tell. */
  unknown: string[];
  forecast?: CardForecast;
}

export interface ExplainOptions {
  scopeLabel?: string;
  /** The card's forecast at `until` (`forecastCard`); without it there is no forecast line. */
  forecast?: Forecast | null;
  /** The zone the due date (a calendar day) is read in, the Jira profile's; without it no due-date risk. */
  jiraTimeZone?: string;
}

const blank = (v: string | null | undefined): string | null =>
  v === undefined || v === null || v.trim() === "" ? null : v;
const known = (t: number | null | undefined): t is number => typeof t === "number" && Number.isFinite(t) && t > 0;
const KEY = /\b[A-Z][A-Z0-9_]*-\d+\b/;

interface Toggle {
  at: number;
  on: boolean;
  by: string | null;
  status?: string;
}

interface RawPeriod {
  setAt: number | null;
  clearedAt: number | null;
  setBy: string | null;
  clearedBy: string | null;
  status?: string;
}

/** Periods while a condition held, from its state before the first change and the changes up to `asof`. */
function periodsOf(initial: { on: boolean; status?: string }, toggles: Toggle[], asof: number): RawPeriod[] {
  const out: RawPeriod[] = [];
  let open: RawPeriod | null = initial.on
    ? {
        setAt: null,
        clearedAt: null,
        setBy: null,
        clearedBy: null,
        ...(initial.status ? { status: initial.status } : {}),
      }
    : null;
  for (const t of toggles) {
    if (t.at > asof) break;
    if (t.on && !open) {
      open = { setAt: t.at, clearedAt: null, setBy: t.by, clearedBy: null, ...(t.status ? { status: t.status } : {}) };
    } else if (!t.on && open) {
      out.push({ ...open, clearedAt: t.at, clearedBy: t.by });
      open = null;
    }
  }
  if (open) out.push(open);
  return out;
}

/** Each changelog item with its entry, oldest first (the order statusSteps uses). */
function itemsOf(issue: IssueRecord): Array<{ h: ChangeHistory; it: ChangeItem }> {
  const sorted = [...issue.histories].sort((a, b) => a.at - b.at || Number(a.id) - Number(b.id));
  return sorted.flatMap((h) => h.items.map((it) => ({ h, it })));
}

const isAssignee = (it: ChangeItem): boolean =>
  it.fieldId === "assignee" || (!it.fieldId && it.field.toLowerCase() === "assignee");

/**
 * Explain one card at `until` against its scope's baseline. Only the card's current cycle counts
 * (see `cycleStart`): a reopened card is explained from its reopening on. Conditions are rebuilt
 * from the changelog: Flagged set, a status whose name looks blocked, an "is blocked by" link, no
 * assignee. Shares are of the elapsed time since the card started (its first entry into an
 * in-progress column in the cycle) until it was done, or until `until`.
 */
export function explainCard(
  issue: IssueRecord,
  b: Baseline,
  columns: BoardColumn[] | undefined,
  until: number,
  statuses: Map<string, StatusInfo>,
  o: ExplainOptions = {},
): CardExplanation {
  const unknown: string[] = [];
  const clock = b.clock ?? CALENDAR;
  /** Whole seconds of the clock's time from `a` to `b2`. */
  const span = (a: number, b2: number): number => Math.floor(clock.between(a, b2) / 1000);
  const items = itemsOf(issue);
  const author = (at: number, pred: (it: ChangeItem) => boolean): string | null =>
    items.find((x) => x.h.at === at && pred(x.it))?.h.author.displayName ?? null;
  const isStatus = (it: ChangeItem): boolean => it.fieldId === "status";
  const statusName = (id: string | null, text: string | null): string | null =>
    (id ? statuses.get(id)?.name : undefined) ?? text ?? id;
  const isDone = (id: string | null): boolean => !!id && statuses.get(id)?.category === "done";
  /** The status a change at `at` moved the card into. */
  const statusAtStep = (at: number): string | null =>
    statusSteps(issue.histories, issue.created).findLast((s) => s.at === at)?.toId ?? null;

  const cols = flowColumns(issue, columns, statuses);
  const colIndex = (name: string): number => cols.findIndex((c) => c.name === name);
  const columnOf = (id: string | null): string | null =>
    id ? (cols.find((c) => c.statusIds.includes(id))?.name ?? null) : null;
  const progress = inProgressColumns(cols, statuses);

  // The cycle and its timeline.
  const steps = statusSteps(issue.histories, issue.created).filter((s) => s.at <= until);
  const cs = cycleStart(issue, until, statuses);
  const stays = staysFor(issue, columns, until, statuses, clock).filter((s) => cs === undefined || s.enteredAt >= cs);
  if (!known(issue.created)) unknown.push("creation time unknown");
  // Without a creation time, the cycle starts at the first change the changelog shows.
  const from = cs ?? (known(issue.created) ? issue.created : (items.find((x) => x.h.at <= until)?.h.at ?? null));
  const reopen = cs === undefined ? undefined : steps.find((s) => s.at >= cs && isDone(s.fromId) && !isDone(s.toId));
  // Started: the first entry into an in-progress column in the cycle, by a move (which a gap
  // after it does not hide) or by being there from the cycle's start.
  const inProgress = (id: string | null): boolean => {
    const c = columnOf(id);
    return c !== null && progress.has(c);
  };
  const startedAt =
    [
      stays.find((s) => progress.has(s.column))?.enteredAt,
      steps.find((s) => (cs === undefined || s.at >= cs) && inProgress(s.toId) && !inProgress(s.fromId))?.at,
    ]
      .filter((x): x is number => x !== undefined)
      .sort((x, y) => x - y)[0] ?? null;
  // The status at `asof`: after the last change by then, else before the first change, else now.
  const allSteps = statusSteps(issue.histories, issue.created);
  const lastStep = steps[steps.length - 1];
  const statusIdAt = lastStep ? lastStep.toId : allSteps.length ? allSteps[0]!.fromId : (issue.status?.id ?? null);
  const statusTextAt = lastStep ? lastStep.to : allSteps.length ? allSteps[0]!.from : (issue.status?.name ?? null);
  let doneAt: number | null = null;
  if (isDone(statusIdAt)) {
    const into = steps.filter((s) => isDone(s.toId) && !isDone(s.fromId)).pop();
    doneAt = into ? into.at : known(issue.created) ? issue.created : null;
  }
  const elapsedFrom = startedAt ?? from;
  const elapsedTo = Math.max(elapsedFrom ?? until, doneAt ?? until);
  const elapsedSeconds = elapsedFrom === null ? 0 : span(elapsedFrom, elapsedTo);
  const share = (seconds: number): number | null => (elapsedSeconds > 0 ? seconds / elapsedSeconds : null);
  /** Whole seconds of [a, b] within the elapsed time. */
  const inElapsed = (a: number, b: number): number =>
    elapsedFrom === null ? 0 : Math.max(0, span(Math.max(a, elapsedFrom), Math.min(b, elapsedTo)));

  // Columns.
  // A reopened card's cycle begins with the done that a reopening followed: that stay in done
  // belongs to the cycle before, so it is not shown.
  const before =
    cs === undefined ? undefined : stays.find((s) => s.enteredAt === cs && isDone(statusAtStep(s.enteredAt)));
  const shown = before ? stays.filter((s) => s !== before) : stays;
  const times = cardColumnTimes(issue, columns, until, statuses, clock).flatMap((t) =>
    before && t.column === before.column
      ? t.visits > 1
        ? [{ ...t, visits: t.visits - 1, seconds: t.seconds - before.seconds }]
        : []
      : [t],
  );
  const columnRows: Array<ColumnExplanation & { elapsed: number }> = times.map((t) => {
    const spans: Span[] = shown.filter((s) => s.column === t.column).map((s) => [s.enteredAt, s.leftAt ?? until]);
    const elapsed = spans.reduce((sum, [a, e]) => sum + inElapsed(a, e), 0);
    const judged = progress.has(t.column);
    const v = judged ? judgeColumnTime(t, b) : null;
    const st = v?.stats;
    return {
      column: t.column,
      visits: t.visits,
      seconds: t.seconds,
      complete: t.complete,
      open: t.open,
      share: elapsed > 0 ? share(elapsed) : null,
      verdict: v ? v.kind : null,
      ratio: v ? v.ratio : null,
      usual: st
        ? {
            n: st.n,
            p25Seconds: st.p25Seconds,
            medianSeconds: st.medianSeconds,
            p75Seconds: st.p75Seconds,
            p85Seconds: st.p85Seconds,
          }
        : null,
      spans,
      elapsed,
    };
  });
  // Board columns in board order; without a board, statuses in the order the card first entered them.
  if (columns) columnRows.sort((x, y) => colIndex(x.column) - colIndex(y.column));
  else columnRows.sort((x, y) => (x.spans[0]?.[0] ?? Infinity) - (y.spans[0]?.[0] ?? Infinity));

  // Conditions.
  const conditions: CardCondition[] = [];
  const addCondition = (kind: ConditionKind, raw: RawPeriod[], blocker?: string): void => {
    const tlFrom = from ?? Number.NEGATIVE_INFINITY;
    const periods: ConditionPeriod[] = [];
    for (const p of raw) {
      const span: Span = [Math.max(p.setAt ?? tlFrom, tlFrom), Math.min(p.clearedAt ?? until, until)];
      if (!(span[1] > span[0]) || !Number.isFinite(span[0])) continue;
      periods.push({ ...p, span, seconds: inElapsed(span[0], span[1]) });
    }
    const seconds = periods.reduce((sum, p) => sum + p.seconds, 0);
    if (!periods.length || seconds === 0) return;
    conditions.push({ kind, ...(blocker ? { blocker } : {}), seconds, share: share(seconds), periods });
  };

  const flagItems = items.filter((x) => isFlaggedField(x.it.field));
  const flagOn = (it: ChangeItem): boolean => blank(it.toText) !== null || blank(it.to) !== null;
  addCondition(
    "flagged",
    periodsOf(
      {
        on: flagItems.length
          ? blank(flagItems[0]!.it.fromText) !== null || blank(flagItems[0]!.it.from) !== null
          : false,
      },
      flagItems.map((x) => ({ at: x.h.at, on: flagOn(x.it), by: x.h.author.displayName })),
      until,
    ),
  );

  const firstStatus = allSteps.length
    ? statusName(allSteps[0]!.fromId, allSteps[0]!.from)
    : statusName(issue.status?.id ?? null, issue.status?.name ?? null);
  addCondition(
    "blocked_status",
    periodsOf(
      { on: looksBlocked(firstStatus), ...(firstStatus ? { status: firstStatus } : {}) },
      allSteps.map((s) => {
        const name = statusName(s.toId, s.to);
        return { at: s.at, on: looksBlocked(name), by: author(s.at, isStatus), ...(name ? { status: name } : {}) };
      }),
      until,
    ),
  );

  const linkEvents = new Map<string, Toggle[]>();
  for (const { h, it } of items) {
    if (!isLinkField(it.field)) continue;
    const add = (key: string | null, on: boolean): void => {
      if (!key) return;
      const list = linkEvents.get(key) ?? [];
      list.push({ at: h.at, on, by: h.author.displayName });
      linkEvents.set(key, list);
    };
    if (isBlockedByLink(it.fromText)) add(blank(it.from) ?? it.fromText?.match(KEY)?.[0] ?? null, false);
    if (isBlockedByLink(it.toText)) add(blank(it.to) ?? it.toText?.match(KEY)?.[0] ?? null, true);
  }
  for (const [key, toggles] of linkEvents) {
    addCondition("blocked_link", periodsOf({ on: !toggles[0]!.on }, toggles, until), key);
  }
  // More than one blocker: also the time while any of them was linked.
  if (conditions.filter((c) => c.kind === "blocked_link").length > 1) {
    const linked = new Set([...linkEvents].filter(([, ts]) => !ts[0]!.on).map(([k]) => k));
    const initial = linked.size > 0;
    const merged = [...linkEvents]
      .flatMap(([key, ts]) => ts.map((t) => ({ ...t, key })))
      .sort((x, y) => x.at - y.at)
      .map((t) => {
        if (t.on) linked.add(t.key);
        else linked.delete(t.key);
        return { at: t.at, on: linked.size > 0, by: t.by };
      });
    const count = conditions.length;
    addCondition("blocked_link", periodsOf({ on: initial }, merged, until));
    if (conditions.length > count) conditions[conditions.length - 1]!.any = true;
  }

  const assigneeItems = items.filter((x) => isAssignee(x.it));
  const unassigned = (id: string | null, text: string | null): boolean => blank(id) === null && blank(text) === null;
  addCondition(
    "unassigned",
    periodsOf(
      {
        on: assigneeItems.length
          ? unassigned(assigneeItems[0]!.it.from, assigneeItems[0]!.it.fromText)
          : blank(issue.assignee) === null,
      },
      assigneeItems.map((x) => ({ at: x.h.at, on: unassigned(x.it.to, x.it.toText), by: x.h.author.displayName })),
      until,
    ),
  );
  conditions.sort(
    (x, y) =>
      CONDITION_ORDER.indexOf(x.kind) - CONDITION_ORDER.indexOf(y.kind) ||
      Number(!x.any) - Number(!y.any) ||
      (x.blocker ?? "").localeCompare(y.blocker ?? ""),
  );

  // The assignee at `asof`: the last change by then, else the value before the first later change, else now.
  const assigneeAt = (() => {
    const before = assigneeItems.filter((x) => x.h.at <= until).pop();
    if (before) return blank(before.it.toText);
    const after = assigneeItems[0];
    return after ? blank(after.it.fromText) : issue.assignee;
  })();

  // Moves back, with who made them.
  const movesBack: MoveBack[] = stays
    .filter((s) => s.backTo)
    .map((s) => {
      const x = items.find((y) => y.h.at === s.enteredAt && isStatus(y.it) && columnOf(blank(y.it.to)) === s.column);
      return {
        at: s.enteredAt,
        from: x ? columnOf(blank(x.it.from)) : null,
        to: s.column,
        by: x?.h.author.displayName ?? null,
      };
    });

  // Main cause: the largest condition when it covers at least MAIN_SHARE, else the column with most time.
  let main: MainCause | null = null;
  if (elapsedSeconds > 0) {
    // With several blockers, the union stands for them. Compared in whole numbers, so that the
    // rule and the whole percent printed (rounded down) always agree.
    const union = conditions.some((c) => c.any);
    const top = conditions
      .filter((c) => !(union && c.kind === "blocked_link" && !c.any))
      .sort((x, y) => y.seconds - x.seconds)[0];
    if (top && top.seconds * 100 >= MAIN_SHARE * 100 * elapsedSeconds) {
      main = {
        kind: "condition",
        condition: top.kind,
        ...(top.blocker ? { blocker: top.blocker } : {}),
        ...(top.any ? { any: true as const } : {}),
        seconds: top.seconds,
        share: top.seconds / elapsedSeconds,
      };
    } else {
      const most = [...columnRows].sort((x, y) => y.elapsed - x.elapsed)[0];
      if (most && most.elapsed > 0)
        main = { kind: "column", column: most.column, seconds: most.elapsed, share: most.elapsed / elapsedSeconds };
    }
  }

  // The verdict line's column.
  const judged = columnRows.filter((c) => c.verdict !== null);
  const slow = judged.filter((c) => c.verdict === "slow").sort((x, y) => (y.ratio ?? 0) - (x.ratio ?? 0))[0];
  const pick = slow ?? judged.find((c) => c.open) ?? [...judged].sort((x, y) => y.seconds - x.seconds)[0];
  const verdict = pick ? { column: pick.column, kind: pick.verdict! } : null;

  // Where the card is now.
  const openStay = stays.find((s) => s.leftAt === null);
  const statusSince = lastStep ? lastStep.at : known(issue.created) && issue.created <= until ? issue.created : null;
  const columnSince = openStay?.enteredAt ?? null;
  const secs = (t: number | null): number | null => (t === null ? null : span(t, until));
  const now = {
    status: statusName(statusIdAt, statusTextAt),
    statusSince,
    statusSeconds: secs(statusSince),
    statusBy: statusSince === null ? null : author(statusSince, isStatus),
    column: columnOf(statusIdAt),
    columnSince,
    columnSeconds: secs(columnSince),
    columnBy: columnSince === null ? null : author(columnSince, isStatus),
  };

  // Last activity: a changelog entry, a comment (written or edited) or the creation.
  const acts: LastActivity[] = [];
  for (const h of issue.histories)
    if (h.at <= until)
      acts.push({
        at: h.at,
        kind: "change",
        fields: [...new Set(h.items.map((it) => it.field))],
        by: h.author.displayName,
        secondsAgo: 0,
      });
  for (const c of issue.comments) {
    const at = Math.max(...[c.created, c.updated].filter((t) => known(t) && t <= until));
    if (Number.isFinite(at)) acts.push({ at, kind: "comment", by: c.author.displayName, secondsAgo: 0 });
  }
  if (known(issue.created) && issue.created <= until)
    acts.push({ at: issue.created, kind: "created", by: null, secondsAgo: 0 });
  const last = acts.sort((x, y) => y.at - x.at)[0];
  const lastActivity = last ? { ...last, secondsAgo: span(last.at, until) } : null;

  // What the changelog cannot tell.
  for (const c of conditions) if (c.blocker) unknown.push(`blocker ${c.blocker} status not read`);
  unknown.push("reasons outside Jira not recorded");
  if (hasGap(issue, until, cs)) {
    const gap = allSteps.find((s, i) => i > 0 && s.seconds === null && s.at > (cs ?? Number.NEGATIVE_INFINITY));
    unknown.push(`changelog gap${gap ? ` before ${utcMinute(gap.at)}` : ""}: some column times unknown`);
  }
  if (b.until <= b.since) unknown.push("no history read: usual times unknown");
  else {
    if (b.truncated) unknown.push("history capped: older cards missing from the usual times");
    for (const c of columnRows)
      if (c.verdict === "unknown" && c.complete)
        unknown.push(`usual time in ${c.column} needs ${b.minCards} done cards, has ${c.usual?.n ?? 0}`);
  }

  return {
    key: issue.key,
    id: issue.id,
    url: issue.url,
    summary: issue.summary,
    issueType: issue.issueType,
    priority: issue.priority?.name ?? null,
    assignee: assigneeAt,
    dueDate: issue.dueDate ?? null,
    scopeId: b.scopeId,
    scopeLabel: o.scopeLabel ?? null,
    asof: until,
    baseline: { since: b.since, until: b.until, cards: b.issues, truncated: b.truncated, minCards: b.minCards },
    ...(clock.working ? { clock: workingJson(clock.working) } : {}),
    now,
    cycle: {
      from,
      reopenedAt: reopen?.at ?? null,
      reopenedBy: reopen ? author(reopen.at, isStatus) : null,
      startedAt,
      startedBy: startedAt === null ? null : author(startedAt, isStatus),
      doneAt,
      elapsedFrom,
      elapsedSeconds,
    },
    verdict,
    main,
    columns: columnRows.map(({ elapsed, ...c }) => c),
    conditions,
    movesBack,
    lastActivity,
    unknown,
    ...(o.forecast ? { forecast: withDue(o.forecast, issue.dueDate ?? null, o.jiraTimeZone) } : {}),
  };
}

function withDue(f: Forecast, dueDate: string | null, timeZone: string | undefined): CardForecast {
  const due = timeZone ? dueRisk(f, dueDate, timeZone) : null;
  return due ? { ...f, due } : { ...f };
}

// ---------------------------------------------------------------------------------------------
// Output.

/** An instant in UTC to the minute: 2026-11-28T09:00Z. */
export function utcMinute(t: number): string {
  return `${new Date(t).toISOString().slice(0, 16)}Z`;
}

/**
 * A duration with explicit days and hours: "0d 16h", "10d 19h"; minutes only under an hour: "0d 0h 3m".
 * `daySeconds`: the length of a day "d", 24 hours or one working day (see formatElapsed).
 */
export function dh(seconds: number, daySeconds = 86_400): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / daySeconds);
  const h = Math.floor((s % daySeconds) / 3600);
  return d === 0 && h === 0 ? `0d 0h ${Math.floor(s / 60)}m` : `${d}d ${h}h`;
}

/**
 * A share rounded down to `digits` decimals, so that it never shows the 40% of the main-condition
 * rule for a share below it (the 1e-9 rounding first removes floating-point noise).
 */
export const floorShare = (share: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.floor(Math.round(share * 1e9) / (1e9 / f)) / f;
};
const pct = (share: number | null): string => (share === null ? "-" : `${Math.round(floorShare(share, 2) * 100)}%`);
/**
 * A Jira-supplied value safe inside a `|` column on one line: pipes and line breaks of any kind
 * become spaces, then escape sequences and control characters go (sanitize).
 */
export const cell = (v: string | null | undefined): string =>
  sanitize((v ?? "").replace(/[|\n\r\v\f\u0085\u2028\u2029]+/g, " "))
    .replace(/ {2,}/g, " ")
    .trim() || "-";

function historyLength(ms: number): string {
  const day = 86_400_000;
  if (ms % (7 * day) === 0) return `${ms / (7 * day)}w`;
  if (ms % day === 0) return `${ms / day}d`;
  return dh(ms / 1000);
}

const conditionName = (c: { kind: ConditionKind; blocker?: string; any?: true }): string =>
  c.blocker ? `${c.kind} ${cell(c.blocker)}` : c.any ? `${c.kind} (any)` : c.kind;

const VERBS: Record<ConditionKind, [string, string]> = {
  flagged: ["set by", "cleared by"],
  blocked_status: ["moved in by", "moved out by"],
  blocked_link: ["added by", "removed by"],
  unassigned: ["unassigned by", "assigned by"],
};

/**
 * The explanation as compact text for agents: a fixed order of lines, `key value` pairs and `|`
 * columns, UTC instants to the minute, durations in d and h, and the evidence (when, who) of each
 * claim. Lines for the forecast and the due-date risk appear only when that data is there.
 */
export function explainText(e: CardExplanation): string {
  const L: string[] = [];
  const at = (t: number | null): string => (t === null ? "-" : utcMinute(t));
  const dd = (seconds: number): string => dh(seconds, e.clock?.daySeconds);
  L.push(
    `card ${cell(e.key)} | ${cell(e.summary)} | ${cell(e.issueType)} | ${cell(e.priority)} | ${e.assignee ? `assignee ${cell(e.assignee)}` : "unassigned"}`,
  );
  const base =
    e.baseline.until > e.baseline.since
      ? `baseline ${historyLength(e.baseline.until - e.baseline.since)}, ${e.baseline.cards} cards${e.baseline.truncated ? ", capped" : ""}`
      : "baseline none";
  L.push(`scope ${cell(e.scopeId)}${e.scopeLabel ? ` ${cell(e.scopeLabel)}` : ""} | asof ${at(e.asof)} | ${base}`);
  if (e.clock) L.push(`clock ${workingSpec(e.clock)} (durations and shares in working time; holidays not known)`);

  const n = e.now;
  const since = (t: number | null, secs: number | null, by: string | null): string =>
    `${t === null ? "since unknown" : `since ${at(t)} (${dd(secs!)})`}${by ? ` moved by ${cell(by)}` : ""}`;
  if (n.column === null || (n.columnSince === n.statusSince && n.column === n.status))
    L.push(`now ${cell(n.status)} ${since(n.statusSince, n.statusSeconds, n.statusBy)}`);
  else
    L.push(
      `now ${cell(n.status)} ${since(n.statusSince, n.statusSeconds, n.statusBy)} | column ${cell(n.column)} ${since(n.columnSince, n.columnSeconds, n.columnBy)}`,
    );

  const c = e.cycle;
  const started =
    c.startedAt === null
      ? `started - (not started) | elapsed ${dd(c.elapsedSeconds)} since ${c.reopenedAt === null ? "created" : "reopened"} ${at(c.elapsedFrom)}`
      : `started ${at(c.startedAt)}${c.startedBy ? ` by ${cell(c.startedBy)}` : ""} | elapsed ${dd(c.elapsedSeconds)}`;
  const parts = [started];
  if (c.doneAt !== null) parts.push(`done ${at(c.doneAt)}`);
  if (c.reopenedAt !== null)
    parts.push(`reopened ${at(c.reopenedAt)}${c.reopenedBy ? ` by ${cell(c.reopenedBy)}` : ""}`);
  if (e.dueDate) parts.push(`due ${cell(e.dueDate)}`);
  L.push(parts.join(" | "));

  const v = e.verdict ? e.columns.find((x) => x.column === e.verdict!.column) : undefined;
  if (!v) L.push("verdict - | no in-progress column in this cycle");
  else {
    const total = `${v.complete ? "" : ">="}${dd(v.seconds)}${v.visits > 1 ? ` over ${v.visits} visits` : ""}`;
    const u = v.usual;
    const vs = u
      ? ` vs usual ${dd(u.p25Seconds)}-${dd(u.p75Seconds)}, p85 ${dd(u.p85Seconds)}, n=${u.n}${u.n < e.baseline.minCards ? ` (needs ${e.baseline.minCards})` : ""}`
      : e.baseline.until > e.baseline.since
        ? "; no done cards in the history"
        : "; no history read";
    L.push(`verdict ${v.verdict} | ${cell(v.column)} ${total}${vs}`);
  }

  const m = e.main;
  if (!m) L.push("main none | no elapsed time");
  else if (m.kind === "condition")
    L.push(
      `main ${conditionName({ kind: m.condition, blocker: m.blocker, any: m.any })} ${dd(m.seconds)} = ${pct(m.share)} of elapsed (conditions overlap; shares can exceed 100%)`,
    );
  else
    L.push(
      `main none | no single condition; most time in ${cell(m.column)} (${dd(m.seconds)} = ${pct(m.share)} of elapsed)`,
    );

  L.push("stays: column | visits | total | share | usual p25-p75 | verdict");
  for (const s of e.columns) {
    const usual = s.usual ? `${dd(s.usual.p25Seconds)}-${dd(s.usual.p75Seconds)}` : "-";
    L.push(
      `  ${cell(s.column)} | ${s.visits} | ${s.complete ? "" : ">="}${dd(s.seconds)} | ${pct(s.share)} | ${usual} | ${s.verdict ?? "-"}`,
    );
  }

  if (!e.conditions.length) L.push("conditions none");
  else {
    L.push("conditions: kind | total | share | from-to | who (conditions overlap; shares can exceed 100%)");
    for (const k of e.conditions) {
      const [on, off] = VERBS[k.kind];
      const spans = k.periods.map(
        (p) => `${p.setAt === null ? "created" : at(p.setAt)}-${p.clearedAt === null ? "now" : at(p.clearedAt)}`,
      );
      const who = k.periods.map((p) => {
        const w = [p.setBy && `${on} ${cell(p.setBy)}`, p.clearedBy && `${off} ${cell(p.clearedBy)}`].filter(Boolean);
        return w.length ? w.join("; ") : "-";
      });
      L.push(`  ${conditionName(k)} | ${dd(k.seconds)} | ${pct(k.share)} | ${spans.join(" + ")} | ${who.join(" + ")}`);
    }
  }

  if (!e.movesBack.length) L.push("moves_back 0");
  else {
    L.push(`moves_back ${e.movesBack.length}: at | from->to | who`);
    for (const mb of e.movesBack)
      L.push(`  ${at(mb.at)} | ${cell(mb.from ?? "?")}->${cell(mb.to)} | ${mb.by ? `moved by ${cell(mb.by)}` : "-"}`);
  }

  const la = e.lastActivity;
  if (!la) L.push("last_activity unknown");
  else {
    const what = la.kind === "change" ? `change ${la.fields!.map(cell).join(",")}` : la.kind;
    L.push(`last_activity ${at(la.at)} ${what}${la.by ? ` by ${cell(la.by)}` : ""} (${dd(la.secondsAgo)} ago)`);
  }

  const f = e.forecast;
  if (f) {
    if (f.method === "none") L.push(`forecast none | ${cell(f.note)}`);
    else {
      // A percentile's interval: from the earliest it can be (open look-alikes at their time seen
      // open) to the latest (open ones at +infinity), "at least" when that is unknown.
      const later = (t: number | null, low: number | null): string =>
        low === null || low === t ? at(t) : t === null ? `at least ${at(low)}` : `${at(low)} to ${at(t)}`;
      const from =
        f.method === "rough"
          ? `rough | ${f.rough!.map((p, i) => `${cell(p.column)}${i === 0 ? " left" : ""} ${dd(p.seconds)}`).join(" + ")} (medians; p85 = twice the time left) | look-alikes ${f.lookAlikes + f.stillOpen}`
          : `look_alike | from ${f.lookAlikes + f.stillOpen} cards ${f.notStarted || f.backInToDo ? "started in the history" : `still open ${dd(f.elapsedSeconds)} after entering ${cell(f.column)}`} | ${f.stillOpen} still open (counted as later), ${f.censored} too recent`;
      L.push(
        `forecast p50 ${later(f.p50At, f.p50LowAt)} | p85 ${later(f.p85At, f.p85LowAt)} | ${from}${f.notStarted ? " | not started: as if work started now" : f.backInToDo ? ` | back in ${cell(f.column)}: as if work started again now` : ""}`,
      );
    }
    if (f.due)
      L.push(`due_risk ${f.due.risk} (${cell(f.due.reason)}) | due ${cell(f.due.dueDate)} ends ${at(f.due.dueAt)}`);
  }

  L.push(`unknown ${e.unknown.map(cell).join("; ")}`);
  return `${L.join("\n")}\n`;
}

const TIME_KEYS = new Set([
  "asof",
  "since",
  "until",
  "from",
  "reopenedAt",
  "startedAt",
  "doneAt",
  "elapsedFrom",
  "setAt",
  "clearedAt",
  "at",
  "p50At",
  "p85At",
  "laterThanAt",
  "p50LowAt",
  "p85LowAt",
  "dueAt",
]);

/**
 * The explanation as JSON (`schemaVersion: 1`): times as ISO 8601 with the offset of `timezone`,
 * timeline spans as [start, end] pairs of such times, shares and ratios to 3 decimals.
 */
export function explainJson(e: CardExplanation, timezone: string, warnings: string[] = []): string {
  const iso = (t: number): string => formatIsoInZone(t, timezone);
  return JSON.stringify(
    { schemaVersion: 1, timezone, ...e, warnings },
    (key, value) => {
      if (typeof value === "number" && Number.isFinite(value)) {
        if (TIME_KEYS.has(key)) return iso(value);
        if (key === "share") return floorShare(value, 3);
        if (key === "ratio") return Math.round(value * 1000) / 1000;
      }
      if (key === "span" && Array.isArray(value)) return value.map(iso);
      if (key === "spans" && Array.isArray(value)) return value.map((s: Span) => s.map(iso));
      return value;
    },
    2,
  );
}
