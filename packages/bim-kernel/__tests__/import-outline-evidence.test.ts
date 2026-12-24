/** @jest-environment node */
import { statedOutlineBlock } from "../src/import/footing-block";
import type { ImportProduct } from "../src/import/types";
import { signedPolygonArea } from "../src/placement/area-pieces";

const drawn = [[0, 0], [1000, 0], [1000, 1000], [500, 500], [0, 1000]] as const;
const points = (pts: readonly (readonly [number, number])[]) => pts.map(([x, y]) => ({ x, y, z: 0 }));
const base = points(drawn);
const product: ImportProduct = {
  sourceId: "1", entity: "IfcFooting", predefinedType: null, objectType: null, name: null, longName: null,
  tag: null, storeyId: null, typeId: null, typeName: null, hostId: null, groupIds: [],
  geometry: { extrusions: [{ base, along: { x: 0, y: 0, z: 500 } }], bounds: null, unread: null },
  placement: { origin: base[0]!, xAxis: { x: 1, y: 0, z: 0 }, zAxis: { x: 0, y: 0, z: 1 }, bounds: null },
  properties: {}, overall: { width: null, height: null }, material: null, ports: [],
};

it("keeps a differently placed notch linked even with the same corners and area", () => {
  const changed = [drawn[0], drawn[3], drawn[1], drawn[2], drawn[4]];
  expect(signedPolygonArea(points(changed))).toBe(signedPolygonArea(base));
  expect(statedOutlineBlock(product, changed, () => 0)).toMatchObject({ reason: expect.stringMatching(/order differ/) });
});

it("accepts the same boundary in either direction with a different first corner", () => {
  const cycle = [...drawn.slice(2), ...drawn.slice(0, 2)];
  for (const ring of [cycle, [...cycle].reverse()]) {
    expect(statedOutlineBlock(product, ring, () => 0)).toMatchObject({ block: { depthMm: 500 } });
  }
});

it("reads the stated outline from JSON text or a list, and refuses anything that isn't 3 to 200 [x, y] corners", () => {
  expect(statedOutlineBlock(product, JSON.stringify(drawn), () => 0)).toMatchObject({ block: { outline: drawn.map(([x, y]) => ({ x, y })) } });
  expect(statedOutlineBlock(product, "not json", () => 0)).toEqual({ reason: "the outline it states is not valid JSON" });
  const triangle = [[0, 0], [1000, 0], [0, 1000]];
  const tooMany = Array.from({ length: 201 }, (_, i) => [i, i * i]);
  for (const stated of [null, "{}", "[]", triangle.slice(1), [...triangle, [1]], [...triangle, [1, 2, 3]], [...triangle, ["1", 2]], [...triangle, [NaN, 2]], [...triangle, [1, Infinity]], tooMany]) {
    expect(statedOutlineBlock(product, stated, () => 0)).toEqual({ reason: "the outline it states is not a list of 3 to 200 [x, y] corners" });
  }
});
