import { closedEdges, consecutivePairs, isNonEmpty, last, polylineEdges, ringNeighbours } from "../sequences";

// Each helper replaces index arithmetic, so each is checked against it.
const lists = [[], [7], [7, 0], [7, 0, 9], [4, 4, 4, 1, 0]];

describe("sequences", () => {
  test.each(lists.map((items) => [items]))("closedEdges matches the wrapped index on %j", (items) => {
    expect(closedEdges(items)).toEqual(items.map((item, i) => [item, items[(i + 1) % items.length]]));
  });

  test.each(lists.map((items) => [items]))("consecutivePairs matches the next index on %j", (items) => {
    expect(consecutivePairs(items)).toEqual(items.slice(1).map((item, i) => [items[i], item]));
  });

  test.each(lists.map((items) => [items]))("ringNeighbours matches both wrapped indexes on %j", (items) => {
    const n = items.length;
    expect(ringNeighbours(items)).toEqual(items.map((item, i) => [items[(i - 1 + n) % n], item, items[(i + 1) % n]]));
  });

  test("polylineEdges adds the closing edge only to a closed line", () => {
    expect(polylineEdges(["a", "b", "c"], false)).toEqual([["a", "b"], ["b", "c"]]);
    expect(polylineEdges(["a", "b", "c"], true)).toEqual([["a", "b"], ["b", "c"], ["c", "a"]]);
  });

  test("keeps falsy items and hands back the same objects", () => {
    expect(consecutivePairs([0, "", false])).toEqual([[0, ""], ["", false]]);
    const a = { x: 0 }, b = { x: 1 };
    expect(closedEdges([a, b])[1]?.[0]).toBe(b);
  });

  test("last reads a list known to have an item", () => {
    const items: readonly number[] = [3, 0];
    expect(isNonEmpty(items) && last(items)).toBe(0);
    expect(isNonEmpty([])).toBe(false);
  });
});
