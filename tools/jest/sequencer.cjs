const fs = require("node:fs");
const path = require("node:path");
const JestSequencer = require("@jest/test-sequencer").default;
const DURATIONS = require("./durations.json");
const { complete, partOf, wholeOf } = require("./parts.cjs").default;

// Seconds a suite missing from durations.json is counted as: about the mean CI time of the
// suites under 5 s, which the file leaves out. New suites land here until the file is refreshed,
// and since they are placed last, each on the shard with the least time so far, they spread evenly.
const UNMEASURED = 3;
// Suites at least this long start first on their shard, so none of them starts near the end.
const LONG = 20;
// About how long the Showcase takes to build on CI. Every test file that needs it waits for the first one to build it (shared-showcase.js).
const SHOWCASE_BUILD = 100;

const relative = (test) => path.relative(test.context.config.rootDir, test.path).split(path.sep).join("/");
const seconds = (test) => DURATIONS[relative(test)] ?? UNMEASURED;
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

const sources = new Map();
/** A test file's source; a part's is the whole file's. */
function source(test) {
  const file = wholeOf(test.path);
  if (!sources.has(file)) sources.set(file, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  return sources.get(file);
}
/** Whether a suite waits for the Showcase. */
const usesShowcase = (test) => /\b(?:createShowcaseDemoModel|copyOfShowcase|withShowcaseFixture|guestStudy)\b/.test(source(test));
/** Whether a suite waits for the findings that bim-first-party/testing/showcase.ts works out once per run. */
const sharesLabels = (test) => path.basename(test.path).startsWith("showcase-") && /\b(?:checkAsBuilt|showcaseLabelFindings)\b/.test(source(test));

/**
 * CI splits the unit tests by measured time, not by count. Jest's own split
 * hashes paths into equal counts, which left one shard minutes longer than the
 * other and pushed it past the job limit on slower runners.
 *
 * Each suite goes, longest first, to the shard with the least time so far
 * (tools/jest/durations.json: CI seconds per suite, refreshed from green runs
 * on pull requests with `node tools/jest/durations.cjs --from-ci`). Every runner
 * computes the same split from the same list, including filtered runs.
 *
 * Suites that share the Showcase's label findings go to one shard together, so
 * one shard works them out instead of each.
 */
module.exports = class TestSequencer extends JestSequencer {
  constructor(options) {
    super(options);
    this.workers = options?.globalConfig?.maxWorkers ?? 1;
  }

  shard(tests, options) {
    const { shardIndex, shardCount } = options;
    const load = new Array(shardCount).fill(0);
    const splitJobs = new Set();
    const mine = [];
    const alone = tests.filter((test) => !sharesLabels(test));
    const together = tests.filter(sharesLabels).sort((a, b) => seconds(b) - seconds(a) || byPath(a, b));
    const suites = alone.map((test) => ({ tests: [test], path: relative(test), seconds: seconds(test) }));
    if (together.length) suites.push({ tests: together, path: relative(together[0]), seconds: together.reduce((sum, test) => sum + seconds(test), 0) });
    suites.sort((a, b) => b.seconds - a.seconds || byPath(a, b));
    for (const suite of suites) {
      // Split suites and the nested Jest run that checks their coverage can each
      // start child processes. Give each a separate runner while there is room.
      const split = suite.path === "tools/jest/__tests__/parts.test.js" || partOf(suite.path);
      const spread = split && splitJobs.size < shardCount;
      let least = 0;
      // Only shard 1 starts RustFS. Charge it for this suite when balancing the rest.
      if (suite.path !== "apps/mutinybim-web/__tests__/model-files.test.ts") {
        while (spread && splitJobs.has(least)) least++;
        for (let i = least + 1; i < shardCount; i++) {
          if (spread && splitJobs.has(i)) continue;
          if (load[i] < load[least]) least = i;
        }
      }
      if (split) splitJobs.add(least);
      load[least] += suite.seconds;
      if (least === shardIndex - 1) mine.push(...suite.tests);
    }
    return mine;
  }

  // --onlyFailures must follow a test even if it moved to another part, or
  // someone switched between running all parts and naming the original file.
  hasFailed(test) {
    return super.hasFailed(partOf(test.path) ? { ...test, path: wholeOf(test.path) } : test);
  }

  cacheResults(tests, results) {
    // Keep individual timings, but also record one failure state at the whole
    // path. Any failed part sets it. A single passing part cannot clear it.
    const parts = tests.filter(test => partOf(test.path));
    if (!parts.length) return super.cacheResults(tests, results);
    const byPath = new Map(results.testResults.map(result => [result.testFilePath, result]));
    const families = [], outcomes = [];
    for (const [whole, group] of Map.groupBy(parts, test => wholeOf(test.path))) {
      const ran = group.map(test => byPath.get(test.path)).filter(result => result && !result.skipped);
      const failure = ran.find(result => result.numFailingTests || result.testExecError);
      if (!failure && (!ran.length || !complete(ran.map(result => result.testFilePath)))) continue;
      families.push({ ...group[0], path: whole });
      const runtime = ran.reduce((total, result) => total + (result.perfStats.runtime ?? 0), 0);
      outcomes.push({ ...(failure ?? ran[0]), testFilePath: whole, perfStats: { runtime } });
    }
    return super.cacheResults([...tests, ...families], { ...results, testResults: [...results.testResults, ...outcomes] });
  }

  // Jest's order (suites that failed last time first), except that long suites start right after those.
  // While the first of them builds the Showcase, the other workers run suites that don't wait for it.
  // Of the suites that share the label findings, one starts early and the rest wait until it has them.
  sort(tests) {
    const sorted = super.sort(tests);
    const failed = sorted.filter((test) => this.hasFailed(test));
    const passed = sorted.filter((test) => !this.hasFailed(test));
    const long = passed.filter((test) => seconds(test) >= LONG).sort((a, b) => seconds(b) - seconds(a));
    const sharing = long.filter(sharesLabels).slice(1);
    const builder = long.filter(usesShowcase).slice(0, 1);
    const meanwhile = [];
    if (builder.length) {
      let left = SHOWCASE_BUILD * (this.workers - 1);
      for (const test of [...long, ...passed.filter((one) => seconds(one) < LONG)]) {
        if (left <= 0) break;
        if (usesShowcase(test)) continue;
        meanwhile.push(test);
        left -= seconds(test);
      }
    }
    return [...new Set([...failed, ...builder, ...meanwhile, ...long.filter((test) => !sharing.includes(test)), ...sharing, ...passed])];
  }
};
