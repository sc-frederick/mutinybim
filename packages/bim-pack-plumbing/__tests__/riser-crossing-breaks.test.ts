/**
 * @jest-environment node
 *
 * Where riser pipes cross, the lesser pipe breaks and the other runs through.
 */
import type { OneLineItem, Pen, Vec2 } from "@permitzip/bim-kernel";
import { applyRiserCrossingBreaks, orthogonalLeaderPoints } from "../src/diagrams/crossing-breaks";

const pipe = (id: string, a: Vec2, b: Vec2, weight: Pen = "medium"): OneLineItem => ({ shape: "line", points: [a, b], weight, nodeId: `pipe:${id}` });
const across = (id: string, y: number, weight?: Pen) => pipe(id, { x: 0, y }, { x: 40, y }, weight);
const up = (id: string, x: number, weight?: Pen) => pipe(id, { x, y: 0 }, { x, y: 40 }, weight);
const piecesOf = (items: readonly OneLineItem[], id: string) => items.flatMap((it) => (it.shape === "line" && it.nodeId === `pipe:${id}` ? [it.points] : []));

describe("riser crossing breaks", () => {
  it("breaks one pipe at every pipe it crosses, whichever is drawn first", () => {
    const gaps = [
      [{ x: 20, y: 0 }, { x: 20, y: 8.7 }],
      [{ x: 20, y: 11.3 }, { x: 20, y: 28.7 }],
      [{ x: 20, y: 31.3 }, { x: 20, y: 40 }],
    ];
    for (const items of [[across("a", 10), up("v", 20), across("b", 30)], [up("v", 20), across("b", 30), across("a", 10)]]) {
      const out = applyRiserCrossingBreaks(items);
      expect(piecesOf(out, "v")).toEqual(gaps);
      expect(piecesOf(out, "a")).toHaveLength(1);
      expect(piecesOf(out, "b")).toHaveLength(1);
    }
  });

  it("breaks the later pipe when neither outranks the other", () => {
    const out = applyRiserCrossingBreaks([pipe("one", { x: 0, y: 0 }, { x: 40, y: 40 }), pipe("two", { x: 0, y: 40 }, { x: 40, y: 0 })]);
    expect(piecesOf(out, "one")).toHaveLength(1);
    expect(piecesOf(out, "two")).toHaveLength(2);
  });

  it("keeps each node's item range on its own pieces", () => {
    const ranges: Record<string, readonly [number, number]> = { v: [0, 1], a: [1, 2] };
    applyRiserCrossingBreaks([up("v", 20), across("a", 10)], 2.6, ranges);
    expect(ranges).toEqual({ v: [0, 2], a: [2, 3] });
  });
});

describe("leaders", () => {
  it("runs straight out and down to a target ahead of the text, and around one beneath it", () => {
    const box = { minX: 0, maxX: 20, midY: 10 };
    expect(orthogonalLeaderPoints(box, { x: 40, y: 0 })).toEqual([{ x: 20.3, y: 10 }, { x: 40, y: 10 }, { x: 40, y: 0 }]);
    expect(orthogonalLeaderPoints(box, { x: 15, y: 0 })).toEqual([{ x: 20.3, y: 10 }, { x: 22.7, y: 10 }, { x: 22.7, y: 0 }, { x: 15, y: 0 }]);
  });
});
