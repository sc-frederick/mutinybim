// Walking a mesh's flat numbers three at a time, x, y, z or a triangle's three
// vertex numbers, with nothing allocated per step. Numbers left over at the
// end are not visited.

/** Whether `test` holds for any three. Stops at the first that does. */
export function someTriple(flat: Iterable<number>, test: (a: number, b: number, c: number) => boolean): boolean {
  let a = 0, b = 0, at = 0;
  for (const n of flat) {
    if (at === 0) a = n;
    else if (at === 1) b = n;
    else if (test(a, b, n)) return true;
    at = (at + 1) % 3;
  }
  return false;
}

export function forEachTriple(flat: Iterable<number>, visit: (a: number, b: number, c: number) => void): void {
  someTriple(flat, (a, b, c) => {
    visit(a, b, c);
    return false;
  });
}
