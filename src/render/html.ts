// The report as one self-contained, responsive HTML page: the diff ("Changes") and the board
// ("Board") as two tabs, a filter for issues that need attention, and tap-a-card-for-details.
// It works from 360 px phones to desktops without horizontal scrolling: side-by-side
// before/after values stack below 720 px, board columns wrap into as many as fit, and the issue
// list becomes a sidebar on wide screens. No external resources; all Jira text is escaped.
// The tabs and the filter work without JavaScript; a small script adds card-to-issue jumps,
// the back button, and the open sidebar on wide screens.

import { createHash } from "node:crypto";
import type { BoardExtras } from "../collect.ts";
import type { Report } from "../report.ts";
import type { Seg } from "../textdiff.ts";
import { formatClock, formatDateTime, formatDay, formatDuration } from "../time.ts";
import { sanitize } from "./ansi.ts";
import { buildBoard, type BoardView, type Card } from "./board.ts";
import { plural } from "./common.ts";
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
}

/** Escape text for HTML, after removing control characters. */
export function esc(s: string, oneLine = false): string {
  return sanitize(s, oneLine).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** Only http(s) links leave the page. */
function href(url: string): string {
  return /^https?:\/\//i.test(url) ? esc(url, true) : "#";
}

const slug = (key: string): string => key.replace(/[^A-Za-z0-9_-]/g, "_");
const issueId = (key: string): string => `issue-${slug(key)}`;
const cardId = (scope: number, key: string): string => `card-${scope}-${slug(key)}`;
const ext = (url: string, inner: string, cls = ""): string => `<a${cls ? ` class="${cls}"` : ""} href="${href(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;

const LETTER_TITLE: Record<Letter, string> = { N: "New issue", M: "Changed", J: "Joined the scope", L: "Left the scope" };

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

function issue(v: IssueView, boardLink: string | null): string {
  const d = v.diff;
  const facts = [d.issueType, d.priority, d.status, d.assignee ?? "Unassigned"].filter(Boolean).map((s) => esc(s!, true));
  const attn = d.attention.length ? `<span class="badge" title="Needs attention">!&#8202;${d.attention.length}</span>` : "";
  return [
    `<article class="issue${d.attention.length ? " attn" : ""}" id="${issueId(d.key)}">`,
    `<header class="ih"><span class="letter ${v.letter}" title="${LETTER_TITLE[v.letter]}">${v.letter}</span>`,
    ext(d.url, esc(d.key, true), "key"),
    attn,
    `<h3>${esc(d.summary, true)}</h3>`,
    `<p class="facts">${facts.join(" · ")}${boardLink ? ` · <a href="#${boardLink}">On the board</a>` : ""}</p></header>`,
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
  // A moved card and its ghost both show the move; the moved card's note is then what else changed.
  const note = c.move ? (c.kind === "moved" ? c.detail : "") : c.note;
  const inner = [
    mark ? `<span class="mk" aria-hidden="true">${mark}</span>` : `<span class="mk"></span>`,
    `<code>${esc(c.key, true)}</code>`,
    c.attention ? `<span class="badge">!&#8202;${c.attention}</span>` : "<span></span>",
    `<span class="sum">${esc(c.summary || "(no summary)", true)}</span>`,
    c.move ? moveChip(c.move) : "",
    note ? `<span class="nt">${esc(note, true)}</span>` : "",
  ].join("");
  const cls = `card ${c.kind}${c.back ? " back" : ""}`;
  const li = c.attention ? ` class="attn"` : "";
  if (c.issue === null) return `<li${li}>${ext(c.url, inner, cls)}</li>`;
  const pair = c.move ? ` data-move="${esc(c.key, true)}"` : "";
  return `<li${li}><a class="${cls}"${ownsId ? ` id="${cardId(scope, c.key)}"` : ""} href="#${issueId(c.key)}"${pair}>${inner}</a></li>`;
}

/** Keys of the cards that carry the id for their issue on a board: the card, or the ghost when there is no card. */
function anchoredKeys(b: BoardView): Set<string> {
  const placed = new Set(b.columns.flatMap((c) => c.cards.filter((x) => x.kind !== "gone" && x.issue !== null).map((x) => x.key)));
  const ghosts = b.columns.flatMap((c) => c.cards.filter((x) => x.kind === "gone").map((x) => x.key));
  return new Set([...placed, ...ghosts]);
}

function board(b: BoardView, scope: number, r: Report): string {
  const placed = new Set(b.columns.flatMap((c) => c.cards.filter((x) => x.kind !== "gone").map((x) => x.key)));
  const owned = new Set<string>();
  const cols = b.columns.map((col) => {
    const tally = [col.added ? `<span class="t-add">+${col.added}</span>` : "", col.removed ? `<span class="t-del">−${col.removed}</span>` : "", col.changed ? `<span class="t-chg">~${col.changed}</span>` : ""].join("");
    const shown = col.cards.filter((c) => c.kind !== "gone").length;
    const unchanged = !b.allCards && col.total !== null && col.total > shown ? `<p class="unchanged">· ${col.total - shown} unchanged</p>` : "";
    const cards = col.cards
      .map((c) => {
        const owns = c.issue !== null && !owned.has(c.key) && (c.kind !== "gone" || !placed.has(c.key));
        if (owns) owned.add(c.key);
        return card(c, scope, owns);
      })
      .join("");
    return [
      `<section class="col"><header><h3>${esc(col.name, true)}</h3>${col.total !== null ? `<span class="total" title="Cards in the column now">${col.total}</span>` : ""}`,
      `<p class="tally">${tally || `<span class="none">no changes</span>`}</p></header>`,
      cards ? `<ol class="cards">${cards}</ol>` : "",
      unchanged || (!cards ? `<p class="unchanged">—</p>` : ""),
      "</section>",
    ].join("");
  });
  const rule = scopeHeading(r, b.scopeId);
  return [
    `<section class="board-block"><h2>${rule}</h2>`,
    b.note ? `<p class="muted">${esc(b.note, true)}</p>` : "",
    cols.length ? `<div class="cols">${cols.join("")}</div>` : `<p class="muted">No cards changed on this board.</p>`,
    "</section>",
  ].join("");
}

function scopeHeading(r: Report, scopeId: string): string {
  const s = r.summary.byScope.find((x) => x.scopeId === scopeId);
  if (!s) return "";
  const extra = [s.newIssues ? `${s.newIssues} new` : null, s.movedToDone ? `${s.movedToDone} done` : null, s.joinedScope ? `${s.joinedScope} joined` : null, s.leftScope ? `${s.leftScope} left` : null];
  return `${esc(s.title, true)} <span class="muted">· ${[plural(s.issues, "issue"), ...extra].filter(Boolean).join(" · ")}</span>`;
}

function summary(r: Report): string {
  const s = r.summary;
  const chips = [plural(s.issues, "issue") + " changed", s.newIssues ? `${s.newIssues} new` : "", s.movedToDone ? `${s.movedToDone} done` : "", s.joinedScope ? `${s.joinedScope} joined` : "", s.leftScope ? `${s.leftScope} left` : "", s.comments ? plural(s.comments, "comment") : "", `${s.attention} need attention`].filter(Boolean);
  const out = [`<section class="summary" aria-label="Summary"><ul class="chips">${chips.map((c) => `<li>${esc(c, true)}</li>`).join("")}</ul>`];
  for (const w of r.warnings) out.push(`<p class="warn">Warning: ${esc(w, true)}</p>`);
  if (r.attention.length) {
    out.push(`<h2 class="attn-h">Needs attention <span class="muted">(${r.attention.length})</span></h2><ol class="attn-list">`);
    for (const a of r.attention) {
      out.push(`<li><a href="#${issueId(a.issueKey)}"><code>${esc(a.issueKey, true)}</code> <span class="msg">${esc(a.message, true)}</span><span class="who">${esc(a.summary, true)} · ${esc(a.assignee ?? "Unassigned", true)}</span></a></li>`);
    }
    out.push("</ol>");
  }
  out.push("</section>");
  return out.join("");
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
      e.type === "created" ? "created" : e.type === "comment" ? `${esc(e.field ?? "Comment", true)}: “${esc(e.text ?? "", true)}”` : `<b>${esc(e.field ?? "", true)}</b> ${esc(e.from ?? "—", true)} → ${esc(e.to ?? "—", true)}`;
    out.push(`<li><time>${formatClock(e.at, r.window.timezone)}</time> ${ext(`${r.site}/browse/${e.issueKey}`, esc(e.issueKey, true), "key")} <span class="who">${esc(e.author || "", true)}</span> <span class="what">${what}</span></li>`);
  }
  out.push(day ? "</ol>" : `<p class="muted">No changes in this window.</p>`, "</section>");
  return out.join("");
}

