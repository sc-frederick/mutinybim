// Jest test sequencer for CI: splits `--shard=k/n` by recorded suite duration instead of by path
// hash, so every shard carries about the same work. Durations live in suite-durations.json
// (refresh it with record-durations.cjs). A suite with no recorded duration gets the median.
const path = require("node:path");
const Sequencer = require("@jest/test-sequencer").default;
const recorded = require("./suite-durations.json");

/** The median of the recorded durations, the weight of a suite nobody has timed yet. */
function medianOf(durations) {
  const sorted = Object.values(durations).sort((a, b) => a - b);
  return sorted.length === 0 ? 1 : sorted[Math.floor(sorted.length / 2)];
}

/**
 * Split suite paths into `shardCount` groups of about equal total duration: longest suite
 * first, each to the lightest group so far. The same paths always give the same groups,
 * whatever order they arrive in.
 */
function assignShards(paths, durations, shardCount) {
  const fallback = medianOf(durations);
  const weight = (file) => durations[file] ?? fallback;
  const ordered = [...paths].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : a > b ? 1 : 0));
  const shards = Array.from({ length: shardCount }, () => ({ load: 0, paths: [] }));
  for (const file of ordered) {
    const lightest = shards.reduce((best, shard) => (shard.load < best.load ? shard : best));
    lightest.paths.push(file);
    lightest.load += weight(file);
  }
  return shards.map((shard) => shard.paths);
}

class WeightedSequencer extends Sequencer {
  relative(test) {
    return path.relative(test.context.config.rootDir, test.path).split(path.sep).join("/");
  }

  shard(tests, { shardIndex, shardCount }) {
    const byPath = new Map(tests.map((test) => [this.relative(test), test]));
    const mine = assignShards([...byPath.keys()], recorded, shardCount)[shardIndex - 1];
    return mine.map((file) => byPath.get(file));
  }

  // Longest first, so the two workers of a shard finish close together.
  sort(tests) {
    const fallback = medianOf(recorded);
    const weight = (test) => recorded[this.relative(test)] ?? fallback;
    return [...tests].sort((a, b) => weight(b) - weight(a) || (a.path < b.path ? -1 : 1));
  }
}

module.exports = WeightedSequencer;
module.exports.assignShards = assignShards;
