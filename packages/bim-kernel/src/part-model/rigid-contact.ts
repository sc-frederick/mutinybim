import type { Vec3Tuple } from "@permitzip/bim-geometry";

export type RigidContactMotion =
  | { readonly kind: "slide"; readonly delta: Vec3Tuple }
  | { readonly kind: "hinge"; readonly origin: Vec3Tuple; readonly axis: Vec3Tuple; readonly angleDeg: number };
export interface RigidContactObstacle {
  readonly id: string;
  readonly vertices?: readonly Vec3Tuple[];
  /** Synchronized with the query's normalized driver, e.g. another moving copy. */
  readonly motion?: RigidContactMotion;
  readonly bounds?: { readonly min: Vec3Tuple; readonly max: Vec3Tuple };
}
export type RigidContactResult =
  | { readonly kind: "clear" }
  | { readonly kind: "contact-bracket"; readonly clearT: number; readonly contactT: number; readonly obstacleId: string }
  | { readonly kind: "not-checked"; readonly reason: string };

const dot = (a: Vec3Tuple, b: Vec3Tuple) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (v: Vec3Tuple) => Math.hypot(...v);
const over = (v: Vec3Tuple, n: number): Vec3Tuple => [v[0] / n, v[1] / n, v[2] / n];
function unit(v: Vec3Tuple): Vec3Tuple | null {
  const n = norm(v);
  return n > 1e-100 && Number.isFinite(n) ? over(v, n) : null;
}
const finite = (v: Vec3Tuple) => v.length === 3 && v.every(Number.isFinite);

/** The corners of a box: one face's ring, then the opposite face's in the same order. */
type BoxCorners = readonly [Vec3Tuple, Vec3Tuple, Vec3Tuple, Vec3Tuple, Vec3Tuple, Vec3Tuple, Vec3Tuple, Vec3Tuple];
const isBoxCorners = (v: readonly Vec3Tuple[] | undefined): v is BoxCorners => v?.length === 8 && v.every(finite);
const mapBox = (v: BoxCorners, f: (p: Vec3Tuple) => Vec3Tuple): BoxCorners => [f(v[0]), f(v[1]), f(v[2]), f(v[3]), f(v[4]), f(v[5]), f(v[6]), f(v[7])];

/** `motion` with a hinge's axis at unit length, or null outside the proof range. */
function checkMotion(motion: RigidContactMotion): RigidContactMotion | null {
  if (motion.kind === "slide") return finite(motion.delta) ? motion : null;
  const axis = finite(motion.axis) ? unit(motion.axis) : null;
  return axis && finite(motion.origin) && Math.abs(motion.angleDeg) <= 3600 ? { kind: motion.kind, origin: motion.origin, axis, angleDeg: motion.angleDeg } : null;
}

function pose(vertices: BoxCorners, motion: RigidContactMotion, t: number): BoxCorners {
  if (motion.kind === "slide") return mapBox(vertices, p => [p[0] + t * motion.delta[0], p[1] + t * motion.delta[1], p[2] + t * motion.delta[2]]);
  const axis = motion.axis;
  const angle = motion.angleDeg * Math.PI / 180 * t, c = Math.cos(angle), s = Math.sin(angle);
  return mapBox(vertices, p => {
    const q = sub(p, motion.origin), x = cross(axis, q), d = dot(axis, q);
    return [motion.origin[0] + q[0] * c + x[0] * s + axis[0] * d * (1 - c), motion.origin[1] + q[1] * c + x[1] * s + axis[1] * d * (1 - c), motion.origin[2] + q[2] * c + x[2] * s + axis[2] * d * (1 - c)];
  });
}

type Axes = readonly [Vec3Tuple, Vec3Tuple, Vec3Tuple];

function edgeAxes(v: BoxCorners): Axes {
  return [sub(v[1], v[0]), sub(v[3], v[0]), sub(v[4], v[0])];
}

// A checked box has no parallel edges, so every normal has a length.
function faceAxes([x, y, z]: Axes): Axes {
  const normal = (a: Vec3Tuple, b: Vec3Tuple) => {
    const n = cross(a, b);
    return over(n, norm(n));
  };
  return [normal(y, z), normal(z, x), normal(x, y)];
}

