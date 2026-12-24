import { cleanPolygon, clipSegmentToPolygon, triangulateSimplePolygon } from "../src/drawing/polygon-clip";
import type { Primitive } from "../src/drawing/sheet";
import { textUnderColour } from "../src/drawing/text-over-colour";

describe("walks round a polygon", () => {
  it("starts cutting triangles at the first corner", () => {
    const [a, b, c, d] = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }];
    expect(triangulateSimplePolygon([a, b, c, d])).toEqual([[d, a, b], [b, c, d]]);
  });

  it("counts a corner the ring passes twice as two corners, so it blocks the triangles that touch it", () => {
    // A square with a square hole, joined to it by a bridge from `outer` to `inner` and back.
    const outer = { x: 0, y: 0 };
    const inner = { x: 3, y: 3 };
    const ring = [
      outer, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 },
      outer, inner, { x: 3, y: 6 }, { x: 6, y: 6 }, { x: 6, y: 3 }, inner,
    ];
    expect(triangulateSimplePolygon(ring, true)).toEqual([]);
  });

  it("drops every closing point that repeats the start", () => {
    const start = { x: 0, y: 0 };
    expect(cleanPolygon([start, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 0.6 }, { x: 0, y: 0 }], 0.5)).toEqual([
      start, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 0.6 },
    ]);
    expect(cleanPolygon([start, { x: 0.1, y: 0 }], 0.5)).toEqual([start]);
    expect(cleanPolygon([], 0.5)).toEqual([]);
  });

  it("keeps the last visible stretch of a line that leaves and re-enters", () => {
    const u = [{ x: 0, y: 0 }, { x: 30, y: 0 }, { x: 30, y: 20 }, { x: 20, y: 20 }, { x: 20, y: 10 }, { x: 10, y: 10 }, { x: 10, y: 20 }, { x: 0, y: 20 }];
    expect(clipSegmentToPolygon({ x: 0, y: 15 }, { x: 40, y: 15 }, u)).toEqual([
      [{ x: 0, y: 15 }, { x: 10, y: 15 }],
      [{ x: 20, y: 15 }, { x: 30, y: 15 }],
    ]);
  });
});

it("moves text out from under a colour unless a later mask already hides it", () => {
  const box = [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 20 }, { x: 0, y: 20 }];
  const text = (label: string): Primitive => ({ kind: "text", at: { x: 10, y: 10 }, text: label, size: 2, anchor: "middle" });
  const mask: Primitive = { kind: "fill", points: box, grey: 1 };
  const [hidden, shown, past] = [text("A"), text("B"), text("C")];
  const colour: Primitive = { kind: "fill", points: box, grey: 0.5, color: "#00ff00" };
  expect([...textUnderColour([hidden, mask, shown, past], 3, [colour])]).toEqual([shown]);
  expect(textUnderColour([shown], 1, [{ kind: "fill", points: box, grey: 0.5 }]).size).toBe(0);
});
