// The scope's pace drawn for a terminal (`jiradiff pace`): per scope, a bar per whole week of
// cards done, then each question with its range in words and as a bar on one scale (the 15% to
// 85% span, the middle marked). It reads without colour; colour only shades the bars. Drawn for
// 60 to 160 columns.

import { dayText, historyText } from "../epics.ts";
import {
  byText,
  cardsText,
  type CountRange,
  countText,
  type DateRange,
  dateText,
  doneWords,
  PACE_METHOD,
  paceNotes,
  type ScopePace,
  widenedText,
} from "../pace.ts";
import { WEEK } from "../pacemath.ts";
import { type Painter, sanitize, strWidth } from "./ansi.ts";

export interface PaceViewOptions {
  /** Line width; drawn for 60 to 160 columns. */
  width: number;
  /** The zone dates are shown in (the Jira profile's). */
  dueTz?: string;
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

/** A range on a scale of `max` over `w` columns: blank to the 15% value, a line to the 85%, the middle a dot. */
export function rangeBar(lo: number, mid: number, hi: number, max: number, w: number): string {
  const at = (v: number): number => Math.min(w - 1, Math.max(0, Math.round((v / Math.max(max, 1)) * (w - 1))));
  const a = at(lo);
  const b = at(hi);
  const m = at(mid);
  return `${" ".repeat(a)}${Array.from({ length: b - a + 1 }, (_, i) => (a + i === m ? "●" : "━")).join("")}`;
}

/** "0          35 cards": the scale of `w` columns under range bars. */
export function scaleLine(max: number, unit: string, w: number): string {
  const right = `${max} ${unit}`;
  return `0${" ".repeat(Math.max(1, w - 1 - right.length))}${right}`;
}

/** Every scope's pace, as lines without trailing spaces. */
export function paceView(scopes: ScopePace[], p: Painter, o: PaceViewOptions): string[] {
  if (!scopes.length) return [p.paint("No scope was read, so there is no pace to show.", "muted")];
  const out: string[] = [];
  scopes.forEach((s, i) => {
    if (i) out.push("");
    out.push(...scopeView(s, p, o, scopes.length > 1));
  });
  return out;
}

function scopeView(s: ScopePace, p: Painter, o: PaceViewOptions, named: boolean): string[] {
  const W = Math.max(60, Math.min(160, Math.floor(o.width)));
  const tz = o.dueTz ?? "UTC";
  const L: string[] = [];
  const hw = s.historySince === null ? "none" : historyText(s.until - s.historySince);
  const title = `Pace${named ? ` · ${sanitize(s.scopeLabel ?? s.scopeId, true)}` : ""}`;
  const facts = `now · history ${hw} · ${s.done === null ? "done unknown" : doneWords(s)} · ${s.openCards ?? "unknown"} open`;
  if (strWidth(title) + 2 + strWidth(facts) <= W) L.push(`${p.paint(title, "bold")}${p.paint(`  ${facts}`, "muted")}`);
  else L.push(p.paint(title, "bold"), p.paint(facts, "muted"));
  for (const l of wrap(`Range: ${PACE_METHOD}.`, W, "  ")) L.push(p.paint(l, "muted"));
  L.push("");

  // Cards done per week: one bar per week, the newest last.
  L.push(p.paint("Done per week", "bold"));
  if (s.weekly === null) L.push(`  ${p.paint(`unknown: ${s.reason}`, "muted")}`);
  else if (!s.weekly.length) L.push(`  ${p.paint("no whole week of work in the history", "muted")}`);
  else {
    const max = Math.max(1, ...s.weekly);
    const barW = Math.min(50, W - 20);
    s.weekly.forEach((v, k) => {
      const end = s.until - (s.weekly!.length - 1 - k) * WEEK;
      const label = `to ${dayText(end - 1, tz, s.until)}`.padEnd(12);
      const bar = "█".repeat(Math.round((v / max) * barW)) || (v ? "▏" : "");
      L.push(`  ${p.paint(label, "muted")}${String(v).padStart(3)} ${p.paint(bar, "heat3")}`);
    });
  }
  if (s.reason && s.weekly !== null) L.push(`  ${p.paint(`Pace unknown: ${s.reason}.`, "attn")}`);
  const wide = widenedText(s);
  if (wide)
    for (const l of wrap(`${wide.charAt(0).toUpperCase()}${wide.slice(1)}.`, W - 2, "  "))
      L.push(`  ${p.paint(l, "attn")}`);
  L.push("");

  const labelW = Math.min(
    30,
    Math.max(
      12,
      ...s.counts.map((c) => strWidth(byText(c, tz, s.until))),
      ...s.dates.map((d) => strWidth(cardsText(d))),
    ),
  );
  const barW = Math.max(10, Math.min(40, W - labelW - 4 - 34));
  const rows = (
    head: string,
    items: Array<{ label: string; words: string; bar: string | null }>,
    max: number,
    unit: string,
  ): void => {
    if (!items.length) return;
    L.push(p.paint(head, "bold"));
    for (const it of items) {
      const words = wrap(sanitize(it.words, true), W - labelW - 4);
      L.push(`  ${it.label.padEnd(labelW)}  ${words[0] ?? ""}`);
      for (const w of words.slice(1)) L.push(`  ${" ".repeat(labelW)}  ${w}`);
      if (it.bar) L.push(`  ${" ".repeat(labelW)}  ${p.paint(it.bar, "heat3")}`);
    }
    // The scale under the bars: 0 at the left, the largest 85% value at the right; not a bound.
    if (items.some((it) => it.bar)) L.push(`  ${" ".repeat(labelW)}  ${p.paint(scaleLine(max, unit, barW), "muted")}`);
    L.push("");
  };
  const cmax = Math.max(1, ...s.counts.map((c) => c.p85 ?? 0));
  rows(
    "Cards done",
    s.counts.map((c: CountRange) => ({
      label: byText(c, tz, s.until),
      words: countText(c),
      bar: c.p15 === null ? null : rangeBar(c.p15, c.p50!, c.p85!, cmax, barW),
    })),
    cmax,
    "cards",
  );
  const dmax = Math.max(1, ...s.dates.map((d) => d.p85Weeks ?? d.p15Weeks ?? 0));
  rows(
    "All done",
    s.dates.map((d: DateRange) => ({
      label: cardsText(d),
      words: dateText(d, tz, s.until),
      bar:
        d.p15Weeks === null || d.p85Weeks === null || d.cards === 0
          ? null
          : rangeBar(d.p15Weeks, d.p50Weeks!, d.p85Weeks, dmax, barW),
    })),
    dmax,
    "weeks",
  );
  for (const n of paceNotes())
    for (const l of wrap(`${n.charAt(0).toUpperCase() + n.slice(1)}.`, W, "  ")) L.push(p.paint(l, "muted"));
  L.push(p.paint("What Jira recorded, not why.", "muted"));
  return L.map((l) => l.replace(/ +$/, ""));
}
