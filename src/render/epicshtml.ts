// Risk per epic as a web page (`/epics` on `jiradiff serve`): per scope the epics most serious
// first, each with its counts, range, due date and open cards with a finding; then the cards with
// no epic and what could not be judged. HTML with the report's stylesheet only: no script, no
// external resources, light and dark, 360 px wide without horizontal scroll. Every Jira text is
// escaped.

import {
  countsText,
  EPIC_METHOD,
  EPICS_SHOWN,
  type EpicLine,
  epicHeadline,
  epicNotes,
  FINDING_KINDS,
  type FindingKind,
  forecastText,
  historyText,
  KEYS_SHOWN,
  moreEpics,
  noEpicText,
  noEpicsText,
  notJudgedText,
  type ScopeEpics,
} from "../epics.ts";
import { formatDateTime } from "../time.ts";
import { esc, htmlDocument } from "./html.ts";

export interface EpicsPageOptions {
  tz?: string;
  /** The zone of ranges and due dates (the Jira profile's). */
  dueTz?: string;
  warnings?: string[];
  /** The report of the same scope. */
  reportHref?: string;
  /** The same roll-up from the API: JSON, and text for agents (`&format=text`). */
  apiHref?: string;
  /** A card's explain page, to link its key. */
  explainHref?: (key: string) => string;
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
const LABEL: Record<FindingKind, string> = {
  due: "Card due",
  blocked: "Blocked",
  flagged: "Flagged",
  stalled: "Stalled",
  slow: "Slow",
};

function epicItem(e: EpicLine, s: ScopeEpics, o: EpicsPageOptions): string {
  const hw = s.historySince === null ? null : historyText(s.until - s.historySince);
  const key = (k: string): string =>
    o.explainHref
      ? `<a href="${esc(o.explainHref(k), true)}"><code>${esc(k, true)}</code></a>`
      : `<code>${esc(k, true)}</code>`;
  const serious = e.due && ["overdue", "likely_late", "at_risk"].includes(e.due.risk);
  const heat = serious ? "h4" : e.cardsWithFindings.length ? "h3" : "h1";
  const title = `${e.url ? `<a href="${esc(e.url, true)}" rel="noreferrer">${esc(e.key, true)} ↗</a>` : esc(e.key, true)} ${esc(e.summary || (e.read ? "" : "(epic not read)"), true)}`;
  const rows = [
    `<span class="pt">Cards: ${esc(countsText(e, s, hw), true)}</span>`,
    `<span class="pt">Range: ${esc(forecastText(e.forecast, o.dueTz ?? "UTC", s.until), true)}</span>`,
    e.due
      ? `<span class="pt">Epic ${esc(e.due.text, true)}</span>`
      : e.read
        ? ""
        : `<span class="pt">Epic due: unknown, the epic could not be read</span>`,
    ...FINDING_KINDS.flatMap((k) => {
      const keys = [...new Set(e.findings.filter((f) => f.kind === k).map((f) => f.issueKey))];
      if (!keys.length) return [];
      const more = keys.length > KEYS_SHOWN ? ` and ${keys.length - KEYS_SHOWN} more` : "";
      return [`<span class="pt">${LABEL[k]}: ${keys.slice(0, KEYS_SHOWN).map(key).join(", ")}${more}</span>`];
    }),
    e.findings.length && e.notJudged.length ? `<span class="pt">${esc(cap(notJudgedText(e)!), true)}</span>` : "",
  ];
  return `<li><span class="sw ${heat}"></span><span class="pn">${title}</span><span class="pd">${e.open.length} open</span><span class="pt"><b>${esc(epicHeadline(e), true)}</b></span>${rows.join("")}</li>`;
}

function scopeSection(s: ScopeEpics, named: boolean, o: EpicsPageOptions): string {
  const hw = s.historySince === null ? null : historyText(s.until - s.historySince);
  const title = named ? `<h2>${esc(s.scopeLabel ?? s.scopeId, true)}</h2>` : "";
  const shown = s.epics.slice(0, EPICS_SHOWN);
  const more = moreEpics(s);
  return [
    `<section class="xp-sec">${title}`,
    `<h2>Epics, most serious first</h2>`,
    shown.length
      ? `<ol class="xp-path">${shown.map((e) => epicItem(e, s, o)).join("")}</ol>`
      : `<p class="xp-empty" role="note">${esc(noEpicsText(s), true)}</p>`,
    more ? `<p class="muted xp-note">${esc(cap(more), true)}.</p>` : "",
    `<p class="xp-note"><b>No epic:</b> ${esc(noEpicText(s, hw), true)}.</p>`,
    `<p class="muted xp-note">What Jira recorded, not why.</p>`,
    s.unknown.length
      ? `<h2>Not judged</h2><ul class="xp-list">${s.unknown.map((u) => `<li>${esc(cap(u), true)}.</li>`).join("")}</ul>`
      : "",
    `<h2>How the range is found</h2><ul class="xp-list"><li>${esc(cap(EPIC_METHOD), true)}.</li>`,
    ...epicNotes().map((x) => `<li>${esc(cap(x), true)}.</li>`),
    `</ul></section>`,
  ].join("");
}

/** The roll-ups of all scopes as one page. */
export function renderEpicsPage(scopes: ScopeEpics[], o: EpicsPageOptions = {}): string {
  const tz = o.tz ?? "UTC";
  const s0 = scopes[0];
  const names = scopes.map((s) => s.scopeLabel ?? s.scopeId).join(", ");
  const facts = s0
    ? `now · history ${s0.historySince === null ? "none" : historyText(s0.until - s0.historySince)} · dates in ${o.dueTz ?? "UTC"}`
    : "";
  const links = [
    o.reportHref ? `<a href="${esc(o.reportHref, true)}">Back to the report</a>` : "",
    o.apiHref
      ? `<a href="${esc(`${o.apiHref}${o.apiHref.includes("?") ? "&" : "?"}format=text`, true)}">Text for agents</a>`
      : "",
    o.apiHref ? `<a href="${esc(o.apiHref, true)}">JSON</a>` : "",
  ].filter(Boolean);
  const body = [
    `<header class="top wrap"><p class="eyebrow">Jira diff · read-only · epics</p>`,
    `<h1>Risk per epic</h1>`,
    `<p class="facts">${esc(names, true)}</p>`,
    facts ? `<p class="win">${esc(facts, true)}</p>` : "",
    links.length ? `<p class="xp-links">${links.join("")}</p>` : "",
    `</header>`,
    `<main class="wrap xp">`,
    scopes.length ? "" : `<p class="xp-empty" role="note">No scope was read, so there is no epic to show.</p>`,
    ...scopes.map((s) => scopeSection(s, scopes.length > 1, o)),
    ...(o.warnings?.length
      ? [`<ul class="xp-list">${o.warnings.map((w) => `<li class="warn">${esc(w, true)}</li>`).join("")}</ul>`]
      : []),
    `</main>`,
    `<footer class="wrap muted">As of ${s0 ? esc(formatDateTime(s0.until, tz), true) : ""} (${esc(tz, true)}), from the history read, the open cards now and the epics' cards outside the scope. Read-only: nothing here changes Jira.</footer>`,
  ];
  return htmlDocument(`Risk per epic · ${names}`, body);
}
