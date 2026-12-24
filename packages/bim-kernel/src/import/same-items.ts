/** Whether two lists are the same length and each pair, in order, is `equal`. Stops at the first difference. */
export function sameItems<A, B>(a: readonly A[], b: readonly B[], equal: (x: A, y: B) => boolean): boolean {
  const right = b.values();
  for (const x of a) {
    const y = right.next();
    if (y.done || !equal(x, y.value)) return false;
  }
  return right.next().done === true;
}
