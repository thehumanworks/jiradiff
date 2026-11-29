// Flow in the diff report: per scope, the usual time in each in-progress column (from the
// history read, see collectHistory), the cards that are slow for their column at the end of the
// window, and the cards that passed a column quickly in the window. Pure: the rules are in
// flow.ts; this file picks the cards a daily diff judges and words the result.

import type { BlockedTop } from "./blocked.ts";
import type { ScopeHistory } from "./collect.ts";
import {
  baseline,
  cardColumnTimes,
  flowColumns,
  inProgressColumns,
  judgeColumnTime,
  usualPhrase,
  type Baseline,
  type ColumnStats,
} from "./flow.ts";
import { type DueRiskKind, type ForecastMethod, statusAt } from "./forecast.ts";
import { formatElapsed } from "./time.ts";
import type { ScopeRework } from "./rework.ts";
import type { ScopeUnplanned } from "./unplanned.ts";
import type { ScopeTrend } from "./trend.ts";
import type { IssueRecord, Scope, StatusCategory, StatusInfo } from "./types.ts";
import type { Clock } from "./workingtime.ts";

const CATEGORY_RANK: Record<StatusCategory, number> = { new: 0, indeterminate: 1, done: 2, unknown: 3 };

/** The usual time in a column: the middle half of its done cards (p25 to p75), the median and the 85th percentile. */
export interface FlowUsual {
  /** Done cards behind the figures. */
  n: number;
  p25Seconds: number;
  medianSeconds: number;
  p75Seconds: number;
  p85Seconds: number;
}

export type FlowVerdict = "slow" | "fast" | "usual";

/** One card's time in one column, judged against the column's done cards. */
export interface IssueFlow {
  column: string;
  /** Whole seconds in the column, over all visits since the card was last reopened. */
  seconds: number;
  visits: number;
  /** slow and usual: the card is in the column at the end of the window. fast: it left the column for good in the window. */
  verdict: FlowVerdict;
  /** `seconds` as a multiple of the column's median, to two decimals; null when the median is 0. */
  ratio: number | null;
  usual: FlowUsual;
}

/** A judged card in the flow section of a scope. */
export interface FlowCard extends IssueFlow {
  issueKey: string;
  summary: string;
  url: string;
  assignee: string | null;
}

/** One in-progress column of the baseline. The figures are null when no done card visited it. */
export interface FlowColumn {
  column: string;
  n: number;
  /** At least `minCards` done cards: cards in this column are judged. Otherwise: not enough history. */
  enough: boolean;
  /** Cards of the scope in this column at the end of the window (judged or not). */
  openCards: number;
  p15Seconds: number | null;
  p25Seconds: number | null;
  medianSeconds: number | null;
  p75Seconds: number | null;
  p85Seconds: number | null;
  meanSeconds: number | null;
}

