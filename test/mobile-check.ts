/// <reference lib="dom" />
// Checks the HTML report at phone, tablet and desktop widths in a real browser (Chromium via
// Playwright): no horizontal scrolling, nothing outside the screen, no overlapping parts, tap
// targets of at least 44 px, and every function usable by touch. Not part of `bun test`,
// because it needs Playwright and a browser:
//
//   bun run test:mobile                      # the built-in sample report
//   bun run test:mobile -- report.html       # any report made with --format html
//   bun run test:mobile -- --shots out/      # also save screenshots
//   bun run test:mobile -- "http://127.0.0.1:8787/?board=42&token=..."   # a page from jiradiff serve
//   ... --cookie "jiradiff_seen=<key>:<from>:<to>"   # with a cookie, e.g. a remembered visit
//
// Without a file, it also checks the explain page (/explain on jiradiff serve) of the sample card
// and the report as served (issue keys link to the explain page) at every width, and the flow
// chart page (/flow) of the flow sample, the weekly summary page (/weekly) of the sample week, the
// blocked time page (/blocked) of the blocked sample, the risk per epic page (/epics) of the
// epics sample, and the pace page (/pace) of the pace sample.

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { renderExplainPage } from "../src/render/explainhtml.ts";
import { renderBlockedPage } from "../src/render/blockedhtml.ts";
import { renderEpicsPage } from "../src/render/epicshtml.ts";
import { renderPacePage } from "../src/render/pacehtml.ts";
import { paceSample } from "./pace-sample.ts";
import { renderFlowPage } from "../src/render/flowhtml.ts";
import { renderHtml } from "../src/render/html.ts";
import { renderWeeklyPage } from "../src/render/weeklyhtml.ts";
import { argsFromQuery, controlsHtml, downloadControl, explainForm } from "../src/server.ts";
import { dueSample, sampleExplanation } from "./explain-sample.ts";
import { blockedSample } from "./blocked-sample.ts";
import { epicsSample } from "./epics-sample.ts";
import { flowSample } from "./flow-sample.ts";
import { H, T0, hist, human, issue, item, statusItem } from "./helpers.ts";
import { dueCards, reworkCards, sampleReport, stalledIssue, trendCards, unplannedCards } from "./sample.ts";

type Page = any;

const WIDTHS = [
  { name: "phone-360", width: 360, height: 740, mobile: true },
  { name: "phone-375", width: 375, height: 667, mobile: true },
  { name: "phone-412", width: 412, height: 915, mobile: true },
  { name: "phone-480", width: 480, height: 850, mobile: true },
  { name: "tablet-600", width: 600, height: 960, mobile: true },
  { name: "tablet-768", width: 768, height: 1024, mobile: true },
  { name: "desktop-1024", width: 1024, height: 768, mobile: false },
  { name: "desktop-1440", width: 1440, height: 900, mobile: false },
];

