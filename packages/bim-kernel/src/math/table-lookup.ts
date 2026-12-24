/**
 * Generic 1D and 2D piecewise-linear lookup tables (`TableLookup`).
 *
 * Trade-neutral numerical primitive shared across engineering add-ons:
 * demand curves, intensity-duration-frequency (IDF) curves, head-vs-capacity
 * curves, equipment performance maps, and cost escalation tables.
 */

export interface LookupPoint {
  readonly x: number;
  readonly y: number;
}

export type TableOutOfRange = "clamp" | "extrapolate" | "null";

export interface TableLookupOptions {
  /** Behaviour when the query falls outside `[min, max]`. Default: `"clamp"`. */
  readonly outOfRange?: TableOutOfRange;
}

export interface Table1DResult {
  readonly value: number;
  readonly clamped: boolean;
  readonly extrapolated: boolean;
}

export interface Table2DColumn {
  /** Independent key for this curve (for example return period, speed, or ambient temperature). */
  readonly key: number;
  /** Monotonic `(x, y)` pairs sorted by `x` ascending. */
  readonly points: readonly LookupPoint[];
}

/**
 * Evaluates a sorted 1D piecewise-linear table at `x`.
 * Returns `null` when the table is empty, `x` is non-finite, or `outOfRange === "null"` and `x` is out of bounds.
 */
export function lookupTable1D(
  points: readonly LookupPoint[],
  x: number,
  options: TableLookupOptions = {},
): Table1DResult | null {
  if (!Number.isFinite(x)) return null;
  const sorted = isSortedAsc(points) ? points : [...points].sort((a, b) => a.x - b.x);
  const [first, second] = sorted;
  const beforeLast = sorted.at(-2);
  const last = sorted.at(-1);
  if (first === undefined || last === undefined) return null;
  const mode = options.outOfRange ?? "clamp";

  if (second === undefined || beforeLast === undefined) {
    if (x === first.x) return { value: first.y, clamped: false, extrapolated: false };
    if (mode === "null") return null;
    return { value: first.y, clamped: true, extrapolated: false };
  }

  if (x <= first.x) {
    if (x === first.x) return { value: first.y, clamped: false, extrapolated: false };
    if (mode === "null") return null;
    if (mode === "extrapolate") {
      const dx = second.x - first.x;
      const value = dx === 0 ? first.y : first.y + ((x - first.x) / dx) * (second.y - first.y);
      return { value, clamped: false, extrapolated: true };
    }
    return { value: first.y, clamped: true, extrapolated: false };
  }

  if (x >= last.x) {
    if (x === last.x) return { value: last.y, clamped: false, extrapolated: false };
    if (mode === "null") return null;
    if (mode === "extrapolate") {
      const dx = last.x - beforeLast.x;
      const value = dx === 0 ? last.y : last.y + ((x - last.x) / dx) * (last.y - beforeLast.y);
      return { value, clamped: false, extrapolated: true };
    }
    return { value: last.y, clamped: true, extrapolated: false };
  }

  // Binary search for the bracketing points a = sorted[lo] and b = sorted[hi], with a.x <= x <= b.x.
  let lo = 0;
  let hi = sorted.length - 1;
  let a = first;
  let b = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const point = sorted[mid]!;
    if (point.x <= x) {
      lo = mid;
      a = point;
    } else {
      hi = mid;
      b = point;
    }
  }
  const dx = b.x - a.x;
  const value = dx === 0 ? a.y : a.y + ((x - a.x) / dx) * (b.y - a.y);
  return { value, clamped: false, extrapolated: false };
}

/**
 * Evaluates a 2D family of 1D curves `(key, x) -> y` via bilinear interpolation:
 * evaluates each bracketing curve at `x`, then linearly interpolates across `key`.
 */
export function lookupTable2D(
  curves: readonly Table2DColumn[],
  key: number,
  x: number,
  options: TableLookupOptions = {},
): Table1DResult | null {
  if (!Number.isFinite(key) || !Number.isFinite(x)) return null;
  const sorted = [...curves].sort((a, b) => a.key - b.key);
  const [first, second] = sorted;
  const beforeLast = sorted.at(-2);
  const last = sorted.at(-1);
  if (first === undefined || last === undefined) return null;
  const mode = options.outOfRange ?? "clamp";

  if (second === undefined || beforeLast === undefined) {
    const hit = lookupTable1D(first.points, x, options);
    if (!hit) return null;
    if (key === first.key) return hit;
    if (mode === "null") return null;
    return { value: hit.value, clamped: true, extrapolated: hit.extrapolated };
  }

  let cLo = first;
  let cHi = last;
  let keyClamped = false;
  let keyExtrapolated = false;

  if (key <= first.key) {
    if (key < first.key) {
      if (mode === "null") return null;
      if (mode === "extrapolate") {
        cHi = second;
        keyExtrapolated = true;
      } else {
        const hit = lookupTable1D(first.points, x, options);
        return hit ? { value: hit.value, clamped: true, extrapolated: hit.extrapolated } : null;
      }
    } else {
      return lookupTable1D(first.points, x, options);
    }
  } else if (key >= last.key) {
    if (key > last.key) {
      if (mode === "null") return null;
      if (mode === "extrapolate") {
        cLo = beforeLast;
        keyExtrapolated = true;
      } else {
        const hit = lookupTable1D(last.points, x, options);
        return hit ? { value: hit.value, clamped: true, extrapolated: hit.extrapolated } : null;
      }
    } else {
      return lookupTable1D(last.points, x, options);
    }
  } else {
    let lo = 0;
    let hi = sorted.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      const curve = sorted[mid]!;
      if (curve.key <= key) {
        lo = mid;
        cLo = curve;
      } else {
        hi = mid;
        cHi = curve;
      }
    }
  }

  const rLo = lookupTable1D(cLo.points, x, options);
  const rHi = lookupTable1D(cHi.points, x, options);
  if (!rLo || !rHi) return null;
  const dk = cHi.key - cLo.key;
  const t = dk === 0 ? 0 : (key - cLo.key) / dk;
  const value = rLo.value + t * (rHi.value - rLo.value);
  return {
    value,
    clamped: keyClamped || rLo.clamped || rHi.clamped,
    extrapolated: keyExtrapolated || rLo.extrapolated || rHi.extrapolated,
  };
}

function isSortedAsc(points: readonly LookupPoint[]): boolean {
  let previousX = -Infinity;
  for (const { x } of points) {
    if (x < previousX) return false;
    previousX = x;
  }
  return true;
}
