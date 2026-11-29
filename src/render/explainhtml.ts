// The explanation of one card as a web page (`/explain?key=` on `jiradiff serve`): the card's
// visits on one time axis as a heat map, the conditions as bands on the same axis, the path in
// time order, and each column's total against its usual range. HTML with inline SVG and the
// report's stylesheet only: no script, no external resources, light and dark, 360 px wide
// without horizontal scroll. Every Jira text is escaped.

import type { CardExplanation } from "../explain.ts";
import { formatDateTime, formatElapsed } from "../time.ts";
import { clockOf, workingFromJson } from "../workingtime.ts";
import { esc, htmlDocument } from "./html.ts";
import {
  cardTimeline,
  spanSeconds,
  conditionLabel,
  duration,
  emptyNote,
  forecastLines,
  heatOf,
  lastActivitySentence,
  mainSentence,
  nowParts,
  pctOf,
  type CardTimeline,
} from "./timeline.ts";

export interface ExplainPageOptions {
  tz: string;
  /** `asof` is now (default); false for a past `until`, which the page then names instead of "now". */
  asNow?: boolean;
  warnings?: string[];
  /** The report of the same scope (served pages). */
  reportHref?: string;
  /** The same explanation from the API: JSON, and text for agents. */
  apiHref?: string;
  /** HTML placed under the header: the key form. */
  controls?: string;
}

/** The SVG's width in user units; bars are placed in thousandths of the axis. */
const VW = 1000;
const VH = 12;

const x = (t: number, tl: CardTimeline): number => ((t - tl.from) / Math.max(1, tl.to - tl.from)) * VW;
const num = (v: number): string => (Math.round(v * 10) / 10).toString();

/** A bar on the axis: at least 2 units wide, so a short visit still shows. */
function rect(a: number, b: number, cls: string, title: string, y = 0, h = VH): string {
  const w = Math.max(2, b - a);
  const left = Math.min(a, VW - w);
  return `<rect x="${num(left)}" y="${y}" width="${num(w)}" height="${h}" class="${cls}"><title>${esc(title, true)}</title></rect>`;
}

const GRID = [0.25, 0.5, 0.75]
  .map((f) => `<line x1="${f * VW}" x2="${f * VW}" y1="0" y2="${VH}" class="gl"/>`)
  .join("");

function svg(label: string, inner: string, cls = "xb", grid = true): string {
  return `<svg class="${cls}" viewBox="0 0 ${VW} ${VH}" preserveAspectRatio="none" role="img" aria-label="${esc(label, true)}">${grid ? GRID : ""}${inner}</svg>`;
}

/** The forecast and the due-date risk below the main sentence, the risk as a toned label: nothing without a forecast. */
function forecastHtml(e: CardExplanation, tz: string): string {
  const fc = forecastLines(e, tz);
  if (!fc) return "";
  const due = fc.due
    ? `<p class="xp-due"><span class="badge due ${fc.due.tone}">${esc(fc.due.label, true)}</span> ${esc(fc.due.text, true)}</p>`
    : "";
  return `<p class="xp-fc">${esc(fc.forecast, true)}</p>${due}`;
}

function tag(verdict: string | null): string {
  if (verdict === "slow") return `<span class="badge slow">slow</span>`;
  if (verdict === "fast") return `<span class="badge fast">fast</span>`;
  if (verdict === "unknown") return `<span class="badge unk" title="Not enough history to judge">?</span>`;
  return "";
}

