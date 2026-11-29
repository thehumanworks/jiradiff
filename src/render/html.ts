// The report as one self-contained, responsive HTML page: the diff ("Changes") and the board
// ("Board") as two tabs, a filter for issues that need attention, and tap-a-card-for-details.
// It works from 360 px phones to desktops without horizontal scrolling: side-by-side
// before/after values stack below 720 px, board columns wrap into as many as fit, and the issue
// list becomes a sidebar on wide screens. No external resources; all Jira text is escaped.
// The tabs and the filter work without JavaScript; a small script adds card-to-issue jumps,
// the back button, and the open sidebar on wide screens.

import { createHash } from "node:crypto";
import type { BoardExtras } from "../collect.ts";
import { trimStalled, type Report } from "../report.ts";
import {
  REWORK_CARDS_SHOWN,
  reworkHeading,
  reworkLabel,
  reworkParts,
  reworkShown,
  type ScopeRework,
} from "../rework.ts";
import { riskSegments } from "../risksummary.ts";
import { UNPLANNED_CARDS_SHOWN, type ScopeUnplanned, unplannedParts, unplannedShown } from "../unplanned.ts";
import type { Seg } from "../textdiff.ts";
import { fastPhrase, type DueCard, type ScopeFlow } from "../flowreport.ts";
import { formatClock, formatDateTime, formatDay, formatDuration, formatElapsed } from "../time.ts";
import { sanitize } from "./ansi.ts";
import { FLOW_CSS } from "./flowcss.ts";
import { alignBand, buildBoard, hasDueMark, lanesOf, type BoardView, type Card, type Slot } from "./board.ts";
import { clockLine, dayOf, plural, timeSuffix } from "./common.ts";
import {
  foldedNotEnough,
  foldedTooFew,
  foldedUsual,
  measureDetail,
  type ScopeTrend,
  spanLabel,
  trendHeading,
  trendLabel,
  trendSeries,
  trendValue,
} from "../trend.ts";
import {
  DUE_KEYS_SHOWN,
  DUE_NOT_JUDGED,
  dueGroups,
  blockedLine,
  epicsLine,
  dueHeading,
  FAST_SHOWN,
  historyLength,
  moreThan,
  scopeExtras,
  stalledMoreLines,
} from "./text.ts";
import { issueView, type Cell, type Hunk, type IssueView, type Letter, type Row } from "./visual.ts";

export interface HtmlOptions {
  /** Unchanged lines shown around each change in long text fields. */
  context: number;
  /** Most rows shown per long text field or comment. */
  maxRows: number;
  /** Summary and "needs attention" only. */
  brief: boolean;
  extras?: BoardExtras;
  /** HTML placed under the page header: the web server's form for choosing board and window. */
  controls?: string;
  /** Served pages: the address of an issue's explanation (`/explain?key=`); its key then links there. */
  explainHref?: (key: string) => string;
  /** Served pages: the address of the scope's flow chart (`/flow`), linked from the flow section. */
  flowHref?: string;
  /** Served pages: the address of the scope's blocked time by cause (`/blocked`), linked from the flow section. */
  blockedHref?: string;
  /** Served pages: the address of risk per epic (`/epics`), linked from the flow section. */
  epicsHref?: string;
}