function sampleHtml(served = false): string {
  const r = sampleReport(
    [
      issue({
        id: "105",
        key: "ABC-105",
        summary: "Rate-limit the public search API so that one client cannot starve the others during peak hours",
        url: "https://example.atlassian.net/browse/ABC-105",
        status: { id: "3", name: "Review", category: "indeterminate" },
        created: T0 - 9 * 24 * H,
        priority: { id: "2", name: "High" },
        histories: [
          hist(T0 - 8 * 24 * H, [statusItem("1", "2")], human("Bob Ray")),
          hist(T0 - 20 * H, [statusItem("2", "3")], human("Bob Ray")),
          hist(T0 + 10 * H, [item("priority", "3", "2", { fromText: "Medium", toText: "High" })], human("Bob Ray")),
          hist(
            T0 + 11 * H,
            [
              item(
                "labels",
                "api",
                "api a-very-long-label-without-any-spaces-that-could-push-the-layout-sideways-on-a-phone",
              ),
            ],
            human("Bob Ray"),
          ),
        ],
      }),
      stalledIssue(),
    ],
    // The window ends now, so open cards with a due date are judged too.
    { stalledDays: 5, untilIsNow: true, jiraTimeZone: "UTC" },
    true,
    [...trendCards(), ...reworkCards(), ...unplannedCards(), ...dueCards()],
  );
  // A long column name: in the column header and in the move chips of the cards that left or entered it.
  // On a copy: the scope is the shared test board, which the explain pages read too.
  const scope = r.scopes[0]!;
  r.scopes[0] = {
    ...scope,
    columns: scope.columns!.map((c, i) =>
      i === 1 ? { ...c, name: "In Progress (waiting for the security and compliance review)" } : c,
    ),
  };
  const extras = { counts: new Map([["board:1", [5, 7, 4, 12]]]), cards: new Map(), warnings: [] };
  return renderHtml(r, {
    context: 2,
    maxRows: 60,
    brief: false,
    extras,
    ...(served
      ? {
          explainHref: (key: string) => `/explain?key=${key}&board=1`,
          controls:
            controlsHtml(argsFromQuery(new URLSearchParams("board=1")), null, [], false) +
            downloadControl(argsFromQuery(new URLSearchParams("board=1&since=7d&workingDays=mon-fri"))),
        }
      : {}),
  });
}

/** The explain page of the sample card, with a long column name, summary and blocker key. */
function explainHtml(): string {
  const e = sampleExplanation();
  e.summary = "Checkout fails on retry when the payment provider times out and the customer pays again";
  e.columns[1]!.column = "In Progress (waiting for the security and compliance review)";
  return renderExplainPage(e, {
    tz: "Europe/London",
    warnings: ["History capped at 3000 cards: older cards are missing from the usual times."],
    reportHref: "/?board=1",
    apiHref: "/api/explain?key=APP-311&board=1",
    controls: explainForm("APP-311", new URLSearchParams("board=1")),
  });
}

/** The flow chart page of the flow sample, with a long column name. */
function flowHtml(): string {
  const f = flowSample();
  const long = "In Progress (waiting for the security and compliance review)";
  f.columns[1]!.column = long;
  for (const x of f.findings) if (x.column === "In Progress") x.column = long;
  return renderFlowPage([f], {
    warnings: ["History capped at 3000 cards: older cards are missing."],
    reportHref: "/?board=1",
    apiHref: "/api/flow?board=1",
  });
}

/** The weekly summary page (/weekly) of the sample week, with a long column name and summary, and a cut read. */
function weeklyHtml(): string {
  const until = T0 + 24 * H;
  const r = sampleReport(
    [stalledIssue()],
    { since: until - 7 * 24 * H, stalledDays: 5, untilIsNow: true, jiraTimeZone: "UTC", timezone: "Europe/London" },
    true,
    [...trendCards(), ...reworkCards(), ...dueCards()],
  );
  const long = "In Progress (waiting for the security and compliance review)";
  for (const a of r.attention) a.message = a.message.replace("in In Progress", `in ${long}`);
  r.issues.find((d) => d.key === "ABC-108")!.summary =
    "Bump the logging library to 2.4 across every service, including the ones that still pin the old one";
  r.reads = [{ scopeId: "board:1", search: "truncated" }];
  return renderWeeklyPage(r, { reportHref: "/?board=1&since=7d", apiHref: "/api/weekly?board=1" });
}

/** The blocked time page of the blocked sample (with a long status name), in working time. */
function blockedHtml(): string {
  return renderBlockedPage([blockedSample(true)], {
    warnings: ["History capped at 3000 cards: older cards are missing."],
    reportHref: "/?board=1",
    apiHref: "/api/blocked?board=1",
    explainHref: (key) => `/explain?key=${key}&board=1`,
  });
}

/** The risk per epic page of the epics sample (with a long summary). */
function epicsHtml(): string {
  return renderEpicsPage([epicsSample()], {
    warnings: [`--fields "sprnt" matches no field. Did you mean "sprint"? Search with: jiradiff fields sprnt`],
    reportHref: "/?board=1",
    apiHref: "/api/epics?board=1",
    explainHref: (key) => `/explain?key=${key}&board=1`,
  });
}

