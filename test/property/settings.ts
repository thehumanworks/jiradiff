// Run settings for the Hegel property tests.
//
// By default a run is derandomized (the seed comes from the test's name) and keeps no example
// database, so `bun test` gives the same result every time, fast enough for a pre-commit hook.
// JIRADIFF_PROPERTY=long runs many more random cases and keeps failures in .hegel/ for replay.

import { Database, type Settings } from "@hegeldev/hegel";

const long = process.env.JIRADIFF_PROPERTY === "long";

/** Settings for a property: `testCases` in the fast profile, 50 times as many in the long one. */
export function settings(testCases: number): Settings {
  return long ? { testCases: testCases * 50 } : { testCases, derandomize: true, database: Database.disabled };
}