/** The whole report as one HTML document. */
export function renderHtml(r: Report, o: HtmlOptions): string {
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
    `<header class="top wrap"><h1>Jira diff</h1>`,
    `<p class="win"><time datetime="${new Date(r.window.since).toISOString()}">${esc(formatDateTime(r.window.since, tz), true)}</time> → <time datetime="${new Date(r.window.until).toISOString()}">${esc(formatDateTime(r.window.until, tz), true)}</time> <span class="muted">(${formatDuration(r.window.until - r.window.since)}, ${esc(tz, true)})</span></p>`,
    `<p class="scopes">${esc(scopes, true)}</p>`,
    o.controls ?? "",
    `</header>`,
  );
  if (interactive) {
    body.push(
      `<nav class="tabs" aria-label="Views"><div class="wrap tabs-in">`,
      `<label for="v-changes">Changes</label><label for="v-board">Board</label>`,
      `<label for="f-attn" class="filter" title="Show only issues that need attention">Attention <span class="count">${r.summary.attention}</span></label>`,
      `</div></nav>`,
    );
  }
  body.push(`<main class="wrap">`, summary(r));

  if (r.mode === "log" && !o.brief) body.push(logList(r));

  if (interactive) {
    // Changes: an index (sidebar on wide screens) and one card per issue, grouped by scope.
    const index = views
      .map((v) => `<li${v.diff.attention.length ? ` class="attn"` : ""}><a href="#${issueId(v.diff.key)}"><span class="letter ${v.letter}">${v.letter}</span><code>${esc(v.diff.key, true)}</code><span class="s">${esc(v.diff.summary, true)}</span>${v.diff.attention.length ? `<span class="badge">!&#8202;${v.diff.attention.length}</span>` : ""}</a></li>`)
      .join("");
    const blocks = r.summary.byScope.map((s) => {
      const own = views.filter((v) => v.diff.primaryScopeId === s.scopeId);
      const si = scopeIndex.get(s.scopeId) ?? 0;
      const items = own.map((v) => issue(v, anchors[si]?.has(v.diff.key) ? cardId(si, v.diff.key) : null)).join("");
      return `<section class="scope-block"><h2>${scopeHeading(r, s.scopeId)}</h2>${items || `<p class="muted">No changes in this window.</p>`}</section>`;
    });
    body.push(
      `<div class="panel changes" id="changes">`,
      views.length ? `<details class="index"><summary>All issues <span class="muted">(${views.length})</span></summary><ol>${index}</ol></details>` : "",
      `<div class="issues">`,
      `<p class="legend"><span class="lg del">− Before</span> start of the window · <span class="lg add">+ After</span> end of the window · <mark>highlight</mark> the words that changed</p>`,
      r.summary.attention === 0 ? `<p class="no-attn muted">No issue needs attention in this window.</p>` : "",
      blocks.join(""),
      `</div></div>`,
      `<div class="panel board" id="board">`,
      `<p class="legend"><span class="t-add">+</span> new or joined · <span class="t-add">→</span> moved here · <span class="t-chg">←</span> moved back · <span class="t-chg">~</span> changed · <span class="t-del">−</span> was here: moved away or left · <span class="mv" aria-hidden="true"><span class="from">A</span><span class="arr">→</span><span class="to">B</span></span> moved from column A to column B · <span class="badge">!n</span> needs attention · tap a card for its changes</p>`,
      boards.map((b, i) => board(b, i, r)).join(""),
      `</div>`,
    );
  }
  body.push(`</main>`, `<footer class="wrap muted">Generated ${esc(formatDateTime(r.generatedAt, tz), true)} by jiradiff from ${ext(r.site, esc(r.site.replace(/^https?:\/\//, ""), true))}. Read-only: nothing here changes Jira.</footer>`);
  if (interactive) body.push(`<script>${SCRIPT}</script>`);

  return htmlDocument(`Jira diff · ${scopes} · ${formatDateTime(r.window.since, tz)}`, body);
}

