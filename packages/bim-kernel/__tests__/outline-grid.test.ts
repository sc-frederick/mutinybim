import { OutlineGrid } from "../src/outline-grid";
import type { Vec2 } from "../src/types";

const square = (name: string, size: number, x = 0) => ({
  name, outline: [{ x, y: 0 }, { x: x + size, y: 0 }, { x: x + size, y: size }, { x, y: size }],
});
const inBox = (outline: readonly Vec2[], p: Vec2) =>
  p.x >= Math.min(...outline.map((q) => q.x)) && p.x <= Math.max(...outline.map((q) => q.x)) &&
  p.y >= Math.min(...outline.map((q) => q.y)) && p.y <= Math.max(...outline.map((q) => q.y));

// At a cell size of 10, a 1000-wide square is broad and a 20-wide one is nearby.
test("finds the newest outline over a point, whether it is broad or nearby", () => {
  const grid = new OutlineGrid(10, inBox, [square("old", 20), square("paper", 1000), square("label", 20, 100)]);
  expect(grid.lastAt({ x: 5, y: 5 })?.name).toBe("paper");
  expect(grid.lastAt({ x: 105, y: 5 })?.name).toBe("label");
  expect(grid.lastAt({ x: 500, y: 5 })?.name).toBe("paper");
  expect(grid.lastAt({ x: -5, y: 5 })).toBeUndefined();
});

test("lists nearby outlines before broad ones, each oldest first", () => {
  const grid = new OutlineGrid(10, inBox, [square("paper", 1000), square("a", 20), square("roof", 900), square("b", 20)]);
  expect(grid.at({ x: 5, y: 5 }).map((item) => item.name)).toEqual(["a", "b", "paper", "roof"]);
  expect(new OutlineGrid(10, inBox).lastAt({ x: 0, y: 0 })).toBeUndefined();
});
