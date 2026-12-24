import { isReadonlyArray } from "../is-readonly-array";
import type { Vec2 } from "../types";
import type { RunPoint } from "../routing/types";
import type { ConvexLoft } from "../registry/kind-row-faces";
import { triangulateSimplePolygon } from "../drawing/polygon-clip";
import { distinctConvexPieces, signedPolygonArea } from "../placement/area-pieces";
import { areaRingsProblem } from "../placement/area-holes";
import { closedEdges, isNonEmpty, last, polylineEdges, ringNeighbours } from "../sequences";
import { DEFAULT_UNIT_SYSTEM, lengthText, type UnitSystem } from "../display-units";

/**
 * One closed cross-section swept along a path, as a closed triangle mesh: a
 * cornice, a band course or a ridge cap run along a wall or a roof, a handrail
 * along its run. Any kind whose body is "this outline, carried along that
 * line" builds it here, so 3D, sections, clash checks and export read one body.
 *
 * The section's `x` is plan distance to the left of travel, `y` is height above
 * the path, both in mm. Every station keeps the section upright: it turns in
 * plan only, so each corner is a plumb mitre on the line bisecting the two
 * legs, and a path that climbs (a rake) carries the section at each point's
 * own `z`. A closed path (`closed`, or its last point on its first) has no
 * ends; an open one is capped at both.
 */

/** Most corners a section may have: enough for a moulded cornice with coves drawn as arcs. */
export const SWEEP_SECTION_MAX_CORNERS = 128;
/** Most points a path may have. */
export const SWEEP_PATH_MAX_POINTS = 512;
/** Sharpest turn a path may make at a corner, degrees off straight on. A sharper turn mitres to a spike. */
export const SWEEP_MAX_TURN_DEG = 150;
/** Section turns gentler than this are drawn smooth (a cove, a half round); sharper ones keep a crisp edge. */
const SMOOTH_TURN_DEG = 35;
/** How far one texture tile reaches, mm: the same as a body the viewer maps by box. */
const UV_TILE_MM = 1500;
const EPS = 1e-6;

export interface SweptSection {
  /** Flat `[x0, y0, z0, …]`, world mm. */
  readonly positionsMm: number[];
  /** Triangle triples, counter-clockwise seen from outside. */
  readonly indices: number[];
  /** `[u0, v0, …]`: along the path and round the section, one unit per 1.5 m. */
  readonly uvs: number[];
  /** The body as convex pieces that fill it once: each convex part of the section, carried along each leg. */
  readonly convex: ConvexLoft[];
}

const same = (a: Vec2, b: Vec2) => Math.abs(a.x - b.x) < EPS && Math.abs(a.y - b.y) < EPS;

const planDistance = (a: Vec2, b: Vec2) => Math.hypot(b.x - a.x, b.y - a.y);

function endsAtItsStart(points: readonly Vec2[]): boolean {
  const start = points[0];
  const end = points.at(-1);
  return start !== undefined && end !== undefined && same(start, end);
}

/** The path without a repeated closing point, and whether it closes. */
function pathOf(path: readonly RunPoint[], closed: boolean | undefined): { readonly points: readonly RunPoint[]; readonly closed: boolean } {
  const repeats = path.length > 2 && endsAtItsStart(path);
  return { points: repeats ? path.slice(0, -1) : path, closed: closed === true || repeats };
}

/** The section counter-clockwise, without a repeated closing point. */
function sectionOf(section: readonly Vec2[]): readonly Vec2[] {
  const ring = section.length > 3 && endsAtItsStart(section) ? section.slice(0, -1) : section;
  return signedPolygonArea(ring) < 0 ? [...ring].reverse() : ring;
}

interface Leg {
  readonly from: RunPoint;
  readonly to: RunPoint;
  readonly dir: Vec2;
  readonly left: Vec2;
  readonly length: number;
}

function legsOf(points: readonly RunPoint[], closed: boolean): Leg[] {
  return polylineEdges(points, closed).map(([from, to]) => {
    const length = planDistance(from, to);
    const dir = length > EPS ? { x: (to.x - from.x) / length, y: (to.y - from.y) / length } : { x: 0, y: 0 };
    return { from, to, dir, left: { x: -dir.y, y: dir.x }, length };
  });
}

/**
 * A point of the path and the mitre there: the plan direction a section's `x` runs along (`across`, 1 long on a
 * straight run, 1/cos of half the turn at a corner) and how far one mm of `x` shifts the station along each leg
 * (`slide`, positive ahead of the corner on the leg before it).
 */
interface Station {
  readonly point: RunPoint;
  readonly across: Vec2;
  readonly slide: number;
  readonly turnDeg: number;
}

