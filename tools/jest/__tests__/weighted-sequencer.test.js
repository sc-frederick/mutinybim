/**
 * @jest-environment node
 * @mutinybim-bare-kernel
 */
// The Jest transform hands a CommonJS module back under `default`, as in .github/scripts/__tests__.
const mod = require("../weighted-sequencer.cjs");
const { assignShards } = mod.assignShards ? mod : mod.default;

const DURATIONS = { "a.test.ts": 100, "b.test.ts": 60, "c.test.ts": 40, "d.test.ts": 30, "e.test.ts": 20, "f.test.ts": 10 };
const PATHS = Object.keys(DURATIONS);
const load = (shard, durations = DURATIONS) => shard.reduce((sum, file) => sum + durations[file], 0);

describe("duration-weighted shards", () => {
  it("puts every suite in exactly one shard", () => {
    const shards = assignShards(PATHS, DURATIONS, 3);
    expect(shards).toHaveLength(3);
    expect(shards.flat().sort()).toEqual([...PATHS].sort());
  });

  it("balances the load across shards", () => {
    const loads = assignShards(PATHS, DURATIONS, 2).map((shard) => load(shard));
    expect(loads).toEqual([130, 130]);
  });

  it("gives the same shards whatever order the suites arrive in", () => {
    expect(assignShards([...PATHS].reverse(), DURATIONS, 3)).toEqual(assignShards(PATHS, DURATIONS, 3));
  });

  it("weighs a suite with no recorded duration at the median and still runs it", () => {
    const shards = assignShards([...PATHS, "new.test.ts"], DURATIONS, 2);
    expect(shards.flat()).toContain("new.test.ts");
    // The median of the six recorded durations is 40: 300 s in total, 150 per shard.
    const withNew = { ...DURATIONS, "new.test.ts": 40 };
    expect(shards.map((shard) => load(shard, withNew))).toEqual([150, 150]);
  });

  it("leaves a shard empty when there are fewer suites than shards", () => {
    const shards = assignShards(["a.test.ts"], DURATIONS, 3);
    expect(shards.map((shard) => shard.length).sort()).toEqual([0, 0, 1]);
  });
});
