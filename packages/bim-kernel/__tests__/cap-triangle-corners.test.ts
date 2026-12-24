/** @jest-environment node */
// SPDX-License-Identifier: Apache-2.0
import { triangleCorners2, triangulatePolygon2 } from "../src/drawing/cap-triangles";

const L = [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 3 }, { x: 0, y: 3 }];

it.each([
  ["an L", L],
  ["a clockwise L", [...L].reverse()],
  ["a triangle", L.slice(0, 3)],
  ["a line", L.slice(0, 2)],
  ["nothing", []],
])("gives the points the index triples name, for %s", (_, ring) => {
  const corners = triangleCorners2(ring);
  expect(corners).toHaveLength(Math.max(0, ring.length - 2) * 3);
  expect(corners.map((p) => ring.indexOf(p))).toEqual(triangulatePolygon2(ring));
});
