/**
 * @jest-environment node
 *
 * Simple-polygon rules and the exact union behind footing outlines and the footing join.
 */
import { computeButt } from "../src/footing-butt";
import { stepsProblem, outlineProblem, outlineText, readFootingOutline, readFootingSteps, FOOTING_OUTLINE_KEY, FOOTING_STEPS_KEY } from "../src/footing-outline";

const rect = (x0: number, y0: number, x1: number, y1: number) => [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }];

describe("outline validation", () => {
  it("accepts rectangles, an L and a concave U", () => {
    expect(outlineProblem(rect(0, 0, 10, 5))).toBeNull();
    expect(outlineProblem([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 4 }, { x: 4, y: 4 }, { x: 4, y: 10 }, { x: 0, y: 10 }])).toBeNull();
    expect(outlineProblem([{ x: 0, y: 0 }, { x: 9, y: 0 }, { x: 9, y: 9 }, { x: 6, y: 9 }, { x: 6, y: 3 }, { x: 3, y: 3 }, { x: 3, y: 9 }, { x: 0, y: 9 }])).toBeNull();
  });
  it.each([
    ["two corners", [{ x: 0, y: 0 }, { x: 1, y: 1 }], /at least 3/],
    ["a repeated corner", [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }, { x: 0, y: 0 }], /same point/],
    ["zero area (collinear)", [{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 9, y: 0 }], /no area|fold back|touch/],
    ["a bow tie", [{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 10, y: 0 }, { x: 0, y: 10 }], /cross/],
    ["a non-number", [{ x: 0, y: 0 }, { x: Number.NaN, y: 0 }, { x: 5, y: 5 }], /not a number/],
    ["a vertex on another edge", [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 5, y: 0 }, { x: 0, y: 10 }], /touch|cross/],
    ["an edge folded back", [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 5 }], /fold back|touch/],
  ])("rejects %s", (_n, pts, re) => expect(outlineProblem(pts)).toMatch(re));
  it("reads stored text and says why a stored outline is unusable", () => {
    expect(readFootingOutline({})).toEqual({ kind: "none" });
    expect(readFootingOutline({ [FOOTING_OUTLINE_KEY]: outlineText(rect(0, 0, 4, 2)) })).toMatchObject({ kind: "ok" });
    expect(readFootingOutline({ [FOOTING_OUTLINE_KEY]: "{" })).toMatchObject({ kind: "invalid" });
    expect(readFootingOutline({ [FOOTING_OUTLINE_KEY]: "[[0,0],[1,1],[2,2]]" })).toMatchObject({ kind: "invalid", reason: expect.stringMatching(/no area|fold back|touch/) });
    expect(() => outlineText([{ x: 0, y: 0 }, { x: 1, y: 1 }])).toThrow(/can't be used/);
  });
  it("tells corners of the wrong shape from corners that can't be used", () => {
    for (const bad of ["null", "{}", "[[0,0],[1]]", "[[0,0],[1,1,1]]", '[[0,0],[1,"1"]]', "[[0,0],null]"]) {
      expect(readFootingOutline({ [FOOTING_OUTLINE_KEY]: bad })).toEqual({ kind: "invalid", reason: "the stored outline is not a list of [x, y] corners" });
    }
    // Too large for a number: still a corner, and the outline check says what is wrong with it.
    expect(readFootingOutline({ [FOOTING_OUTLINE_KEY]: "[[0,0],[1e999,0],[5,5]]" })).toMatchObject({ kind: "invalid", reason: expect.stringMatching(/not a number/) });
  });
  it("reads stored steps, with fields it doesn't know, and refuses ones of the wrong shape", () => {
    const step = (thicknessMm: unknown, x1: number, more = {}) => ({ thicknessMm, outlines: [[[0, 0], [x1, 0], [x1, 1000], [0, 1000]]], ...more });
    const read = (steps: unknown) => readFootingSteps({ [FOOTING_STEPS_KEY]: JSON.stringify(steps) });
    expect(read([step(300, 2000, { note: "poured first" }), step(600, 900)])).toEqual({ kind: "ok", steps: [{ thicknessMm: 300, outlines: [rect(0, 0, 2000, 1000)] }, { thicknessMm: 600, outlines: [rect(0, 0, 900, 1000)] }] });
    for (const bad of [null, {}, [null], [step("300", 2000)], [{ thicknessMm: 300 }], [{ thicknessMm: 300, outlines: [[[0]]] }]]) {
      expect(read(bad)).toEqual({ kind: "invalid", reason: "the stored steps are not a list of { thicknessMm, outlines }" });
    }
    expect(read([step(300, 2000)])).toMatchObject({ kind: "invalid", reason: expect.stringMatching(/at least two depths/) });
  });
});

describe("strip concrete clipped at the physical pad faces", () => {
  const strip = { outline: rect(0, 0, 1000, 1000), topMm: 0, thicknessMm: 1000, stepped: false };
  const a = { ...strip, id: "A", exists: true, outline: rect(0, 0, 600, 1000), thicknessMm: 200 };
  const b = { ...strip, id: "B", exists: true, outline: rect(400, 0, 1000, 1000), thicknessMm: 600 };
  it("subtracts the union once at every depth, independent of pad order", () => {
    for (const pads of [[a, b], [b, a]]) {
      // Remaining concrete: 400 x 1000 x 400 below A plus a full 400 mm bottom.
      expect(computeButt({ strip, pads, tolMm: 0 }).volumeMm3).toBe(560_000_000);
    }
  });
  it("leaves 50 mm of strip above a lower pad even at the tolerance limit", () => {
    const low = { ...a, outline: rect(0, 0, 500, 1000), topMm: -50, thicknessMm: 1000 };
    const far = { ...b, outline: rect(1200, 0, 2000, 1000) };
    const result = computeButt({ strip, pads: [low, far], tolMm: 50 });
    expect(result).toMatchObject({ volumeMm3: 525_000_000, areaMm2: 1_000_000, active: ["A"], inactive: [{ id: "B" }] });
  });
});

it("rejects a deep rectangle bridging a notch even when all its corners are supported", () => {
  const u = [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 1000 }, { x: 700, y: 1000 },
    { x: 700, y: 500 }, { x: 300, y: 500 }, { x: 300, y: 1000 }, { x: 0, y: 1000 }];
  expect(stepsProblem([
    { thicknessMm: 200, outlines: [u] },
    { thicknessMm: 400, outlines: [rect(150, 600, 850, 900)] },
  ])).toMatch(/outside the shallower/);
});
