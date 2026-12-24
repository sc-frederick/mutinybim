import { z } from "zod";
import { lookupTable1D, type LookupPoint } from "../math/table-lookup";
import { isNonEmpty, last, type NonEmpty } from "../sequences";
import { hasLength } from "./fixed-length";

/**
 * Shared trade-neutral equipment performance curves (`table_lookup`,
 * `table_lookup_nd`, `quadratic`, `cubic`, `biquadratic`).
 *
 * Used across engineering add-ons for head-vs-flow maps, capacity/efficiency
 * surfaces, power curves, and simulation table compilation without coupling
 * the kernel to any single building discipline.
 */

export type CurveInterpolationMethod = "linear" | "cubic";
export type CurveExtrapolationMethod = "clamp" | "linear";

export const lookupPointSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
  })
  .strict();

export const tableAxisSchema = z
  .object({
    variable: z.string().trim().min(1).max(64),
    unit: z.string().trim().min(1).max(32).optional(),
    values: z.array(z.number().finite()).min(1).max(256),
    interpolation: z.enum(["linear", "cubic"]).optional(),
    extrapolation: z.enum(["clamp", "linear"]).optional(),
  })
  .strict();

export type PerformanceCurveAxis = z.infer<typeof tableAxisSchema>;

export const lookupPerformanceCurve1DSchema = z
  .object({
    kind: z.literal("table_lookup"),
    independentVar: z.string().trim().min(1).max(64),
    independentUnit: z.string().trim().min(1).max(32).optional(),
    dependentVar: z.string().trim().min(1).max(64),
    dependentUnit: z.string().trim().min(1).max(32).optional(),
    interpolation: z.enum(["linear", "cubic"]).optional(),
    extrapolation: z.enum(["clamp", "linear"]).optional(),
    points: z.array(lookupPointSchema).min(1).max(512),
    minX: z.number().finite().optional(),
    maxX: z.number().finite().optional(),
    minY: z.number().finite().optional(),
    maxY: z.number().finite().optional(),
  })
  .strict();

export const lookupPerformanceCurveNDSchema = z
  .object({
    kind: z.literal("table_lookup_nd"),
    axes: z.array(tableAxisSchema).min(1).max(4),
    dependentVar: z.string().trim().min(1).max(64),
    dependentUnit: z.string().trim().min(1).max(32).optional(),
    /** Row-major flattened table values: length must equal product of axis lengths. */
    values: z.array(z.number().finite()).min(1).max(8192),
    minY: z.number().finite().optional(),
    maxY: z.number().finite().optional(),
  })
  .strict();

export const quadraticPerformanceCurveSchema = z
  .object({
    kind: z.literal("quadratic"),
    independentVar: z.string().trim().min(1).max(64),
    independentUnit: z.string().trim().min(1).max(32).optional(),
    dependentVar: z.string().trim().min(1).max(64),
    dependentUnit: z.string().trim().min(1).max(32).optional(),
    /** `[c0, c1, c2]` evaluating `c0 + c1*x + c2*x^2`. */
    coefficients: z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]),
    minX: z.number().finite().optional(),
    maxX: z.number().finite().optional(),
    minY: z.number().finite().optional(),
    maxY: z.number().finite().optional(),
  })
  .strict();

export const cubicPerformanceCurveSchema = z
  .object({
    kind: z.literal("cubic"),
    independentVar: z.string().trim().min(1).max(64),
    independentUnit: z.string().trim().min(1).max(32).optional(),
    dependentVar: z.string().trim().min(1).max(64),
    dependentUnit: z.string().trim().min(1).max(32).optional(),
    /** `[c0, c1, c2, c3]` evaluating `c0 + c1*x + c2*x^2 + c3*x^3`. */
    coefficients: z.tuple([
      z.number().finite(),
      z.number().finite(),
      z.number().finite(),
      z.number().finite(),
    ]),
    minX: z.number().finite().optional(),
    maxX: z.number().finite().optional(),
    minY: z.number().finite().optional(),
    maxY: z.number().finite().optional(),
  })
  .strict();

