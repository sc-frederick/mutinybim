/** @jest-environment node */
import { searchReference, type KitEntry } from "../src/reference";
import { probes, tuning, heldOut } from "./reference-queries";

// A miss on the default eight-hit page contributes zero reciprocal rank.
function ranks(search: typeof searchReference, cases: typeof probes) {
  return cases.map(([query, target]) => search(query).findIndex(hit => hit.name === target) + 1);
}

it.each([
  { split: "tuning", cases: [...probes, ...tuning] },
  { split: "held out", cases: heldOut },
])("keeps useful results near the top ($split)", ({ cases }) => {
  const positions = ranks(searchReference, cases);
  expect(positions.filter(r => r === 1).length / cases.length).toBeGreaterThanOrEqual(0.20);
  expect(positions.filter(r => r > 0 && r <= 3).length / cases.length).toBeGreaterThanOrEqual(0.48);
  expect(positions.reduce((sum, r) => sum + (r ? 1 / r : 0), 0) / cases.length).toBeGreaterThanOrEqual(0.41);
});

it("finds the discovery probes in the first three hits", () => {
  const positions = ranks(searchReference, probes);
  expect(probes.filter((_, i) => (positions[i] || Infinity) > 3)).toEqual([]);
});

it("preserves page ranks with 5,000 functions mentioning query terms", async () => {
  const cases = [...probes, ...tuning, ...heldOut];
  const baseline = ranks(searchReference, cases);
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
    expect(ranks(reference.searchReference, cases)).toEqual(baseline);
  });
});