function htmlDocument(title: string, body: string[]): string {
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
    `<header class="top wrap"><h1>Jira diff</h1>`,
    o.lead ? `<p class="win">${o.lead}</p>` : "",
    o.controls ?? "",
    `</header>`,
    `<main class="wrap">${o.body ?? ""}</main>`,
  ]);
}

// ---------------------------------------------------------------------------------------------
// Style and script dark values for dark-mode devices unless data-theme="light" is set.
const LIGHT_TOKENS = `--bg:#ffffff;--fg:#1f2328;--muted:#59636e;--line:#d1d9e0;--panel:#f6f8fa;--fill:#eef1f4;
--del-bg:#ffebe9;--del-em:#ffb8b5;--del-fg:#cf222e;--add-bg:#dafbe1;--add-em:#a6eebb;--add-fg:#1a7f37;
--chg:#9a6700;--chg-bg:#fff8c5;--attn:#bc4c00;--note-bg:#fff4e0;--note-line:#d4a72c;--accent:#0969da;--join:#0969da;--left:#8250df;`;
const DARK_TOKENS = `--bg:#0d1117;--fg:#e6edf3;--muted:#9198a1;--line:#30363d;--panel:#161b22;--fill:#1a1e24;
--del-bg:#3c1f23;--del-em:#7a2a31;--del-fg:#ff7b72;--add-bg:#1c3a28;--add-em:#2b6b3e;--add-fg:#56d364;
--chg:#d29922;--chg-bg:#2e2a16;--attn:#f0b429;--note-bg:#2a2214;--note-line:#9e6a03;--accent:#58a6ff;--join:#58a6ff;--left:#bc8cff;`;