// The two rings must describe the same full-dimensional rectangular prism.
// The guard on the SAT margins also covers this reconstruction tolerance.
function boxGeometry(v: readonly Vec3Tuple[], guard: number): v is BoxCorners {
  if (!isBoxCorners(v)) return false;
  const edges = edgeAxes(v);
  const [x, y, z] = edges;
  const ux = unit(x), uy = unit(y), uz = unit(z);
  if (!ux || !uy || !uz || edges.some(e => norm(e) < 32 * guard)) return false;
  if ([dot(ux, uy), dot(uy, uz), dot(uz, ux)].some(d => Math.abs(d) > 1e-8)) return false;
  const reaches = (corner: Vec3Tuple, ...path: Vec3Tuple[]) => norm(sub(path.reduce((p, edge) => add(p, edge), v[0]), corner)) < guard / 8;
  return reaches(v[1], x) && reaches(v[2], x, y) && reaches(v[3], y) &&
    reaches(v[4], z) && reaches(v[5], x, z) && reaches(v[6], x, y, z) && reaches(v[7], y, z);
}

// Face normals and the nine edge cross products are the complete SAT for
// parallelepipeds. A positive projected gap on ANY axis proves separation.
function separation(a: BoxCorners, b: BoxCorners): number {
  const ea = edgeAxes(a), eb = edgeAxes(b);
  const axes = [...faceAxes(ea), ...faceAxes(eb)];
  for (const x of ea) for (const y of eb) {
    const n = unit(cross(x, y));
    if (n) axes.push(n);
  }
  let gap = -Infinity;
  for (const axis of axes) {
    const ap = a.map(p => dot(p, axis)), bp = b.map(p => dot(p, axis));
    gap = Math.max(gap, Math.min(...ap) - Math.max(...bp), Math.min(...bp) - Math.max(...ap));
  }
  return gap;
}

// A contact witness is a common interior point. Clip edges of a slightly
// inset box to the other's face slabs, then independently check the resulting
// point against all six faces of BOTH boxes. No near-parallel SAT decision
// or overlap of bounding boxes alone can witness a collision.
function interiorWitness(a: BoxCorners, b: BoxCorners, guard: number): boolean {
  const planes = (v: BoxCorners) => faceAxes(edgeAxes(v)).map(n => {
    const values = v.map(p => dot(n, p));
    return { n, lo: Math.min(...values) + guard, hi: Math.max(...values) - guard };
  });
  const pa = planes(a), pb = planes(b);
  const common = (p: Vec3Tuple) => [...pa, ...pb].every(({ n, lo, hi }) => dot(n, p) > lo && dot(n, p) < hi);
  function clip(v: BoxCorners, other: typeof pa): boolean {
    const near = v[0], far = v[6];
    const center: Vec3Tuple = [(near[0] + far[0]) / 2, (near[1] + far[1]) / 2, (near[2] + far[2]) / 2];
    if (common(center)) return true;
    const shrink = 4 * guard / Math.min(...edgeAxes(v).map(norm));
    const inside = mapBox(v, q => [q[0] + (center[0] - q[0]) * shrink, q[1] + (center[1] - q[1]) * shrink, q[2] + (center[2] - q[2]) * shrink]);
    for (const p of inside) if (common(p)) return true;
    for (const [i, j] of [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4], [0, 4], [1, 5], [2, 6], [3, 7]] as const) {
      const p = inside[i], d = sub(inside[j], p);
      let low = 0, high = 1;
      for (const { n, lo, hi } of other) {
        const dp = dot(d, n), start = dot(p, n);
        if (dp === 0) {
          if (start <= lo || start >= hi) high = -1;
        } else {
          const t0 = (lo - start) / dp, t1 = (hi - start) / dp;
          low = Math.max(low, Math.min(t0, t1));
          high = Math.min(high, Math.max(t0, t1));
        }
      }
      const t = (low + high) / 2;
      if (low < high && common([p[0] + t * d[0], p[1] + t * d[1], p[2] + t * d[2]])) return true;
    }
    return false;
  }
  return clip(a, pb) || clip(b, pa);
}

function motionScale(motion: RigidContactMotion): number {
  return motion.kind === "slide" ? norm(motion.delta) : norm(motion.origin);
}

function maxSpeed(vertices: BoxCorners, motion: RigidContactMotion): number {
  return motion.kind === "slide" ? norm(motion.delta) :
    Math.max(...vertices.map(p => norm(cross(sub(p, motion.origin), motion.axis)))) * Math.abs(motion.angleDeg) * Math.PI / 180;
}

