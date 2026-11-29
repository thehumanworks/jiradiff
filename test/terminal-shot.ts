// A screenshot of the interactive viewer on the sample report, for the README and for reviewing
// visual changes to the terminal views. The frame is painted in truecolor, drawn by a browser
// (Playwright, with the browsers and fonts of the Nix dev shell) and saved as a PNG. Not part of
// `bun test`:
//
//   nix develop -c bun run shot board docs/board.png
//   nix develop -c bun run shot diff out.png --width 120 --height 40 --select ABC-103 --theme light
//   nix develop -c bun run shot explain out.png --width 100     # jiradiff explain on a terminal (APP-311)
//   nix develop -c bun run shot explain out.png --select APP-312 # a card with a forecast and a due date
//   nix develop -c bun run shot diff out.png --working-days mon-fri --working-hours 09:00-17:00   # working time (board, diff)
//   nix develop -c bun run shot flow out.png --width 120        # jiradiff flow on a terminal (the flow sample)
//   nix develop -c bun run shot blocked out.png --width 120     # jiradiff blocked on a terminal (the blocked sample)
//   nix develop -c bun run shot epics out.png --width 120       # jiradiff epics on a terminal (the epics sample)
//   nix develop -c bun run shot pace out.png --width 100        # jiradiff pace on a terminal (the pace sample)
//
// `--due` adds open cards with a due date to board and diff (the window then ends now), for the due-date risk.

import { parseArgs } from "node:util";
import { Painter, strWidth } from "../src/render/ansi.ts";
import { blockedView } from "../src/render/blockedview.ts";
import { epicsView } from "../src/render/epicsview.ts";
import { flowView } from "../src/render/flowchart.ts";
import { explainView } from "../src/render/timeline.ts";
import { Viewer, type ViewMode } from "../src/tui.ts";
import { parseWorkingDays, parseWorkingHours } from "../src/workingtime.ts";
import { dueSample, sampleExplanation } from "./explain-sample.ts";
import { blockedSample } from "./blocked-sample.ts";
import { epicsSample } from "./epics-sample.ts";
import { paceSample } from "./pace-sample.ts";
import { paceView } from "../src/render/paceview.ts";
import { flowSample } from "./flow-sample.ts";
import { H, T0, hist, human, issue, item, statusItem } from "./helpers.ts";
import { dueCards, reworkCards, sampleReport, stalledIssue, trendCards, unplannedCards } from "./sample.ts";

const { values: o, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    width: { type: "string", default: "130" },
    height: { type: "string", default: "27" },
    select: { type: "string", default: "ABC-101" },
    theme: { type: "string", default: "dark" },
    "working-days": { type: "string" },
    "working-hours": { type: "string" },
    due: { type: "boolean", default: false },
  },
});
const [view, out] = positionals;
if (!["board", "diff", "explain", "flow", "blocked", "epics", "pace"].includes(view ?? "") || !out) {
  console.error(
    "usage: bun test/terminal-shot.ts board|diff|explain|flow|blocked|epics|pace <out.png> [--width n] [--height n] [--select KEY] [--theme dark|light] [--due]",
  );
  process.exit(2);
}
const width = Number(o.width);
const height = Number(o.height);
const theme = o.theme === "light" ? "light" : "dark";

// The sample report, with an issue changed in place (the "~" card on the board).
const report = sampleReport(
  [
    issue({
      id: "105",
      key: "ABC-105",
      summary: "Rate-limit the public search API",
      url: "https://example.atlassian.net/browse/ABC-105",
      status: { id: "3", name: "Review", category: "indeterminate" },
      created: T0 - 9 * 24 * H,
      histories: [
        hist(T0 - 8 * 24 * H, [statusItem("1", "2")], human("Bob Ray")),
        hist(T0 - 20 * H, [statusItem("2", "3")], human("Bob Ray")),
        hist(T0 + 10 * H, [item("priority", "3", "2", { fromText: "Medium", toText: "High" })], human("Bob Ray")),
      ],
    }),
    stalledIssue(),
  ],
  {
    stalledDays: 5,
    ...(o.due ? { untilIsNow: true, jiraTimeZone: "UTC" } : {}),
    ...(o["working-days"] || o["working-hours"]
      ? {
          working: {
            days: parseWorkingDays(o["working-days"] ?? "mon-fri"),
            hours: o["working-hours"] ? parseWorkingHours(o["working-hours"]) : null,
            timezone: "UTC",
          },
        }
      : {}),
  },
  true,
  // The diff view shows "Compared with before" over earlier cards; the board view (docs/board.png) keeps the plain sample.
  [...(view === "diff" ? [...trendCards(), ...reworkCards(), ...unplannedCards()] : []), ...(o.due ? dueCards() : [])],
);
const extras = { counts: new Map([["board:1", [5, 7, 4, 12]]]), cards: new Map(), warnings: [] };
const viewer = new Viewer(report, new Painter("truecolor", theme), {
  split: null,
  context: 3,
  maxRows: 400,
  mode: (["explain", "flow", "blocked", "epics", "pace"].includes(view!) ? "diff" : view) as ViewMode,
  extras,
});