export const biquadraticPerformanceCurveSchema = z
  .object({
    kind: z.literal("biquadratic"),
    independentVars: z.tuple([z.string().trim().min(1).max(64), z.string().trim().min(1).max(64)]),
    independentUnits: z.tuple([z.string().trim().min(1).max(32).optional(), z.string().trim().min(1).max(32).optional()]).optional(),
    dependentVar: z.string().trim().min(1).max(64),
    dependentUnit: z.string().trim().min(1).max(32).optional(),
    /** `[c1, c2, c3, c4, c5, c6]` evaluating `c1 + c2*x + c3*x^2 + c4*y + c5*y^2 + c6*x*y`. */
    coefficients: z.tuple([
      z.number().finite(),
      z.number().finite(),
      z.number().finite(),
      z.number().finite(),
      z.number().finite(),
      z.number().finite(),
    ]),
    minX: z.number().finite().optional(),
    maxX: z.number().finite().optional(),
    minY: z.number().finite().optional(),
    maxY: z.number().finite().optional(),
    minOut: z.number().finite().optional(),
    maxOut: z.number().finite().optional(),
  })
  .strict();

export const performanceCurveSchema = z.discriminatedUnion("kind", [
  lookupPerformanceCurve1DSchema,
  lookupPerformanceCurveNDSchema,
  quadraticPerformanceCurveSchema,
  cubicPerformanceCurveSchema,
  biquadraticPerformanceCurveSchema,
]);

export type LookupPerformanceCurve1D = z.infer<typeof lookupPerformanceCurve1DSchema>;
export type LookupPerformanceCurveND = z.infer<typeof lookupPerformanceCurveNDSchema>;
export type QuadraticPerformanceCurve = z.infer<typeof quadraticPerformanceCurveSchema>;
export type CubicPerformanceCurve = z.infer<typeof cubicPerformanceCurveSchema>;
export type BiquadraticPerformanceCurve = z.infer<typeof biquadraticPerformanceCurveSchema>;
export type PerformanceCurve = z.infer<typeof performanceCurveSchema>;

/** Legacy alias for 1D polynomial curves (`quadratic` | `cubic`). */
export type PolynomialPerformanceCurve = QuadraticPerformanceCurve | CubicPerformanceCurve;

function clampBound(value: number, min?: number, max?: number): number {
  let out = value;
  if (min !== undefined && out < min) out = min;
  if (max !== undefined && out > max) out = max;
  return out;
}

/** Straight-line interpolation between sorted points. */
function evaluateLinear1D(
  sorted: NonEmpty<LookupPoint>,
  x: number,
  extrapolation: CurveExtrapolationMethod,
): number {
  const outOfRange = extrapolation === "linear" ? "extrapolate" : "clamp";
  return lookupTable1D(sorted, x, { outOfRange })?.value ?? sorted[0].y;
}

/** The width and slope between two neighbouring points of a lookup table. */
interface CurveInterval {
  readonly dx: number;
  readonly slope: number;
}

function curveInterval(from: LookupPoint, to: LookupPoint): CurveInterval {
  const dx = to.x - from.x;
  return { dx, slope: dx === 0 ? 0 : (to.y - from.y) / dx };
}

/** Fritsch-Carlson tangent at the point where two intervals meet. */
function monotoneTangent(before: CurveInterval, after: CurveInterval): number {
  const d0 = before.slope;
  const d1 = after.slope;
  if (d0 * d1 <= 0) return 0;
  const w1 = 2 * after.dx + before.dx;
  const w2 = after.dx + 2 * before.dx;
  return (w1 + w2) / (w1 / d0 + w2 / d1);
}