/** The pace page of the pace sample: the default questions, and a day and two counts asked, with a long scope name. */
function paceHtml(): string {
  return renderPacePage(
    [
      paceSample(),
      paceSample({
        scopeLabel: "Payments platform and checkout reliability programme board",
        by: [Date.parse("2027-01-01T00:00:00Z")],
        cards: [20, 5000],
      }),
    ],
    {
      warnings: [`--fields "sprnt" matches no field. Did you mean "sprint"? Search with: jiradiff fields sprnt`],
      reportHref: "/?board=1",
      apiHref: "/api/pace?board=1",
      query: new URLSearchParams("board=1"),
    },
  );
}

/** Problems on the current screen: horizontal scroll, elements outside the screen, overlaps, small tap targets. */
async function layoutProblems(page: Page, checkTargets: boolean): Promise<string[]> {
  return page.evaluate((checkTargets: boolean) => {
    const out: string[] = [];
    const vw = window.innerWidth;
    const doc = document.documentElement;
    if (doc.scrollWidth > vw) out.push(`page is ${doc.scrollWidth}px wide in a ${vw}px viewport (horizontal scroll)`);
    const visible = (el: Element): boolean => {
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !el.closest(".vh") && !el.classList.contains("vh");
    };
    const name = (el: Element): string =>
      `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.className && typeof el.className === "string" ? `.${el.className.trim().split(/\s+/).join(".")}` : ""} "${(el.textContent ?? "").trim().slice(0, 30)}"`;
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.right > vw + 0.5 || r.left < -0.5)
        out.push(`${name(el)} sticks out: ${Math.round(r.left)}..${Math.round(r.right)} of ${vw}`);
    }
    // Parts of one card, issue header, hunk header, column header or tab bar must not overlap.
    for (const parent of Array.from(
      document.querySelectorAll(
        ".card, .ih, .hunk h4, .col header, .tabs-in, .attn-list a, .index a, .ctl, .ctl .actions, .xl, .xp-path li, .xp-links, .xp-axis",
      ),
    )) {
      if (!visible(parent)) continue;
      const kids = Array.from(parent.children).filter(visible);
      for (let i = 0; i < kids.length; i++) {
        for (let j = i + 1; j < kids.length; j++) {
          const a = kids[i]!.getBoundingClientRect();
          const b = kids[j]!.getBoundingClientRect();
          const x = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const y = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (x > 1 && y > 1) out.push(`overlap in ${name(parent)}: ${name(kids[i]!)} and ${name(kids[j]!)}`);
        }
      }
    }
    if (checkTargets) {
      for (const el of Array.from(
        document.querySelectorAll(
          "nav.tabs label, .card, .attn-list a, details.index summary, .index a, details.controls > summary, .ctl input:not([type=checkbox]), .ctl select, .ctl button, .ctl label.check, .ctl .actions a, .win a.prev",
        ),
      )) {
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 44 || r.width < 44)
          out.push(`tap target ${name(el)} is ${Math.round(r.width)}×${Math.round(r.height)}px (needs 44×44)`);
      }
    }
    return out;
  }, checkTargets);
}

async function isShown(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((s: string) => {
    const el = document.querySelector(s);
    return Boolean(el && getComputedStyle(el).display !== "none" && el.getBoundingClientRect().height > 0);
  }, selector);
}

