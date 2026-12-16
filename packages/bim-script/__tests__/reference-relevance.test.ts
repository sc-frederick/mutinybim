/** @jest-environment node */
import { searchCommands, searchReference, type KitEntry } from "../src/reference";
import { commandGuesses, probes, tuning, heldOut } from "./reference-queries";

// A miss on the default eight-hit page contributes zero reciprocal rank.
function ranks(search: typeof searchReference, cases: typeof probes) {
  return cases.map(([query, target]) => search(query).findIndex(hit => hit.name === target) + 1);
}

const splits = [
  { split: "tuning", cases: [...probes, ...tuning], first: 0.29, three: 0.53, page: 0.94, mrr: 0.47 },
  { split: "held out", cases: heldOut, first: 0.27, three: 0.55, page: 0.92, mrr: 0.46 },
];

function checkRanks(search: typeof searchReference, { cases, first, three, page, mrr }: (typeof splits)[number]) {
  const positions = ranks(search, cases);
  const within = (n: number) => positions.filter(r => r > 0 && r <= n).length / cases.length;
  expect(within(1)).toBeGreaterThanOrEqual(first);
  expect(within(3)).toBeGreaterThanOrEqual(three);
  expect(within(8)).toBeGreaterThanOrEqual(page);
  expect(positions.reduce((sum, r) => sum + (r ? 1 / r : 0), 0) / cases.length).toBeGreaterThanOrEqual(mrr);
}

it.each(splits)("keeps useful results near the top ($split)", split => checkRanks(searchReference, split));

it("keeps the intended commands near the top for guessed edit names", () => {
  const positions = commandGuesses.map(([guess, target]) => searchCommands(guess).findIndex(c => c.type === target) + 1);
  const within = (n: number) => positions.filter(r => r > 0 && r <= n).length;
  expect(within(1)).toBeGreaterThanOrEqual(12);
  expect(within(3)).toBeGreaterThanOrEqual(15);
  expect(within(6)).toBeGreaterThanOrEqual(16);
});

it("ignores a generic verb alone but keeps exact names across word breaks", () => {
  expect(searchCommands("create_foobar")).toEqual([]);
  expect(searchCommands("create_textnote")[0]?.type).toBe("create_text_note");
});

it("finds the discovery probes in the first three hits", () => {
  const positions = ranks(searchReference, probes);
  expect(probes.filter((_, i) => (positions[i] || Infinity) > 3)).toEqual([]);
});

it("keeps the same relevance floors with 5,000 functions mentioning query terms", async () => {
  const terms = [
    "wall", "window", "schedule", "units", "length", "numbers", "feet", "pipe", "duct", "circuit",
    "sheet", "panel", "room", "level", "floor", "load", "branch", "equipment", "model", "system",
    "plan", "report", "route", "part", "view", "connector", "read", "door", "drawing", "symbol",
    "space", "dimensions", "area", "water", "flow", "size", "code", "slope",
  ];
  // Give each distractor a real topic. Isolate the catalog before the
  // first search builds the static index, so no other test sees these rows.
  await jest.isolateModulesAsync(async () => {
    const { installFirstPartyAddOns } = await import("@permitzip/bim-first-party");
    installFirstPartyAddOns();
    const reference = await import("../src/reference");
    const extra = Array.from({ length: 5000 }, (_, i): KitEntry => ({
      name: "synthetic.sample" + i, signature: "sample" + i + "(): void", example: "",
      summary: "Synthetic sample " + i, topics: [terms[i % terms.length] ?? "model"],
    }));
    Array.prototype.push.apply(reference.KIT_ENTRIES, extra);
    expect(reference.searchReference("synthetic.sample4999")[0]?.name).toBe("synthetic.sample4999");
    // Adding thousands of mentions changes IDF, so real hits can trade places.
    for (const split of splits) {
      checkRanks(reference.searchReference, split);
      for (const [query] of split.cases) {
        expect(reference.searchReference(query, 3).map(hit => hit.name)).not.toContainEqual(expect.stringMatching(/^synthetic\./));
      }
    }
    expect(ranks(reference.searchReference, probes).every(rank => rank > 0 && rank <= 3)).toBe(true);
  });
});
