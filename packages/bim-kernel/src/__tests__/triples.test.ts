import { forEachTriple, someTriple } from "../triples";

const seen = (flat: Iterable<number>) => {
  const out: number[][] = [];
  forEachTriple(flat, (a, b, c) => out.push([a, b, c]));
  return out;
};

it("visits flat numbers three at a time in order, without an incomplete last group", () => {
  expect(seen(new Float32Array([0, 0, 1, 2, 0, 3]))).toEqual([[0, 0, 1], [2, 0, 3]]);
  expect(seen([1, 2, 3, 4, 5])).toEqual([[1, 2, 3]]);
  expect(seen([])).toEqual([]);
});

it("stops at the first three that pass", () => {
  const visited: number[] = [];
  expect(someTriple([1, 2, 3, 4, 5, 6, 7, 8, 9], (a) => { visited.push(a); return a === 4; })).toBe(true);
  expect(visited).toEqual([1, 4]);
  expect(someTriple([1, 2, 3], () => false)).toBe(false);
});