/** The element is on screen and not under the sticky tab bar, once scrolling has stopped. */
async function inView(page: Page, selector: string): Promise<boolean> {
  let last = -1;
  for (let k = 0; k < 20; k++) {
    await page.waitForTimeout(100);
    const y = await page.evaluate(() => scrollY);
    if (y === last) break;
    last = y;
  }
  return page.evaluate((s: string) => {
    const el = document.querySelector(s);
    const nav = document.querySelector("nav.tabs");
    if (!el || !nav) return false;
    const r = el.getBoundingClientRect();
    return r.top >= nav.getBoundingClientRect().bottom - 1 && r.top < window.innerHeight;
  }, selector);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const shotsAt = args.indexOf("--shots");
  const shots = shotsAt >= 0 ? resolve(args.splice(shotsAt, 2)[1] ?? "shots") : null;
  const cookieAt = args.indexOf("--cookie");
  const cookie = cookieAt >= 0 ? args.splice(cookieAt, 2)[1] : undefined;
  const isUrl = /^https?:\/\//i.test(args[0] ?? "");
  let file = args[0] ? (isUrl ? args[0]! : resolve(args[0])) : "";
  if (!file) {
    file = join(mkdtempSync(join(tmpdir(), "jiradiff-mobile-")), "sample.html");
    writeFileSync(file, sampleHtml());
  }
  if (shots) mkdirSync(shots, { recursive: true });

  let playwright: any;
  try {
    // Resolved at run time; the browsers come from the Nix dev shell (PLAYWRIGHT_BROWSERS_PATH).
    const name = "playwright";
    playwright = await import(name);
  } catch {
    console.log("Skipped: Playwright is not installed. Run it in the dev shell: nix develop -c bun run test:mobile");
    return;
  }
  const browser = await playwright.chromium.launch();
  if (cookie && isUrl) {
    // Every page of the check gets the cookie, e.g. a remembered visit so the page has its "Previous" link.
    const [name, ...value] = cookie.split("=");
    const plain = browser.newContext.bind(browser);
    browser.newContext = async (o: unknown) => {
      const c = await plain(o);
      await c.addCookies([{ name, value: value.join("="), url: file }]);
      return c;
    };
  }
  const failures: string[] = [];
  const fail = (where: string, what: string): void => {
    failures.push(`${where}: ${what}`);
  };

  try {
    for (const v of WIDTHS) {
      for (const scheme of ["light", "dark"] as const) {
        const where = `${v.name} ${scheme}`;
        const ctx = await browser.newContext({
          viewport: { width: v.width, height: v.height },
          isMobile: v.mobile,
          hasTouch: v.mobile,
          deviceScaleFactor: v.mobile ? 2 : 1,
          colorScheme: scheme,
        });
        const page = await ctx.newPage();
        const errors: string[] = [];
        page.on("pageerror", (e: Error) => errors.push(e.message));
        await page.goto(isUrl ? file : `file://${file}`);
        const tap = async (selector: string): Promise<void> => {
          if (v.mobile) await page.tap(selector);
          else await page.click(selector);
        };

        if (!(await page.$("nav.tabs"))) {
          // A page without a report (the server's start or error page): layout and the form only.
          for (const p of await layoutProblems(page, v.mobile)) fail(`${where} page`, p);
          if (shots && scheme === "light")
            await page.screenshot({ path: join(shots, `${v.name}-page.png`), fullPage: true });
          if (await page.$("details.controls")) {
            const before = await page.evaluate(() => document.querySelector("details.controls")!.hasAttribute("open"));
            await tap("details.controls > summary");
            const after = await page.evaluate(() => document.querySelector("details.controls")!.hasAttribute("open"));
            if (before === after) fail(where, "tapping the form's heading does not fold or unfold it");
          }
          if (errors.length) fail(where, `script errors: ${errors.join("; ")}`);
          await ctx.close();
          continue;
        }
        for (const p of await layoutProblems(page, v.mobile)) fail(`${where} changes`, p);
        if (!(await isShown(page, "#changes")) || (await isShown(page, "#board")))
          fail(where, "the Changes tab is not the one shown at start");
        if (v.width < 720 && (await page.$(".rows"))) {
          const tracks = await page.evaluate(
            () => getComputedStyle(document.querySelector(".rows")!).gridTemplateColumns.split(" ").length,
          );
          if (tracks !== 1) fail(where, `before/after should stack below 720px, found ${tracks} columns`);
        }
        const indexOpen = await page.evaluate(
          () => document.querySelector("details.index")?.hasAttribute("open") ?? false,
        );
        if (indexOpen !== v.width >= 1100) fail(where, `issue list should be ${v.width >= 1100 ? "open" : "closed"}`);
        if (shots && scheme === "light")
          await page.screenshot({ path: join(shots, `${v.name}-changes.png`), fullPage: true });

        await tap('label[for="v-board"]');
        if (!(await isShown(page, "#board")) || (await isShown(page, "#changes")))
          fail(where, "tapping Board does not show the board");
        for (const p of await layoutProblems(page, v.mobile)) fail(`${where} board`, p);
        if (shots && scheme === "light")
          await page.screenshot({ path: join(shots, `${v.name}-board.png`), fullPage: true });

        // The first card that links to an issue (in the sample: ABC-103, moved back).
        const card = await page.evaluate(() => {
          const a = document.querySelector("a.card[id]");
          return a ? { card: `#${a.id}`, issue: a.getAttribute("href")! } : null;
        });
        if (card) {
          await tap(card.card);
          if (!(await isShown(page, "#changes"))) fail(where, "tapping a card does not open the Changes tab");
          if (!(await inView(page, card.issue)))
            fail(where, "the tapped card's issue is not on screen below the tab bar");
          await page.goBack();
          await page.waitForTimeout(100);
          if (!(await isShown(page, "#board"))) fail(where, "the back button does not return to the board");
        }
        {
          await tap('label[for="v-changes"]');
          await tap('label[for="f-attn"]');
          const counts = await page.evaluate(() => {
            const shown = (s: string): number =>
              Array.from(document.querySelectorAll(s)).filter((e) => getComputedStyle(e).display !== "none").length;
            return { issues: shown(".issue"), attn: document.querySelectorAll(".issue.attn").length };
          });
          if (counts.issues !== counts.attn)
            fail(where, `attention filter shows ${counts.issues} issues, expected ${counts.attn}`);
          await tap('label[for="f-attn"]');

          const link = await page.evaluate(() => document.querySelector(".attn-list a")?.getAttribute("href") ?? null);
          if (link) {
            await tap(`.attn-list a[href="${link}"]`);
            if (!(await inView(page, link))) fail(where, "an attention link does not bring its issue on screen");
          }

          if (v.width < 1100 && (await page.$("details.index"))) {
            await page.evaluate(() => scrollTo(0, 0));
            await tap("details.index summary");
            const open = await page.evaluate(() => document.querySelector("details.index")!.hasAttribute("open"));
            if (!open) fail(where, "tapping the issue list does not open it");
          }
        }
        if (errors.length) fail(where, `script errors: ${errors.join("; ")}`);
        await ctx.close();
      }
    }

    // The attention filter on an aligned board (1440 px, the plain sample) hides the rows where
    // nothing needs attention (ABC-104's) and the cards that need none; every column keeps a
    // place on each row left, so the rows still line up.
    if (!args[0]) {
      const plain = join(mkdtempSync(join(tmpdir(), "jiradiff-mobile-")), "plain.html");
      writeFileSync(plain, renderHtml(sampleReport(), { context: 2, maxRows: 60, brief: false }));
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      await page.goto(`file://${plain}`);
      await page.click('label[for="v-board"]');
      await page.click('label[for="f-attn"]');
      const problems: string[] = await page.evaluate(() => {
        const out: string[] = [];
        const cols = document.querySelector(".cols.n4")!;
        if (getComputedStyle(cols).getPropertyValue("--keep").trim() !== "block") out.push("the board is not aligned");
        if (!cols.querySelector("li.q")) out.push("the sample has no row where nothing needs attention");
        const lists = Array.from(cols.querySelectorAll(".cards")).map((ol) =>
          Array.from(ol.children).filter((li) => getComputedStyle(li).display !== "none"),
        );
        if (lists.flat().some((li) => li.classList.contains("q")))
          out.push("a row where nothing needs attention is shown");
        if (
          lists
            .flat()
            .some(
              (li) =>
                !li.classList.contains("attn") &&
                li.querySelector(".card") &&
                getComputedStyle(li.querySelector(".card")!).visibility !== "hidden",
            )
        )
          out.push("a card that needs no attention is shown");
        const tops = lists.map((l) => l.map((li) => Math.round(li.getBoundingClientRect().top)).join());
        if (tops.some((t) => t !== tops[0]))
          out.push(`the rows left do not line up (tops per column: ${tops.join(" | ")})`);
        return out;
      });
      for (const p of problems) fail("desktop-1440 board, attention filter", p);
      await ctx.close();
    }

    // The explain page and the report as served, at every width and in both schemes.
    if (!args[0]) {
      const dir = mkdtempSync(join(tmpdir(), "jiradiff-mobile-"));
      const pages = [
        { name: "explain", file: join(dir, "explain.html"), html: explainHtml() },
        // A card with a forecast and a due date at risk.
        {
          name: "explain-due",
          file: join(dir, "explain-due.html"),
          html: renderExplainPage(dueSample(), { tz: "Europe/London", reportHref: "/?board=1" }),
        },
        { name: "served", file: join(dir, "served.html"), html: sampleHtml(true) },
        // The flow chart (/flow), with a long column name.
        { name: "flow", file: join(dir, "flow.html"), html: flowHtml() },
        // The weekly summary (/weekly).
        { name: "weekly", file: join(dir, "weekly.html"), html: weeklyHtml() },
        // Blocked time by cause (/blocked), with a long status name.
        { name: "blocked", file: join(dir, "blocked.html"), html: blockedHtml() },
        // Risk per epic (/epics), with a long summary.
        { name: "epics", file: join(dir, "epics.html"), html: epicsHtml() },
        // The pace (/pace), two scopes, with the form.
        { name: "pace", file: join(dir, "pace.html"), html: paceHtml() },
      ];
      for (const pg of pages) writeFileSync(pg.file, pg.html);
      for (const v of WIDTHS) {
        for (const scheme of ["light", "dark"] as const) {
          for (const pg of pages) {
            const ctx = await browser.newContext({
              viewport: { width: v.width, height: v.height },
              isMobile: v.mobile,
              hasTouch: v.mobile,
              deviceScaleFactor: v.mobile ? 2 : 1,
              colorScheme: scheme,
            });
            const page = await ctx.newPage();
            await page.goto(`file://${pg.file}`);
            for (const p of await layoutProblems(page, v.mobile)) fail(`${v.name} ${scheme} ${pg.name}`, p);
            if (pg.name === "explain") {
              const bars = await page.evaluate(() => document.querySelectorAll("svg.xb rect").length);
              if (bars < 10) fail(`${v.name} ${scheme} explain`, `only ${bars} bars drawn`);
            }
            if (pg.name === "served") {
              // The Download control opens by touch, and its links keep the layout and the 44 px targets.
              const dl = "details.controls:has(a[download]) > summary";
              if (v.mobile) await page.tap(dl);
              else await page.click(dl);
              if (
                !(await page.evaluate(() =>
                  document.querySelector("details.controls:has(a[download])")!.hasAttribute("open"),
                ))
              )
                fail(`${v.name} ${scheme} served`, "tapping Download this report does not open it");
              for (const p of await layoutProblems(page, v.mobile))
                fail(`${v.name} ${scheme} served, download open`, p);
              if (shots) {
                // Without the tap's focus and highlight on the summary.
                await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
                await page.waitForTimeout(300);
                await page.screenshot({ path: join(shots, `${v.name}-${scheme}-download.png`) });
              }
            }
            if (pg.name === "flow") {
              const bars = await page.evaluate(() => document.querySelectorAll("svg.fl-b rect").length);
              if (bars < 200) fail(`${v.name} ${scheme} flow`, `only ${bars} bars drawn`);
            }
            if (pg.name === "weekly") {
              const strips = await page.evaluate(() => document.querySelectorAll("ul.cmp svg.spark").length);
              if (strips < 6) fail(`${v.name} ${scheme} weekly`, `only ${strips} trend strips drawn`);
            }
            if (pg.name === "blocked") {
              const bars = await page.evaluate(() => document.querySelectorAll(".xp-path svg.xb rect").length);
              if (bars < 5) fail(`${v.name} ${scheme} blocked`, `only ${bars} bars drawn`);
            }
            if (pg.name === "pace") {
              const bars = await page.evaluate(() => document.querySelectorAll("svg.fl-b rect").length);
              const ranges = await page.evaluate(() => document.querySelectorAll(".xp-path svg.xb rect").length);
              if (bars < 24 || ranges < 6)
                fail(`${v.name} ${scheme} pace`, `only ${bars} week bars, ${ranges} ranges drawn`);
            }
            if (
              shots &&
              (pg.name.startsWith("explain") || ["flow", "weekly", "blocked", "epics", "pace"].includes(pg.name))
            )
              await page.screenshot({ path: join(shots, `${v.name}-${scheme}-${pg.name}.png`), fullPage: true });
            await ctx.close();
          }
        }
      }
      const ctx = await browser.newContext({
        viewport: { width: 360, height: 740 },
        isMobile: true,
        hasTouch: true,
        javaScriptEnabled: false,
      });
      const page = await ctx.newPage();
      await page.goto(`file://${pages[0]!.file}`);
      for (const p of await layoutProblems(page, true)) fail("phone-360 no-js explain", p);
      await ctx.close();
    }

    // Without JavaScript the tabs and the filter still work (CSS only).
    const ctx = await browser.newContext({
      viewport: { width: 360, height: 740 },
      isMobile: true,
      hasTouch: true,
      javaScriptEnabled: false,
    });
    const page = await ctx.newPage();
    await page.goto(isUrl ? file : `file://${file}`);
    if (await page.$("nav.tabs")) {
      await page.tap('label[for="v-board"]');
      if (!(await isShown(page, "#board"))) fail("phone-360 no-js", "Board tab does not work without JavaScript");
    }
    for (const p of await layoutProblems(page, true)) fail("phone-360 no-js", p);
    await ctx.close();

    // The README's width from which a four-column board is drawn aligned (the sample board has four).
    if (!args[0]) {
      const from = Number(
        /four columns from (\d+) px wide/.exec(readFileSync(new URL("../README.md", import.meta.url), "utf8"))?.[1],
      );
      if (!from) fail("README", 'no "four columns from N px wide" in the layout table');
      for (const width of from ? [from - 1, from] : []) {
        const c = await browser.newContext({ viewport: { width, height: 900 }, isMobile: true, hasTouch: true });
        const p = await c.newPage();
        await p.goto(`file://${file}`);
        await p.tap('label[for="v-board"]');
        const tracks = await p.evaluate(
          () => getComputedStyle(document.querySelector(".cols")!).gridTemplateColumns.split(" ").length,
        );
        if ((tracks === 4) !== (width === from))
          fail(
            `tablet-${width}`,
            `the four-column board has ${tracks} columns side by side; README says it is aligned from ${from} px`,
          );
        await c.close();
      }
    }
  } finally {
    await browser.close();
  }

  if (failures.length) {
    console.log(`FAIL: ${failures.length} problem(s)\n${failures.map((f) => `  - ${f}`).join("\n")}`);
    process.exitCode = 1;
  } else {
    console.log(
      `OK: ${WIDTHS.length} widths × light and dark${args[0] ? "" : " (report, report as served, explain, flow, weekly, blocked, epics and pace pages)"}, plus no-JavaScript: no horizontal scroll, nothing off screen, no overlaps, 44px tap targets, all functions work by touch.${shots ? ` Screenshots in ${shots}.` : ""}`,
    );
  }
}

await main();