/** Escape text for HTML, after removing control characters. */
export function esc(s: string, oneLine = false): string {
  return sanitize(s, oneLine)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Only http(s) links leave the page. */
function href(url: string): string {
  return /^https?:\/\//i.test(url) ? esc(url, true) : "#";
}

const slug = (key: string): string => key.replace(/[^A-Za-z0-9_-]/g, "_");
const issueId = (key: string): string => `issue-${slug(key)}`;
const cardId = (scope: number, key: string): string => `card-${scope}-${slug(key)}`;
/** A link out of the page (to Jira), opened in a new tab. */
export const ext = (url: string, inner: string, cls = ""): string =>
  `<a${cls ? ` class="${cls}"` : ""} href="${href(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;

const LETTER_TITLE: Record<Letter, string> = {
  N: "New issue",
  M: "Changed",
  J: "Joined the scope",
  L: "Left the scope",
  S: "Stalled: no change in the window",
  T: "Slow for its column: no change in the window",
  D: "Due date at risk: no change in the window",
};

/** The badges of an issue or card: slow for its column, due date at risk, and the attention count. */
function badges(attention: number, slow: boolean, due = false): string {
  const b = [
    slow ? `<span class="badge slow" title="Slow for its column">slow</span>` : "",
    due ? `<span class="badge due" title="Due date at risk">due</span>` : "",
    attention ? `<span class="badge" title="Needs attention">!${attention}</span>` : "",
  ].join("");
  return `<span class="badges">${b}</span>`;
}

function segs(list: Seg[]): string {
  return list.map((s) => (s.em ? `<mark>${esc(s.text)}</mark>` : esc(s.text))).join("");
}

function cell(c: Cell | null, side: "l" | "r"): string {
  if (!c) return `<div class="c fill ${side}" aria-hidden="true"></div>`;
  const sign = c.tone === "del" ? "−" : c.tone === "add" ? "+" : "";
  const label = side === "l" ? "Before" : "After";
  const no = c.no !== undefined ? `<span class="no">${c.no}</span>` : "";
  return `<div class="c ${c.tone} ${side}"><span class="vh">${label}: </span>${no}<span class="sg" aria-hidden="true">${sign}</span><span class="t">${segs(c.segs)}</span></div>`;
}

function row(r: Row): string {
  if (r.kind === "meta") return `<div class="meta">${esc(r.text, true)}</div>`;
  return cell(r.left, "l") + cell(r.right, "r");
}

function notes(list: string[]): string {
  return list.map((n) => `<aside class="note" role="note"><b>Needs attention</b> ${esc(n, true)}</aside>`).join("");
}

function hunk(h: Hunk): string {
  const numbered = h.rows.some((r) => r.kind === "pair" && (r.left?.no !== undefined || r.right?.no !== undefined));
  return [
    `<section class="hunk"><h4><span class="f">${esc(h.title, true)}</span>${h.byline ? `<span class="by">${esc(h.byline, true)}</span>` : ""}</h4>`,
    `<div class="rows${numbered ? " num" : ""}">${h.rows.map(row).join("")}</div>`,
    notes(h.notes),
    "</section>",
  ].join("");
}

function issue(v: IssueView, boardLink: string | null, explainHref?: (key: string) => string): string {
  const d = v.diff;
  const facts = [d.issueType, d.priority, d.status, d.assignee ?? "Unassigned"]
    .filter(Boolean)
    .map((s) => esc(s!, true));
  const attn = badges(
    d.attention.length,
    d.flow?.verdict === "slow",
    d.attention.some((a) => a.code === "due_date_at_risk"),
  );
  return [
    `<article class="issue${d.attention.length ? " attn" : ""}" id="${issueId(d.key)}">`,
    `<header class="ih"><span class="letter ${v.letter}" title="${LETTER_TITLE[v.letter]}">${v.letter}</span>`,
    explainHref
      ? `<a class="key" href="${esc(explainHref(d.key), true)}" title="Where the time went">${esc(d.key, true)}</a>`
      : ext(d.url, esc(d.key, true), "key"),
    attn,
    `<h3>${esc(d.summary, true)}</h3>`,
    `<p class="facts">${facts.join(" · ")}${boardLink ? ` · <a href="#${boardLink}">On the board</a>` : ""}${explainHref ? ` · ${ext(d.url, "Jira ↗")}` : ""}</p>`,
    v.flowNote ? `<p class="facts">${esc(v.flowNote, true)}</p>` : "",
    "</header>",
    v.notes.length ? `<div class="inotes">${notes(v.notes)}</div>` : "",
    v.hunks.map(hunk).join(""),
    "</article>",
  ].join("");
}

const MARK: Record<Card["kind"], string> = { added: "+", moved: "→", changed: "~", gone: "−", same: "" };

/** A move as the column it left (red, before) and the column it is in now (green, after). */
function moveChip(m: { from: string; to: string }): string {
  return `<span class="mv"><span class="from">${esc(m.from, true)}</span><span class="arr" aria-hidden="true">→</span><span class="vh"> to </span><span class="to">${esc(m.to, true)}</span></span>`;
}

function card(c: Card, scope: number, ownsId: boolean): string {
  const mark = c.kind === "moved" && c.back ? "←" : MARK[c.kind];
  // A moved card and its ghost both show the move; the moved card's note is then its time in the column it left and what else changed.
  const note = c.move
    ? c.kind === "moved"
      ? [c.time && `after ${c.time}`, c.detail].filter(Boolean).join(" · ")
      : ""
    : c.note;
  const inner = [
    mark ? `<span class="mk" aria-hidden="true">${mark}</span>` : `<span class="mk"></span>`,
    `<code>${esc(c.key, true)}</code>`,
    badges(c.attention, Boolean(c.slow) && c.kind !== "gone", Boolean(c.due) && c.kind !== "gone"),
    `<span class="sum">${esc(c.summary || "(no summary)", true)}</span>`,
    c.move ? moveChip(c.move) : "",
    note ? `<span class="nt">${esc(note, true)}</span>` : "",
  ].join("");
  const cls = `card ${c.kind}${c.back ? " back" : ""}`;
  if (c.issue === null) return ext(c.url, inner, cls);
  return `<a class="${cls}"${ownsId ? ` id="${cardId(scope, c.key)}"` : ""} href="#${issueId(c.key)}">${inner}</a>`;
}

/** Keys of the cards that carry the id for their issue on a board: the card, or the ghost when there is no card. */
function anchoredKeys(b: BoardView): Set<string> {
  const placed = new Set(
    b.columns.flatMap((c) => c.cards.filter((x) => x.kind !== "gone" && x.issue !== null).map((x) => x.key)),
  );
  const ghosts = b.columns.flatMap((c) => c.cards.filter((x) => x.kind === "gone").map((x) => x.key));
  return new Set([...placed, ...ghosts]);
}

/**
 * The board as in the terminal: each move's red ghost and green card on one row, joined by an
 * arrow from the ghost to the card, when all the columns fit side by side (a container query per
 * column count, up to MAX_ALIGNED). The markup is column by column, with empty places where a
 * column has nothing on a row: when the columns do not fit, those are hidden and the columns wrap
 * as before, each with its cards in row order.
 */
function board(b: BoardView, scope: number, r: Report): string {
  const placed = new Set(b.columns.flatMap((c) => c.cards.filter((x) => x.kind !== "gone").map((x) => x.key)));
  const owned = new Set<string>();
  const n = b.columns.length;
  const band = alignBand(b, lanesOf(b), 0, n);
  const depth = Math.max(0, ...band.stacks.map((s) => s.length));
  const rows: Array<Array<Slot | null>> = [
    ...band.rows,
    ...Array.from({ length: depth }, (_, i) => band.stacks.map((s) => (s[i] ? { card: s[i]!, lane: null } : null))),
  ];
  // The attention filter keeps the places of an issue that needs attention (its ghost too), and
  // hides whole rows where nothing does, so that the rows left stay aligned.
  const needs = (s: Slot | null): boolean => {
    const c = s?.card ?? s?.lane?.card;
    return c?.issue !== null && c?.issue !== undefined && (r.issues[c.issue]?.attention.length ?? 0) > 0;
  };
  const quiet = rows.map((row) => !row.some(needs));
  const cols = b.columns.map((col, k) => {
    const tally = [
      col.added ? `<span class="t-add">+${col.added}</span>` : "",
      col.removed ? `<span class="t-del">−${col.removed}</span>` : "",
      col.changed ? `<span class="t-chg">~${col.changed}</span>` : "",
    ].join("");
    const shown = col.cards.filter((c) => c.kind !== "gone").length;
    const unchanged =
      !b.allCards && col.total !== null && col.total > shown
        ? `<p class="unchanged">· ${col.total - shown} unchanged</p>`
        : "";
    const places = rows.map((row, i) => {
      const s = row[k] ?? null;
      const l = s?.lane ?? null;
      const dir = l ? (l.to > l.from ? "fwd" : "bwd") : null;
      const end = s?.card && l ? (s.card === l.ghost ? "from" : "to") : null;
      const cls = [
        "cell",
        `k${k}`,
        s?.card ? null : "ph",
        s && !s.card ? "thru" : null,
        end,
        dir,
        needs(s) ? "attn" : null,
        quiet[i] ? "q" : null,
      ]
        .filter(Boolean)
        .join(" ");
      const pair = l ? ` data-move="${esc(l.key, true)}"` : "";
      if (!s?.card) return `<li class="${cls}"${pair} aria-hidden="true"></li>`;
      const c = s.card;
      const owns = c.issue !== null && !owned.has(c.key) && (c.kind !== "gone" || !placed.has(c.key));
      if (owns) owned.add(c.key);
      return `<li class="${cls}"${pair}>${card(c, scope, owns)}</li>`;
    });
    return [
      `<section class="col"><header class="cell k${k}"><h3>${esc(col.name, true)}</h3>${col.total !== null ? `<span class="total" title="Cards in the column now">${col.total}</span>` : ""}`,
      `<p class="tally">${tally || `<span class="none">no changes</span>`}</p></header>`,
      places.length ? `<ol class="cards">${places.join("")}</ol>` : "",
      `<div class="cell foot k${k}">${unchanged || (!col.cards.length ? `<p class="unchanged">—</p>` : "")}</div>`,
      "</section>",
    ].join("");
  });
  const rule = scopeHeading(r, b.scopeId);
  const fit = n >= 2 && n <= MAX_ALIGNED ? ` n${n}` : "";
  return [
    `<section class="board-block"><h2>${rule}</h2>`,
    b.note ? `<p class="muted">${esc(b.note, true)}</p>` : "",
    cols.length
      ? `<div class="cols${fit}">${cols.join("")}</div>`
      : `<p class="muted">No cards changed on this board.</p>`,
    "</section>",
  ].join("");
}

/** Board columns drawn aligned, with arrows, when they all fit at MIN_ALIGNED px or wider. */
const MAX_ALIGNED = 12;
const MIN_ALIGNED = 170;
const ALIGNED_GAP = 28;
const ALIGNED_CSS = [
  Array.from({ length: MAX_ALIGNED }, (_, k) => `.k${k}{--k:${k + 1}}`).join(""),
  ...Array.from({ length: MAX_ALIGNED - 1 }, (_, i) => i + 2).map(
    (n) =>
      `@container board (min-width:${n * MIN_ALIGNED + (n - 1) * ALIGNED_GAP}px){.cols.n${n}{--tpl:repeat(${n},minmax(0,1fr));--flow:row dense;--rgap:0px;--gap:${ALIGNED_GAP}px;--ai:stretch;--contents:contents;--keep:block;--arrow:block}}`,
  ),
].join("\n");

function scopeHeading(r: Report, scopeId: string): string {
  const s = r.summary.byScope.find((x) => x.scopeId === scopeId);
  if (!s) return "";
  return `${esc(s.title, true)} <span class="muted">· ${[plural(s.issues, "issue"), ...scopeExtras(s)].join(" · ")}</span>`;
}

/**
 * `all`: every attention item of the untrimmed report, for the heading. `shown`: the issues
 * that have an article on the page (none in brief and log pages); other keys link to Jira.
 */
function summary(
  r: Report,
  all: number,
  shown: Set<string>,
  o: Pick<HtmlOptions, "flowHref" | "blockedHref" | "epicsHref"> = {},
): string {
  const s = r.summary;
  // Counts as tiles: the number large, what it counts in small capitals. Zeros are left out,
  // except for the issues changed and the issues that need attention.
  const stats: Array<[number, string, boolean?]> = [
    [s.issues, s.issues === 1 ? "issue changed" : "issues changed", true],
    [s.newIssues, "new"],
    [s.movedToDone, "done"],
    [s.joinedScope, "joined"],
    [s.leftScope, "left"],
    [s.comments, s.comments === 1 ? "comment" : "comments"],
    [s.stalled, "stalled"],
    [s.slow, "slow"],
    [s.dueAtRisk ?? 0, "due at risk"],
    [s.attention, s.attention === 1 ? "needs attention" : "need attention", true],
  ];
  const tiles = stats
    .filter(([n, , always]) => n || always)
    .map(
      ([n, label]) =>
        `<li${label.endsWith("attention") && n ? ` class="hot"` : ""}><b>${n}</b><span>${label}</span></li>`,
    );
  const out = [
    `<section class="summary" aria-label="Summary">${riskBlock(r, shown)}<ul class="stats">${tiles.join("")}</ul>`,
  ];
  for (const w of r.warnings) out.push(`<p class="warn">Warning: ${esc(w, true)}</p>`);
  if (r.attention.length) {
    // Every item, listed or not, as the other views: the "and N more" lines say what is not listed.
    out.push(`<h2 id="needs-attention">Needs attention <span class="muted">${all}</span></h2><ol class="attn-list">`);
    for (const a of r.attention) {
      const inner = `<code>${esc(a.issueKey, true)}</code> <span class="msg">${esc(a.message, true)}</span><span class="who">${esc(a.summary, true)} · ${esc(a.assignee ?? "Unassigned", true)}</span>`;
      out.push(
        `<li>${shown.has(a.issueKey) ? `<a href="#${issueId(a.issueKey)}">${inner}</a>` : ext(a.url, inner)}</li>`,
      );
    }
    out.push("</ol>");
    for (const l of stalledMoreLines(r)) out.push(`<p class="muted">${esc(l, true)}</p>`);
  }
  out.push(flowSection(r, shown, o.flowHref, o.blockedHref, o.epicsHref), "</section>");
  return out.join("");
}

/**
 * The risk summary (see risksummary.ts): a line per question, its label a link to the section
 * with the details when the page has one, its cards linked as in the flow section.
 */
function riskBlock(r: Report, shown: Set<string>): string {
  const target: Record<string, boolean> = {
    "due-dates": r.flow?.some((f) => f.due?.length) ?? false,
    "needs-attention": r.attention.length > 0,
    compared: r.flow?.some((f) => f.compare) ?? false,
  };
  const section = { at_risk: "due-dates", slow: "needs-attention", changed: "compared", all: "" } as const;
  const items = r.summary.risk.map((l) => {
    const id = section[l.question];
    const label = esc(l.label, true);
    const head = id && target[id] ? `<a class="rl" href="#${id}">${label}</a>` : `<span class="rl">${label}</span>`;
    const text = riskSegments(l)
      .map((s) => {
        if (!s.key) return esc(s.text, true);
        const key = `<code>${esc(s.key, true)}</code>`;
        const url = r.issues.find((d) => d.key === s.key)?.url ?? `${r.site}/browse/${s.key}`;
        return shown.has(s.key) ? `<a href="#${issueId(s.key)}">${key}</a>` : ext(url, key);
      })
      .join("");
    return `<li class="${l.level}">${head}<span class="rt">${text}</span></li>`;
  });
  return `<ul class="risk" aria-label="Risk summary">${items.join("")}</ul>`;
}

/**
 * Per scope with a history: the usual time per in-progress column as a small table (the middle
 * half of the done cards, the median and the 85th percentile), and the cards that passed a column
 * quickly in the window.
 */
function flowSection(
  r: Report,
  shown: Set<string>,
  flowHref?: string,
  blockedHref?: string,
  epicsHref?: string,
): string {
  if (!r.flow?.length) return "";
  const t = (v: number | null): string => (v === null ? "—" : esc(formatElapsed(v, dayOf(r)), true));
  const scopeTitle = (id: string): string =>
    r.scopes.length > 1 ? `${esc(r.scopes.find((s) => s.id === id)?.title ?? id, true)}: ` : "";
  const link = (c: { issueKey: string; url: string }): string => {
    const key = `<code>${esc(c.issueKey, true)}</code>`;
    return shown.has(c.issueKey) ? `<a href="#${issueId(c.issueKey)}">${key}</a>` : ext(c.url, key);
  };
  const due = r.flow.flatMap((f) => (f.due?.length ? [dueBlock(f, scopeTitle(f.scopeId), link)] : []));
  const unjudged = r.flow.flatMap((f) =>
    f.dueJudged === false ? [`<p class="muted">${scopeTitle(f.scopeId)}Due dates: ${DUE_NOT_JUDGED}</p>`] : [],
  );
  const compare = r.flow.flatMap((f) =>
    f.compare
      ? [
          compareBlock(f.compare, scopeTitle(f.scopeId)),
          ...(f.rework ? [reworkBlock(f.rework, scopeTitle(f.scopeId), link)] : []),
          ...(f.unplanned && unplannedShown(f.unplanned)
            ? [unplannedBlock(f.unplanned, scopeTitle(f.scopeId), link)]
            : []),
        ]
      : [],
  );
  const out = [
    ...(due.length ? [`<h2 id="due-dates">Due dates</h2>`, ...due] : []),
    ...(compare.length ? [`<h2 id="compared">Compared with before</h2>`, ...compare] : []),
    `<h2>Flow</h2>`,
    ...unjudged,
  ];
  for (const f of r.flow) {
    const title = scopeTitle(f.scopeId);
    const rows = f.columns.map((c) =>
      c.enough
        ? `<tr><th scope="row">${esc(c.column, true)}</th><td>${c.n}</td><td>${t(c.p25Seconds)}–${t(c.p75Seconds)}</td><td>${t(c.medianSeconds)}</td><td>${t(c.p85Seconds)}</td></tr>`
        : `<tr><th scope="row">${esc(c.column, true)}</th><td>${c.n}</td><td colspan="3" class="muted">not enough history (needs ${f.minCards} done cards)</td></tr>`,
    );
    out.push(
      `<table class="flow"><caption>${title}Time in column. Usual = the middle half of cards done in the last ${historyLength(f.historyDays)}${f.truncated ? ` (history cut at ${f.issuesRead} cards)` : ""}</caption>`,
      `<thead><tr><th scope="col">Column</th><th scope="col">Cards</th><th scope="col">Usual</th><th scope="col">Median</th><th scope="col">85% within</th></tr></thead>`,
      `<tbody>${rows.join("") || `<tr><td colspan="5" class="muted">Not enough history.</td></tr>`}</tbody></table>`,
    );
    if (f.fast.length) {
      const items = f.fast.slice(0, FAST_SHOWN).map((c) => `<li>${link(c)} ${esc(fastPhrase(c, dayOf(r)), true)}</li>`);
      const more =
        f.fast.length > FAST_SHOWN
          ? `<li class="muted">and ${f.fast.length - FAST_SHOWN} more (JSON has all)</li>`
          : "";
      out.push(`<p class="fast-h">Passed quickly</p><ul class="fast">${items.join("")}${more}</ul>`);
    }
    const bl = blockedLine(f);
    if (bl) {
      const text = blockedHref ? bl.replace(/; all causes: .*$/, "") : bl;
      const link = blockedHref ? ` <a href="${esc(blockedHref, true)}">Blocked time by cause</a>` : "";
      out.push(`<p class="muted">${title}Blocked time: ${esc(text, true)}.${link}</p>`);
    }
    const ep = epicsLine(f);
    if (ep) {
      const text = epicsHref ? ep.replace(/ · jiradiff epics$/, "") : ep;
      const link = epicsHref ? ` <a href="${esc(epicsHref, true)}">Risk per epic</a>` : "";
      out.push(`<p class="muted">${title}Epics: ${esc(text, true)}.${link}</p>`);
    }
  }
  if (flowHref)
    out.push(`<p class="muted"><a href="${esc(flowHref, true)}">Cards per column per day over the history</a></p>`);
  return out.join("");
}

/** A scope's due dates: overdue, likely late and at risk listed with their due phrase, on track and unknown folded to keys. */
function dueBlock(f: ScopeFlow, title: string, link: (c: DueCard) => string): string {
  const out = [`<p class="due-h">${title}${esc(dueHeading(f), true)}</p>`];
  for (const g of dueGroups(f)) {
    if (g.folded) {
      const keys = g.cards.slice(0, DUE_KEYS_SHOWN).map(link).join(", ");
      out.push(
        `<p class="due-f"><b>${esc(g.label, true)}:</b> ${keys}${esc(moreThan(g.cards.length, DUE_KEYS_SHOWN, ", "), true)}</p>`,
      );
    } else {
      const items = g.cards.slice(0, FAST_SHOWN).map((c) => `<li>${link(c)} ${esc(c.message, true)}</li>`);
      const more =
        g.cards.length > FAST_SHOWN
          ? `<li class="muted">${esc(moreThan(g.cards.length, FAST_SHOWN, ""), true)}</li>`
          : "";
      out.push(`<p class="due-g">${esc(g.label, true)}</p><ul class="due-l">${items.join("")}${more}</ul>`);
    }
  }
  return out.join("");
}

/** A trend strip as SVG bars: the earlier windows, then this one (darker), on one scale from 0. */
export function sparkSvg(earlier: Array<number | null>, now: number | null, attention: boolean): string {
  const [w, gap, h] = [4, 2, 18];
  const max = Math.max(0, ...earlier.filter((x): x is number => x !== null), now ?? 0);
  const bar = (v: number | null, x: number, cls: string): string =>
    v === null
      ? ""
      : `<rect class="${cls}" x="${x}" y="${h - Math.max(1, Math.round(max ? (v / max) * h : 0))}" width="${w}" height="${Math.max(1, Math.round(max ? (v / max) * h : 0))}"/>`;
  const width = earlier.length * (w + gap) + gap + w;
  const bars = earlier.map((v, i) => bar(v, i * (w + gap), "b"));
  bars.push(bar(now, earlier.length * (w + gap) + gap, attention ? "b now attn" : "b now"));
  return `<svg class="spark" width="${width}" height="${h}" viewBox="0 0 ${width} ${h}" aria-hidden="true">${bars.join("")}</svg>`;
}

/** "Compared with before" for one scope: the measures outside the usual range with a trend strip, then the rest folded. */
function compareBlock(c: ScopeTrend, title: string): string {
  const len = spanLabel(c.windowMs);
  if (c.limit) {
    const now = c.measures
      .filter((m) => m.value !== null)
      .map((m) => `${trendLabel(m.measure).toLowerCase()} ${trendValue(m.measure, m.value, c.daySeconds)}`);
    return `<p class="cmp-h">${title}Not enough history: ${esc(c.limit, true)}. This ${esc(len, true)}: ${esc(now.join(" · "), true)}</p>`;
  }
  const changed = c.measures.filter((m) => m.verdict === "higher" || m.verdict === "lower");
  const items = changed.map(
    (m) =>
      `<li class="${m.attention ? "attn" : "chg"}">${sparkSvg(trendSeries(c, m.measure), m.value, m.attention)}<span><b>${esc(trendLabel(m.measure), true)}</b> ${esc(measureDetail(m, len, c.daySeconds), true)}</span></li>`,
  );
  const usual = foldedUsual(c);
  const notEnough = foldedNotEnough(c);
  const tooFew = foldedTooFew(c);
  return [
    `<p class="cmp-h">${title}${esc(trendHeading(c), true)}</p>`,
    items.length ? `<ul class="cmp">${items.join("")}</ul>` : "",
    usual ? `<p class="cmp-f"><b>No notable change:</b> ${esc(usual, true)}</p>` : "",
    tooFew ? `<p class="cmp-f"><b>Too few to show a drop:</b> ${esc(tooFew, true)}</p>` : "",
    notEnough ? `<p class="cmp-f"><b>Not enough history:</b> ${esc(notEnough, true)}</p>` : "",
  ].join("");
}

/** Rework for one scope: the heading, then a row per column with moves back and one for reopened cards, their keys linked. */
function reworkBlock(w: ScopeRework, title: string, link: (c: { issueKey: string; url: string }) => string): string {
  const { rows, more } = reworkShown(w);
  const items = rows.map((r) => {
    const keys = r.cards
      .slice(0, REWORK_CARDS_SHOWN)
      .map((c) => `${link(c)}${c.moves > 1 ? ` ×${c.moves}` : ""}`)
      .join(", ");
    const extra = r.cards.length > REWORK_CARDS_SHOWN ? `, and ${r.cards.length - REWORK_CARDS_SHOWN} more` : "";
    const [now, verdict] = reworkParts(r);
    const cls = r.verdict === "higher" ? ` class="attn"` : r.verdict === "lower" ? ` class="chg"` : "";
    return `<li${cls}><span><b>${esc(reworkLabel(r), true)}</b> ${esc(now, true)}${keys ? `: ${keys}${esc(extra, true)}` : ""}${esc(verdict, true)}</span></li>`;
  });
  if (more)
    items.push(`<li class="muted">Back from ${esc(`and ${plural(more, "more column")} (JSON has all)`, true)}</li>`);
  return [
    `<p class="cmp-h">${title}Rework: ${esc(reworkHeading(w), true)}</p>`,
    items.length ? `<ul class="cmp">${items.join("")}</ul>` : "",
  ].join("");
}

/** Unplanned work for one scope: one row after Rework, its keys linked. */
function unplannedBlock(
  u: ScopeUnplanned,
  title: string,
  link: (c: { issueKey: string; url: string }) => string,
): string {
  const [now, , verdict] = unplannedParts(u);
  const keys = u.cards.slice(0, UNPLANNED_CARDS_SHOWN).map(link).join(", ");
  const extra = u.cards.length > UNPLANNED_CARDS_SHOWN ? `, and ${u.cards.length - UNPLANNED_CARDS_SHOWN} more` : "";
  const cls = u.verdict === "higher" ? ` class="attn"` : u.verdict === "lower" ? ` class="chg"` : "";
  return `<ul class="cmp"><li${cls}><span><b>${title}Unplanned</b> ${esc(now, true)}${keys && !u.gapCards ? `: ${keys}${esc(extra, true)}` : ""}${esc(verdict, true)}</span></li></ul>`;
}

function logList(r: Report): string {
  const out = [`<section class="log"><h2>Every change, in time order</h2>`];
  let day = "";
  for (const e of r.events ?? []) {
    const d = formatDay(e.at, r.window.timezone);
    if (d !== day) {
      out.push(`${day ? "</ol>" : ""}<h3>${esc(d, true)}</h3><ol>`);
      day = d;
    }
    const what =
      e.type === "created"
        ? "created"
        : e.type === "comment"
          ? `${esc(e.field ?? "Comment", true)}: “${esc(e.text ?? "", true)}”`
          : `<b>${esc(e.field ?? "", true)}</b> ${esc(e.from ?? "—", true)}${timeSuffix(e.seconds, dayOf(r))} → ${esc(e.to ?? "—", true)}`;
    out.push(
      `<li><time>${formatClock(e.at, r.window.timezone)}</time> ${ext(`${r.site}/browse/${e.issueKey}`, esc(e.issueKey, true), "key")} <span class="who">${esc(e.author || "", true)}</span> <span class="what">${what}</span></li>`,
    );
  }
  out.push(day ? "</ol>" : `<p class="muted">No changes in this window.</p>`, "</section>");
  return out.join("");
}

/** The whole report as one HTML document. */
export function renderHtml(report: Report, o: HtmlOptions): string {
  const r = trimStalled(report);
  const tz = r.window.timezone;
  const scopes = r.scopes.map((s) => s.title).join(", ");
  const views = r.issues.map((d) => issueView(d, r, o));
  const boards = r.scopes.map((s) => buildBoard(r, s.id, { extras: o.extras }));
  const anchors = boards.map(anchoredKeys);
  const scopeIndex = new Map(r.scopes.map((s, i) => [s.id, i]));
  const interactive = !o.brief && r.mode === "net";

  const body: string[] = [];
  if (interactive) {
    body.push(
      `<input class="vh" type="radio" name="view" id="v-changes" checked aria-label="Changes">`,
      `<input class="vh" type="radio" name="view" id="v-board" aria-label="Board">`,
      `<input class="vh" type="checkbox" id="f-attn" aria-label="Only issues that need attention">`,
    );
  }
  body.push(
    `<header class="top wrap"><p class="eyebrow">Jira diff · read-only</p><h1>${esc(scopes, true)}</h1>`,
    `<p class="win"><time datetime="${new Date(r.window.since).toISOString()}">${esc(formatDateTime(r.window.since, tz), true)}</time> → <time datetime="${new Date(r.window.until).toISOString()}">${esc(formatDateTime(r.window.until, tz), true)}</time> <span class="muted">(${formatDuration(r.window.until - r.window.since)}, ${esc(tz, true)})</span></p>`,
    ...(clockLine(r) ? [`<p class="win muted">Durations in ${esc(clockLine(r)!, true)}</p>`] : []),
    o.controls ?? "",
    `</header>`,
  );
  if (interactive) {
    body.push(
      `<nav class="tabs" aria-label="Views"><div class="wrap tabs-in">`,
      `<label for="v-changes">Changes</label><label for="v-board">Board</label>`,
      `<label for="f-attn" class="filter" title="Show only issues that need attention"><span class="btn">Attention <span class="count">${r.summary.attention}</span></span></label>`,
      `</div></nav>`,
    );
  }
  body.push(
    `<main class="wrap">`,
    summary(r, report.attention.length, new Set(interactive ? r.issues.map((d) => d.key) : []), o),
  );

  if (r.mode === "log" && !o.brief) body.push(logList(r));

  if (interactive) {
    // Changes: an index (sidebar on wide screens) and one card per issue, grouped by scope.
    const index = views
      .map(
        (v) =>
          `<li${v.diff.attention.length ? ` class="attn"` : ""}><a href="#${issueId(v.diff.key)}"><span class="letter ${v.letter}">${v.letter}</span><code>${esc(v.diff.key, true)}</code><span class="s">${esc(v.diff.summary, true)}</span>${v.diff.attention.length ? `<span class="badge">!${v.diff.attention.length}</span>` : ""}</a></li>`,
      )
      .join("");
    const blocks = r.summary.byScope.map((s) => {
      const own = views.filter((v) => v.diff.primaryScopeId === s.scopeId);
      const si = scopeIndex.get(s.scopeId) ?? 0;
      const items = own
        .map((v) => issue(v, anchors[si]?.has(v.diff.key) ? cardId(si, v.diff.key) : null, o.explainHref))
        .join("");
      return `<section class="scope-block"><h2>${scopeHeading(r, s.scopeId)}</h2>${items || `<p class="muted">No changes in this window.</p>`}</section>`;
    });
    body.push(
      `<div class="panel changes" id="changes">`,
      views.length
        ? `<details class="index"><summary>All issues <span class="muted">(${views.length})</span></summary><ol>${index}</ol></details>`
        : "",
      `<div class="issues">`,
      `<p class="legend"><span class="lg del">− Before</span> start of the window · <span class="lg add">+ After</span> end of the window · <mark>highlight</mark> the words that changed</p>`,
      r.summary.attention === 0 ? `<p class="no-attn muted">No issue needs attention in this window.</p>` : "",
      blocks.join(""),
      `</div></div>`,
      `<div class="panel board" id="board">`,
      `<p class="legend"><span class="t-add">+</span> new or joined · <span class="t-add">→</span> moved here · <span class="t-chg">←</span> moved back · <span class="t-chg">~</span> changed · <span class="t-del">−</span> was here: moved away or left · <span class="mv" aria-hidden="true"><span class="from">A</span><span class="arr">→</span><span class="to">B</span></span> moved from column A to column B; when all the columns fit, the ghost and the card share a row, joined by an arrow · <span class="badge">!n</span> needs attention · <span class="badge slow">slow</span> slow for its column${hasDueMark(r) ? ` · <span class="badge due">due</span> due date at risk` : ""} · tap a card for its changes</p>`,
      boards.map((b, i) => board(b, i, r)).join(""),
      `</div>`,
    );
  }
  body.push(
    `</main>`,
    `<footer class="wrap muted">Generated ${esc(formatDateTime(r.generatedAt, tz), true)} by jiradiff from ${ext(r.site, esc(r.site.replace(/^https?:\/\//, ""), true))}. Read-only: nothing here changes Jira.</footer>`,
  );
  if (interactive) body.push(`<script>${SCRIPT}</script>`);

  const compare = r.flow?.some((f) => f.compare) ?? false;
  const due = hasDueMark(r) || (r.flow?.some((f) => f.due?.length) ?? false);
  return htmlDocument(`Jira diff · ${scopes} · ${formatDateTime(r.window.since, tz)}`, body, compare, due);
}

/**
 * A whole page around `body`, with the report's stylesheet and, for a report with a comparison or
 * due dates, the extra ones: the only styles the CSP allows (all are hashed in CSP).
 */
/** `compare`, `due`, `flow`: add those views' styles (each one hashed in the CSP). */
export function htmlDocument(title: string, body: string[], compare = false, due = false, flow = false): string {
  return [
    "<!doctype html>",
    `<html lang="en">`,
    "<head>",
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<meta name="color-scheme" content="light dark">`,
    `<meta name="generator" content="jiradiff">`,
    `<meta name="referrer" content="no-referrer">`,
    `<title>${esc(title, true)}</title>`,
    `<style>${CSS}</style>`,
    ...(compare ? [`<style>${COMPARE_CSS}</style>`] : []),
    ...(due ? [`<style>${DUE_CSS}</style>`] : []),
    ...(flow ? [`<style>${FLOW_CSS}</style>`] : []),
    "</head>",
    `<body>`,
    ...body,
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/** A page without a report: the web server's start page, error page or sign-in hint. Same look, no script. */
export function renderPage(o: { title: string; lead?: string; controls?: string; body?: string }): string {
  return htmlDocument(o.title, [
    `<header class="top wrap"><p class="eyebrow">Jira diff · read-only</p><h1>${esc(o.title === "Jira diff" ? "What changed in Jira" : o.title.replace(/^Jira diff: (.)/, (_, c: string) => c.toUpperCase()), true)}</h1>`,
    o.lead ? `<p class="lead">${o.lead}</p>` : "",
    o.controls ?? "",
    `</header>`,
    `<main class="wrap">${o.body ?? ""}</main>`,
  ]);
}

// ---------------------------------------------------------------------------------------------
// Style and script dark values for dark-mode devices unless data-theme="light" is set.
const LIGHT_TOKENS = `--bg:#ffffff;--fg:#171717;--muted:#666666;--faint:#737373;--line:#eaeaea;--line-strong:#d4d4d4;--panel:#fafafa;--fill:#f4f4f4;--dot:#e2e2e2;
--del-bg:#ffeff0;--del-em:#ffc9cc;--del-fg:#d8262f;--add-bg:#e9f9ee;--add-em:#b4ecc6;--add-fg:#18794e;
--chg:#a45b00;--chg-bg:#fff5e0;--attn:#c2410c;--note-bg:#fff3ec;--note-line:#ffd3bd;--accent:#0070f3;--join:#0070f3;--left:#8e4ec6;
--grain:.05;--glow:rgb(245 79 132/.09);--glow-edge:rgb(245 79 132/.045);
--h0:#d4d4d4;--h1:#fde3cc;--h2:#f7b07a;--h3:#e26b2b;--h4:#a33a06;--cd:#8250df;--us:rgb(0 112 243/.28);--gap:#a3a3a3;`;
const DARK_TOKENS = `--bg:#0a0a0a;--fg:#ededed;--muted:#a1a1a1;--faint:#8f8f8f;--line:#262626;--line-strong:#3d3d3d;--panel:#111111;--fill:#161616;--dot:#222222;
--del-bg:#2b1215;--del-em:#6b1f26;--del-fg:#ff6369;--add-bg:#0e2417;--add-em:#1d5530;--add-fg:#4cc38a;
--chg:#f5a524;--chg-bg:#2a1f0a;--attn:#ff7a3d;--note-bg:#22140c;--note-line:#5c2c14;--accent:#52a8ff;--join:#52a8ff;--left:#bf7af0;
--grain:.07;--glow:rgb(245 79 132/.24);--glow-edge:rgb(245 79 132/.1);
--h0:#3d3d3d;--h1:#4a2a14;--h2:#8a4317;--h3:#dd6a26;--h4:#ffb072;--cd:#bf7af0;--us:rgb(82 168 255/.4);--gap:#6b6b6b;`;

// Paper grain: grey fractal noise, tiled over the whole page at low opacity (--grain).
const GRAIN = `data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns='http://www.w3.org/2000/svg' width='220' height='220'><filter id='g' x='0' y='0'><feTurbulence type='fractalNoise' baseFrequency='.8' numOctaves='3' stitchTiles='stitch'/><feColorMatrix values='1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 0 0 0 0 1'/><feComponentTransfer><feFuncR type='linear' slope='1.8' intercept='-.4'/><feFuncG type='linear' slope='1.8' intercept='-.4'/><feFuncB type='linear' slope='1.8' intercept='-.4'/></feComponentTransfer></filter><rect width='100%' height='100%' filter='url(#g)'/></svg>`,
).replace(/[()]/g, (c) => (c === "(" ? "%28" : "%29"))}`;

// A dark, quiet page in the spirit of Vercel's: near-black (white in light mode), hairline
// borders, a sans for text and a mono for small uppercase labels marked with an orange square.
// Behind it all, one static glow from the edges of the page (magenta and red-orange mixed half
// and half in OKLab: rgb(245 79 132)), under a paper grain.
// Red is always before and green after.
const CSS = `
:root{${LIGHT_TOKENS}--nav-h:50px;--r:8px;--sans:"Geist","Inter",ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",sans-serif;--mono:"Geist Mono",ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${DARK_TOKENS}}}
:root[data-theme="dark"]{${DARK_TOKENS}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 var(--sans);-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;overflow-wrap:anywhere;word-break:normal}
body{position:relative;min-height:100vh}
body::before{content:"";position:absolute;inset:0;z-index:-1;pointer-events:none;background:radial-gradient(60vw 60vh at 0 0,var(--glow),transparent 70%),radial-gradient(55vw 60vh at 100% 100%,var(--glow),transparent 70%),linear-gradient(90deg,var(--glow-edge),transparent 14%,transparent 86%,var(--glow-edge))}
body::after{content:"";position:absolute;inset:0;z-index:100;pointer-events:none;opacity:var(--grain);background:url("${GRAIN}") 0 0/220px 220px}
a{color:var(--fg);text-decoration:underline;text-decoration-color:var(--line-strong);text-underline-offset:3px}
a:hover{text-decoration-color:currentColor}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
code,.key{font-family:var(--mono);font-size:.9em}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;margin:-1px;padding:0;border:0}
.muted{color:var(--muted)}
.wrap{max-width:1440px;margin:0 auto;padding-left:16px;padding-right:16px}
@media (min-width:720px){.wrap{padding-left:32px;padding-right:32px}}
@media (min-width:1504px){.wrap{border-inline:1px solid var(--line)}}
.eyebrow,h2{display:flex;align-items:center;gap:8px;font:500 11px/1.4 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.eyebrow::before,h2::before{content:"";flex:none;width:6px;height:6px;background:var(--attn)}
.eyebrow{margin:0 0 14px}
h2{margin:36px 0 12px}
h2 .muted{color:var(--faint)}
header.top{position:relative;isolation:isolate;padding-top:40px;padding-bottom:24px}
header.top::before{content:"";position:absolute;inset:0;z-index:-1;background:radial-gradient(circle,var(--dot) 1px,transparent 1.5px) 0 0/20px 20px;-webkit-mask-image:linear-gradient(180deg,#000,transparent 90%);mask-image:linear-gradient(180deg,#000,transparent 90%);pointer-events:none}
h1{font-size:clamp(26px,4vw,40px);line-height:1.1;font-weight:600;letter-spacing:-.035em;margin:0}
.win{margin:12px 0 0;font:13px/1.6 var(--mono);color:var(--muted)}
.lead{margin:12px 0 0;max-width:60ch;font-size:16px;color:var(--muted)}
.win time{color:var(--fg)}
.win a.prev{display:inline-flex;align-items:center;min-height:44px;max-width:100%;padding:4px 12px;border:1px solid var(--line);border-radius:6px;text-decoration:none;color:var(--fg);font:500 13px/1.4 var(--sans)}
.win a.prev:hover{border-color:var(--line-strong)}
nav.tabs{position:sticky;top:0;z-index:10;background:var(--bg);background:color-mix(in srgb,var(--bg) 80%,transparent);-webkit-backdrop-filter:saturate(1.8) blur(12px);backdrop-filter:saturate(1.8) blur(12px);border-block:1px solid var(--line)}
.tabs-in{display:flex;flex-wrap:wrap;align-items:center;gap:0 20px}
.tabs label{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-width:44px;min-height:48px;padding:0 2px;cursor:pointer;font-weight:500;color:var(--muted);user-select:none;-webkit-tap-highlight-color:transparent;transition:color .15s}
.tabs label:hover{color:var(--fg)}
#v-changes:checked~nav label[for="v-changes"],#v-board:checked~nav label[for="v-board"]{color:var(--fg);box-shadow:inset 0 -2px 0 var(--fg)}
.tabs .filter{margin-left:auto}
.filter .btn{display:inline-flex;align-items:center;gap:8px;height:32px;padding:0 10px 0 12px;border:1px solid var(--line);border-radius:6px;background:var(--panel);color:var(--fg);transition:border-color .15s}
.tabs .filter:hover .btn{border-color:var(--line-strong)}
.tabs .count{min-width:20px;padding:0 5px;border-radius:4px;background:var(--note-bg);color:var(--attn);font:600 11px/18px var(--mono);text-align:center}
#f-attn:checked~nav label[for="f-attn"] .btn{border-color:var(--attn);background:var(--note-bg);color:var(--attn)}
#v-changes:focus-visible~nav label[for="v-changes"],#v-board:focus-visible~nav label[for="v-board"],#f-attn:focus-visible~nav label[for="f-attn"]{outline:2px solid var(--accent);outline-offset:2px}
#v-board:checked~main .changes,#v-changes:checked~main .board{display:none}
#v-board:checked~main:has(.issue:target) .changes{display:block}
#v-board:checked~main:has(.issue:target) .board{display:none}
#f-attn:checked~main .issue:not(.attn),#f-attn:checked~main .index li:not(.attn){display:none}
#f-attn:checked~main .cards li:not(.attn){display:var(--keep,none)}
#f-attn:checked~main .cards li.q{display:none}
#f-attn:checked~main .cards li:not(.attn)>*{visibility:hidden}
#f-attn:checked~main .cards li:not(.attn)::before,#f-attn:checked~main .cards li:not(.attn)::after{content:none}
#f-attn:checked~main .scope-block:not(:has(.issue.attn)){display:none}
.no-attn{display:none}
#f-attn:checked~main .no-attn{display:block}
.summary{margin:28px 0 0}
.stats{display:flex;flex-wrap:wrap;gap:1px;list-style:none;margin:0;padding:0;background:var(--line);border:1px solid var(--line);border-radius:var(--r);overflow:hidden}
.stats li{flex:1 1 104px;display:flex;flex-direction:column;gap:4px;min-width:0;padding:12px 14px;background:var(--bg)}
@media (min-width:720px){.stats li{flex-basis:140px;padding:16px 18px}}
.stats b{font-size:clamp(24px,3vw,30px);line-height:1;font-weight:500;letter-spacing:-.04em;font-variant-numeric:tabular-nums}
.stats span{font:500 11px/1.4 var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.stats .hot b{color:var(--attn)}
.warn{color:var(--chg);margin:12px 0}
.attn-list{list-style:none;margin:0;padding:0;border:1px solid var(--line);border-radius:var(--r);overflow:hidden}
.attn-list a{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 14px;align-items:baseline;min-height:44px;padding:12px 16px;text-decoration:none;color:var(--fg);border-top:1px solid var(--line);transition:background .15s}
.attn-list li:first-child a{border-top:0}
.attn-list a:hover{background:var(--panel)}
.attn-list code{color:var(--attn);font-size:12px}
.attn-list .msg{font-weight:500}
.attn-list .who{grid-column:2;color:var(--muted);font-size:13px}
.legend{color:var(--muted);font:12px/1.8 var(--mono);margin:24px 0 4px}
.lg{font-weight:600;padding:1px 6px;border-radius:4px}
.lg.del{background:var(--del-bg);color:var(--del-fg)}.lg.add{background:var(--add-bg);color:var(--add-fg)}
.legend mark{background:var(--add-em);color:inherit;border-radius:2px;padding:0 3px}
.changes{display:block}
.issues{min-width:0}
details.index{border:1px solid var(--line);border-radius:var(--r);margin:24px 0 0}
details.index summary{min-height:44px;display:flex;align-items:center;gap:8px;padding:0 14px;cursor:pointer;font:500 11px/1.4 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}
.index ol{list-style:none;margin:0;padding:0}
.index a{display:flex;gap:10px;align-items:center;min-height:44px;padding:4px 14px;text-decoration:none;color:var(--fg);border-top:1px solid var(--line);transition:background .15s}
.index a:hover{background:var(--panel)}
.index code{font-size:12px}
.index .s{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted)}
@media (min-width:1100px){
.changes{display:grid;grid-template-columns:minmax(220px,300px) minmax(0,1fr);gap:32px;align-items:start}
#v-board:checked~main:has(.issue:target) .changes{display:grid}
details.index{position:sticky;top:calc(var(--nav-h) + 16px);max-height:calc(100vh - var(--nav-h) - 32px);overflow:auto}
}
.scope-block>h2,.board-block>h2{display:block;margin:40px 0 16px;padding-bottom:14px;border-bottom:1px solid var(--line);font:500 20px/1.35 var(--sans);letter-spacing:-.02em;text-transform:none;color:var(--fg)}
.scope-block>h2::before,.board-block>h2::before{content:none}
.issue{border:1px solid var(--line);border-radius:var(--r);margin:16px 0;overflow:hidden;scroll-margin-top:calc(var(--nav-h) + 12px);background:var(--bg)}
.issue.flash,.card.flash{outline:2px solid var(--attn);outline-offset:2px}
.ih{background:var(--panel);padding:14px 16px;display:grid;grid-template-columns:auto auto 1fr;gap:6px 10px;align-items:center}
.ih .badges{justify-self:end}
.ih h3{grid-column:1/-1;font-size:17px;font-weight:500;letter-spacing:-.015em;line-height:1.35;margin:0}
.ih .facts{grid-column:1/-1;margin:0;color:var(--muted);font-size:13px}
.ih .key{font:500 12px var(--mono);color:var(--muted);text-decoration:none}
.ih .key:hover{color:var(--fg)}
.letter{display:inline-grid;place-items:center;flex:none;width:20px;height:20px;border-radius:4px;font:600 11px/1 var(--mono)}
.letter.N{background:var(--add-bg);color:var(--add-fg)}.letter.M{background:var(--chg-bg);color:var(--chg)}
.letter.J{color:var(--join);box-shadow:inset 0 0 0 1px var(--join)}.letter.L{color:var(--left);box-shadow:inset 0 0 0 1px var(--left)}.letter.S,.letter.T{color:var(--attn);box-shadow:inset 0 0 0 1px var(--attn)}
.badge{display:inline-block;background:var(--note-bg);color:var(--attn);font:600 11px/18px var(--mono);border-radius:4px;padding:0 6px;white-space:nowrap}
.badges{display:inline-flex;gap:4px;justify-self:end}
.badge.slow{background:transparent;box-shadow:inset 0 0 0 1px var(--attn)}
table.flow{width:100%;table-layout:fixed;border-collapse:collapse;margin:0 0 12px;font:12px/1.5 var(--mono);overflow-wrap:normal}
table.flow caption{text-align:left;color:var(--muted);padding:0 0 6px;font:13px/1.5 var(--sans)}
table.flow th,table.flow td{padding:6px 4px;border-top:1px solid var(--line);text-align:left;vertical-align:top}
table.flow thead th{font-weight:500;color:var(--muted);border-top:0}
table.flow th:first-child{width:26%;font-family:var(--sans);font-weight:500;overflow-wrap:anywhere}
table.flow :is(th,td):nth-child(2){width:14%}
table.flow :is(th,td):nth-child(3){width:20%}
table.flow :is(th,td):nth-child(n+4){width:20%}
table.flow td:not([colspan]){white-space:nowrap}
.fast-h{margin:12px 0 4px;color:var(--muted);font:500 11px/1.4 var(--mono);letter-spacing:.06em;text-transform:uppercase}
.fast{margin:0 0 12px;padding:0 0 0 18px}
.fast li{margin:2px 0}
.inotes{padding:0 16px 12px;background:var(--panel)}
.hunk{padding:12px 16px 14px;border-top:1px solid var(--line)}
.hunk h4{display:flex;flex-wrap:wrap;gap:2px 12px;justify-content:space-between;align-items:baseline;margin:0 0 8px;font:500 11px/1.5 var(--mono);letter-spacing:.06em;text-transform:uppercase}
.hunk h4 .f{color:var(--fg)}
.hunk h4 .by{color:var(--muted);letter-spacing:0;text-transform:none;font-size:12px}
.rows{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:2px 8px}
.rows .meta{grid-column:1/-1;color:var(--muted);font:12px var(--mono);padding:2px 10px}
.c{display:flex;gap:8px;padding:4px 10px;border-radius:4px;min-width:0;white-space:pre-wrap}
.c .t{flex:1;min-width:0}
.c.del{background:var(--del-bg);box-shadow:inset 2px 0 var(--del-fg)}
.c.add{background:var(--add-bg);box-shadow:inset 2px 0 var(--add-fg)}
.c.empty{color:var(--muted);font-style:italic}
.c.fill{background:var(--fill)}
.c .sg{flex:none;width:1ch;font-weight:600;font-family:var(--mono)}
.c.del .sg{color:var(--del-fg)}.c.add .sg{color:var(--add-fg)}
.c .no{flex:none;min-width:3ch;text-align:right;color:var(--muted);font:12px/1.8 var(--mono)}
.rows.num .t{font-family:var(--mono);font-size:12.5px}
.c mark{color:inherit;border-radius:2px;font-weight:600}
.c.del mark{background:var(--del-em)}.c.add mark{background:var(--add-em)}
.note{margin:8px 0 0;padding:8px 12px;border-left:2px solid var(--attn);background:var(--note-bg);border-radius:0 4px 4px 0}
.note b{color:var(--attn);margin-right:10px;font:600 11px/1.4 var(--mono);letter-spacing:.06em;text-transform:uppercase}
@media (max-width:719px){
.rows{grid-template-columns:minmax(0,1fr)}
.c.fill,.c.ctx.r{display:none}
}
.board-block .muted{margin:4px 0 12px}
.board-block{container:board/inline-size}
.cols{--gap:12px;--pad:8px;--ay:22px;display:grid;grid-template-columns:var(--tpl,repeat(auto-fill,minmax(min(100%,240px),1fr)));grid-auto-flow:var(--flow,row);gap:var(--rgap,12px) var(--gap);align-items:var(--ai,start)}
.col{display:var(--contents,block);min-width:0}
.cell{grid-column:var(--k);min-width:0;position:relative;background:var(--panel);border:1px solid var(--line);border-block:0;padding:4px var(--pad)}
.col header{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:0 8px;padding:12px calc(var(--pad) + 4px) 14px;border-top:1px solid var(--line);border-radius:var(--r) var(--r) 0 0;background:linear-gradient(var(--line),var(--line)) 50% calc(100% - 4px)/calc(100% - 2*var(--pad)) 1px no-repeat,var(--panel)}
.foot{display:flow-root;border-bottom:1px solid var(--line);border-radius:0 0 var(--r) var(--r);padding-top:0}
.ph{display:var(--keep,none)}
.cell.from::after,.cell.thru::after{content:"";display:var(--arrow,none);position:absolute;z-index:1;top:var(--ay);height:2px;background:var(--del-fg);pointer-events:none}
.cell.from.fwd::after{left:calc(100% - var(--pad));width:calc(2*var(--pad) + var(--gap) + 2px)}
.cell.from.bwd::after{right:calc(100% - var(--pad));width:calc(2*var(--pad) + var(--gap) + 2px)}
.cell.thru.fwd::after{left:0;width:calc(100% + var(--pad) + var(--gap) + 2px)}
.cell.thru.bwd::after{right:0;width:calc(100% + var(--pad) + var(--gap) + 2px)}
.cell.to::before{content:"";display:var(--arrow,none);position:absolute;z-index:1;top:calc(var(--ay) - 5px);border:6px solid transparent;pointer-events:none}
.cell.to.fwd::before{left:calc(var(--pad) - 11px);border-left:11px solid var(--add-fg);border-right:0}
.cell.to.bwd::before{right:calc(var(--pad) - 11px);border-right:11px solid var(--add-fg);border-left:0}
.cell.pair::after{background:var(--accent)}
${ALIGNED_CSS}
.col h3{margin:0;font:600 12px/1.4 var(--mono);letter-spacing:.06em;text-transform:uppercase}
.col .total{font:12px var(--mono);color:var(--muted)}
.tally{grid-column:1/-1;margin:4px 0 0;font:12px var(--mono);display:flex;flex-wrap:wrap;gap:8px}
.t-add{color:var(--add-fg);font-weight:600}.t-del{color:var(--del-fg);font-weight:600}.t-chg{color:var(--chg);font-weight:600}
.tally .none{color:var(--muted)}
.cards{list-style:none;margin:0;padding:0;display:var(--contents,block)}
.card{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:4px 8px;min-height:44px;padding:10px 12px 10px 14px;border-radius:6px;text-decoration:none;color:var(--fg);background:var(--bg);border:1px solid var(--line);scroll-margin-top:calc(var(--nav-h) + 12px);-webkit-tap-highlight-color:transparent;transition:border-color .15s}
.card:hover{border-color:var(--line-strong)}
.card .mk{font:600 13px var(--mono);min-width:1ch}
.card code{font-weight:600;font-size:12px}
.card .sum{grid-column:1/-1;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;line-height:1.45}
.card .nt{grid-column:1/-1;color:var(--muted);font-size:12px}
.card.added,.card.moved{background:var(--add-bg);border-color:transparent;box-shadow:inset 2px 0 var(--add-fg)}
.card.added .mk,.card.moved .mk{color:var(--add-fg)}
.card.moved.back .mk{color:var(--chg)}
.card.changed{background:var(--chg-bg);border-color:transparent;box-shadow:inset 2px 0 var(--chg)}
.card.changed .mk{color:var(--chg)}
.card.gone{background:var(--del-bg);border-color:transparent;box-shadow:inset 2px 0 var(--del-fg)}
.card.gone .mk{color:var(--del-fg)}
.card.gone .sum,.card.gone code{text-decoration:line-through;text-decoration-color:var(--del-fg)}
.card.same{background:transparent;color:var(--muted)}
.mv{display:inline-flex;flex-wrap:wrap;align-items:center;gap:2px 6px;font:500 11px/1.6 var(--mono)}
.card .mv{grid-column:1/-1;display:flex}
.mv .from,.mv .to{border-radius:3px;padding:0 5px;color:var(--bg);min-width:0;overflow-wrap:anywhere}
.mv .from{background:var(--del-fg)}.mv .to{background:var(--add-fg)}
.pair>.card:not(.flash){outline:2px solid var(--accent);outline-offset:2px}
.unchanged{color:var(--muted);font:12px var(--mono);margin:8px 4px 4px}
.log h3{margin:24px 0 6px;font-size:13px;font-weight:500;color:var(--muted)}
.log ol{list-style:none;padding:0;margin:0}
.log li{padding:8px 0;border-top:1px solid var(--line)}
.log time{font:12px var(--mono);color:var(--muted);margin-right:8px}
.log .who{color:var(--muted)}
main{padding-bottom:56px}
footer{padding-top:24px;padding-bottom:40px;border-top:1px solid var(--line);font:12px/1.7 var(--mono);color:var(--muted)}
footer a{color:var(--muted)}
details.controls{border:1px solid var(--line);border-radius:var(--r);background:var(--bg);margin:24px 0 0}
details.controls>summary{min-height:44px;display:flex;align-items:center;gap:8px;padding:0 14px;cursor:pointer;font-weight:500}
.ctl{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,200px),1fr));gap:16px;padding:16px 14px;border-top:1px solid var(--line)}
.ctl label{display:grid;gap:6px;min-width:0;font:500 11px/1.4 var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.ctl input:not([type=checkbox]),.ctl select{width:100%;min-height:44px;padding:8px 12px;font:16px/1.4 var(--sans);letter-spacing:0;text-transform:none;color:var(--fg);background:var(--panel);border:1px solid var(--line);border-radius:6px;transition:border-color .15s,box-shadow .15s}
.ctl input:not([type=checkbox]):hover,.ctl select:hover{border-color:var(--line-strong)}
.ctl input:not([type=checkbox]):focus,.ctl select:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 22%,transparent)}
.ctl label.check{display:flex;align-items:center;gap:10px;min-height:44px;font:14px/1.4 var(--sans);letter-spacing:0;text-transform:none;color:var(--fg);cursor:pointer}
.ctl .check input{flex:none;width:18px;height:18px;margin:0;accent-color:var(--fg)}
.ctl .actions{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.ctl button{min-height:44px;padding:0 18px;font:500 14px var(--sans);color:var(--bg);background:var(--fg);border:1px solid var(--fg);border-radius:6px;cursor:pointer;transition:opacity .15s}
.ctl button:hover{opacity:.85}
.ctl button.alt{color:var(--fg);background:transparent;border-color:var(--line-strong)}
.ctl .actions a{display:inline-flex;align-items:center;min-height:44px;padding:0 16px;border:1px solid var(--line);border-radius:6px;text-decoration:none;color:var(--fg);font-weight:500}
.ctl .actions a:hover{border-color:var(--line-strong)}
.ctl .hint{font:12px var(--mono);color:var(--muted)}
.error{border:1px solid var(--del-fg);background:var(--del-bg);border-radius:var(--r);padding:12px 14px;margin:16px 0}
.xk{font-family:var(--mono);font-weight:500;color:var(--muted)}
header.top .facts{margin:10px 0 0;color:var(--muted)}
.xp-links{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0 0}
.xp-links a{display:inline-flex;align-items:center;min-height:44px;padding:0 14px;border:1px solid var(--line);border-radius:6px;text-decoration:none;color:var(--fg);font-weight:500}
.xp-links a:hover{border-color:var(--line-strong)}
.xp-main{font-size:17px;font-weight:500;letter-spacing:-.01em;margin:24px 0 0;max-width:70ch}.xp-fc,.xp-due{margin:8px 0 0;max-width:70ch}.badge.due{margin-right:4px}.badge.due.strong{background:var(--del-bg);color:var(--del-fg);box-shadow:inset 0 0 0 1px var(--del-fg)}.badge.due.medium{background:transparent;box-shadow:inset 0 0 0 1px var(--attn)}.badge.due.plain{background:var(--fill);color:var(--muted)}
.xp-empty{border:1px solid var(--note-line);background:var(--note-bg);border-radius:var(--r);padding:12px 14px;margin:16px 0 0}
.xp-note{margin:0 0 12px;max-width:80ch;font-size:13px}
.xp-axis{display:grid;grid-template-columns:1fr auto 1fr;gap:8px;font:11px/1.4 var(--mono);color:var(--muted);margin:0 0 6px}
.xp-axis span:last-child{text-align:right}
.xp-tz{margin:-2px 0 8px;font:11px/1.4 var(--mono);color:var(--faint)}
.xp-rows{display:grid;gap:10px}
.xr{display:grid;gap:4px;min-width:0}
.xl{display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 10px;min-width:0}
.xn{font-weight:500}
.xr.slow .xn{color:var(--attn)}
.xv{font:12px var(--mono);color:var(--muted)}
.xb{display:block;width:100%;height:22px;background:var(--fill);border-radius:3px}
.xb.thin{height:10px;background:transparent;border-bottom:1px solid var(--line)}
.xb .gl{stroke:var(--line-strong);stroke-width:1px;vector-effect:non-scaling-stroke}
.xb .p85{stroke:var(--accent);stroke-width:2px;vector-effect:non-scaling-stroke}
.xu{margin:0;font-size:12px;color:var(--muted)}
.h0{fill:var(--h0);background:var(--h0)}.h1{fill:var(--h1);background:var(--h1)}.h2{fill:var(--h2);background:var(--h2)}.h3{fill:var(--h3);background:var(--h3)}.h4{fill:var(--h4);background:var(--h4)}
.cd{fill:var(--cd);background:var(--cd)}.bk{fill:var(--fg);background:var(--fg)}.us{fill:var(--us);background:var(--us)}.gap{fill:var(--gap);background:repeating-linear-gradient(45deg,var(--gap) 0 2px,transparent 2px 4px)}
rect.gap{fill:var(--gap);opacity:.5}
.badge.fast{background:transparent;color:var(--add-fg);box-shadow:inset 0 0 0 1px var(--add-fg)}
.badge.unk{background:var(--fill);color:var(--muted)}
.sw{display:inline-block;width:12px;height:12px;border-radius:2px;vertical-align:-1px;margin-right:4px;flex:none}
.xp-legend{margin:14px 0 0;font-size:12px;color:var(--muted);line-height:2}
.xp-legend .sw{margin-left:6px}
.xp-path{list-style:none;margin:0;padding:0;display:grid;gap:6px}
.xp-path li{display:grid;grid-template-columns:16px minmax(0,1fr) auto;gap:2px 8px;align-items:baseline;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--panel)}
.xp-path .sw{grid-row:1;grid-column:1;align-self:center}
.xp-path .pn{grid-row:1;grid-column:2;font-weight:500}
.xp-path .pd{grid-row:1;grid-column:3;font:12px var(--mono);justify-self:end;white-space:nowrap}
.xp-path .pt{grid-column:2/-1;font:12px var(--mono);color:var(--muted)}
.xp-path .pb{grid-column:2/-1;font-size:12px;color:var(--chg)}
.xp-path li.back{border-color:var(--chg)}
.xp-list{margin:0;padding-left:20px;display:grid;gap:4px;max-width:80ch}
.xp-list .warn{color:var(--chg)}
.xp-key{display:flex;flex-wrap:wrap;gap:10px;align-items:end;margin:16px 0 0}
.xp-key label{display:grid;gap:4px;font-size:13px;color:var(--muted)}
.xp-key input{min-height:44px;padding:0 12px;font:15px var(--mono);color:var(--fg);background:var(--bg);border:1px solid var(--line-strong);border-radius:6px;width:min(100%,14em)}
.xp-key button{min-height:44px;padding:0 18px;font:500 14px var(--sans);color:var(--bg);background:var(--fg);border:1px solid var(--fg);border-radius:6px;cursor:pointer}
@media (min-width:720px){.xr{grid-template-columns:minmax(10rem,15rem) minmax(0,1fr);align-items:center;column-gap:16px}.xr .xu{grid-column:2}.xl{flex-direction:column;gap:0}}
@media (prefers-reduced-motion:no-preference){html{scroll-behavior:smooth}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
.risk{list-style:none;margin:0 0 16px;padding:0;border:1px solid var(--line);border-radius:var(--r);overflow:hidden}
.risk li{display:grid;grid-template-columns:minmax(0,1fr);gap:2px;padding:10px 14px;border-top:1px solid var(--line)}
.risk li:first-child{border-top:0}
@media (min-width:720px){.risk li{grid-template-columns:6.5rem minmax(0,1fr);gap:14px}}
.risk .rl{font:500 11px/1.9 var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.risk a.rl{color:var(--fg)}
.risk li.attention{background:var(--note-bg)}
.risk li.attention .rl{color:var(--attn)}
.risk li.unknown .rt{color:var(--muted)}
#needs-attention,#due-dates,#compared{scroll-margin-top:calc(var(--nav-h) + 12px)}
@media print{nav.tabs{display:none}#v-board:checked~main .changes,#v-changes:checked~main .board{display:block}header.top::before,body::before,body::after{content:none}}
`.trim();

// Card and attention links switch to the tab that holds their target, keep the back button
// working, and the issue list opens as a sidebar on wide screens.
const SCRIPT = `(() => {
  const tabs = { changes: document.getElementById("v-changes"), board: document.getElementById("v-board") };
  const nav = document.querySelector("nav.tabs");
  const setNav = () => document.documentElement.style.setProperty("--nav-h", (nav ? nav.offsetHeight : 58) + "px");
  setNav(); addEventListener("resize", setNav);
  // A moved card and its ghost on the same board: pointing at one marks both.
  const peers = (el) => {
    const m = el.closest && el.closest("[data-move]");
    const block = m && m.closest(".board-block");
    return block ? [...block.querySelectorAll("[data-move]")].filter((x) => x.dataset.move === m.dataset.move) : [];
  };
  const mark = (on) => (e) => {
    const m = e.target.closest && e.target.closest("[data-move]");
    if (m && !(e.relatedTarget && m.contains(e.relatedTarget))) for (const x of peers(m)) x.classList.toggle("pair", on);
  };
  for (const [ev, on] of [["pointerover", true], ["pointerout", false], ["focusin", true], ["focusout", false]]) document.addEventListener(ev, mark(on));
  const viewOf = (el) => (el.closest(".panel.board") ? "board" : "changes");
  const current = () => (tabs.board.checked ? "board" : "changes");
  const show = (hash, view) => {
    const el = hash && hash.length > 1 ? document.getElementById(decodeURIComponent(hash.slice(1))) : null;
    const v = view || (el ? viewOf(el) : current());
    tabs[v].checked = true;
    if (el) requestAnimationFrame(() => {
      el.scrollIntoView({ block: "start", behavior: "instant" });
      const ps = peers(el);
      el.classList.add("flash");
      for (const x of ps) x.classList.add("pair");
      setTimeout(() => {
        el.classList.remove("flash");
        for (const x of ps) x.classList.remove("pair");
      }, 1600);
    });
  };
  history.replaceState({ view: current() }, "");
  for (const v of ["changes", "board"]) tabs[v].addEventListener("change", () => history.replaceState({ view: v }, "", location.pathname + location.search));
  document.addEventListener("click", (e) => {
    const a = e.target.closest && e.target.closest('a[href^="#"]');
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const hash = a.getAttribute("href");
    const el = hash.length > 1 && document.getElementById(decodeURIComponent(hash.slice(1)));
    if (!el) return;
    e.preventDefault();
    history.replaceState({ view: current(), y: scrollY }, "");
    history.pushState({ view: viewOf(el) }, "", hash);
    show(hash, viewOf(el));
  });
  addEventListener("popstate", (e) => {
    const s = e.state || {};
    show(location.hash, s.view);
    if (typeof s.y === "number" && !location.hash) requestAnimationFrame(() => scrollTo(0, s.y));
  });
  if (location.hash) show(location.hash);
  const index = document.querySelector("details.index");
  const wide = matchMedia("(min-width: 1100px)");
  const sync = () => { if (index) index.open = wide.matches; };
  sync();
  if (wide.addEventListener) wide.addEventListener("change", sync);
})();`;

/** Styles for "Compared with before", in a style element of their own: only pages that show it carry them. */
const COMPARE_CSS = `
.cmp-h{margin:0 0 6px;color:var(--muted);font-size:13px}
.cmp{list-style:none;margin:0 0 8px;padding:0;border:1px solid var(--line);border-radius:var(--r);overflow:hidden}
.cmp li{display:flex;gap:10px;align-items:center;padding:8px 12px;border-top:1px solid var(--line)}
.cmp li:first-child{border-top:0}
.cmp li.attn{background:var(--note-bg)}
.cmp li.attn b{color:var(--attn)}
.cmp li span{min-width:0}
.cmp b{font-weight:600;margin-right:4px}
.cmp code{white-space:nowrap}
.spark{flex:none}
.spark .b{fill:var(--muted);opacity:.55}
.spark .now{fill:var(--fg);opacity:1}
.spark .attn{fill:var(--attn)}
.cmp-f{margin:0 0 6px;color:var(--muted);font-size:13px}
.cmp-f b{font-weight:500;color:var(--fg)}
`;

/** Styles for due dates (the flow section's part, the D letter, the due badge), in a style element of their own, as COMPARE_CSS. */
const DUE_CSS = `
.letter.D{color:var(--attn);box-shadow:inset 0 0 0 1px var(--attn)}
.badge.due{background:transparent;box-shadow:inset 0 0 0 1px var(--attn)}
.due-h{margin:0 0 6px;color:var(--muted);font-size:13px}
.due-g{margin:10px 0 4px;color:var(--attn);font:500 11px/1.4 var(--mono);letter-spacing:.06em;text-transform:uppercase}
.due-l{margin:0 0 8px;padding:0 0 0 18px}
.due-l li{margin:2px 0;overflow-wrap:anywhere}
.due-f{margin:6px 0;color:var(--muted);font-size:13px}
.due-f b{font-weight:500;color:var(--fg)}
`;

const sha256 = (s: string): string => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;

/** Content-Security-Policy for pages served by `jiradiff serve`: only this file's own style and script run. */
export const CSP = [
  "default-src 'none'",
  `style-src ${sha256(CSS)} ${sha256(COMPARE_CSS)} ${sha256(DUE_CSS)} ${sha256(FLOW_CSS)}`,
  `script-src ${sha256(SCRIPT)}`,
  "img-src 'self' data:",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");
