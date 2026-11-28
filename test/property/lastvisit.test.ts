// The "since last visit" protocol of `jiradiff serve` (src/server.ts), as a Hegel state machine:
// one browser with a cookie jar visits boards over time, against a model of what it should see.

import { afterEach, expect, test, setSystemTime } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { LAST_VISIT_GRACE, createHandler, readSeen, scopeKey, type Backend } from "../../src/server.ts";
import { parseTime } from "../../src/time.ts";
import { T0 } from "../helpers.ts";
import { sampleReport } from "../sample.ts";
import { settings } from "./settings.ts";

const TOKEN = "property-token-0123456789";
const DAY = 86_400_000;
const BOARDS = 24; // more than the 20 scopes the cookie remembers
const keyOf = (board: number): string => scopeKey({ board: [String(board)], filter: [], project: [], jql: [] });
const serialize = (list: Entry[]): string =>
  list
    .map((e) =>
      [e.key, e.from, e.to, ...(e.prev === undefined ? [] : [e.prev])]
        .map((v) => (typeof v === "number" ? v.toString(36) : v))
        .join(":"),
    )
    .join(".");

interface Entry {
  key: string;
  from: number;
  to: number;
  prev?: number;
}

interface Browser {
  handler: ReturnType<typeof createHandler>;
  /** The `since` of each report the backend made. */
  asked: Array<string | undefined>;
  now: number;
  /** The jiradiff_seen cookie the browser holds, if any. */
  jar: string | null;
  /** What the server should remember, newest first, as the model sees it. */
  model: Entry[];
  /** Scope key to board. */
  boards: Map<string, number>;
}

/** The entries the server can use now: none from the future (the clock went back) or older than 30 days. */
const usable = (b: Browser): Entry[] => b.model.filter((e) => e.to <= b.now && b.now - e.to < 30 * DAY);

type Init = { method?: string; headers?: Record<string, string> };

async function request(b: Browser, path: string, init: Init = {}) {
  b.asked.length = 0;
  const cookies = [`jiradiff_token=${TOKEN}`, ...(b.jar === null ? [] : [`jiradiff_seen=${b.jar}`])];
  const req = {
    url: path,
    method: init.method ?? "GET",
    headers: { cookie: cookies.join("; "), ...init.headers },
  } as unknown as IncomingMessage;
  const out = { status: 0, headers: {} as Record<string, string>, body: "" };
  const res: {
    headersSent: boolean;
    writeHead(status: number, headers: Record<string, string>): void;
    end(body?: string): void;
  } = {
    headersSent: false,
    writeHead(status: number, headers: Record<string, string>) {
      Object.assign(out, { status, headers });
      this.headersSent = true;
    },
    end(body?: string) {
      out.body = body ?? "";
    },
  };
  await b.handler(req, res as unknown as ServerResponse);
  expect(out.status).toBe(200);
  const set = /^jiradiff_seen=([^;]*);/.exec(out.headers["Set-Cookie"] ?? "")?.[1];
  return { ...out, set };
}

/** The "Previous" link of a page: its since and until. */
function previous(body: string): [number, number] | null {
  const m = /class="prev" href="[^"]*since=([^&"]+)&amp;until=([^&"]+)"/.exec(body);
  return m ? [Date.parse(decodeURIComponent(m[1]!)), Date.parse(decodeURIComponent(m[2]!))] : null;
}

/** A last-visit page view: checks the window and the Previous link, and returns what the model says about it. */
async function lastVisit(b: Browser, board: number, init: Init = {}) {
  const key = keyOf(board);
  const last = usable(b).find((e) => e.key === key);
  const reload = last !== undefined && b.now - last.to < LAST_VISIT_GRACE;
  const since = last ? (reload ? last.from : last.to) : b.now - DAY;
  const r = await request(b, `/?board=${board}&since=last-visit`, init);
  // The window starts where the last one ended (or, in the grace time, where it started), never earlier or later.
  expect(b.asked).toEqual([last ? new Date(since).toISOString() : "24h"]);
  if (init.method !== "HEAD") {
    const before: [number, number] | null = !last
      ? null
      : reload
        ? last.prev === undefined
          ? null
          : [last.prev, last.from]
        : [last.from, last.to];
    expect(previous(r.body)).toEqual(before);
    if (before) expect(before[0]! < before[1]! && before[1]! <= since).toBe(true);
  }
  return { r, key, last, reload, since };
}

/** A last-visit page view by GET, the cookie updated as the browser would. */
async function visit(b: Browser, board: number): Promise<void> {
  const { r, key, last, reload, since } = await lastVisit(b, board);
  // A reload inside the grace time leaves the cookie as it is, so reloading cannot stretch the window.
  expect(r.set === undefined).toBe(reload);
  if (reload) return;
  b.jar = r.set!;
  b.model = [
    { key, from: since, to: b.now, ...(last ? { prev: last.from } : {}) },
    ...usable(b).filter((e) => e.key !== key),
  ].slice(0, 20);
}

// Boards 1 and 2 come back often; 21 to 24 are never in a starting cookie.
const board = gs.oneOf(
  gs.sampledFrom([1, 2]),
  gs.integers({ minValue: 21, maxValue: BOARDS }),
  gs.integers({ minValue: 1, maxValue: BOARDS }),
);

