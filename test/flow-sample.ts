// A made-up history for the flow chart (`jiradiff flow`): twelve weeks of cards on the test board,
// where Review slows down in the last three weeks so that cards pile up there, and one card with a
// gap in its changelog. For the screenshot tool, the mobile check and the renderer tests.

import { columnFlow, type ColumnFlow } from "../src/columnflow.ts";
import type { IssueRecord } from "../src/types.ts";
import { BOARD, H, STATUSES, T0, hist, human, issue, statusItem } from "./helpers.ts";

export const FLOW_UNTIL = T0 + 24 * H + 9 * H;
const D = 24 * H;

/** The cards: about two a working day, To Do → In Progress → Review → Done. */
export function flowCards(): IssueRecord[] {
  let seed = 7;
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const who = [human("Ann Lee"), human("Bob Ray"), human("Cara Diaz")];
  const out: IssueRecord[] = [];
  for (let day = 95; day >= 0; day--) {
    const k = Math.floor(rnd() * 3) + (day % 7 < 2 ? 0 : 1);
    for (let j = 0; j < k; j++) {
      const id = 3000 + out.length;
      const created = FLOW_UNTIL - day * D - (2 + rnd() * 8) * H;
      const start = created + (6 + rnd() * 60) * H;
      const progress = (20 + rnd() * 60) * H;
      const late = start + progress > FLOW_UNTIL - 21 * D;
      const review = (late ? 70 + rnd() * 120 : 8 + rnd() * 30) * H;
      const steps: Array<[number, string, string]> = [
        [start, "1", "2"],
        [start + progress, "2", "3"],
        [start + progress + review, "3", "4"],
      ];
      const histories = steps
        .filter(([at]) => at <= FLOW_UNTIL)
        .map(([at, f, t]) => hist(at, [statusItem(f, t)], who[id % 3]));
      const now = histories.length ? steps[histories.length - 1]![2] : "1";
      if (created > FLOW_UNTIL) continue;
      out.push(
        issue({
          id: String(id),
          key: `ABC-${id}`,
          summary: `Flow card ${id}`,
          url: `https://example.atlassian.net/browse/ABC-${id}`,
          created,
          histories,
          status: STATUSES.find((s) => s.id === now)!,
        }),
      );
    }
  }
  // A gap: the changelog leaves Review without ever entering it (a change Jira did not keep).
  out.push(
    issue({
      id: "3999",
      key: "ABC-3999",
      created: FLOW_UNTIL - 50 * D,
      histories: [hist(FLOW_UNTIL - 48 * D, [statusItem("1", "2")]), hist(FLOW_UNTIL - 44 * D, [statusItem("3", "4")])],
      status: STATUSES[3]!,
    }),
  );
  return out;
}

/** The chart of the sample, in a zone far from UTC. */
export function flowSample(timezone = "Europe/London"): ColumnFlow {
  return columnFlow(flowCards(), {
    scopeId: "board:1",
    scopeLabel: "Team board",
    columns: BOARD.columns,
    statuses: new Map(STATUSES.map((s) => [s.id, s])),
    historySince: FLOW_UNTIL - 84 * D,
    until: FLOW_UNTIL,
    timezone,
    truncated: false,
  });
}
