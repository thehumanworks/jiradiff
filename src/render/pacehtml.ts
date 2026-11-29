// The scope's pace as a web page (`/pace` on `jiradiff serve`): per scope a bar chart of the cards
// done per whole week, then each question (cards done by a day, when N cards are done) with its
// range in words and as a bar on one scale, and a form to ask another day or count. HTML with
// inline SVG and the report's stylesheets only: no script, no external resources, light and dark,
// 360 px wide without horizontal scroll. Every Jira text is escaped.

import { dayText, historyText } from "../epics.ts";
import {
  byText,
  cardsText,
  countText,
  dateText,
  doneWords,
  PACE_METHOD,
  paceNotes,
  type ScopePace,
  widenedText,
} from "../pace.ts";
import { WEEK } from "../pacemath.ts";
import { formatDateTime } from "../time.ts";
import { esc, htmlDocument } from "./html.ts";

export interface PacePageOptions {
  tz?: string;
  /** The zone dates are shown in (the Jira profile's). */
  dueTz?: string;
  warnings?: string[];
  /** The report of the same scope. */
  reportHref?: string;
  /** The same answers from the API: text for agents, and JSON (`&format=json`). */
  apiHref?: string;
  /** The page's query without by and cards, kept by the form as hidden fields. */
  query?: URLSearchParams;
  /** The questions asked, to fill the form. */
  by?: string;
  cards?: string;
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const num = (v: number): string => (Math.round(v * 10) / 10).toString();
/** A week is 10 units wide, its bar 8; the chart is 40 high. */
const WW = 10;
const VH = 40;

function weeklyChart(s: ScopePace, tz: string): string {
  if (s.weekly === null)
    return `<p class="xp-empty" role="note">Done per week unknown: ${esc(s.reason ?? "", true)}.</p>`;
  if (!s.weekly.length) return `<p class="xp-empty" role="note">No whole week of work in the history.</p>`;
  const max = Math.max(1, ...s.weekly);
  const end = (k: number): number => s.until - (s.weekly!.length - 1 - k) * WEEK - 1;
  const bars = s.weekly
    .map((v, k) => {
      const h = v ? Math.max(1.5, (v / max) * VH) : 0;
      const t = `week to ${dayText(end(k), tz, s.until)}: ${v} ${v === 1 ? "card" : "cards"} done`;
      return `<rect x="${k * WW + 1}" y="${num(VH - h)}" width="8" height="${num(h)}" class="h3"><title>${esc(t, true)}</title></rect>`;
    })
    .join("");
  const label = `Cards done per week, oldest first: ${s.weekly.join(", ")}`;
  return [
    `<div class="xr"><div class="xl"><span class="xn">Done per week</span><span class="xv">${esc(doneWords(s), true)} · most ${max} in a week</span></div>`,
    `<svg class="xb fl-b" viewBox="0 0 ${s.weekly.length * WW} ${VH}" preserveAspectRatio="none" role="img" aria-label="${esc(label, true)}">${bars}</svg>`,
    `<p class="xv">weeks to ${esc(dayText(end(0), tz, s.until), true)} … to ${esc(dayText(end(s.weekly.length - 1), tz, s.until), true)} (now)</p></div>`,
  ].join("");
}

/** A range as a band from the 15% to the 85% value on a scale to `max`, the middle a line. */
export function rangeSvg(lo: number, mid: number, hi: number, max: number, label: string): string {
  const x = (v: number): number => (v / Math.max(1, max)) * 100;
  const w = Math.max(0.8, x(hi) - x(lo));
  return `<svg class="xb" viewBox="0 0 100 10" preserveAspectRatio="none" role="img" aria-label="${esc(label, true)}"><rect x="${num(x(lo))}" y="1" width="${num(w)}" height="8" class="us"></rect><line x1="${num(x(mid))}" y1="0" x2="${num(x(mid))}" y2="10" class="p85"></line></svg>`;
}

/** The bars' scale in words: they run from 0 at the left edge to `max` at the right; not a bound. */
const scale = (max: number, unit: string): string =>
  `<p class="xv">Bar scale: 0 at the left edge, ${max} ${unit} at the right edge (the largest 85% value shown).</p>`;

function scopeSection(s: ScopePace, named: boolean, o: PacePageOptions): string {
  const tz = o.dueTz ?? "UTC";
  const title = named ? `<h2>${esc(s.scopeLabel ?? s.scopeId, true)}</h2>` : "";
  const cmax = Math.max(1, ...s.counts.map((c) => c.p85 ?? 0));
  const counts = s.counts.map((c) => {
    const words = countText(c);
    const bar = c.p15 === null ? "" : rangeSvg(c.p15, c.p50!, c.p85!, cmax, `${byText(c, tz, s.until)}: ${words}`);
    return `<li><span class="sw ${c.reason ? "h1" : "h3"}"></span><span class="pn">${esc(cap(byText(c, tz, s.until)), true)}</span><span class="pd">${c.p15 === null ? "unknown" : c.p15 === c.p85 ? `${c.p15}` : `${c.p15}–${c.p85}`}</span><span class="pt">${esc(words, true)}</span>${bar ? `<span class="pt">${bar}</span>` : ""}</li>`;
  });
  const dmax = Math.max(1, ...s.dates.map((d) => d.p85Weeks ?? d.p15Weeks ?? 0));
  const dates = s.dates.map((d) => {
    const words = dateText(d, tz, s.until);
    const bar =
      d.p15Weeks === null || d.p85Weeks === null || d.cards === 0
        ? ""
        : rangeSvg(d.p15Weeks, d.p50Weeks!, d.p85Weeks, dmax, `${cardsText(d)}: ${words}`);
    return `<li><span class="sw ${d.reason ? "h1" : "h3"}"></span><span class="pn">${esc(cap(cardsText(d)), true)}</span><span class="pd">${d.p15Weeks === null ? (d.reason ? "unknown" : "later") : d.p85Weeks === null ? `${d.p15Weeks}w+` : d.p15Weeks === d.p85Weeks ? `${d.p15Weeks}w` : `${d.p15Weeks}w–${d.p85Weeks}w`}</span><span class="pt">${esc(words, true)}</span>${bar ? `<span class="pt">${bar}</span>` : ""}</li>`;
  });
  return [
    `<section class="xp-sec">${title}`,
    weeklyChart(s, tz),
    s.reason ? `<p class="xp-empty" role="note">Pace unknown: ${esc(s.reason, true)}.</p>` : "",
    widenedText(s) ? `<p class="xp-empty" role="note">${esc(cap(widenedText(s)!), true)}.</p>` : "",
    counts.length
      ? `<h2>Cards done</h2><ol class="xp-path">${counts.join("")}</ol>${s.counts.some((c) => c.p15 !== null) ? scale(cmax, "cards") : ""}`
      : "",
    dates.length
      ? `<h2>All done</h2><ol class="xp-path">${dates.join("")}</ol>${s.dates.some((d) => d.p15Weeks !== null && d.p85Weeks !== null && d.cards !== 0) ? scale(dmax, "weeks") : ""}`
      : "",
    `<p class="muted xp-note">The band runs from the 15% to the 85% value, the line marks the middle (50%). What Jira recorded, not why.</p>`,
    `<h2>How the range is found</h2><ul class="xp-list"><li>${esc(cap(PACE_METHOD), true)}.</li>`,
    ...paceNotes().map((x) => `<li>${esc(cap(x), true)}.</li>`),
    `</ul></section>`,
  ].join("");
}

function askForm(o: PacePageOptions): string {
  const keep = [...(o.query ?? new URLSearchParams())]
    .filter(([k, v]) => k !== "by" && k !== "cards" && v && /^[A-Za-z]+$/.test(k))
    .map(([k, v]) => `<input type="hidden" name="${esc(k, true)}" value="${esc(v, true)}">`)
    .join("");
  return `<form class="xp-key" method="get" action="/pace">${keep}<label>Cards done by<input name="by" value="${esc(o.by ?? "", true)}" autocomplete="off" spellcheck="false" placeholder="2026-12-31 or 6w"></label><label>When are this many done<input name="cards" value="${esc(o.cards ?? "", true)}" inputmode="numeric" autocomplete="off" placeholder="20"></label><button type="submit">Ask</button></form>`;
}

/** The pace of all scopes as one page. */
export function renderPacePage(scopes: ScopePace[], o: PacePageOptions = {}): string {
  const tz = o.tz ?? "UTC";
  const s0 = scopes[0];
  const names = scopes.map((s) => s.scopeLabel ?? s.scopeId).join(", ");
  const facts = s0
    ? `now · history ${s0.historySince === null ? "none" : historyText(s0.until - s0.historySince)} · ${s0.openCards ?? "unknown"} open · dates in ${o.dueTz ?? "UTC"}`
    : "";
  const links = [
    o.reportHref ? `<a href="${esc(o.reportHref, true)}">Back to the report</a>` : "",
    o.apiHref ? `<a href="${esc(o.apiHref, true)}">Text for agents</a>` : "",
    o.apiHref ? `<a href="${esc(`${o.apiHref}${o.apiHref.includes("?") ? "&" : "?"}format=json`, true)}">JSON</a>` : "",
  ].filter(Boolean);
  const body = [
    `<header class="top wrap"><p class="eyebrow">Jira diff · read-only · pace</p>`,
    `<h1>Pace</h1>`,
    `<p class="facts">${esc(names, true)}</p>`,
    facts ? `<p class="win">${esc(facts, true)}</p>` : "",
    links.length ? `<p class="xp-links">${links.join("")}</p>` : "",
    askForm(o),
    `</header>`,
    `<main class="wrap xp">`,
    scopes.length ? "" : `<p class="xp-empty" role="note">No scope was read, so there is no pace to show.</p>`,
    ...scopes.map((s) => scopeSection(s, scopes.length > 1, o)),
    ...(o.warnings?.length
      ? [`<ul class="xp-list">${o.warnings.map((w) => `<li class="warn">${esc(w, true)}</li>`).join("")}</ul>`]
      : []),
    `</main>`,
    `<footer class="wrap muted">As of ${s0 ? esc(formatDateTime(s0.until, tz), true) : ""} (${esc(tz, true)}), from the history read and the open cards now. Read-only: nothing here changes Jira.</footer>`,
  ];
  return htmlDocument(`Pace · ${names}`, body, false, false, true);
}