/** The station where `before` turns into `after`. */
function cornerStation(before: Leg, after: Leg): Station {
  const point = after.from;
  const cos = Math.max(-1, Math.min(1, before.dir.x * after.dir.x + before.dir.y * after.dir.y));
  const turnDeg = (Math.acos(cos) * 180) / Math.PI;
  const bis = { x: before.left.x + after.left.x, y: before.left.y + after.left.y };
  const len = Math.hypot(bis.x, bis.y);
  if (len < EPS) return { point, across: before.left, slide: 0, turnDeg: 180 };
  const unit = { x: bis.x / len, y: bis.y / len };
  const k = 1 / (unit.x * before.left.x + unit.y * before.left.y);
  const across = { x: unit.x * k, y: unit.y * k };
  // A point x to the left sits x·tan(half turn) past the corner on a right turn, short of it on a left.
  return { point, across, slide: across.x * before.dir.x + across.y * before.dir.y, turnDeg };
}

/** A station at each point of the path, in order. */
function stationsOf(legs: readonly Leg[], closed: boolean): Station[] {
  const out: Station[] = [];
  const openEnd = (point: RunPoint, leg: Leg): Station => ({ point, across: leg.left, slide: 0, turnDeg: 0 });
  let before = closed ? legs.at(-1) : undefined;
  for (const leg of legs) {
    out.push(before ? cornerStation(before, leg) : openEnd(leg.from, leg));
    before = leg;
  }
  if (!closed && before) out.push(openEnd(before.to, before));
  return out;
}

/** Why `section` can't be swept along `path`, in words (lengths in `units`), or null when it can. */
export function sectionSweepProblem(section: readonly Vec2[], path: readonly RunPoint[], closed?: boolean, units: UnitSystem = DEFAULT_UNIT_SYSTEM): string | null {
  if (!isReadonlyArray(section) || !isReadonlyArray(path)) return "Give a section outline and a path";
  if (section.length > SWEEP_SECTION_MAX_CORNERS + 1) return `The section has ${section.length} corners; give at most ${SWEEP_SECTION_MAX_CORNERS}`;
  const ring = areaRingsProblem(section);
  if (ring) return `The section ${ring.replace(/^outline /, "")}`;
  if (section.some((p) => Math.abs(p.x) > 20_000 || Math.abs(p.y) > 20_000)) return "Keep every section corner within 20 m of the path";
  if (path.length > SWEEP_PATH_MAX_POINTS) return `The path has ${path.length} points; give at most ${SWEEP_PATH_MAX_POINTS}`;
  if (path.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z))) return "Every path point needs a finite x, y and z";
  const run = pathOf(path, closed);
  if (run.points.length < 2 || (run.closed && run.points.length < 3)) return run.closed ? "A closed path needs at least three corners" : "A path needs at least two points";
  const legs = legsOf(run.points, run.closed);
  const short = legs.findIndex((l) => l.length < 1);
  if (short >= 0) return `Path leg ${short + 1} is shorter than 1 mm; remove the repeated point`;
  const sec = sectionOf(section);
  const xs = sec.map((p) => p.x);
  const xMin = Math.min(...xs);
  const xMax = Math.max(...xs);
  const stations = stationsOf(legs, run.closed);
  const sharp = stations.findIndex((m) => m.turnDeg > SWEEP_MAX_TURN_DEG);
  if (sharp >= 0) return `The path turns more than ${SWEEP_MAX_TURN_DEG}° at point ${sharp + 1}; add a point to round the corner`;
  for (const [i, [from, to]] of polylineEdges(stations, run.closed).entries()) {
    const length = planDistance(from.point, to.point);
    // Where the section's widest x reaches along this leg at each end; the leg must stay longer than both mitres take.
    for (const x of [xMin, xMax]) {
      const start = -x * from.slide;
      const end = x * to.slide;
      if (length + end - start < 1) return `Path leg ${i + 1} is too short for a section ${lengthText(Math.max(Math.abs(xMin), Math.abs(xMax)), units)} wide to turn its corners; lengthen it or use a narrower section`;
    }
  }
  return null;
}

/**
 * `section` (x left of travel, y up, mm) swept along `path` (world mm), or null when `sectionSweepProblem` refuses
 * the pair. Sharp section corners keep their own vertices so 3D draws a crisp edge; gentle ones (a cove, a half
 * round) share one so it shades smooth.
 */