function timelineSection(e: CardExplanation, tl: CardTimeline, tz: string, asNow: boolean): string {
  const when = (t: number): string => formatDateTime(t, tz, false);
  const end = asNow ? "now" : when(e.asof);
  const rows: string[] = [];
  for (const c of e.columns.filter((col) => col.spans.length)) {
    const visits = tl.visits.filter((v) => v.column === c.column);
    const bars = visits
      .map((v) => {
        const a = x(v.start, tl);
        const b = x(v.end, tl);
        const what = `${c.column}: ${when(v.start)} → ${v.open ? end : when(v.end)}, ${formatElapsed(v.seconds, e.clock?.daySeconds)}${v.back ? `, after a move back${v.backBy ? ` by ${v.backBy}` : ""}` : ""}`;
        return rect(a, b, `h${v.heat}`, what) + (v.back ? rect(a, a + 6, "bk", `Moved back to ${c.column}`) : "");
      })
      .join("");
    const sum = `${c.column}: ${c.visits} visit${c.visits === 1 ? "" : "s"}, ${duration(c.seconds, c.complete, e.clock?.daySeconds)} in total${c.share === null ? "" : `, ${pctOf(c.share)} of the elapsed time`}`;
    rows.push(
      `<div class="xr${c.verdict === "slow" ? " slow" : ""}"><div class="xl"><span class="xn">${esc(c.column, true)}</span><span class="xv">${esc(duration(c.seconds, c.complete, e.clock?.daySeconds), true)}${c.share === null ? "" : ` · ${pctOf(c.share)}`}</span>${tag(c.verdict === "slow" || c.verdict === "fast" ? c.verdict : null)}</div>${svg(sum, bars)}</div>`,
    );
  }
  if (tl.gaps.length) {
    const clock = clockOf(workingFromJson(e.clock));
    const secs = Math.floor(tl.gaps.reduce((s, g) => s + clock.between(g.start, g.end), 0) / 1000);
    const bars = tl.gaps
      .map((g) => rect(x(g.start, tl), x(g.end, tl), "gap", `No column known: ${when(g.start)} → ${when(g.end)}`))
      .join("");
    rows.push(
      `<div class="xr"><div class="xl"><span class="xn muted">Not recorded</span><span class="xv">${esc(duration(secs, true, e.clock?.daySeconds), true)}</span></div>${svg(`No column known for ${formatElapsed(secs, e.clock?.daySeconds)}`, bars)}</div>`,
    );
  }
  for (const k of e.conditions) {
    const name = conditionLabel(k);
    const bars = k.periods
      .filter((p) => p.span[1] > tl.from && p.span[0] < tl.to) // on the axis
      .map((p) =>
        rect(
          x(p.span[0], tl),
          x(p.span[1], tl),
          "cd",
          `${name}: ${p.setAt === null ? "since created" : when(p.setAt)} → ${p.clearedAt === null ? end : when(p.clearedAt)}${p.setBy ? `, set by ${p.setBy}` : ""}${p.clearedBy ? `, ended by ${p.clearedBy}` : ""}`,
        ),
      )
      .join("");
    rows.push(
      `<div class="xr cond"><div class="xl"><span class="xn">${esc(name, true)}</span><span class="xv">${esc(duration(k.seconds, true, e.clock?.daySeconds), true)}${k.share === null ? "" : ` · ${pctOf(k.share)}`}</span></div>${svg(`${name}: ${formatElapsed(k.seconds, e.clock?.daySeconds)}`, bars, "xb thin")}</div>`,
    );
  }
  const mid = tl.from + (tl.to - tl.from) / 2;
  return [
    `<section class="xp-sec"><h2>Where the time went</h2>`,
    `<p class="muted xp-note">Each bar is one visit to the column, placed on one time axis from ${tl.reopenedAt === null ? "the start of the cycle" : `the reopening (${esc(when(tl.reopenedAt), true)})`} to ${tl.doneAt !== null ? `shortly after the done (${esc(when(tl.doneAt), true)})` : asNow ? "now" : esc(when(e.asof), true)}. The colour is the column's share of the elapsed time: the stronger, the more. Columns that are not in progress (To Do, Done) are grey.</p>`,
    `<div class="xp-axis" aria-hidden="true"><span>${esc(when(tl.from), true)}</span><span>${esc(when(mid), true)}</span><span>${esc(when(tl.to), true)}</span></div>`,
    `<p class="xp-tz">Times in ${esc(tz, true)}</p>`,
    `<div class="xp-rows">${rows.join("")}</div>`,
    `<p class="xp-legend"><span class="sw h1"></span>&lt;10% <span class="sw h2"></span>&lt;25% <span class="sw h3"></span>&lt;50% <span class="sw h4"></span>50%+ of the elapsed time · <span class="sw h0"></span>not in progress (To Do, Done) · <span class="sw cd"></span>while the condition held · <span class="sw bk"></span>moved back${tl.gaps.length ? ` · <span class="sw gap"></span>no column known` : ""}</p>`,
    e.conditions.length > 1
      ? `<p class="muted xp-note">Conditions overlap, so their shares can add up to more than 100%.</p>`
      : "",
    `</section>`,
  ].join("");
}

