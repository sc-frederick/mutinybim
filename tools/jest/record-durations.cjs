// Rewrites suite-durations.json from Jest JSON reports (`jest --json --outputFile=...`), one per
// shard. CI keeps each shard's report as jest-results.json in its ci-logs artifact.
//
//   node tools/jest/record-durations.cjs shard-1.json shard-2.json ...
//
// Reports from another machine are fine: each suite path is matched to a file in this checkout
// by its trailing segments. Suites that no longer exist here are left out.
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "../..");
const OUT = path.join(__dirname, "suite-durations.json");

function repoRelative(absolute) {
  const parts = absolute.split(/[\\/]/);
  for (let i = 0; i < parts.length; i++) {
    const candidate = parts.slice(i).join("/");
    if (candidate && fs.existsSync(path.join(ROOT, candidate))) return candidate;
  }
  return undefined;
}

const reports = process.argv.slice(2);
if (reports.length === 0) {
  console.error("usage: node tools/jest/record-durations.cjs <jest-report.json> [...]");
  process.exit(2);
}

const seconds = {};
for (const file of reports) {
  for (const suite of JSON.parse(fs.readFileSync(file, "utf8")).testResults) {
    const rel = repoRelative(suite.name);
    if (rel) seconds[rel] = Math.round((suite.endTime - suite.startTime) / 100) / 10;
  }
}

const sorted = Object.fromEntries(Object.entries(seconds).sort(([a], [b]) => (a < b ? -1 : 1)));
fs.writeFileSync(OUT, `${JSON.stringify(sorted, null, 1)}\n`);
console.log(`${Object.keys(sorted).length} suites, ${Math.round(Object.values(sorted).reduce((a, b) => a + b, 0))} s in total -> ${path.relative(ROOT, OUT)}`);
