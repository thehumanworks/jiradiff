// The weekly summary as a web page (`/weekly` on `jiradiff serve`, `jiradiff weekly -o html`): the
// same parts as the Markdown (see weekly.ts), in the report's styles (no style or script of its
// own, so the CSP stays as it is). Every Jira text is escaped; keys link to Jira.

import type { Report } from "../report.ts";
import { riskSegments } from "../risksummary.ts";
import { formatDateTime } from "../time.ts";
import { FINISHED_SHOWN, WATCH_SHOWN, weeklySummary, type WeeklyCard } from "../weekly.ts";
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
  const n = (code: string): number => w.watch.groups.find((g) => g.code === code)?.cards.length ?? 0;
  const tiles: Array<[number | string, string, boolean]> = [
    [`${w.finished.atLeast ? "≥" : ""}${w.finished.count}`, "finished", false],
    [n("due_date_at_risk"), "due at risk", n("due_date_at_risk") > 0],
    [n("slow_for_column"), "slow", n("slow_for_column") > 0],
    [n("stalled"), "stalled", n("stalled") > 0],
  ];
  const f = w.finished;
  const finished = [
    `<h2 id="finished">Finished <span class="muted">${f.atLeast ? "at least " : ""}${f.count}</span></h2>`,
    f.count
      ? `<ol class="attn-list">${f.cards
          .slice(0, FINISHED_SHOWN)
          .map((c) => item(c, c.summary, assignee(c)))
          .join("")}</ol>${more(f.count, FINISHED_SHOWN)}`
      : `<p class="muted">No card moved to done in the period.</p>`,
  ];
  const watch = [
    `<h2 id="watch">Slow, stalled or at risk</h2>`,
    ...w.watch.groups.map(
      (g) =>
        `<p class="due-g">${esc(g.label, true)} (${g.cards.length})</p><ol class="attn-list">${g.cards
          .slice(0, WATCH_SHOWN)
          .map((c) => item(c, c.evidence ?? "", `${c.summary} · ${assignee(c)}`))
          .join("")}</ol>${more(g.cards.length, WATCH_SHOWN)}`,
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
    `<ul class="stats">${tiles.map(([v, label, hot]) => `<li${hot ? ` class="hot"` : ""}><b>${esc(String(v), true)}</b><span>${label}</span></li>`).join("")}</ul>`,
    ...finished,
    ...watch,
    ...compare,
    ...unknown,
    `</section></main>`,
    `<footer class="wrap muted">Generated ${esc(formatDateTime(w.generatedAt, tz), true)} by jiradiff from ${ext(w.site, esc(w.site.replace(/^https?:\/\//, ""), true))}. Read-only: nothing here changes Jira.</footer>`,
  ];
  return htmlDocument(`Weekly summary · ${scopes}`, body, true, true);
}
