import { describe, expect, spyOn, test } from "bun:test";
import { main } from "../src/cli.ts";
import { esc, renderHtml } from "../src/render/html.ts";
import { buildReport } from "../src/report.ts";
import { H, T0, context, hist, issue, item, statusItem } from "./helpers.ts";
import { sampleReport } from "./sample.ts";

const extras = { counts: new Map([["board:1", [5, 7, 3, 12]]]), cards: new Map(), warnings: [] };
const opts = { context: 2, maxRows: 60, brief: false, extras };

describe("html report", () => {
  test("one self-contained document with both views, a filter, and a viewport for phones", () => {
    const html = renderHtml(sampleReport(), opts);
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(html).toContain('id="v-changes" checked');
    expect(html).toContain('<label for="v-board">Board</label>');
    expect(html).toContain('<label for="f-attn" class="filter"');
    expect(html).toContain("@media (max-width:719px)");
    // Nothing is loaded from elsewhere: the only url() is the paper grain, inline as a data: URI.
    expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=|@import|url\((?!"data:)/);
    expect(html).toContain('url("data:image/svg+xml,');
  });

  test("issues, hunks and cards link to each other", () => {
    const html = renderHtml(sampleReport(), opts);
    expect(html).toContain('<article class="issue attn" id="issue-ABC-101">');
    expect(html).toContain('<a href="#card-0-ABC-101">On the board</a>');
    // The card carries the id; the ghost of the same issue only links.
    expect(html.match(/id="card-0-ABC-101"/g)).toHaveLength(1);
    expect(html).toContain(
      '<li class="cell k2 to fwd attn" data-move="ABC-101"><a class="card moved" id="card-0-ABC-101" href="#issue-ABC-101">',
    );
    expect(html).toContain(
      '<li class="cell k1 from fwd attn" data-move="ABC-101"><a class="card gone" href="#issue-ABC-101">',
    );
    // As in the terminal: a move's ghost and card are on the same row, columns without a card
    // there hold an empty place, and a row where nothing needs attention is marked for the filter.
    expect(html).toContain('<div class="cols n4">');
    const columns = html
      .split('<section class="col">')
      .slice(1)
      .map((c) =>
        [...c.matchAll(/<li class="cell k\d ([^"]*)"(?: data-move="([^"]+)")?/g)].map(
          (m) => `${m[1]}${m[2] ? ` ${m[2]}` : ""}`,
        ),
      );
    expect(columns).toEqual([
      ["attn", "ph", "ph q"],
      ["to bwd attn ABC-103", "from fwd attn ABC-101", "q"],
      ["from bwd attn ABC-103", "to fwd attn ABC-101", "ph q"],
      ["ph", "ph", "ph q"],
    ]);
    // Both show the move, red (before) to green (after); the moved card keeps what else changed.
    const move =
      '<span class="mv"><span class="from">In Progress</span><span class="arr" aria-hidden="true">→</span><span class="vh"> to </span><span class="to">Review</span></span>';
    expect(html.match(new RegExp(move, "g"))).toHaveLength(2);
    expect(html).toContain(`${move}<span class="nt">after 3d 6h · Due date, Labels, Description · 1 comment</span>`);
    // A card that left the board is not a move.
    expect(html).toContain('<a class="card gone" id="card-0-ABC-104" href="#issue-ABC-104">');
    expect(html).toMatch(
      /<div class="c del l"><span class="vh">Before: <\/span><span class="sg" aria-hidden="true">−<\/span><span class="t">2026-12-<mark>01<\/mark><\/span><\/div>/,
    );
    expect(html).toContain("<b>Needs attention</b> Due date slipped 2026-12-01 → 2026-12-08 (+7d)");
    expect(html).toContain('<span class="total" title="Cards in the column now">12</span>');
    expect(html).toContain('<p class="unchanged">· 4 unchanged</p>');
  });

  test("Jira text is escaped and cannot end the script or inject markup", () => {
    const r = sampleReport();
    r.issues[0]!.summary = `</script><script>alert(1)</script><img src=x onerror=alert(2)> "quoted" & \x1b[31mred`;
    r.issues[0]!.url = "javascript:alert(3)";
    const html = renderHtml(r, opts);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("alert(1)</script>");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("\x1b");
    expect(html).toContain("&lt;/script&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(esc(`a<b>"c"&'d'`)).toBe("a&lt;b&gt;&quot;c&quot;&amp;&#39;d&#39;");
  });

  test("brief: summary and attention list only, no tabs or script", () => {
    const html = renderHtml(sampleReport(), { ...opts, brief: true });
    expect(html).toContain('<ol class="attn-list">');
    expect(html).not.toContain('id="v-board"');
    expect(html).not.toContain("<script>");
  });

  test("log mode lists every change in time order", () => {
    const ctx = context();
    const r = buildReport({
      site: "https://example.atlassian.net",
      mode: "log",
      ctx,
      now: ctx.until,
      warnings: [],
      fields: { include: null, exclude: [] },
      issues: [
        issue({
          histories: [
            hist(T0 + 2 * H, [statusItem("2", "4")]),
            hist(T0 + 3 * H, [item("duedate", "2026-12-01", "2026-12-08")]),
          ],
        }),
      ],
    });
    const html = renderHtml(r, opts);
    expect(html).toContain("Every change, in time order");
    expect(html).toContain("<b>Status</b> In Progress (30d 2h) → Done");
    expect(html).not.toContain('id="v-board"');
  });

  // The aligned board's row that holds a move, column by column: "from" (ghost), "thru" (the
  // arrow passing an empty place) or "to" (card), with the direction and the filter's marks.
  const rowOf = (html: string, key: string): string[] => {
    const cols = html
      .split('<section class="col">')
      .slice(1)
      .map((c) => [...c.matchAll(/<li class="cell k\d+ ?([^"]*)"(?: data-move="([^"]+)")?/g)]);
    const i = cols[0]!.findIndex((_, i) => cols.some((c) => c[i]?.[2] === key));
    return cols.map((c) => c[i]![1]!);
  };
  const moveTo = (n: number, from: string, to: string) =>
    issue({
      id: String(n),
      key: `ABC-${n}`,
      summary: `Move ${n}`,
      url: `u${n}`,
      status: {
        id: to,
        name: ["", "To Do", "In Progress", "Review", "Done"][Number(to)]!,
        category: to === "1" ? "new" : to === "4" ? "done" : "indeterminate",
      },
      histories: [hist(T0 + H, [statusItem(from, to)])],
    });

  test("aligned board: a long move runs its arrow through the columns between, forwards and backwards", () => {
    const html = renderHtml(sampleReport([moveTo(110, "1", "4"), moveTo(113, "4", "1")]), opts);
    expect(rowOf(html, "ABC-110")).toEqual(["from fwd q", "ph thru fwd q", "ph thru fwd q", "to fwd q"]);
    // Backwards (and so needing attention): the card on the left, the ghost on the right.
    expect(rowOf(html, "ABC-113")).toEqual(["to bwd attn", "ph thru bwd attn", "ph thru bwd attn", "from bwd attn"]);
    expect(html).toContain(".cell.thru.bwd::after{right:0;");
    expect(html).toContain(".cell.to.bwd::before{right:");
  });

  test("the attention filter keeps no place for an unchanged card or for a move that needs no attention", () => {
    const cards = new Map([
      [
        "board:1",
        [
          {
            key: "ABC-200",
            summary: "Old work",
            url: "https://example.atlassian.net/browse/ABC-200",
            statusId: "4",
            status: "Done",
            statusCategory: "done" as const,
            assignee: null,
          },
        ],
      ],
    ]);
    const html = renderHtml(sampleReport([moveTo(110, "1", "2")]), { ...opts, extras: { ...extras, cards } });
    // The ghost of ABC-110 (its issue needs no attention) and its card, on a row of their own.
    expect(rowOf(html, "ABC-110")).toEqual(["from fwd q", "to fwd q", "ph q", "ph q"]);
    // The unchanged card links to Jira and is never marked for the filter.
    expect(
      /<li class="([^"]*)"><a class="card same" href="https:\/\/example.atlassian.net\/browse\/ABC-200"/.exec(
        html,
      )?.[1],
    ).toBe("cell k3");
  });

  test("boards of 1 column, of 12 and more, and without cards render; only 2 to 12 columns are aligned", () => {
    const withColumns = (n: number, issues = true) => {
      const r = issues
        ? sampleReport()
        : buildReport({
            site: "https://example.atlassian.net",
            mode: "net",
            ctx: context(),
            now: T0 + 24 * H,
            warnings: [],
            fields: { include: null, exclude: [] },
            issues: [],
          });
      r.scopes[0]!.columns = Array.from({ length: n }, (_, k) => ({
        name: `C${k}`,
        statusIds: n === 1 ? ["1", "2", "3", "4", "5", "6"] : [String(k + 1)],
      }));
      return renderHtml(r, opts);
    };
    const layout = (html: string) => [
      /<div class="cols([^"]*)">/.exec(html)?.[1],
      html.split('<section class="col">').length - 1,
      (html.match(/<li class="cell /g) ?? []).length,
    ];
    // [aligned class, columns, places: one per column on each row]
    expect(layout(withColumns(1))).toEqual(["", 1, 4]);
    expect(layout(withColumns(12))).toEqual([" n12", 12, 36]);
    expect(layout(withColumns(13))).toEqual(["", 13, 39]);
    expect(withColumns(13)).toContain(".cols.n12{");
    expect(withColumns(13)).not.toContain(".cols.n13");
    // No changed issue: the columns with their counts, and no rows.
    const empty = withColumns(4, false);
    expect(layout(empty)).toEqual([" n4", 4, 0]);
    expect(empty).not.toContain('<ol class="cards">');
    expect(empty).toContain('<div class="cell foot k3"><p class="unchanged">· 12 unchanged</p></div>');
  });
});

describe("cli", () => {
  test("lookups refuse --format html with a usage error", async () => {
    const err = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await main(["boards", "-o", "html"])).toBe(2);
      expect(String(err.mock.calls[0]![0])).toContain("--format html is for the diff");
    } finally {
      err.mockRestore();
    }
  });
});