/** Monotone cubic Hermite interpolation (Fritsch-Carlson) for smooth 1D lookup tables. */
function evaluateCubic1D(
  sorted: NonEmpty<LookupPoint>,
  x: number,
  extrapolation: CurveExtrapolationMethod,
): number {
  const first = sorted[0];
  const second = sorted[1];
  const nextToLast = sorted.at(-2);
  const end = last(sorted);
  if (second === undefined || nextToLast === undefined) return first.y;
  if (sorted.length === 2) return evaluateLinear1D(sorted, x, extrapolation);
  if (x <= first.x) {
    if (extrapolation === "linear" && second.x !== first.x) {
      const slope = (second.y - first.y) / (second.x - first.x);
      return first.y + (x - first.x) * slope;
    }
    return first.y;
  }
  if (x >= end.x) {
    if (extrapolation === "linear" && end.x !== nextToLast.x) {
      const slope = (end.y - nextToLast.y) / (end.x - nextToLast.x);
      return end.y + (x - end.x) * slope;
    }
    return end.y;
  }

  // Find the two neighbouring points either side of x.
  let lo = 0;
  let hi = sorted.length - 1;
  let from = first;
  let to = end;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    const probe = sorted[mid]!;
    if (probe.x <= x) {
      lo = mid;
      from = probe;
    } else {
      hi = mid;
      to = probe;
    }
  }
  const interval = curveInterval(from, to);
  const { dx, slope } = interval;
  if (dx === 0) return from.y;
  // The curve leaves its first point and reaches its last at the slope of that end's interval.
  const before = sorted[lo - 1];
  const after = sorted[hi + 1];
  const m0 = before ? monotoneTangent(curveInterval(before, from), interval) : slope;
  const m1 = after ? monotoneTangent(interval, curveInterval(to, after)) : slope;
  const t = (x - from.x) / dx;
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  return h00 * from.y + h10 * dx * m0 + h01 * to.y + h11 * dx * m1;
}

/** Evaluates any 1D performance curve (`table_lookup`, `quadratic`, `cubic`, or 1-axis `table_lookup_nd`). */
export function evaluatePerformanceCurve1D(curve: PerformanceCurve, x: number): number | null {
  if (!Number.isFinite(x)) return null;
  if (curve.kind === "quadratic") {
    const cx = clampBound(x, curve.minX, curve.maxX);
    const [c0, c1, c2] = curve.coefficients;
    return clampBound(c0 + c1 * cx + c2 * cx * cx, curve.minY, curve.maxY);
  }
  if (curve.kind === "cubic") {
    const cx = clampBound(x, curve.minX, curve.maxX);
    const [c0, c1, c2, c3] = curve.coefficients;
    return clampBound(c0 + c1 * cx + c2 * cx * cx + c3 * cx * cx * cx, curve.minY, curve.maxY);
  }
  if (curve.kind === "table_lookup") {
    const sorted = [...curve.points].sort((a, b) => a.x - b.x);
    if (!isNonEmpty(sorted)) return null;
    const cx = clampBound(x, curve.minX, curve.maxX);
    const extrap = curve.extrapolation ?? "clamp";
    const raw = curve.interpolation === "cubic" ? evaluateCubic1D(sorted, cx, extrap) : evaluateLinear1D(sorted, cx, extrap);
    return clampBound(raw, curve.minY, curve.maxY);
  }
  if (curve.kind === "table_lookup_nd" && curve.axes.length === 1) {
    return evaluateLookupND(curve, [x]);
  }
  return null;
}

/** Recursive separable N-D interpolation over a row-major `LookupPerformanceCurveND` grid. */
function evaluateLookupND(curve: LookupPerformanceCurveND, coords: readonly number[]): number | null {
  if (curve.axes.length === 0 || coords.length !== curve.axes.length) return null;
  for (const c of coords) if (!Number.isFinite(c)) return null;

  const dims: { readonly axis: PerformanceCurveAxis; readonly at: number }[] = [];
  let expectedLen = 1;
  for (const [dim, axis] of curve.axes.entries()) {
    const at = coords[dim];
    if (at === undefined || axis.values.length === 0) return null;
    dims.push({ axis, at });
    expectedLen *= axis.values.length;
  }
  if (curve.values.length !== expectedLen) return null;

  // Reduce one axis at a time from innermost (last axis) to outermost (axis 0).
  let current: readonly number[] = curve.values;
  for (const { axis, at } of dims.reverse()) {
    const extrap = axis.extrapolation ?? "clamp";
    const next: number[] = [];
    for (let base = 0; base < current.length; base += axis.values.length) {
      const row = new Array<LookupPoint>(axis.values.length);
      let i = 0;
      for (const x of axis.values) {
        const y = current[base + i];
        if (y === undefined) return null;
        row[i++] = { x, y };
      }
      row.sort((a, b) => a.x - b.x);
      if (!isNonEmpty(row)) return null;
      next.push(axis.interpolation === "cubic" ? evaluateCubic1D(row, at, extrap) : evaluateLinear1D(row, at, extrap));
    }
    current = next;
  }
  return isNonEmpty(current) ? clampBound(current[0], curve.minY, curve.maxY) : null;
}