/** The flow section of one scope (top-level `flow` in the JSON). */
export interface ScopeFlow {
  scopeId: string;
  /** The history period: cards done in (since, until] make the baseline. */
  since: number;
  until: number;
  historyDays: number;
  /** Cards of the scope the history holds: done in the period, in progress or open with a due date. */
  issuesRead: number;
  /** The history read stopped at --history-max: the oldest cards are missing. */
  truncated: boolean;
  /** Done cards a column needs before its cards are judged. */
  minCards: number;
  columns: FlowColumn[];
  /** Cards slow for the in-progress column they are in at the end of the window, slowest (by ratio) first. */
  slow: FlowCard[];
  /** Cards that left an in-progress column for good in the window, much faster than usual ("passed quickly"). */
  fast: FlowCard[];
  /** Compared with before: this window against earlier windows of the same length (see trend.ts). Set by the report. */
  compare?: ScopeTrend;
  /** Rework: moves back per column and reopened done cards, against the same earlier windows (see rework.ts). Set by the report. */
  rework?: ScopeRework;
  /** Unplanned work: the share of the cards started in the window that began within a day of their creation, with the candidates (see unplanned.ts). Set by the report. */
  unplanned?: ScopeUnplanned;
  /**
   * Due dates: the open cards with a due date this scope judges (its primary cards), with their
   * forecast and the risk to the due date, most at risk first (see `compareDue`). Set by the
   * report when the window ends now and the pseudo-field `forecast` is selected.
   */
  due?: DueCard[];
  /**
   * Cards this scope judges (its primary cards) that are in progress at the end of the window
   * but were not judged for slow: a gap in the changelog hides their time in the column, or their
   * status is on no board column. Set by the report.
   */
  unjudged?: UnjudgedCard[];
  /**
   * False when due dates were not judged because the window ends in the past, though an open card
   * of the scope has a due date (with `forecast` selected). Absent otherwise.
   */
  dueJudged?: false;
  /**
   * Blocked time by cause over the history (see blocked.ts), from the history's changelogs alone:
   * the costliest cause, for one line that points to `jiradiff blocked`. Set by the report; absent
   * when nothing was blocked.
   */
  blocked?: BlockedTop;
  /**
   * Epics (a card's parent) with open cards that need attention (stalled, slow, due date at risk,
   * blocked, flagged), most cards first, from the report's reads alone: for one line that points
   * to `jiradiff epics`. Set by the report; absent when none.
   */
  epics?: Array<{ key: string; cards: number }>;
}

/** An in-progress card that was not judged for slow (see `ScopeFlow.unjudged`). */
export interface UnjudgedCard {
  issueKey: string;
  /** changelog_gap: a gap in the changelog hides its time in its column; no_column: its status is on no board column. */
  reason: "changelog_gap" | "no_column";
  /** Its column at the end of the window, or its status when that is on no column. */
  column: string;
}

/** An open card with a due date: its forecast at the end of the window and the risk to the due date (see forecast.ts). */
export interface DueCard {
  issueKey: string;
  summary: string;
  url: string;
  assignee: string | null;
  /** The due date as Jira gives it (YYYY-MM-DD). */
  dueDate: string;
  /** The end of the due day in the Jira profile's zone; null for a due date that is not a calendar day. */
  dueAt: number | null;
  risk: DueRiskKind;
  /** Why, in a few words: "due before p85". */
  reason: string;
  /** The due phrase: "due 6 Dec; half the comparable cards took until 8 Dec or later: likely late". */
  message: string;
  method: ForecastMethod;
  /** The column the card is in at the end of the window; its status when that is on no board column (method none). */
  column: string;
  lookAlikes: number;
  stillOpen: number;
  p50At: number | null;
  p85At: number | null;
  p50LowAt: number | null;
  p85LowAt: number | null;
}

/** Most at risk first: overdue, likely late, at risk, unknown, on track. */
export const DUE_RANK: Record<DueRiskKind, number> = {
  overdue: 0,
  likely_late: 1,
  at_risk: 2,
  unknown: 3,
  on_track: 4,
};

/** The risks that get a due_date_at_risk attention item. */
export const dueAtRisk = (risk: DueRiskKind): boolean => DUE_RANK[risk] <= DUE_RANK.at_risk;

/** By risk (`DUE_RANK`), then the earliest due, then the key. */
export function compareDue(
  a: { risk: DueRiskKind; dueAt: number | null; issueKey: string },
  b: { risk: DueRiskKind; dueAt: number | null; issueKey: string },
): number {
  const at = (x: { dueAt: number | null }): number => x.dueAt ?? Number.POSITIVE_INFINITY;
  return DUE_RANK[a.risk] - DUE_RANK[b.risk] || at(a) - at(b) || a.issueKey.localeCompare(b.issueKey);
}

/** A judged card, with the issue it is about (the history's copy). */
export interface Judged {
  issue: IssueRecord;
  flow: IssueFlow;
}