function pathSection(e: CardExplanation, tl: CardTimeline, tz: string, end: string): string {
  const when = (t: number): string => formatDateTime(t, tz, false);
  const items = [
    ...tl.visits.map((v) => ({ at: v.start, html: visitItem(v, when, end, e.clock?.daySeconds) })),
    ...tl.gaps.map((g) => ({
      at: g.start,
      html: `<li class="gapi"><span class="sw gap"></span><span class="pn">No column known</span><span class="pt">${esc(`${when(g.start)} → ${when(g.end)}`, true)}</span><span class="pd">${esc(formatElapsed(spanSeconds(e, g.start, g.end), e.clock?.daySeconds), true)}</span></li>`,
    })),
  ].sort((a, b) => a.at - b.at);
  return `<section class="xp-sec"><h2>Path in time order</h2><ol class="xp-path">${items.map((i) => i.html).join("")}</ol></section>`;
}

function visitItem(v: CardTimeline["visits"][number], when: (t: number) => string, end: string, day?: number): string {
  const back = v.back
    ? `<span class="pb">moved back${v.backFrom ? ` from ${esc(v.backFrom, true)}` : ""}${v.backBy ? ` by ${esc(v.backBy, true)}` : ""}</span>`
    : "";
  return `<li${v.back ? ` class="back"` : ""}><span class="sw h${v.heat}"></span><span class="pn">${esc(v.column, true)}</span><span class="pt">${esc(`${when(v.start)} → ${v.open ? end : when(v.end)}`, true)}</span><span class="pd">${esc(formatElapsed(v.seconds, day), true)}</span>${back}</li>`;
}

function usualSection(e: CardExplanation): string {
  const judged = e.columns.filter((c) => c.verdict !== null);
  if (!judged.length) return "";
  const scale = Math.max(1, ...judged.map((c) => Math.max(c.seconds, c.usual?.p85Seconds ?? 0)));
  const at = (s: number): number => (s / scale) * VW;
  const rows = judged.map((c) => {
    const u = c.usual;
    const band = u
      ? rect(
          at(u.p25Seconds),
          at(u.p75Seconds),
          "us",
          `Usual: ${formatElapsed(u.p25Seconds, e.clock?.daySeconds)} to ${formatElapsed(u.p75Seconds, e.clock?.daySeconds)}`,
        )
      : "";
    const p85 = u
      ? `<line x1="${num(at(u.p85Seconds))}" x2="${num(at(u.p85Seconds))}" y1="0" y2="${VH}" class="p85"/>`
      : "";
    const bar =
      c.seconds > 0
        ? rect(
            0,
            at(c.seconds),
            `tb h${heatOf(c.share)}`,
            `${c.column}: ${duration(c.seconds, c.complete, e.clock?.daySeconds)}`,
            3,
            VH - 6,
          )
        : "";
    const words = u
      ? `usual ${formatElapsed(u.p25Seconds, e.clock?.daySeconds)}–${formatElapsed(u.p75Seconds, e.clock?.daySeconds)} · 85% within ${formatElapsed(u.p85Seconds, e.clock?.daySeconds)} · ${u.n} done cards${u.n < e.baseline.minCards ? ` (needs ${e.baseline.minCards})` : ""}`
      : e.baseline.until > e.baseline.since
        ? "no done cards in the history"
        : "no history read";
    const ratio = c.ratio === null ? "" : ` · ${c.ratio.toFixed(1)}× the usual median`;
    return `<div class="xr${c.verdict === "slow" ? " slow" : ""}"><div class="xl"><span class="xn">${esc(c.column, true)}</span><span class="xv">${esc(duration(c.seconds, c.complete, e.clock?.daySeconds), true)}${c.visits > 1 ? ` over ${c.visits} visits` : ""}</span>${tag(c.verdict)}</div>${svg(`${c.column}: ${duration(c.seconds, c.complete, e.clock?.daySeconds)}; ${words}`, band + bar + p85, "xb us-b", false)}<p class="xu">${esc(words + ratio, true)}</p></div>`;
  });
  return [
    `<section class="xp-sec"><h2>Total per column against the usual</h2>`,
    `<p class="muted xp-note">The bar is the card's total over all visits; the shaded band behind it is the middle half of the scope's done cards (25th to 75th percentile), the blue line their 85th percentile.</p>`,
    `<div class="xp-rows">${rows.join("")}</div>`,
    `</section>`,
  ].join("");
}