const machine: hegel.stateful.StateMachine<Browser> = {
  rules: {
    visit: {
      weight: 3,
      apply: async (tc: hegel.TestCase, b: Browser) => visit(b, tc.draw(board)),
    },
    revisit: async (tc, b) => {
      // Back to the last board after a while, often right at the end of the grace time.
      tc.assume(b.model.length > 0);
      const g = LAST_VISIT_GRACE;
      b.now += tc.draw(gs.oneOf(gs.sampledFrom([0, g - 1, g, g + 1]), gs.integers({ minValue: 0, maxValue: 2 * g })));
      setSystemTime(b.now);
      await visit(b, b.boards.get(b.model[0]!.key)!);
    },
    headOrPrefetch: async (tc, b) => {
      const init = tc.draw(
        gs.sampledFrom<Init>([
          { method: "HEAD" },
          { headers: { "sec-purpose": "prefetch" } },
          { headers: { "sec-purpose": "prefetch;prerender" } },
          { headers: { purpose: "prefetch" } },
        ]),
      );
      const { r } = await lastVisit(b, tc.draw(board), init);
      expect(r.set).toBeUndefined();
    },
    otherWindow: async (tc, b) => {
      // A report with a time window of its own is not a last visit.
      expect(
        (await request(b, `/?board=${tc.draw(board)}&since=${tc.draw(gs.sampledFrom(["7d", "24h", "monday"]))}`)).set,
      ).toBeUndefined();
    },
    wait: {
      weight: 2,
      apply: (tc: hegel.TestCase, b: Browser) => {
        const g = LAST_VISIT_GRACE;
        b.now += tc.draw(
          gs.oneOf(
            gs.sampledFrom([1, g - 1, g, g + 1, 30 * DAY - 1, 30 * DAY]),
            gs.integers({ minValue: 1, maxValue: 3 * g }),
            gs.integers({ minValue: 1, maxValue: 40 * DAY }),
          ),
        );
        setSystemTime(b.now);
      },
    },
    clockBack: (tc, b) => {
      // The computer's clock is corrected backwards (NTP, a time zone mistake).
      b.now -= tc.draw(gs.integers({ minValue: 1, maxValue: 2 * LAST_VISIT_GRACE }));
      setSystemTime(b.now);
    },
    badCookie: (tc, b) => {
      // Garbage the server must skip: "!" never starts a scope key, so none of it can parse.
      const junk = `!${tc.draw(gs.text({ maxSize: 30, alphabet: "abcxyz0123456789:-_" }))}`;
      const how = tc.draw(gs.sampledFrom(["prefix", "replace", "too long"]));
      if (how === "prefix") b.jar = b.jar ? `${junk}.${b.jar}` : junk;
      else {
        b.jar =
          how === "replace"
            ? junk
            : serialize(Array.from({ length: 50 }, (_, i) => ({ key: keyOf(i), from: b.now - DAY, to: b.now })));
        b.model = [];
      }
    },
  },
  invariants: {
    cookieMatchesModel: {
      alwaysCheck: true,
      check: (_tc, b) => {
        // The cookie always parses back to what the model remembers, and a written one stays readable.
        if (b.jar === null) return expect(b.model).toEqual([]);
        expect(readSeen(`jiradiff_seen=${b.jar}`, b.now)).toEqual(usable(b));
        for (const e of b.model) expect(e.from < e.to && (e.prev === undefined || e.prev < e.from)).toBe(true);
      },
    },
  },
};

afterEach(() => setSystemTime());

test("since=last-visit: windows follow on, reloads and prefetches do not move them, the cookie stays readable", () =>
  hegel.testAsync(async (tc) => {
    const asked: Array<string | undefined> = [];
    const backend: Backend = {
      // Like the real one: since from the request, until now.
      async report(args) {
        asked.push(args.since);
        const r = sampleReport();
        r.issues = [];
        r.window = { ...r.window, since: parseTime(args.since!, Date.now(), "UTC"), until: Date.now() };
        return { report: r };
      },
      lookup: async () => ({}),
      pickers: async () => ({ boards: [], filters: [], projects: [] }),
    };
    const handler = createHandler({
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
      config: {},
      configPath: null,
      backend,
      cacheSeconds: 0,
      log: () => {},
    });
    const now = T0 + tc.draw(gs.integers({ minValue: 0, maxValue: DAY }));
    setSystemTime(now);
    // Often a browser that already remembers some boards, up to the 20 the cookie holds.
    const model: Entry[] = [];
    for (let i = 1, n = tc.draw(gs.oneOf(gs.just(20), gs.integers({ minValue: 0, maxValue: 20 }))); i <= n; i++) {
      const to =
        now -
        tc.draw(gs.oneOf(gs.sampledFrom([0, 30 * DAY - 1]), gs.integers({ minValue: 0, maxValue: 30 * DAY - 1 })));
      const from = to - tc.draw(gs.integers({ minValue: 1, maxValue: 3 * DAY }));
      const prev = tc.draw(gs.booleans())
        ? { prev: from - tc.draw(gs.integers({ minValue: 1, maxValue: 3 * DAY })) }
        : {};
      model.push({ key: keyOf(i), from, to, ...prev });
    }
    const boards = new Map(Array.from({ length: BOARDS }, (_, i) => [keyOf(i + 1), i + 1]));
    await hegel.stateful.runAsync(tc, machine, {
      handler,
      asked,
      now,
      jar: model.length ? serialize(model) : null,
      model,
      boards,
    });
  }, settings(100)));
