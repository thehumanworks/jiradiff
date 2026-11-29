// Cards per column per day as a web page (`/flow` on `jiradiff serve`): the findings, then one
// small chart per in-progress column on one shared scale (a bar per day, the usual range as a band
// behind it, unknown days greyed), then the arrivals per day of the columns whose counts are not
// kept (To Do, Done). HTML with inline SVG and stylesheets hashed in the CSP only: no script, no
// external resources, light and dark, 360 px wide without horizontal scroll. Every Jira text is escaped.

import {
  type ColumnFlow,
  type ColumnSeries,
  chartNotes,
  USUAL_HIGH_P,
  USUAL_LOW_P,
  unknownWords,
} from "../columnflow.ts";
import { formatDateTime } from "../time.ts";
import { esc, htmlDocument } from "./html.ts";

export interface FlowPageOptions {
  /** `until` is now (default); false names the time instead. */
  asNow?: boolean;
  warnings?: string[];
  /** The report of the same scope. */
  reportHref?: string;
  /** The same chart from the API: JSON, and text for agents (`&format=text`). */
  apiHref?: string;
}

/** A day is 10 units wide, its bar 8. */
const DW = 10;
const VH = 40;

const num = (v: number): string => (Math.round(v * 10) / 10).toString();
const cards = (x: number): string => `${x} ${x === 1 ? "card" : "cards"}`;

function svg(f: ColumnFlow, label: string, inner: string, cls: string): string {
  const w = Math.max(1, f.days.length) * DW;
  return `<svg class="xb fl-b${cls}" viewBox="0 0 ${w} ${VH}" preserveAspectRatio="none" role="img" aria-label="${esc(label, true)}">${inner}</svg>`;
}

/** Bars of `values` on a scale to `max`; unknown days as a grey column, with a title each. */
function bars(
  f: ColumnFlow,
  values: Array<number | null>,
  max: number,
  cls: string,
  what: (v: number) => string,
): string {
  return values
    .map((v, d) => {
      const day = f.days[d]!;
      const x = d * DW + 1;
      if (v === null)
        return `<rect x="${x}" y="0" width="8" height="${VH}" class="unk"><title>${esc(`${day.date}: unknown`, true)}</title></rect>`;
      if (v === 0) return "";
      const h = Math.max(1.5, (v / max) * VH);
      return `<rect x="${x}" y="${num(VH - h)}" width="8" height="${num(h)}" class="${cls}"><title>${esc(`${day.date}: ${what(v)}`, true)}</title></rect>`;
    })
    .join("");
}

function countRow(f: ColumnFlow, c: ColumnSeries, max: number): string {
  const n = f.days.length;
  const now = c.counts[n - 1];
  const u = f.findings.find(
    (x) => x.column === c.column && (x.kind === "usual" || x.kind === "above_usual" || x.kind === "below_usual"),
  );
  const band =
    u?.low !== undefined && u.high !== undefined
      ? `<rect x="0" y="${num(VH - (u.high / max) * VH)}" width="${n * DW}" height="${num(Math.max(0.8, ((u.high - u.low) / max) * VH))}" class="us"><title>${esc(`Usual: ${u.low} to ${u.high} cards`, true)}</title></rect>`
      : "";
  const label = `${c.column}: cards at the end of each day, now ${now ?? "unknown"}${u?.low !== undefined ? `, usual ${u.low} to ${u.high}` : ""}`;
  const above = u?.kind === "above_usual";
  const words = u?.low === undefined ? "not enough history for a usual range" : `usual ${u.low}–${u.high}`;
  return `<div class="xr${above ? " attn" : ""}"><div class="xl"><span class="xn">${esc(c.column, true)}</span><span class="xv">now ${now === null || now === undefined ? "?" : esc(cards(now), true)} · ${esc(words, true)}</span>${above ? `<span class="badge">above usual</span>` : ""}</div>${svg(f, label, band + bars(f, c.counts, max, "h3", (v) => `${cards(v)} at the end of the day`), "")}</div>`;
}

function arrivalRow(f: ColumnFlow, c: ColumnSeries): string {
  const max = Math.max(1, ...c.arrived.filter((x): x is number => x !== null));
  const n = f.days.length;
  const week = (xs: Array<number | null>): string => {
    let s = 0;
    for (let d = Math.max(0, n - 7); d < n; d++) {
      const x = xs[d];
      if (x === null || x === undefined) return "?";
      s += x;
    }
    return String(s);
  };
  const label = `${c.column}: cards that arrived each day`;
  return `<div class="xr"><div class="xl"><span class="xn">${esc(c.column, true)}</span><span class="xv">last 7 days: ${week(c.arrived)} in, ${week(c.left)} out</span></div>${svg(
    f,
    label,
    bars(f, c.arrived, max, "cd", (v) => `${cards(v)} arrived`),
    " in",
  )}</div>`;
}