/** Slowest first: by ratio to the median, then by time. */
export function compareSlow(a: IssueFlow, b: IssueFlow): number {
  const r = (f: IssueFlow): number => f.ratio ?? Number.POSITIVE_INFINITY;
  return r(b) - r(a) || b.seconds - a.seconds;
}

function usualOf(s: ColumnStats): FlowUsual {
  return {
    n: s.n,
    p25Seconds: s.p25Seconds,
    medianSeconds: s.medianSeconds,
    p75Seconds: s.p75Seconds,
    p85Seconds: s.p85Seconds,
  };
}

/** "6d 4h in Review over 2 visits": the time, the column and the visits when more than one. `daySeconds` as formatElapsed. */
export function flowTime(
  f: Pick<IssueFlow, "seconds" | "column" | "visits">,
  where = f.column,
  daySeconds?: number,
): string {
  return `${formatElapsed(f.seconds, daySeconds)} in ${where}${f.visits > 1 ? ` over ${f.visits} visits` : ""}`;
}

/** The slow_for_column message: "6d 4h in Review over 2 visits; usual 1d to 2d". */
export function slowMessage(f: IssueFlow, daySeconds?: number): string {
  return `${flowTime(f, f.column, daySeconds)}; ${usualPhrase(f.usual, daySeconds)}`;
}

/** A card that passed quickly, after its key: "Review in 3m; usual 1d to 2d". */
export function fastPhrase(f: IssueFlow, daySeconds?: number): string {
  return `${f.column} in ${formatElapsed(f.seconds, daySeconds)}${f.visits > 1 ? ` over ${f.visits} visits` : ""}; ${usualPhrase(f.usual, daySeconds)}`;
}

export interface ScopeFlowOptions {
  /** Start of the diff's window: a fast pass must end after it. */
  windowSince: number;
  statuses: Map<string, StatusInfo>;
  /** The clock for every duration (the baseline's and the cards'); calendar time by default. */
  clock?: Clock;
}

/**
 * The flow of one scope at the history's `until` (the end of the window): its baseline, and every
 * card of the history judged. A card in an in-progress column at `until` is judged on its time
 * there (slow or usual); a card whose time in an in-progress column became final in the window
 * (it left forward, for good) is judged fast or not. Cards in columns without enough done cards,
 * or with a gap in the changelog, are not judged.
 */