// Step to the selected issue: the status bar's right end names the current one.
let frame = viewer.frame(width, height);
for (
  let i = 0;
  i < 50 && !["explain", "flow", "blocked", "epics", "pace"].includes(view!) && !frame.at(-1)!.includes(`${o.select} `);
  i++
) {
  viewer.handle({ name: "tab" });
  frame = viewer.frame(width, height);
}
if (view === "explain") {
  // What `jiradiff explain APP-311` prints on a terminal, every line padded to the width.
  frame = explainView(o.select === "APP-312" ? dueSample() : sampleExplanation(), new Painter("truecolor", theme), {
    width,
    tz: "UTC",
  }).map((l) => `${l}${" ".repeat(Math.max(0, width - strWidth(l.replace(/\x1b\[[0-9;]*m/g, ""))))}`);
} else if (view === "flow") {
  // What `jiradiff flow -b 1` prints on a terminal, every line padded to the width.
  frame = flowView([flowSample()], new Painter("truecolor", theme), { width }).map(
    (l) => `${l}${" ".repeat(Math.max(0, width - strWidth(l.replace(/\x1b\[[0-9;]*m/g, ""))))}`,
  );
} else if (view === "blocked") {
  // What `jiradiff blocked -b 1` prints on a terminal, every line padded to the width.
  frame = blockedView([blockedSample()], new Painter("truecolor", theme), { width }).map(
    (l) => `${l}${" ".repeat(Math.max(0, width - strWidth(l.replace(/\x1b\[[0-9;]*m/g, ""))))}`,
  );
} else if (view === "epics") {
  // What `jiradiff epics -b 1` prints on a terminal, every line padded to the width.
  frame = epicsView([epicsSample()], new Painter("truecolor", theme), { width, dueTz: "UTC" }).map(
    (l) => `${l}${" ".repeat(Math.max(0, width - strWidth(l.replace(/\x1b\[[0-9;]*m/g, ""))))}`,
  );
} else if (view === "pace") {
  // What `jiradiff pace -b 1` prints on a terminal, every line padded to the width.
  frame = paceView([paceSample()], new Painter("truecolor", theme), { width, dueTz: "UTC" }).map(
    (l) => `${l}${" ".repeat(Math.max(0, width - strWidth(l.replace(/\x1b\[[0-9;]*m/g, ""))))}`,
  );
} else if (!frame.at(-1)!.includes(`${o.select} `))
  console.error(`warning: ${o.select} is not in the sample report; nothing is selected`);

// ANSI SGR (as the Painter writes it) to HTML spans.
const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function toHtml(line: string): string {
  let html = "";
  let fg: string | null = null;
  let bg: string | null = null;
  let bold = false;
  let dim = false;
  let reverse = false;
  for (const m of line.matchAll(/\x1b\[([0-9;]*)m|([^\x1b]+)/g)) {
    if (m[2] !== undefined) {
      const [f, b] = reverse ? [bg ?? "var(--bg)", fg ?? "var(--fg)"] : [fg, bg];
      const style = [f && `color:${f}`, b && `background:${b}`, bold && "font-weight:bold", dim && "opacity:.6"]
        .filter(Boolean)
        .join(";");
      html += style ? `<span style="${style}">${esc(m[2])}</span>` : esc(m[2]);
      continue;
    }
    const p = (m[1] || "0").split(";").map(Number);
    for (let i = 0; i < p.length; i++) {
      const c = p[i]!;
      if (c === 0) [fg, bg, bold, dim, reverse] = [null, null, false, false, false];
      else if (c === 1) bold = true;
      else if (c === 2) dim = true;
      else if (c === 7) reverse = true;
      else if (c === 22) [bold, dim] = [false, false];
      else if (c === 39) fg = null;
      else if (c === 49) bg = null;
      else if ((c === 38 || c === 48) && p[i + 1] === 2) {
        const rgb = `rgb(${p[i + 2]},${p[i + 3]},${p[i + 4]})`;
        if (c === 38) fg = rgb;
        else bg = rgb;
        i += 4;
      }
    }
  }
  return html;
}

const colors = theme === "dark" ? { bg: "#0d1117", fg: "#e6edf3" } : { bg: "#ffffff", fg: "#1f2328" };
const page = `<!doctype html><meta charset="utf-8"><style>
:root{--bg:${colors.bg};--fg:${colors.fg}}
body{margin:0;background:var(--bg)}
pre{display:inline-block;margin:0;padding:16px 20px;color:var(--fg);background:var(--bg);font:15px/1.2 "DejaVu Sans Mono",monospace;font-variant-ligatures:none}
</style><pre>${frame.map(toHtml).join("\n")}</pre>`;

let playwright: typeof import("playwright");
try {
  playwright = await import("playwright");
} catch {
  console.error("Playwright is not installed. Run it in the dev shell: nix develop -c bun run shot ...");
  process.exit(1);
}
const browser = await playwright.chromium.launch();
try {
  const tab = await browser.newPage({
    deviceScaleFactor: 2,
    viewport: { width: width * 10 + 80, height: Math.max(height, frame.length) * 20 + 80 },
  });
  await tab.setContent(page);
  await tab.locator("pre").screenshot({ path: out });
  console.log(`Wrote ${out}`);
} finally {
  await browser.close();
}