function scopeSection(f: ColumnFlow, named: boolean, asNow: boolean): string {
  const n = f.days.length;
  const title = named ? `<h2>${esc(f.scopeLabel ?? f.scopeId, true)}</h2>` : "";
  if (!n)
    return `<section class="xp-sec">${title}<p class="xp-empty">The history is shorter than a day: nothing to draw.</p></section>`;
  const counted = f.columns.filter((c) => c.counted);
  const others = f.columns.filter((c) => !c.counted);
  const max = Math.max(1, ...counted.flatMap((c) => c.counts.filter((x): x is number => x !== null)));
  const end = asNow ? "now" : formatDateTime(f.until, f.timezone, false);
  const mid = f.days[Math.floor((n - 1) / 2)]!.date;
  // The dates above the bars, in the rows' grid so that they line up with the bars on wide screens.
  const axis = `<div class="xr" aria-hidden="true"><div class="xl"></div><div class="xp-axis"><span>${esc(f.days[0]!.date, true)}</span><span>${esc(mid, true)}</span><span>${esc(f.days[n - 1]!.date, true)}</span></div></div>`;
  const findings = f.findings.map(
    (x) => `<li${x.attention ? ` class="attn"` : ""}><b>${esc(x.column, true)}</b>${esc(x.text, true)}</li>`,
  );
  return [
    `<section class="xp-sec">${title}`,
    `<h2>Findings</h2><ul class="fl-f">${findings.join("") || "<li>None.</li>"}</ul>`,
    `<p class="muted xp-note">What Jira recorded, not why.</p>`,
    counted.length
      ? [
          `<h2>Cards in each column at the end of the day</h2>`,
          `<p class="muted xp-note">One bar per day from ${esc(f.days[0]!.date, true)} to ${esc(end, true)} (${n} days), on one scale: a full bar is ${esc(cards(max), true)}. The shaded band is the usual range (${USUAL_LOW_P}th to ${USUAL_HIGH_P}th percentile of earlier days; the findings name them). Grey days are unknown.</p>`,
          `<p class="xp-tz">Days end at midnight ${esc(f.timezone, true)}</p>`,
          `<div class="xp-rows">${axis}${counted.map((c) => countRow(f, c, max)).join("")}</div>`,
        ].join("")
      : "",
    others.length
      ? [
          `<h2>Arrived per day</h2>`,
          `<p class="muted xp-note">Columns whose counts are not kept: the cards that sat in a To Do or Done status since before the history are not read. Each row on its own scale.</p>`,
          `<div class="xp-rows">${axis}${others.map((c) => arrivalRow(f, c)).join("")}</div>`,
        ].join("")
      : "",
    `<p class="xp-legend"><span class="sw h3"></span>cards at the day's end <span class="sw us"></span>usual range <span class="sw cd"></span>arrived <span class="sw gap"></span>unknown</p>`,
    `<h2>What this shows, and what it cannot</h2><ul class="xp-list">`,
    ...chartNotes(f).map((x) => `<li>${esc(x.charAt(0).toUpperCase() + x.slice(1), true)}.</li>`),
    ...f.unknown.map((u) => `<li>${esc(unknownWords(u, f.days), true)}.</li>`),
    `</ul></section>`,
  ].join("");
}

/** The charts of all scopes as one page. */
export function renderFlowPage(flows: ColumnFlow[], o: FlowPageOptions = {}): string {
  const asNow = o.asNow ?? true;
  const f0 = flows[0];
  const tz = f0?.timezone ?? "UTC";
  const scopes = flows.map((f) => f.scopeLabel ?? f.scopeId).join(", ");
  const period = f0?.days.length
    ? `${f0.days[0]!.date} → ${asNow ? "now" : formatDateTime(f0.until, tz, false)} · ${f0.days.length} days · ${tz}`
    : "";
  const links = [
    o.reportHref ? `<a href="${esc(o.reportHref, true)}">Back to the report</a>` : "",
    o.apiHref
      ? `<a href="${esc(`${o.apiHref}${o.apiHref.includes("?") ? "&" : "?"}format=text`, true)}">Text for agents</a>`
      : "",
    o.apiHref ? `<a href="${esc(o.apiHref, true)}">JSON</a>` : "",
  ].filter(Boolean);
  const body = [
    `<header class="top wrap"><p class="eyebrow">Jira diff · read-only · cards per column</p>`,
    `<h1>Cards per column per day</h1>`,
    `<p class="facts">${esc(scopes, true)}</p>`,
    period ? `<p class="win">${esc(period, true)}</p>` : "",
    links.length ? `<p class="xp-links">${links.join("")}</p>` : "",
    `</header>`,
    `<main class="wrap xp">`,
    flows.length ? "" : `<p class="xp-empty" role="note">No history was read, so there is nothing to draw.</p>`,
    ...flows.map((f) => scopeSection(f, flows.length > 1, asNow)),
    ...(o.warnings?.length
      ? [`<ul class="xp-list">${o.warnings.map((w) => `<li class="warn">${esc(w, true)}</li>`).join("")}</ul>`]
      : []),
    `</main>`,
    `<footer class="wrap muted">As of ${f0 ? esc(formatDateTime(f0.until, tz), true) : ""} (${esc(tz, true)}), rebuilt from the changelogs of the history read. Read-only: nothing here changes Jira.</footer>`,
  ];
  return htmlDocument(`Cards per column · ${scopes}`, body, false, false, true);
}
