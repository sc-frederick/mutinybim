import { simplifyArea } from "../src/placement/simplify-area";

const LIMITS = { maxPoints: 200, toleranceMm: 1, areaShare: 0.01 };
const SQUARE = [{ x: 0, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 1000 }, { x: 0, y: 1000 }];

describe("simplifyArea", () => {
  it("takes out corners on straight sides, the closing side too, and a repeated corner", () => {
    const outline = [{ x: 0, y: 0 }, { x: 500, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 0 }, { x: 1000, y: 1000 }, { x: 0, y: 1000 }, { x: 0, y: 400 }];
    expect(simplifyArea(outline, [], LIMITS)).toEqual({ outline: SQUARE, holes: [], deviationMm: 0, areaShare: 0 });
  });

  it("uses the smallest step that brings every ring under the most corners allowed", () => {
    const bump = [{ x: 0, y: 0 }, { x: 500, y: 0.3 }, { x: 1000, y: 0 }, { x: 1000, y: 1000 }, { x: 0, y: 1000 }];
    const hole = [{ x: 200, y: 200 }, { x: 400, y: 200 }, { x: 400, y: 400 }];
    expect(simplifyArea(bump, [hole], LIMITS)?.outline).toEqual(bump);
    expect(simplifyArea(bump, [hole], { ...LIMITS, maxPoints: 4 })).toMatchObject({ outline: SQUARE, holes: [hole], deviationMm: 0.3 });
  });

  it("refuses when the corners that must go lie past the tolerance", () => {
    const bump = [{ x: 0, y: 0 }, { x: 500, y: -3 }, { x: 1000, y: 0 }, { x: 1000, y: 1000 }, { x: 0, y: 1000 }];
    expect(simplifyArea(bump, [], { ...LIMITS, maxPoints: 4 })).toBeNull();
  });
});
