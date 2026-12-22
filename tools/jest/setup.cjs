const fs = require("node:fs");
const path = require("node:path");
const { wholeOf } = require("./parts.cjs").default;

const hasDom = typeof window !== "undefined";
let cleanup = () => {};
if (hasDom) {
  require("@testing-library/jest-dom");
  cleanup = require("@testing-library/react").cleanup;
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: jest.fn().mockImplementation((query) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
    })),
  });
}

for (const perf of [globalThis.performance, hasDom ? window.performance : undefined]) {
  if (perf && typeof perf.markResourceTiming !== "function") {
    Object.defineProperty(perf, "markResourceTiming", { configurable: true, writable: true, value: jest.fn() });
  }
}

afterEach(() => {
  cleanup();
  try {
    jest.clearAllTimers();
  } catch (err) {
    console.error("[jest setup] clearAllTimers failed", err);
  }
});

// The first createShowcaseDemoModel() of a run builds the Showcase; the rest get exact copies of it.
require("./shared-showcase.js");

// Models open with the first-party add-ons installed, as every host does.
// A test that proves the bare kernel opts out with the marker @mutinybim-bare-kernel.
{
  // A part of a slow test file is set up like the whole file, whose text has the marker.
  const testPath = expect.getState().testPath && wholeOf(expect.getState().testPath);
  const suite = testPath && path.relative(path.resolve(__dirname, "../.."), testPath).split(path.sep).join("/");
  const examples = globalThis.ruleExamples[suite];
  if (examples) require("./watch-rule-examples.js").watchRuleExamples(examples);
  if (testPath && !fs.readFileSync(testPath, "utf8").includes("@mutinybim-bare-kernel")) {
    const { deferFirstPartyInstall } = require("../../packages/bim-kernel/src/packs/set");
    // These modules read the built-in catalog while constructing the add-ons
    // themselves. As in an eager install they must see the unextended base:
    // installing mid-import would capture partially initialized exports.
    const builtins = [
      "bim-kernel/src/requirements/model-engine",
      "bim-library/src/space-uses",
      "bim-pack-electrical/src/connections/estimates",
      "bim-pack-mechanical/src/pack",
      "bim-pack-plumbing/src/library/plumbing",
      "bim-pack-plumbing/src/library/commercial-heaters",
      "bim-pack-plumbing/src/library/equipment-products",
      "bim-pack-plumbing/src/library/fixture-products",
    ].map(file => path.resolve(__dirname, "../../packages", file + ".ts"));
    let loading;
    function install() {
      // A catalog can read the registry hundreds of times in one import.
      if (!loading || loading.loaded) loading = builtins.map(file => require.cache[file]).find(mod => mod?.loaded === false);
      if (loading) {
        deferFirstPartyInstall(install);
        return;
      }
      require("../../packages/bim-first-party/src/index.ts").installFirstPartyAddOns();
    }
    deferFirstPartyInstall(install);
  }
}
