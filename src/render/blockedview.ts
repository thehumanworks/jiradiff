// Blocked time by cause drawn for a terminal (`jiradiff blocked`): per scope, the total, then a
// table of the causes that cost the most time, each with a bar on one shared scale and the cards
// behind it, then what could not be counted. It reads without colour (the bars and words carry
// it); the light theme only changes the colours. Drawn for 60 to 160 columns.

import {
  type BlockedLine,
  blockedNotes,
  cardDays,
  causeLabel,
  daySecondsOf,
  KEYS_SHOWN,
  keysText,
  LINES_SHOWN,
  moreLines,
  periodLength,
  type ScopeBlocked,
  totalText,
  unitName,
  unknownLines,
} from "../blocked.ts";
import { formatDateTime } from "../time.ts";
import { clip, fit, type Painter, sanitize, strWidth } from "./ansi.ts";

export interface BlockedViewOptions {
  /** Line width; drawn for 60 to 160 columns. */
  width: number;
  /** `until` is now (default); false names the time instead. */
  asNow?: boolean;
  /** The zone the end of a past period is shown in. */
  tz?: string;
}

const EIGHTHS = " ▏▎▍▌▋▊▉";

/** A bar of `value / max` of `w` cells, in eighths; at least a sliver for any time. */
export function hbar(value: number, max: number, w: number): string {
  if (!(max > 0) || !(value > 0) || w <= 0) return "";
  const units = Math.max(1, Math.round((value / max) * w * 8));
  const full = Math.floor(units / 8);
  const rest = units % 8;
  return "█".repeat(full) + (rest ? EIGHTHS[rest] : "");
}

/** Word wrap to `w` columns; later lines start with `indent`. */
function wrap(s: string, w: number, indent = ""): string[] {
  const out: string[] = [];
  let cur = "";
  for (const word of s.split(/ +/)) {
    const cand = cur ? `${cur} ${word}` : word;
    if (cur && strWidth(cand) > w) {
      out.push(cur);
      cur = `${indent}${word}`;
    } else cur = cand;
  }
  if (cur) out.push(cur);
  return out;
}

/** Every scope's table, as lines without trailing spaces. */
export function blockedView(scopes: ScopeBlocked[], p: Painter, o: BlockedViewOptions): string[] {
  const out: string[] = [];
  if (!scopes.length) return [p.paint("No history was read, so there is nothing to add up.", "muted")];
  scopes.forEach((b, i) => {
    if (i) out.push("");
    out.push(...scopeView(b, p, o, scopes.length > 1));
  });
  return out;
}

function scopeView(b: ScopeBlocked, p: Painter, o: BlockedViewOptions, named: boolean): string[] {
  const W = Math.max(60, Math.min(160, Math.floor(o.width)));
  const clean = (s: string): string => sanitize(s, true);
  const L: string[] = [];
  const d = daySecondsOf(b);
  const title = `Blocked time by cause${named ? ` · ${clean(b.scopeLabel ?? b.scopeId)}` : ""}`;
  const end = o.asNow === false ? formatDateTime(b.until, o.tz ?? "UTC", false) : "now";
  const period = `last ${periodLength(b.until - b.since)} to ${end} · ${unitName(b)}, 1d = ${d / 3600}h`;
  if (strWidth(title) + 2 + strWidth(period) <= W)
    L.push(`${p.paint(title, "bold")}${p.paint(`  ${period}`, "muted")}`);
  else L.push(p.paint(title, "bold"), p.paint(period, "muted"));
  if (b.clock) for (const l of wrap(`Durations: ${b.clock.text}`, W, "  ")) L.push(p.paint(l, "muted"));
  L.push("");
  const total = wrap(`Total  ${totalText(b)}`, W, "       ");
  L.push(p.paint(total[0]!, "bold"), ...total.slice(1));
  L.push("");

  const shown = b.lines.slice(0, LINES_SHOWN);
  if (!shown.length) L.push(p.paint("No time blocked, flagged or in a waiting status in the period.", "muted"));
  else {
    const labelW = Math.min(28, Math.max(5, ...shown.map((l) => strWidth(clean(causeLabel(l))))));
    const headNum = b.clock ? "Working" : "Card-days";
    const numW = Math.max(strWidth(headNum), ...shown.map((l) => strWidth(cardDays(l.seconds, d))));
    const cardsW = 5;
    const barW = Math.max(8, Math.min(30, Math.floor((W - 2 - labelW - 2 - numW - 2 - cardsW - 2) * 0.4)));
    const keysW = W - 2 - labelW - 2 - numW - 2 - barW - 2 - cardsW - 2;
    const max = Math.max(...shown.map((l) => l.seconds));
    const head = `  ${fit("Cause", labelW)}  ${" ".repeat(numW - strWidth(headNum))}${headNum}  ${" ".repeat(barW)}  Cards${keysW >= 12 ? "  Keys" : ""}`;
    L.push(p.paint(head.replace(/ +$/, ""), "muted"));
    for (const l of shown) L.push(...row(l, b, p, { labelW, numW, barW, cardsW, keysW, max }, W));
    const more = moreLines(b);
    if (more) L.push(p.paint(`  ${more}`, "muted"));
  }
  const unknown = unknownLines(b);
  if (unknown.length) {
    L.push("", p.paint("Unknown, so not counted", "bold"));
    for (const u of unknown) for (const l of wrap(`- ${clean(u)}`, W, "  ")) L.push(l);
  }
  L.push("");
  for (const n of blockedNotes(b))
    for (const l of wrap(`${clean(n.charAt(0).toUpperCase() + n.slice(1))}.`, W, "  ")) L.push(p.paint(l, "muted"));
  L.push(p.paint("What Jira recorded, not why.", "muted"));
  return L.map((l) => l.replace(/ +$/, ""));
}

function row(
  l: BlockedLine,
  b: ScopeBlocked,
  p: Painter,
  w: { labelW: number; numW: number; barW: number; cardsW: number; keysW: number; max: number },
  W: number,
): string[] {
  const clean = (s: string): string => sanitize(s, true);
  const d = daySecondsOf(b);
  const num = cardDays(l.seconds, d);
  const keys = clean(
    keysText(
      l.cards.map((c) => c.issueKey),
      KEYS_SHOWN,
    ),
  );
  const bar = hbar(l.seconds, w.max, w.barW);
  const first = [
    `  ${fit(clean(causeLabel(l)), w.labelW)}  `,
    p.paint(`${" ".repeat(Math.max(0, w.numW - strWidth(num)))}${num}`, "bold"),
    "  ",
    p.paint(bar, "heat3"),
    " ".repeat(Math.max(0, w.barW - strWidth(bar))),
    "  ",
    `${" ".repeat(Math.max(0, 3 - String(l.cards.length).length))}${l.cards.length}  `,
    w.keysW >= 12 ? clip(keys, w.keysW) : "",
  ].join("");
  const out = [first];
  if (w.keysW < 12) for (const k of wrap(keys, W - 6, "")) out.push(`      ${k}`);
  if (l.blocker) {
    const about = [
      l.blocker.summary ? clean(l.blocker.summary) : null,
      l.blocker.status ? `now ${clean(l.blocker.status)}` : null,
    ]
      .filter(Boolean)
      .join(" · ");
    if (about) out.push(p.paint(`    ${clip(about, W - 4)}`, "muted"));
  }
  return out;
}