/** Evaluates any 2D performance curve (`biquadratic` or 2-axis `table_lookup_nd`). */
export function evaluatePerformanceCurve2D(curve: PerformanceCurve, x: number, y: number): number | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (curve.kind === "biquadratic") {
    const cx = clampBound(x, curve.minX, curve.maxX);
    const cy = clampBound(y, curve.minY, curve.maxY);
    const [c1, c2, c3, c4, c5, c6] = curve.coefficients;
    const raw = c1 + c2 * cx + c3 * cx * cx + c4 * cy + c5 * cy * cy + c6 * cx * cy;
    return clampBound(raw, curve.minOut, curve.maxOut);
  }
  if (curve.kind === "table_lookup_nd" && curve.axes.length === 2) {
    return evaluateLookupND(curve, [x, y]);
  }
  return null;
}

/**
 * Unified evaluator for all `PerformanceCurve` variants.
 * Accepts a scalar `number` for 1D curves or a coordinate tuple for 1D/2D/N-D curves.
 */
export function evaluatePerformanceCurve(
  curve: PerformanceCurve,
  input: number | readonly number[],
): number | null {
  if (typeof input === "number") {
    return evaluatePerformanceCurve1D(curve, input);
  }
  if (hasLength<readonly [number]>(input, 1)) {
    return evaluatePerformanceCurve1D(curve, ...input);
  }
  if (hasLength<readonly [number, number]>(input, 2) && curve.kind === "biquadratic") {
    return evaluatePerformanceCurve2D(curve, ...input);
  }
  if (curve.kind === "table_lookup_nd") {
    return evaluateLookupND(curve, input);
  }
  return null;
}

/** Validates mathematical & structural integrity of a `PerformanceCurve`. Returns plain-language issue strings. */
export function performanceCurveIssues(curve: PerformanceCurve): string[] {
  const issues: string[] = [];
  if (curve.kind === "table_lookup") {
    if (curve.points.length === 0) {
      issues.push("Lookup table must contain at least one point.");
    }
    const xs = new Set<number>();
    for (const p of curve.points) {
      if (xs.has(p.x)) issues.push(`Duplicate independent x value ${p.x} in lookup table.`);
      xs.add(p.x);
    }
    if (curve.minX !== undefined && curve.maxX !== undefined && curve.minX > curve.maxX) {
      issues.push("minX cannot exceed maxX.");
    }
    if (curve.minY !== undefined && curve.maxY !== undefined && curve.minY > curve.maxY) {
      issues.push("minY cannot exceed maxY.");
    }
  } else if (curve.kind === "table_lookup_nd") {
    let expected = 1;
    for (const [idx, ax] of curve.axes.entries()) {
      if (ax.values.length === 0) {
        issues.push(`Axis ${idx} (${ax.variable}) must have at least one grid coordinate.`);
        continue;
      }
      expected *= ax.values.length;
      // By index: a stored axis may hold a bare number instead of a list, and is reported below.
      for (let i = 1; i < ax.values.length; i++) {
        const previous = ax.values[i - 1];
        const value = ax.values[i];
        if (previous !== undefined && value !== undefined && value <= previous) {
          issues.push(`Axis ${idx} (${ax.variable}) values must be strictly ascending.`);
          break;
        }
      }
    }
    if (curve.values.length !== expected) {
      issues.push(`Expected ${expected} table values (product of axis lengths), got ${curve.values.length}.`);
    }
    if (curve.minY !== undefined && curve.maxY !== undefined && curve.minY > curve.maxY) {
      issues.push("minY cannot exceed maxY.");
    }
  } else if (curve.kind === "biquadratic") {
    if (curve.minX !== undefined && curve.maxX !== undefined && curve.minX > curve.maxX) {
      issues.push("minX cannot exceed maxX.");
    }
    if (curve.minY !== undefined && curve.maxY !== undefined && curve.minY > curve.maxY) {
      issues.push("minY cannot exceed maxY.");
    }
    if (curve.minOut !== undefined && curve.maxOut !== undefined && curve.minOut > curve.maxOut) {
      issues.push("minOut cannot exceed maxOut.");
    }
  } else {
    if (curve.minX !== undefined && curve.maxX !== undefined && curve.minX > curve.maxX) {
      issues.push("minX cannot exceed maxX.");
    }
    if (curve.minY !== undefined && curve.maxY !== undefined && curve.minY > curve.maxY) {
      issues.push("minY cannot exceed maxY.");
    }
  }
  return issues;
}

