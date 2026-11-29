// Blocked time by cause as a web page (`/blocked` on `jiradiff serve`): per scope the total, then
// the causes that cost the most time, each with a bar on one shared scale and the cards behind it,
// then what could not be counted. HTML with inline SVG and the report's stylesheet only: no
// script, no external resources, light and dark, 360 px wide without horizontal scroll. Every
// Jira text is escaped.

import {
  type BlockedLine,
  blockedNotes,
  cardDays,
  causeLabel,
  daySecondsOf,
  KEYS_SHOWN,
  LINES_SHOWN,
  lineText,
  moreLines,
  periodLength,
  type ScopeBlocked,
  totalText,
  unitName,
  unknownLines,
  whilePhrase,
} from "../blocked.ts";
import { formatDateTime } from "../time.ts";
import { esc, htmlDocument } from "./html.ts";

export interface BlockedPageOptions {
  /** `until` is now (default); false names the time instead. */
  asNow?: boolean;
  tz?: string;
  warnings?: string[];
  /** The report of the same scope. */
  reportHref?: string;
  /** The same table from the API: JSON, and text for agents (`&format=text`). */
  apiHref?: string;
  /** A card's explain page, to link its key. */
  explainHref?: (key: string) => string;
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

function lineItem(l: BlockedLine, b: ScopeBlocked, max: number, o: BlockedPageOptions): string {
  const d = daySecondsOf(b);
  const key = (k: string): string =>
    o.explainHref
      ? `<a href="${esc(o.explainHref(k), true)}"><code>${esc(k, true)}</code></a>`
      : `<code>${esc(k, true)}</code>`;
  const keys = l.cards.slice(0, KEYS_SHOWN).map((c) => `${key(c.issueKey)} ${esc(cardDays(c.seconds, d), true)}`);
  const more = l.cards.length > KEYS_SHOWN ? ` and ${l.cards.length - KEYS_SHOWN} more` : "";
  const pct = Math.max(0.5, (l.seconds / max) * 100);
  const words = lineText(l, b);
  const about = l.blocker
    ? `<span class="pt">${l.blocker.url ? `<a href="${esc(l.blocker.url, true)}" rel="noreferrer">${esc(l.blocker.key, true)} ↗</a> ` : ""}${esc([l.blocker.summary, l.blocker.status ? `now ${l.blocker.status}` : ""].filter(Boolean).join(" · "), true)}</span>`
    : "";
  return [
    `<li><span class="sw h3"></span><span class="pn">${esc(causeLabel(l), true)}</span><span class="pd">${esc(`${cardDays(l.seconds, d)} ${unitName(b)}`, true)}</span>`,
    `<span class="pt"><svg class="xb" viewBox="0 0 100 10" preserveAspectRatio="none" role="img" aria-label="${esc(words, true)}"><rect class="h3" x="0" y="0" width="${pct.toFixed(1)}" height="10"></rect></svg></span>`,
    `<span class="pt">${esc(whilePhrase(l), true)}: ${keys.join(", ")}${more}</span>`,
    about,
    `</li>`,
  ].join("");
}

/** The scope's card keys in escaped text, linked to their explain pages as on the lines. */
function linkKeys(html: string, b: ScopeBlocked, o: BlockedPageOptions): string {
  if (!o.explainHref) return html;
  const u = b.unknown;
  const cards = new Set([
    ...u.sinceUnknown.map((x) => x.issueKey),
    ...u.endUnknown.map((x) => x.issueKey),
    ...u.unread.flatMap((x) => x.cards),
    ...u.unknownCategory.flatMap((x) => x.cards),
    ...u.gaps,
  ]);
  return html.replace(/\b[A-Z][A-Z0-9_]*-\d+\b/g, (k) =>
    cards.has(k) ? `<a href="${esc(o.explainHref!(k), true)}"><code>${k}</code></a>` : k,
  );
}

function scopeSection(b: ScopeBlocked, named: boolean, o: BlockedPageOptions): string {
  const title = named ? `<h2>${esc(b.scopeLabel ?? b.scopeId, true)}</h2>` : "";
  const shown = b.lines.slice(0, LINES_SHOWN);
  const max = Math.max(1, ...shown.map((l) => l.seconds));
  const more = moreLines(b);
  const unknown = unknownLines(b);
  return [
    `<section class="xp-sec">${title}`,
    `<p class="xp-main">Total: ${esc(totalText(b), true)}.</p>`,
    `<h2>What cost the most time</h2>`,
    shown.length
      ? `<ol class="xp-path">${shown.map((l) => lineItem(l, b, max, o)).join("")}</ol>`
      : `<p class="xp-empty" role="note">No time blocked, flagged or in a waiting status in the period.</p>`,
    more ? `<p class="muted xp-note">${esc(cap(more), true)}.</p>` : "",
    `<p class="muted xp-note">Lines overlap, so they do not add up to the total. What Jira recorded, not why.</p>`,
    unknown.length
      ? `<h2>Unknown, so not counted</h2><ul class="xp-list">${unknown.map((u) => `<li>${linkKeys(esc(cap(u), true), b, o)}.</li>`).join("")}</ul>`
      : "",
    `<h2>What this counts</h2><ul class="xp-list">`,
    ...blockedNotes(b).map((x) => `<li>${esc(cap(x), true)}.</li>`),
    `</ul></section>`,
  ].join("");
}

/** The tables of all scopes as one page. */
export function renderBlockedPage(scopes: ScopeBlocked[], o: BlockedPageOptions = {}): string {
  const asNow = o.asNow ?? true;
  const tz = o.tz ?? "UTC";
  const b0 = scopes[0];
  const names = scopes.map((b) => b.scopeLabel ?? b.scopeId).join(", ");
  const period = b0
    ? `last ${periodLength(b0.until - b0.since)} to ${asNow ? "now" : formatDateTime(b0.until, tz, false)} · ${unitName(b0)}, 1d\u00a0=\u00a0${daySecondsOf(b0) / 3600}h`
    : "";
  const links = [
    o.reportHref ? `<a href="${esc(o.reportHref, true)}">Back to the report</a>` : "",
    o.apiHref
      ? `<a href="${esc(`${o.apiHref}${o.apiHref.includes("?") ? "&" : "?"}format=text`, true)}">Text for agents</a>`
      : "",
    o.apiHref ? `<a href="${esc(o.apiHref, true)}">JSON</a>` : "",
  ].filter(Boolean);
  const body = [
    `<header class="top wrap"><p class="eyebrow">Jira diff · read-only · blocked time</p>`,
    `<h1>Blocked time by cause</h1>`,
    `<p class="facts">${esc(names, true)}</p>`,
    period ? `<p class="win">${esc(period, true)}</p>` : "",
    b0?.clock ? `<p class="muted">Durations: ${esc(b0.clock.text, true)}</p>` : "",
    links.length ? `<p class="xp-links">${links.join("")}</p>` : "",
    `</header>`,
    `<main class="wrap xp">`,
    scopes.length ? "" : `<p class="xp-empty" role="note">No history was read, so there is nothing to add up.</p>`,
    ...scopes.map((b) => scopeSection(b, scopes.length > 1, o)),
    ...(o.warnings?.length
      ? [`<ul class="xp-list">${o.warnings.map((w) => `<li class="warn">${esc(w, true)}</li>`).join("")}</ul>`]
      : []),
    `</main>`,
    `<footer class="wrap muted">As of ${b0 ? esc(formatDateTime(b0.until, tz), true) : ""} (${esc(tz, true)}), rebuilt from the changelogs of the history read. Read-only: nothing here changes Jira.</footer>`,
  ];
  return htmlDocument(`Blocked time · ${names}`, body);
}