export function sweepSection(section: readonly Vec2[], path: readonly RunPoint[], closed?: boolean): SweptSection | null {
  if (sectionSweepProblem(section, path, closed)) return null;
  const run = pathOf(path, closed);
  const sec = sectionOf(section);
  const stations = stationsOf(legsOf(run.points, run.closed), run.closed);
  const spans = polylineEdges(stations, run.closed);
  const positionsMm: number[] = [];
  const indices: number[] = [];
  const uvs: number[] = [];
  const vertex = (x: number, y: number, z: number, u: number, v: number): number => {
    positionsMm.push(x, y, z);
    uvs.push(u, v);
    return positionsMm.length / 3 - 1;
  };
  const at = ({ point: p, across }: Station, q: Vec2): readonly [number, number, number] => [p.x + across.x * q.x, p.y + across.y * q.x, p.z + q.y];

  // Round the section: which corners turn gently (shared vertex) and how far round each corner is (texture v).
  let perimeter = 0;
  const corners = ringNeighbours(sec).map(([a, q, b], i) => {
    const distance = perimeter;
    perimeter += planDistance(q, b);
    const u = { x: q.x - a.x, y: q.y - a.y };
    const w = { x: b.x - q.x, y: b.y - q.y };
    const cos = (u.x * w.x + u.y * w.y) / (Math.hypot(u.x, u.y) * Math.hypot(w.x, w.y));
    // The first corner is where the texture wraps round, so it keeps two vertices.
    const wraps = i === 0;
    const smooth = !wraps && Math.acos(Math.max(-1, Math.min(1, cos))) < (SMOOTH_TURN_DEG * Math.PI) / 180;
    return { q, distance, wraps, smooth };
  });
  // A corner's side vertices at one end of a leg: a smooth corner once, a sharp one twice (one per face).
  const cornerVertices = (station: Station, { q, distance, wraps, smooth }: (typeof corners)[number], u: number) => {
    const [x, y, z] = at(station, q);
    const after = vertex(x, y, z, u, distance / UV_TILE_MM);
    const before = smooth ? after : vertex(x, y, z, u, (wraps ? perimeter : distance) / UV_TILE_MM);
    return { before, after };
  };

  let along = 0;
  for (const [from, to] of spans) {
    const u0 = along / UV_TILE_MM;
    along += planDistance(from.point, to.point);
    const u1 = along / UV_TILE_MM;
    const starts = corners.map((corner) => ({ corner, start: cornerVertices(from, corner, u0) }));
    const sides = starts.map(({ corner, start }) => ({ start, end: cornerVertices(to, corner, u1) }));
    for (const [i, j] of closedEdges(sides)) {
      // Edge i→j of a counter-clockwise section faces out; with travel it makes an outward quad.
      indices.push(i.start.after, j.start.before, j.end.before, i.start.after, j.end.before, i.end.after);
    }
  }

  if (!run.closed && isNonEmpty(stations)) {
    // Caps: the section triangulated, counter-clockwise faces along travel, so the end cap as is and the start reversed.
    const key = (q: Vec2) => `${q.x},${q.y}`;
    const capVertex = (station: Station, q: Vec2) => {
      const [x, y, z] = at(station, q);
      return vertex(x, y, z, q.x / UV_TILE_MM, q.y / UV_TILE_MM);
    };
    const [first] = stations;
    const final = last(stations);
    const starts = sec.map((q) => ({ q, start: capVertex(first, q) }));
    const caps = new Map(starts.map(({ q, start }) => [key(q), { start, end: capVertex(final, q) }] as const));
    for (const [p, q, r] of triangulateSimplePolygon(sec, true)) {
      const a = caps.get(key(p));
      const b = caps.get(key(q));
      const c = caps.get(key(r));
      if (!a || !b || !c) continue;
      indices.push(a.end, b.end, c.end, a.start, c.start, b.start);
    }
  }

  const pieces = distinctConvexPieces(sec);
  const convex: ConvexLoft[] = [];
  for (const [from, to] of spans) {
    for (const piece of pieces) {
      const ringAt = (station: Station) => piece.map((q) => {
        const [x, y, z] = at(station, q);
        return { x, y, z };
      });
      convex.push({ r0: ringAt(from), r1: ringAt(to) });
    }
  }
  return { positionsMm, indices, uvs, convex };
}

/**
 * The line a section corner `x` mm to the left of `path` traces in plan, mitred at the path's corners the way
 * `sweepSection` mitres the body (a plan drawing's outer lines). A closed path's line repeats its first point last.
 */
export function sweepOffsetLine(path: readonly Vec2[], x: number, closed?: boolean): Vec2[] {
  const run = pathOf(path.map((p) => ({ x: p.x, y: p.y, z: 0 })), closed);
  if (run.points.length < 2) return [];
  const out = stationsOf(legsOf(run.points, run.closed), run.closed).map(({ point: p, across }) => ({ x: p.x + across.x * x, y: p.y + across.y * x }));
  return run.closed ? [...out, ...out.slice(0, 1)] : out;
}