/**
 * Parses a JSON string or raw curve object into a validated `PerformanceCurve`.
 * Returns `null` when invalid so callers can handle absent or malformed inputs cleanly.
 */
export function parsePerformanceCurve(
  raw: unknown,
  defaults?: { readonly independentVar?: string; readonly dependentVar?: string },
): PerformanceCurve | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;

  // First try direct canonical schema parse.
  const direct = performanceCurveSchema.safeParse(rec);
  if (direct.success) return direct.data;

  // Normalize lightweight shorthand payloads (e.g. missing independentVar/dependentVar defaults).
  const indVar = typeof rec.independentVar === "string" && rec.independentVar.trim() ? rec.independentVar.trim() : defaults?.independentVar ?? "x";
  const depVar = typeof rec.dependentVar === "string" && rec.dependentVar.trim() ? rec.dependentVar.trim() : defaults?.dependentVar ?? "y";

  if (Array.isArray(rec.points)) {
    const pts: LookupPoint[] = [];
    for (const p of rec.points) {
      if (p && typeof p === "object" && !Array.isArray(p)) {
        const pr = p as Record<string, unknown>;
        if (typeof pr.x === "number" && Number.isFinite(pr.x) && typeof pr.y === "number" && Number.isFinite(pr.y)) {
          pts.push({ x: pr.x, y: pr.y });
        }
      }
    }
    if (pts.length > 0) {
      const candidate = {
        kind: "table_lookup" as const,
        independentVar: indVar,
        dependentVar: depVar,
        ...(typeof rec.independentUnit === "string" ? { independentUnit: rec.independentUnit } : {}),
        ...(typeof rec.dependentUnit === "string" ? { dependentUnit: rec.dependentUnit } : {}),
        ...(rec.interpolation === "linear" || rec.interpolation === "cubic" ? { interpolation: rec.interpolation } : {}),
        ...(rec.extrapolation === "clamp" || rec.extrapolation === "linear" ? { extrapolation: rec.extrapolation } : {}),
        points: pts,
        ...(typeof rec.minX === "number" ? { minX: rec.minX } : {}),
        ...(typeof rec.maxX === "number" ? { maxX: rec.maxX } : {}),
        ...(typeof rec.minY === "number" ? { minY: rec.minY } : {}),
        ...(typeof rec.maxY === "number" ? { maxY: rec.maxY } : {}),
      };
      const parsed = lookupPerformanceCurve1DSchema.safeParse(candidate);
      if (parsed.success) return parsed.data;
    }
  }

  if (Array.isArray(rec.coefficients)) {
    const nums = rec.coefficients.filter((c): c is number => typeof c === "number" && Number.isFinite(c));
    if (nums.length === 3 && (rec.kind === undefined || rec.kind === "quadratic")) {
      const parsed = quadraticPerformanceCurveSchema.safeParse({
        kind: "quadratic",
        independentVar: indVar,
        dependentVar: depVar,
        coefficients: nums,
        ...(typeof rec.minX === "number" ? { minX: rec.minX } : {}),
        ...(typeof rec.maxX === "number" ? { maxX: rec.maxX } : {}),
        ...(typeof rec.minY === "number" ? { minY: rec.minY } : {}),
        ...(typeof rec.maxY === "number" ? { maxY: rec.maxY } : {}),
      });
      if (parsed.success) return parsed.data;
    }
    if (nums.length === 4 && (rec.kind === undefined || rec.kind === "cubic")) {
      const parsed = cubicPerformanceCurveSchema.safeParse({
        kind: "cubic",
        independentVar: indVar,
        dependentVar: depVar,
        coefficients: nums,
        ...(typeof rec.minX === "number" ? { minX: rec.minX } : {}),
        ...(typeof rec.maxX === "number" ? { maxX: rec.maxX } : {}),
        ...(typeof rec.minY === "number" ? { minY: rec.minY } : {}),
        ...(typeof rec.maxY === "number" ? { maxY: rec.maxY } : {}),
      });
      if (parsed.success) return parsed.data;
    }
  }

  return null;
}