/** The explanation of one card as a whole page. */
export function renderExplainPage(e: CardExplanation, o: ExplainPageOptions): string {
  const tl = cardTimeline(e);
  const note = emptyNote(e, tl);
  const facts = [e.issueType, e.priority, e.assignee ?? "unassigned", e.scopeLabel ?? e.scopeId].filter(
    (v): v is string => Boolean(v),
  );
  const asNow = o.asNow ?? true;
  const now = nowParts(e, o.tz, asNow);
  now[0] = now[0]!.charAt(0).toUpperCase() + now[0]!.slice(1);
  const jira = /^https?:\/\//i.test(e.url) ? e.url : null;
  const links = [
    jira ? `<a href="${esc(jira, true)}" target="_blank" rel="noopener noreferrer">Open in Jira ↗</a>` : "",
    o.reportHref ? `<a href="${esc(o.reportHref, true)}">Back to the report</a>` : "",
    o.apiHref ? `<a href="${esc(`${o.apiHref}&format=text`, true)}">Text for agents</a>` : "",
    o.apiHref ? `<a href="${esc(o.apiHref, true)}">JSON</a>` : "",
  ].filter(Boolean);
  const body = [
    `<header class="top wrap"><p class="eyebrow">Jira diff · read-only · where the time went</p>`,
    `<h1><span class="xk">${esc(e.key, true)}</span> ${esc(e.summary || "(no summary)", true)}</h1>`,
    `<p class="facts">${facts.map((f) => esc(f, true)).join(" · ")}</p>`,
    `<p class="win">${now.map((p) => esc(p, true)).join(" · ")}</p>`,
    ...(e.clock
      ? [`<p class="win muted">Durations in ${esc(e.clock.text, true)}; the time axis shows calendar time</p>`]
      : []),
    links.length ? `<p class="xp-links">${links.join("")}</p>` : "",
    o.controls ?? "",
    `</header>`,
    `<main class="wrap xp">`,
    `<p class="xp-main">${esc(mainSentence(e), true)}</p>`,
    forecastHtml(e, o.tz),
    note ? `<p class="xp-empty" role="note">${esc(note, true)}</p>` : "",
    tl?.visits.length
      ? timelineSection(e, tl, o.tz, asNow) +
        pathSection(e, tl, o.tz, asNow ? "now" : formatDateTime(e.asof, o.tz, false)) +
        usualSection(e)
      : "",
    `<section class="xp-sec"><h2>What else Jira recorded</h2><ul class="xp-list">`,
    `<li>${esc(lastActivitySentence(e, o.tz), true)}</li>`,
    ...e.movesBack.map(
      (m) =>
        `<li>Moved back ${esc(formatDateTime(m.at, o.tz, false), true)}: ${esc(m.from ?? "?", true)} → ${esc(m.to, true)}${m.by ? ` by ${esc(m.by, true)}` : ""}.</li>`,
    ),
    `</ul></section>`,
    `<section class="xp-sec"><h2>What Jira cannot tell</h2><ul class="xp-list">`,
    ...e.unknown.map((u) => `<li>${esc(u, true)}</li>`),
    ...(o.warnings ?? []).map((w) => `<li class="warn">${esc(w, true)}</li>`),
    `</ul></section>`,
    `</main>`,
    `<footer class="wrap muted">As of ${esc(formatDateTime(e.asof, o.tz), true)} (${esc(o.tz, true)})${e.baseline.until > e.baseline.since ? `; usual times from ${e.baseline.cards} cards of the history` : "; no history read"}. Read-only: nothing here changes Jira.</footer>`,
  ];
  return htmlDocument(`${e.key} · where the time went`, body);
}