/** Fixed-axis motion of an ordered rectangular prism. t runs from 0 to 1.
 * Walk disjoint intervals in time order. Discard one only if a midpoint
 * separating gap exceeds the maximum distance any point travels from there.
 * At a possible crossing, require a tested witness within a small bracket
 * and exclude every other obstacle across that entire bracket. */
export function firstRigidContact(vertices: readonly Vec3Tuple[], motion: RigidContactMotion, obstacles: readonly RigidContactObstacle[]): RigidContactResult {
  const unknown = (reason: string) => ({ kind: "not-checked", reason } as const);
  const path = checkMotion(motion);
  if (!path || !vertices.every(finite)) return unknown("The motion is outside the proof range.");
  let scale = Math.max(1, ...vertices.map(norm), motionScale(motion));
  const boxes: { readonly id: string; readonly vertices: BoxCorners; readonly path: RigidContactMotion | undefined }[] = [];
  for (const { id, vertices: v, motion: own } of obstacles) {
    if (!isBoxCorners(v)) return unknown("Unresolved obstacle: " + id);
    const ownPath = own ? checkMotion(own) : undefined;
    if (ownPath === null) return unknown("Invalid obstacle motion: " + id);
    scale = Math.max(scale, ...v.map(norm), own ? motionScale(own) : 0);
    boxes.push({ id, vertices: v, path: ownPath });
  }
  if (!(scale <= 1e8)) return unknown("Coordinates exceed the proof range.");
  // Account for the input, pose, normalized directions and projections. Work
  // inside a bounded numerical range and refuse poorly conditioned boxes.
  const guard = 1e-9 * scale;
  // The live preview stores mesh vertices in Float32. Leave room for both
  // solids' rounding, in addition to the double-precision predicate guard.
  const clearanceGuard = guard + scale * 2 ** -22;
  if (!boxGeometry(vertices, guard) || boxes.some(o => !boxGeometry(o.vertices, guard))) return unknown("A solid is not a supported rectangular prism.");
  const speed = maxSpeed(vertices, path);
  // Compare both poses at the same time. A fixed separating plane can lose
  // at most the sum of their point speeds over the interval.
  const solids = boxes.map(({ id, vertices: v, path: own }) => ({
    id, vertices: v,
    at: (t: number) => own ? pose(v, own, t) : v,
    speed: speed + (own ? maxSpeed(v, own) : 0),
  }));
  if (solids.some(o => !(separation(vertices, o.vertices) > clearanceGuard))) return unknown("The start pose has no verified clearance.");
  const stack: [number, number][] = [[0, 1]];
  let budget = 16384;
  for (let span = stack.pop(); span; span = stack.pop()) {
    if (--budget <= 0) return unknown("The interval proof budget was exhausted.");
    const [lo, hi] = span;
    const mid = (lo + hi) / 2;
    const points = pose(vertices, path, mid);
    const possible = solids.filter(o => !(separation(points, o.at(mid)) > clearanceGuard + o.speed * (hi - lo) / 2));
    const [hit, another] = possible;
    if (!hit) continue;
    // hi and mid are candidate witnesses, never evidence of interval clearance.
    if (hi - lo <= 1 / 16384 && !another) {
      for (const t of [mid, hi]) {
        if (interiorWitness(pose(vertices, path, t), hit.at(t), guard)) {
          return { kind: "contact-bracket", clearT: lo, contactT: t, obstacleId: hit.id };
        }
      }
      // Near the boundary a loose speed bound can leave a clear but unprovable
      // sliver. Extend only inside the bracket tolerance, testing other solids
      // over that extension too. Previously cleared time ends exactly at lo.
      const end = Math.min(1, lo + 1 / 16384);
      if (end > hi && solids.every(o => o === hit || separation(points, o.at(mid)) > clearanceGuard + o.speed * (end - mid))) {
        if (interiorWitness(pose(vertices, path, end), hit.at(end), guard)) {
          return { kind: "contact-bracket", clearT: lo, contactT: end, obstacleId: hit.id };
        }
      }
    }
    if (hi - lo < 2 ** -40) return unknown("A possible contact could not be isolated.");
    stack.push([mid, hi], [lo, mid]);
  }
  return { kind: "clear" };
}
