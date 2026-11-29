// The weekly summary as a web page (`/weekly` on `jiradiff serve`, `jiradiff weekly -o html`): the
// same parts as the Markdown (see weekly.ts), in the report's styles (no style or script of its
// own, so the CSP stays as it is). Every Jira text is escaped; keys link to Jira.

import type { Report } from "../report.ts";
import { riskSegments } from "../risksummary.ts";
import { formatDateTime } from "../time.ts";
import { FINISHED_NOTE, FINISHED_SHOWN, groupHeading, WATCH_SHOWN, weeklySummary, type WeeklyCard } from "../weekly.ts";
import { esc, ext, htmlDocument, sparkSvg } from "./html.ts";

export interface WeeklyPageOptions {
  /** The report of the same 7 days. */
  reportHref?: string;
  /** The same summary from the API: text for agents by default, `&format=json`, `&format=markdown`. */
  apiHref?: string;
}

const key = (site: string, k: string): string =>
  ext(`${site}/browse/${encodeURIComponent(k)}`, `<code>${esc(k, true)}</code>`);

export function renderWeeklyPage(r: Report, o: WeeklyPageOptions = {}): string {
  const w = weeklySummary(r);
  const tz = w.window.timezone;
  const scopes = w.scopes.map((s) => s.title).join(", ");
  const item = (c: WeeklyCard, msg: string, who: string): string =>
    `<li>${ext(`${w.site}/browse/${encodeURIComponent(c.issueKey)}`, `<code>${esc(c.issueKey, true)}</code> <span class="msg">${esc(msg, true)}</span><span class="who">${esc(who, true)}</span>`)}</li>`;
  const more = (n: number, shown: number): string =>
    n > shown ? `<p class="muted">and ${n - shown} more (JSON has all)</p>` : "";
  const assignee = (c: WeeklyCard): string => c.assignee ?? "Unassigned";

  const risk = w.risk.map((l) => {
    const text = riskSegments(l)
      .map((s) => (s.key ? key(w.site, s.key) : esc(s.text, true)))
      .join("");
    return `<li class="${l.level}"><span class="rl">${esc(l.label, true)}</span><span class="rt">${text}</span></li>`;
  });
  // A count of 0 that was not fully judged is "?", never 0 (see weekly.ts).
  const c = w.watch.counts;
  const tile = (x: number | null): string => (x === null ? "?" : String(x));
  const f = w.finished;
  const tiles: Array<[string, string, boolean]> = [
    [f.atLeast ? (f.count ? `≥${f.count}` : "?") : String(f.count), "finished", false],
    [tile(c.due), "due at risk", Boolean(c.due)],
    [tile(c.slow), "slow", Boolean(c.slow)],
    [tile(c.stalled), "stalled", Boolean(c.stalled)],
  ];
  const finished = [
    `<h2 id="finished">Finished <span class="muted">${f.atLeast ? (f.count ? `at least ${f.count}` : "?") : f.count}</span></h2>`,
    `<p class="muted">${esc(FINISHED_NOTE, true)}</p>`,
    f.count
      ? `<ol class="attn-list">${f.cards
          .slice(0, FINISHED_SHOWN)
          .map((x) => item(x, x.summary, assignee(x)))
          .join("")}</ol>${more(f.count, FINISHED_SHOWN)}`
      : `<p class="muted">${esc(f.text, true)}</p>`,
  ];
  const watch = [
    `<h2 id="watch">Slow, stalled or at risk</h2>`,
    ...w.watch.groups.map(
      (g) =>
        `<p class="due-g">${esc(groupHeading(g), true)}</p>${
          g.cards.length
            ? `<ol class="attn-list">${g.cards
                .slice(0, WATCH_SHOWN)
                .map((x) => item(x, x.evidence ?? "", `${x.summary} · ${assignee(x)}`))
                .join("")}</ol>`
            : ""
        }${more(g.cards.length, WATCH_SHOWN)}`,
    ),
    w.watch.text ? `<p class="muted">${esc(w.watch.text, true)}</p>` : "",
  ];
  const compare = [
    `<h2 id="compared">Compared with the weeks before</h2>`,
    ...w.flow.map((x) => {
      const title = w.scopes.length > 1 ? `${esc(x.title, true)}: ` : "";
      const ms = x.measures.map(
        (m) =>
          `<li${m.attention ? ` class="attn"` : ""}>${sparkSvg(m.earlier, m.value, m.attention)}<span><b>${esc(m.label, true)}</b> ${esc(m.text, true)}</span></li>`,
      );
      const rw = x.rework
        ? [
            `<p class="cmp-h">${title}Rework: ${esc(x.rework.heading, true)}</p>`,
            x.rework.rows.length || x.rework.more
              ? `<ul class="cmp">${x.rework.rows
                  .map(
                    (y) =>
                      `<li${y.attention ? ` class="attn"` : ""}><span><b>${esc(y.label, true)}</b> ${esc(y.text, true)}</span></li>`,
                  )
                  .join(
                    "",
                  )}${x.rework.more ? `<li class="muted"><span>and ${x.rework.more} more columns (JSON has all)</span></li>` : ""}</ul>`
              : "",
          ]
        : [];
      return [
        `<p class="cmp-h">${title}${esc(x.heading, true)}</p>`,
        ms.length ? `<ul class="cmp">${ms.join("")}</ul>` : "",
        ...rw,
      ].join("");
    }),
  ];
  const unknown =
    w.unknown.length || w.warnings.length
      ? [
          `<h2 id="not-known">Not known</h2>`,
          ...w.unknown.map((u) => `<p class="warn">${esc(u, true)}</p>`),
          ...w.warnings.map((x) => `<p class="warn">Warning: ${esc(x, true)}</p>`),
        ]
      : [];
  const links = [
    o.reportHref ? `<a href="${esc(o.reportHref, true)}">The report of these 7 days</a>` : "",
    o.apiHref ? `<a href="${esc(o.apiHref, true)}">Text for agents</a>` : "",
    o.apiHref
      ? `<a href="${esc(`${o.apiHref}${o.apiHref.includes("?") ? "&" : "?"}format=markdown`, true)}">Markdown</a>`
      : "",
  ].filter(Boolean);
  const body = [
    `<header class="top wrap"><p class="eyebrow">Jira diff · read-only · weekly summary</p>`,
    `<h1>Weekly summary</h1>`,
    `<p class="facts">${esc(scopes, true)}</p>`,
    `<p class="win">${esc(w.period, true)}</p>`,
    w.clock ? `<p class="win">Durations in ${esc(w.clock, true)}</p>` : "",
    links.length ? `<p class="xp-links">${links.join("")}</p>` : "",
    `</header>`,
    `<main class="wrap"><section class="summary" aria-label="Weekly summary">`,
    `<ul class="risk" aria-label="Risk summary">${risk.join("")}</ul>`,
    `<ul class="stats">${tiles.map(([v, label, hot]) => `<li${hot ? ` class="hot"` : ""}><b>${esc(v, true)}</b><span>${label}</span></li>`).join("")}</ul>`,
    ...finished,
    ...watch,
    ...compare,
    ...unknown,
    `</section></main>`,
    `<footer class="wrap muted">Generated ${esc(formatDateTime(w.generatedAt, tz), true)} by jiradiff from ${ext(w.site, esc(w.site.replace(/^https?:\/\//, ""), true))}. Read-only: nothing here changes Jira.</footer>`,
  ];
  return htmlDocument(`Weekly summary · ${scopes}`, body, true, true);
}
