// Walking lists of points, segments and stations without index arithmetic.
// `ring[(i + 1) % ring.length]` needs a promise that the point exists. These
// hand back the points themselves, in order, so there is nothing to promise.
// They hold no nulls or undefined: filter those out first.

/** A list the type system knows has at least one item. */
export type NonEmpty<T> = readonly [T, ...T[]];

/** Two neighbours in a list, in list order. */
export type Pair<T> = readonly [T, T];

export function isNonEmpty<T>(items: readonly T[]): items is NonEmpty<T> {
  return items.length > 0;
}

/** The last item of a list known to have one. Use `items.at(-1)` for any other list. */
export function last<T extends {}>(items: NonEmpty<T>): T {
  return items.at(-1) ?? items[0];
}

/** Each item with the one after it: [a, b, c] gives [a, b], [b, c]. Fewer than two items give none. */
export function consecutivePairs<T extends {}>(items: readonly T[]): Pair<T>[] {
  const pairs: Pair<T>[] = [];
  let previous: T | undefined;
  for (const item of items) {
    if (previous !== undefined) pairs.push([previous, item]);
    previous = item;
  }
  return pairs;
}

/**
 * The edges of a closed ring, starting at its first point and ending with the
 * edge back to it: [a, b, c] gives [a, b], [b, c], [c, a]. Edge `i` starts at
 * point `i`. One point gives a single edge from the point to itself.
 */
export function closedEdges<T extends {}>(ring: readonly T[]): Pair<T>[] {
  const edges = consecutivePairs(ring);
  const start = ring[0];
  const end = ring.at(-1);
  if (start !== undefined && end !== undefined) edges.push([end, start]);
  return edges;
}

/** The edges of a line that may or may not close back to its start. */
export function polylineEdges<T extends {}>(points: readonly T[], closed: boolean): Pair<T>[] {
  return closed ? closedEdges(points) : consecutivePairs(points);
}

/**
 * Each point of a closed ring between its neighbours: [a, b, c] gives
 * [c, a, b], [a, b, c], [b, c, a]. Entry `i` is centred on point `i`.
 */
export function ringNeighbours<T extends {}>(ring: readonly T[]): (readonly [before: T, point: T, after: T])[] {
  const corners: (readonly [T, T, T])[] = [];
  let before = ring.at(-1);
  for (const [point, after] of closedEdges(ring)) {
    if (before !== undefined) corners.push([before, point, after]);
    before = point;
  }
  return corners;
}