export function scopeFlow(
  h: ScopeHistory,
  scope: Scope,
  o: ScopeFlowOptions,
): {
  flow: ScopeFlow;
  slow: Judged[];
  fast: Judged[];
  usual: Judged[];
  unjudged: Array<{ issue: IssueRecord; card: UnjudgedCard }>;
  baseline: Baseline;
} {
  const b = baseline(h.issues, scope, h.until, {
    statuses: o.statuses,
    since: h.since,
    truncated: h.truncated,
    ...(o.clock ? { clock: o.clock } : {}),
  });
  const slow: Judged[] = [];
  const fast: Judged[] = [];
  const usual: Judged[] = [];
  // Without a board: where each column comes in the cards' paths (index of first visit, summed), to order them.
  const place = new Map<string, { sum: number; n: number }>();
  const open = new Map<string, number>();
  const unjudged: Array<{ issue: IssueRecord; card: UnjudgedCard }> = [];
  for (const issue of h.issues) {
    if (!issue.inScopeIds.includes(scope.id)) continue;
    const cols = flowColumns(issue, scope.columns, o.statuses);
    const progress = inProgressColumns(cols, o.statuses);
    const times = cardColumnTimes(issue, scope.columns, h.until, o.statuses, o.clock);
    // Where the card is at the end, and whether its time there can be judged.
    const status = statusAt(issue, h.until);
    const here = status ? cols.find((c) => c.statusIds.includes(status))?.name : undefined;
    if (here !== undefined && progress.has(here)) {
      open.set(here, (open.get(here) ?? 0) + 1);
      const t = times.find((x) => x.open && x.column === here);
      if (!t?.complete) unjudged.push({ issue, card: { issueKey: issue.key, reason: "changelog_gap", column: here } });
    } else if (here === undefined && status && o.statuses.get(status)?.category === "indeterminate") {
      const column = o.statuses.get(status)?.name ?? status;
      unjudged.push({ issue, card: { issueKey: issue.key, reason: "no_column", column } });
    }
    times.forEach((t, i) => {
      const p = place.get(t.column) ?? { sum: 0, n: 0 };
      place.set(t.column, { sum: p.sum + i, n: p.n + 1 });
    });
    for (const t of times) {
      if (!progress.has(t.column)) continue;
      const inWindow = t.final && t.leftAt !== null && t.leftAt > o.windowSince && t.leftAt <= h.until;
      if (!t.open && !inWindow) continue;
      const v = judgeColumnTime(t, b);
      const kind = t.open
        ? v.kind === "slow" || v.kind === "usual"
          ? v.kind
          : null
        : v.kind === "fast"
          ? "fast"
          : null;
      if (!kind || !v.stats) continue;
      const flow: IssueFlow = {
        column: t.column,
        seconds: t.seconds,
        visits: t.visits,
        verdict: kind,
        ratio: v.ratio === null ? null : Math.round(v.ratio * 100) / 100,
        usual: usualOf(v.stats),
      };
      (kind === "slow" ? slow : kind === "fast" ? fast : usual).push({ issue, flow });
    }
  }
  slow.sort((x, y) => compareSlow(x.flow, y.flow));
  fast.sort(
    (x, y) =>
      (x.flow.ratio ?? 0) - (y.flow.ratio ?? 0) ||
      x.flow.seconds - y.flow.seconds ||
      x.issue.key.localeCompare(y.issue.key),
  );

  // On a board, every in-progress column in board order, so that one without enough done cards says so.
  // Without a board, by status category (a status of that name), then by the average place in the cards' paths.
  const rank = (name: string): number =>
    Math.min(
      ...[...o.statuses.values()].filter((st) => st.name === name).map((st) => CATEGORY_RANK[st.category] ?? 3),
      3,
    );
  const avg = (name: string): number => {
    const p = place.get(name);
    return p ? p.sum / p.n : Number.POSITIVE_INFINITY;
  };
  const names = scope.columns
    ? [...inProgressColumns(scope.columns, o.statuses)]
    : b.columns.map((c) => c.column).sort((x, y) => rank(x) - rank(y) || avg(x) - avg(y) || x.localeCompare(y));
  for (const c of b.columns) if (!names.includes(c.column)) names.push(c.column);
  const columns: FlowColumn[] = names.map((name) => {
    const s = b.columns.find((c) => c.column === name);
    return {
      column: name,
      n: s?.n ?? 0,
      enough: (s?.n ?? 0) >= b.minCards,
      openCards: open.get(name) ?? 0,
      p15Seconds: s?.p15Seconds ?? null,
      p25Seconds: s?.p25Seconds ?? null,
      medianSeconds: s?.medianSeconds ?? null,
      p75Seconds: s?.p75Seconds ?? null,
      p85Seconds: s?.p85Seconds ?? null,
      meanSeconds: s?.meanSeconds ?? null,
    };
  });
  const card = (j: Judged): FlowCard => ({
    issueKey: j.issue.key,
    summary: j.issue.summary,
    url: j.issue.url,
    assignee: j.issue.assignee,
    ...j.flow,
  });
  return {
    flow: {
      scopeId: scope.id,
      since: h.since,
      until: h.until,
      historyDays: Math.round(((h.until - h.since) / 86_400_000) * 100) / 100,
      issuesRead: b.issues,
      truncated: h.truncated,
      minCards: b.minCards,
      columns,
      slow: slow.map(card),
      fast: fast.map(card),
    },
    slow,
    fast,
    usual,
    unjudged,
    baseline: b,
  };
}