const CSS = `
:root{${LIGHT_TOKENS}--nav-h:58px;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${DARK_TOKENS}}}
:root[data-theme="dark"]{${DARK_TOKENS}}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",sans-serif;overflow-wrap:anywhere;word-break:normal}
a{color:var(--accent)}
code,.key{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.92em}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);white-space:nowrap;margin:-1px;padding:0;border:0}
.muted{color:var(--muted)}
.wrap{max-width:1440px;margin:0 auto;padding-left:12px;padding-right:12px}
@media (min-width:720px){.wrap{padding-left:24px;padding-right:24px}}
header.top{padding-top:14px;padding-bottom:6px}
h1{font-size:20px;margin:0}
h2{font-size:17px;margin:20px 0 8px}
.win,.scopes{margin:2px 0}
.scopes{font-weight:600}
nav.tabs{position:sticky;top:0;z-index:10;background:var(--bg);border-bottom:1px solid var(--line)}
.tabs-in{display:flex;flex-wrap:wrap;gap:4px;padding-top:6px;padding-bottom:6px}
.tabs label{display:inline-flex;align-items:center;gap:6px;min-height:44px;padding:0 14px;border-radius:8px;cursor:pointer;font-weight:600;color:var(--muted);user-select:none;-webkit-tap-highlight-color:transparent}
.tabs label:hover{background:var(--panel)}
.tabs .filter{margin-left:auto;font-weight:500}
.tabs .count{background:var(--note-bg);color:var(--attn);border-radius:999px;padding:0 8px;font-weight:700}
#v-changes:checked~nav label[for="v-changes"],#v-board:checked~nav label[for="v-board"]{background:var(--panel);color:var(--fg);box-shadow:inset 0 -3px 0 var(--accent)}
#f-attn:checked~nav label[for="f-attn"]{background:var(--note-bg);color:var(--attn);box-shadow:inset 0 0 0 2px var(--note-line)}
#v-changes:focus-visible~nav label[for="v-changes"],#v-board:focus-visible~nav label[for="v-board"],#f-attn:focus-visible~nav label[for="f-attn"]{outline:2px solid var(--accent);outline-offset:2px}
#v-board:checked~main .changes,#v-changes:checked~main .board{display:none}
#v-board:checked~main:has(.issue:target) .changes{display:block}
#v-board:checked~main:has(.issue:target) .board{display:none}
#f-attn:checked~main .issue:not(.attn),#f-attn:checked~main .index li:not(.attn),#f-attn:checked~main .cards li:not(.attn){display:none}
#f-attn:checked~main .scope-block:not(:has(.issue.attn)){display:none}
.no-attn{display:none}
#f-attn:checked~main .no-attn{display:block}
.summary{margin:10px 0 4px}
.chips{display:flex;flex-wrap:wrap;gap:6px;list-style:none;margin:0;padding:0}
.chips li{background:var(--panel);border:1px solid var(--line);border-radius:999px;padding:2px 10px;font-size:13px}
.warn{color:var(--chg);margin:8px 0}
.attn-h{margin-top:16px}
.attn-list{list-style:none;margin:0;padding:0;border:1px solid var(--note-line);border-radius:10px;overflow:hidden;background:var(--note-bg)}
.attn-list a{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 8px;align-items:baseline;min-height:44px;padding:10px 12px;text-decoration:none;color:var(--fg);border-top:1px solid var(--line)}
.attn-list li:first-child a{border-top:0}
.attn-list code{color:var(--accent)}
.attn-list .msg{font-weight:600}
.attn-list .who{grid-column:1/-1;color:var(--muted);font-size:13px}
.legend{color:var(--muted);font-size:13px;margin:14px 0 4px}
.lg{font-weight:700;padding:0 6px;border-radius:4px}
.lg.del{background:var(--del-bg);color:var(--del-fg)}.lg.add{background:var(--add-bg);color:var(--add-fg)}
.legend mark{background:var(--add-em);color:inherit;border-radius:2px;padding:0 2px}
.changes{display:block}
.issues{min-width:0}
details.index{border:1px solid var(--line);border-radius:10px;margin:14px 0 0;background:var(--panel)}
details.index summary{min-height:44px;display:flex;align-items:center;gap:6px;padding:0 12px;cursor:pointer;font-weight:600}
.index ol{list-style:none;margin:0;padding:0 0 6px}
.index a{display:flex;gap:8px;align-items:center;min-height:44px;padding:4px 12px;text-decoration:none;color:var(--fg)}
.index a:hover{background:var(--bg)}
.index .s{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted)}
@media (min-width:1100px){
.changes{display:grid;grid-template-columns:minmax(220px,300px) minmax(0,1fr);gap:24px;align-items:start}
#v-board:checked~main:has(.issue:target) .changes{display:grid}
details.index{position:sticky;top:calc(var(--nav-h) + 12px);max-height:calc(100vh - var(--nav-h) - 24px);overflow:auto}
}
.scope-block>h2,.board-block>h2{border-bottom:2px solid var(--line);padding-bottom:4px}
.issue{border:1px solid var(--line);border-radius:10px;margin:12px 0;overflow:hidden;scroll-margin-top:calc(var(--nav-h) + 8px);background:var(--bg)}
.issue.flash,.card.flash{outline:3px solid var(--attn);outline-offset:2px}
.ih{background:var(--panel);padding:10px 12px;display:grid;grid-template-columns:auto auto 1fr;gap:4px 8px;align-items:center}
.ih .badge{justify-self:end}
.ih h3{grid-column:1/-1;font-size:16px;margin:0}
.ih .facts{grid-column:1/-1;margin:0;color:var(--muted);font-size:13px}
.ih .key{font-weight:700;text-decoration:none}
.letter{display:inline-grid;place-items:center;flex:none;width:22px;height:22px;border-radius:5px;font:700 12px/1 ui-monospace,monospace}
.letter.N{background:var(--add-bg);color:var(--add-fg)}.letter.M{background:var(--chg-bg);color:var(--chg)}
.letter.J{background:var(--panel);color:var(--join);box-shadow:inset 0 0 0 1px var(--join)}.letter.L{background:var(--panel);color:var(--left);box-shadow:inset 0 0 0 1px var(--left)}
.badge{display:inline-block;background:var(--note-bg);color:var(--attn);font-weight:700;border-radius:999px;padding:0 8px;font-size:13px;white-space:nowrap}
.inotes{padding:0 12px}
.hunk{padding:8px 12px 12px;border-top:1px solid var(--line)}
.hunk h4{display:flex;flex-wrap:wrap;gap:2px 12px;justify-content:space-between;margin:0 0 6px;font-size:14px}
.hunk h4 .f{color:var(--accent)}
.hunk h4 .by{color:var(--muted);font-weight:400;font-size:13px}
.rows{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:2px 8px}
.rows .meta{grid-column:1/-1;color:var(--muted);font-size:13px;padding:2px 8px}
.c{display:flex;gap:6px;padding:3px 8px;border-radius:4px;min-width:0;white-space:pre-wrap}
.c .t{flex:1;min-width:0}
.c.del{background:var(--del-bg);box-shadow:inset 3px 0 var(--del-fg)}
.c.add{background:var(--add-bg);box-shadow:inset 3px 0 var(--add-fg)}
.c.empty{color:var(--muted);font-style:italic}
.c.fill{background:var(--fill)}
.c .sg{flex:none;width:1ch;font-weight:700}
.c.del .sg{color:var(--del-fg)}.c.add .sg{color:var(--add-fg)}
.c .no{flex:none;min-width:3ch;text-align:right;color:var(--muted);font:12px/1.7 ui-monospace,monospace}
.rows.num .t{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px}
.c mark{color:inherit;border-radius:2px;font-weight:700}
.c.del mark{background:var(--del-em)}.c.add mark{background:var(--add-em)}
.note{margin:8px 0 0;padding:8px 10px;border-left:4px solid var(--note-line);background:var(--note-bg);border-radius:4px}
.note b{color:var(--attn);margin-right:6px}
@media (max-width:719px){
.rows{grid-template-columns:minmax(0,1fr)}
.c.fill,.c.ctx.r{display:none}
}
.board-block .muted{margin:4px 0 8px}
.cols{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,240px),1fr));gap:12px;align-items:start}
.col{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:8px;min-width:0}
.col header{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:baseline;gap:0 8px;padding:2px 4px 8px;border-bottom:1px solid var(--line);margin-bottom:8px}
.col h3{margin:0;font-size:15px}
.col .total{color:var(--muted)}
.tally{grid-column:1/-1;margin:2px 0 0;font-size:13px;display:flex;flex-wrap:wrap;gap:8px}
.t-add{color:var(--add-fg);font-weight:700}.t-del{color:var(--del-fg);font-weight:700}.t-chg{color:var(--chg);font-weight:700}
.tally .none{color:var(--muted)}
.cards{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.card{display:grid;grid-template-columns:auto minmax(0,1fr) auto;align-items:center;gap:2px 6px;min-height:44px;padding:8px 10px 8px 12px;border-radius:8px;text-decoration:none;color:var(--fg);background:var(--bg);border:1px solid var(--line);scroll-margin-top:calc(var(--nav-h) + 8px);-webkit-tap-highlight-color:transparent}
.card:hover{border-color:var(--accent)}
.card .mk{font-weight:800;min-width:1ch}
.card code{font-weight:700}
.card .sum{grid-column:1/-1;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.card .nt{grid-column:1/-1;color:var(--muted);font-size:13px}
.card.added,.card.moved{background:var(--add-bg);border-color:transparent;box-shadow:inset 4px 0 var(--add-fg)}
.card.added .mk,.card.moved .mk{color:var(--add-fg)}
.card.moved.back .mk{color:var(--chg)}
.card.changed{background:var(--chg-bg);border-color:transparent;box-shadow:inset 4px 0 var(--chg)}
.card.changed .mk{color:var(--chg)}
.card.gone{background:var(--del-bg);border-color:transparent;box-shadow:inset 4px 0 var(--del-fg)}
.card.gone .mk{color:var(--del-fg)}
.card.gone .sum,.card.gone code{text-decoration:line-through;text-decoration-color:var(--del-fg)}
.card.same{background:transparent;color:var(--muted)}
.mv{display:inline-flex;flex-wrap:wrap;align-items:center;gap:2px 6px;font-size:13px;font-weight:600}
.card .mv{grid-column:1/-1;display:flex}
.mv .from,.mv .to{border-radius:4px;padding:0 6px;color:var(--bg);min-width:0;overflow-wrap:anywhere}
.mv .from{background:var(--del-fg)}.mv .to{background:var(--add-fg)}
.card.pair:not(.flash){outline:2px solid var(--accent);outline-offset:2px}
.unchanged{color:var(--muted);font-size:13px;margin:8px 4px 2px}
.log ol{list-style:none;padding:0;margin:0}
.log li{padding:6px 0;border-top:1px solid var(--line)}
.log time{font-family:ui-monospace,monospace;color:var(--muted);margin-right:6px}
.log .who{color:var(--muted)}
footer{font-size:13px;padding-top:24px;padding-bottom:32px}
details.controls{border:1px solid var(--line);border-radius:10px;background:var(--panel);margin:10px 0 4px}
details.controls>summary{min-height:44px;display:flex;align-items:center;padding:0 12px;cursor:pointer;font-weight:600}
.ctl{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,200px),1fr));gap:10px 12px;padding:4px 12px 12px}
.ctl label{display:grid;gap:4px;font-size:13px;color:var(--muted);min-width:0}
.ctl input:not([type=checkbox]),.ctl select{width:100%;min-height:44px;padding:8px 10px;font:inherit;font-size:16px;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:8px}
.ctl label.check{display:flex;align-items:center;gap:10px;min-height:44px;font-size:15px;color:var(--fg);cursor:pointer}
.ctl .check input{width:22px;height:22px;margin:0;accent-color:var(--accent)}
.ctl .actions{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.ctl button{min-height:44px;padding:0 20px;font:inherit;font-size:16px;font-weight:600;color:#fff;background:var(--accent);border:0;border-radius:8px;cursor:pointer}
.ctl .actions a{display:inline-flex;align-items:center;min-height:44px;padding:0 10px}
.ctl .hint{font-size:13px;color:var(--muted)}
.error{border:1px solid var(--del-fg);background:var(--del-bg);border-radius:10px;padding:10px 12px;margin:12px 0}
@media (prefers-reduced-motion:no-preference){html{scroll-behavior:smooth}}
@media print{nav.tabs{display:none}#v-board:checked~main .changes,#v-changes:checked~main .board{display:block}}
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
    const k = el.dataset && el.dataset.move;
    const block = k && el.closest(".board-block");
    return block ? [...block.querySelectorAll("[data-move]")].filter((x) => x.dataset.move === k) : [el];
  };
  const mark = (on) => (e) => {
    const c = e.target.closest && e.target.closest("[data-move]");
    if (c && !(e.relatedTarget && c.contains(e.relatedTarget))) for (const x of peers(c)) x.classList.toggle("pair", on);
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
      for (const x of peers(el)) {
        x.classList.add("flash");
        setTimeout(() => x.classList.remove("flash"), 1600);
      }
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

const sha256 = (s: string): string => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;

/** Content-Security-Policy for pages served by `jiradiff serve`: only this file's own style and script run. */
export const CSP = [
  "default-src 'none'",
  `style-src ${sha256(CSS)}`,
  `script-src ${sha256(SCRIPT)}`,
  "img-src 'self' data:",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");
