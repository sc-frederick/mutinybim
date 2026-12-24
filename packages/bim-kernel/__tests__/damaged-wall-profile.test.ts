/** @jest-environment node */
// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_SETTINGS, measureElement, readModelSnapshot } from "../src";

/** A 1200 mm wall, 900 high and 100 thick, opened from a file with this stored profile. */
function measured(bodyProfile: unknown) {
  const wall = { id: "w", kind: "wall", version: 1, start: { x: 0, y: 0 }, end: { x: 1200, y: 0 }, height: 900, thickness: 100, bodyProfile };
  const model = readModelSnapshot(JSON.stringify({ modelId: "m", revision: 1, elements: { w: wall }, connections: [], settings: DEFAULT_SETTINGS }), "a test file");
  return measureElement(model.elements, model.elements["w"]!)?.values;
}

it("counts a wall with a damaged first station but gives it no area or volume", () => {
  const quantities = measured([0, { atMm: 1200, baseMm: 0, topMm: 900 }]);
  expect(quantities).toEqual({ "qto.length": 1.2, "qto.count": 1 });
});

it.each([[false], [0], [[]], [null], [undefined]])("measures a wall whose stored profile is %j as a flat one", (profile) => {
  const quantities = measured(profile);
  expect(Object.keys(quantities ?? {})).toHaveLength(5);
  expect(quantities?.["qto.length"]).toBe(1.2);
  expect(quantities?.["qto.volume"]).toBeCloseTo(0.108);
});
