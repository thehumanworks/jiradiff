// Risk per epic drawn for a terminal (`jiradiff epics`): per scope, the epics most serious first,
// each with its counts, its range, its due date against it and its open cards with a finding by
// kind; then the cards with no epic, and what could not be judged. It reads without colour (the
// words carry it); colour only marks the serious parts. Drawn for 60 to 160 columns.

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
  keysText,
  moreEpics,
  noEpicText,
  type ScopeEpics,
} from "../epics.ts";
import { formatDateTime } from "../time.ts";
import { clip, type Painter, sanitize, strWidth } from "./ansi.ts";

export interface EpicsViewOptions {
  /** Line width; drawn for 60 to 160 columns. */
  width: number;
  /** `until` is now (default); false names the time instead. */
  asNow?: boolean;
  /** The zone the end of a past period is shown in. */
  tz?: string;
  /** The zone dates in ranges and due dates are shown in (the Jira profile's). */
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

const LABEL: Record<FindingKind, string> = {
  due: "Card due",
  blocked: "Blocked",
  flagged: "Flagged",
  stalled: "Stalled",
  slow: "Slow",
};

/** Every scope's roll-up, as lines without trailing spaces. */
export function epicsView(scopes: ScopeEpics[], p: Painter, o: EpicsViewOptions): string[] {
  const out: string[] = [];
  if (!scopes.length) return [p.paint("No scope was read, so there is no epic to show.", "muted")];
  scopes.forEach((s, i) => {
    if (i) out.push("");
    out.push(...scopeView(s, p, o, scopes.length > 1));
  });
  return out;
}

function scopeView(s: ScopeEpics, p: Painter, o: EpicsViewOptions, named: boolean): string[] {
  const W = Math.max(60, Math.min(160, Math.floor(o.width)));
  const clean = (x: string): string => sanitize(x, true);
  const L: string[] = [];
  const hw = s.historySince === null ? null : historyText(s.until - s.historySince);
  const title = `Risk per epic${named ? ` · ${clean(s.scopeLabel ?? s.scopeId)}` : ""}`;
  const end = o.asNow === false ? formatDateTime(s.until, o.tz ?? "UTC", false) : "now";
  const facts = `${end} · history ${hw ?? "none"} · ${s.epics.length} ${s.epics.length === 1 ? "epic" : "epics"}`;
  if (strWidth(title) + 2 + strWidth(facts) <= W) L.push(`${p.paint(title, "bold")}${p.paint(`  ${facts}`, "muted")}`);
  else L.push(p.paint(title, "bold"), p.paint(facts, "muted"));
  for (const l of wrap(`Range: ${EPIC_METHOD}.`, W, "  ")) L.push(p.paint(l, "muted"));
  L.push("");
  if (!s.epics.length) L.push(p.paint("No epic has open cards in the scope or cards done in the history.", "muted"));
  const keyW = Math.min(14, Math.max(4, ...s.epics.slice(0, EPICS_SHOWN).map((e) => strWidth(clean(e.key)))));
  for (const e of s.epics.slice(0, EPICS_SHOWN)) L.push(...epicRows(e, s, p, o, W, keyW, hw));
  const more = moreEpics(s);
  if (more) L.push(p.paint(`  ${more}`, "muted"));
  if (s.openCards !== null) {
    L.push("");
    for (const [i, l] of wrap(noEpicText(s, hw), W - 11).entries())
      L.push(`  ${i ? " ".repeat(9) : p.paint("No epic".padEnd(9), "bold")}${l}`);
  }
  if (s.unknown.length) {
    L.push("", p.paint("Not judged", "bold"));
    for (const u of s.unknown) for (const l of wrap(`- ${clean(u)}`, W, "  ")) L.push(l);
  }
  L.push("");
  for (const n of epicNotes())
    for (const l of wrap(`${clean(n.charAt(0).toUpperCase() + n.slice(1))}.`, W, "  ")) L.push(p.paint(l, "muted"));
  L.push(p.paint("What Jira recorded, not why.", "muted"));
  return L.map((l) => l.replace(/ +$/, ""));
}

function epicRows(
  e: EpicLine,
  s: ScopeEpics,
  p: Painter,
  o: EpicsViewOptions,
  W: number,
  keyW: number,
  hw: string | null,
): string[] {
  const clean = (x: string): string => sanitize(x, true);
  const head = epicHeadline(e);
  const serious = e.due && ["overdue", "likely_late", "at_risk"].includes(e.due.risk);
  const tone = serious || e.cardsWithFindings.length ? "attn" : "muted";
  const key = clean(e.key);
  const summaryW = W - 2 - keyW - 2 - strWidth(head) - 2;
  const summary = clean(e.summary || (e.read ? "" : "(epic not read)"));
  const out: string[] = [];
  if (summaryW >= 12)
    out.push(
      `  ${p.paint(key, "bold")}${" ".repeat(keyW - strWidth(key) + 2)}${clip(summary, summaryW).padEnd(summaryW)}  ${p.paint(head, tone)}`,
    );
  else {
    out.push(`  ${p.paint(key, "bold")}${" ".repeat(keyW - strWidth(key) + 2)}${clip(summary, W - 4 - keyW)}`);
    out.push(`  ${" ".repeat(keyW + 2)}${p.paint(head, tone)}`);
  }
  const pad = " ".repeat(keyW + 4);
  const line = (label: string, text: string, role?: "attn"): void => {
    wrap(clean(text), W - keyW - 4 - 9).forEach((l, i) => {
      out.push(`${pad}${i === 0 ? p.paint(label.padEnd(9), "muted") : " ".repeat(9)}${role ? p.paint(l, role) : l}`);
    });
  };
  line("Cards", countsText(e, hw));
  line("Range", forecastText(e.forecast, o.dueTz ?? "UTC", s.until));
  if (e.due) line("Epic due", e.due.text, serious ? "attn" : undefined);
  for (const k of FINDING_KINDS) {
    const keys = [...new Set(e.findings.filter((f) => f.kind === k).map((f) => f.issueKey))];
    if (keys.length) line(LABEL[k], keysText(keys, KEYS_SHOWN), "attn");
  }
  return out;
}
