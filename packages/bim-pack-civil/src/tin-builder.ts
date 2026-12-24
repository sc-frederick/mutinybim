import { qty, to, type UnitFor } from "@permitzip/bim-units";
import { z } from "zod";
import {
  asElementId,
  draftElements,
  finish,
  guard,
  isLiveElement,
  refuse,
  TrackedReader,
  type BimElement,
  type ExecuteResult,
  type ModelState,
  type PackCommand,
  type SurfaceBoundsMm,
  type Vec2,
} from "@permitzip/bim-kernel";
import { polylineEdges } from "@permitzip/bim-kernel/sequences";
import type { PackCommandDef } from "@permitzip/bim-pack/runtime";
import { readSpotElevation, SPOT_ELEVATION_KIND, type SpotElevation } from "./spot-elevations";
import { decodeFeatureLineRecord, NON_GRADING_FEATURE_LINE_ROLES, readFeatureLines, resolveFeatureLinePoints, type FeatureLine } from "./feature-lines";
import {
  GRADING_SURFACE_KIND,
  gradingSurfaceRecord,
  decodeGradingRecord,
  type GradingSurface,
  type SurfaceRole,
  type TinFace,
  type TinVertex,
} from "./surfaces";

/**
 * Pure-TypeScript Constrained Delaunay Triangulation (Bowyer-Watson + Sloan
 * edge-flip breakline enforcement), surface compositing, incremental dirty-region
 * rebuild, and the `civil.build_grading_surface` authoring command.
 */

export const BUILD_GRADING_SURFACE = "civil.build_grading_surface";

export interface TinInputPoint {
  readonly id?: string;
  readonly xMm: number;
  readonly yMm: number;
  readonly elevationMm: number;
  readonly priority?: number;
}

export interface TinBreaklinePolyline {
  readonly points: readonly TinInputPoint[];
  readonly closed?: boolean;
  readonly priority?: number;
}

export type TinBreaklineInput = FeatureLine | TinBreaklinePolyline;

export type PadExclusionInput =
  | readonly Vec2[]
  | {
      readonly outline: readonly Vec2[];
      readonly elevationMm?: number;
      readonly mode?: "hole" | "flat_pad";
    };

export interface BuildConstrainedTinOptions {
  readonly id?: string;
  readonly name: string;
  readonly role: SurfaceRole;
  readonly linearUnit?: UnitFor<"length">;
  readonly points?: readonly TinInputPoint[];
  readonly breaklines?: readonly TinBreaklineInput[];
  readonly padExclusions?: readonly PadExclusionInput[];
  readonly outerBoundary?: readonly Vec2[];
  readonly hideBoundaries?: readonly (readonly Vec2[])[];
  /** Optional model elements used to resolve surface-relative feature line vertices. */
  readonly elements?: Readonly<Record<string, BimElement>>;
}

export interface CompositeSurfacesOptions {
  readonly id?: string;
  readonly name?: string;
  readonly role?: SurfaceRole;
  readonly linearUnit?: UnitFor<"length">;
}

export interface DirtyRegionRebuildResult {
  readonly surface: GradingSurface;
  readonly dirtyBoundsMm: SurfaceBoundsMm;
  readonly untouchedFaceCount: number;
  readonly rebuiltFaceCount: number;
  readonly totalFaceCount: number;
}

/** A triangle corner: a vertex of the surface, or one of the three far corners that enclose it during the build. */
interface Corner {
  readonly index: number;
  readonly x: number; // local metres
  readonly y: number; // local metres
}

/** A merged vertex. A higher-priority point that lands on it replaces its id and height, never its position. */
interface Vertex extends Corner {
  id: string;
  z: number; // metres
  priority: number;
}

interface VertexTriangle {
  readonly a: Vertex;
  readonly b: Vertex;
  readonly c: Vertex;
}

interface SegConstraint {
  readonly a: Vertex;
  readonly b: Vertex;
  readonly priority: number;
}

interface TriRec {
  a: Corner;
  b: Corner;
  c: Corner;
  /** Neighbor opposite a (across edge b-c). */
  na: TriRec | undefined;
  /** Neighbor opposite b (across edge c-a). */
  nb: TriRec | undefined;
  /** Neighbor opposite c (across edge a-b). */
  nc: TriRec | undefined;
  cx: number;
  cy: number;
  r2: number;
  alive: boolean;
  /** The inserted vertex whose cavity swallowed this triangle. */
  cavityOf: Vertex | undefined;
}

const MM_PER_M = 1000;
const DEDUP_TOL_M = 1e-3;
const ORIENT_EPS = 1e-11;

function orient2d(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

/** Which side of the line a -> b the point p is on: positive on the left. */
function sideOf(a: Vec2, b: Vec2, p: Vec2): number {
  return orient2d(a.x, a.y, b.x, b.y, p.x, p.y);
}

function edgeKey(u: number, v: number): string {
  return u < v ? `${u}:${v}` : `${v}:${u}`;
}

function segmentsProperlyIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const o1 = sideOf(a, b, c);
  const o2 = sideOf(a, b, d);
  const o3 = sideOf(c, d, a);
  const o4 = sideOf(c, d, b);
  return ((o1 > ORIENT_EPS && o2 < -ORIENT_EPS) || (o1 < -ORIENT_EPS && o2 > ORIENT_EPS)) &&
    ((o3 > ORIENT_EPS && o4 < -ORIENT_EPS) || (o3 < -ORIENT_EPS && o4 > ORIENT_EPS));
}

function segmentIntersectionT(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): { readonly t: number; readonly u: number } | null {
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-14) return null;
  const qpx = cx - ax;
  const qpy = cy - ay;
  const t = (qpx * sy - qpy * sx) / denom;
  const u = (qpx * ry - qpy * rx) / denom;
  if (t > 1e-7 && t < 1 - 1e-7 && u > 1e-7 && u < 1 - 1e-7) return { t, u };
  return null;
}

/** Ray-casting point-in-polygon test in 2D. */
export function pointInPolygon2d(x: number, y: number, polygon: readonly Vec2[]): boolean {
  let pj = polygon.at(-1);
  if (!pj || polygon.length < 3) return false;
  let inside = false;
  for (const pi of polygon) {
    if ((pi.y > y) !== (pj.y > y)) {
      const xHit = ((pj.x - pi.x) * (y - pi.y)) / (pj.y - pi.y) + pi.x;
      if (x < xHit) inside = !inside;
    }
    pj = pi;
  }
  return inside;
}

function pointOnSegment2d(x: number, y: number, a: Vec2, b: Vec2, tol: number): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return Math.hypot(x - a.x, y - a.y) <= tol;
  const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2));
  const px = a.x + t * dx;
  const py = a.y + t * dy;
  return Math.hypot(x - px, y - py) <= tol;
}

function pointOnPolygonEdge2d(x: number, y: number, polygon: readonly Vec2[], tol: number): boolean {
  let a = polygon.at(-1);
  if (!a || polygon.length < 2) return false;
  for (const b of polygon) {
    if (pointOnSegment2d(x, y, a, b, tol)) return true;
    a = b;
  }
  return false;
}

function pointInOrOnPolygon2d(x: number, y: number, polygon: readonly Vec2[], tol: number): boolean {
  return pointInPolygon2d(x, y, polygon) || pointOnPolygonEdge2d(x, y, polygon, tol);
}

function computeCircumcircle(a: Vec2, b: Vec2, c: Vec2): { readonly cx: number; readonly cy: number; readonly r2: number } {
  const { x: ax, y: ay } = a;
  const { x: bx, y: by } = b;
  const { x: cx, y: cy } = c;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-18) {
    return { cx: (ax + bx + cx) / 3, cy: (ay + by + cy) / 3, r2: Infinity };
  }
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const dx = ux - ax;
  const dy = uy - ay;
  return { cx: ux, cy: uy, r2: dx * dx + dy * dy };
}

function makeTriRec(a: Corner, b: Corner, c: Corner): TriRec {
  // Enforce CCW winding.
  const o = sideOf(a, b, c);
  const v1 = o < 0 ? c : b;
  const v2 = o < 0 ? b : c;
  const cc = computeCircumcircle(a, v1, v2);
  return { a, b: v1, c: v2, na: undefined, nb: undefined, nc: undefined, cx: cc.cx, cy: cc.cy, r2: cc.r2, alive: true, cavityOf: undefined };
}

function replaceNeighbor(tri: TriRec | undefined, oldNb: TriRec, newNb: TriRec): void {
  if (!tri) return;
  if (tri.na === oldNb) tri.na = newNb;
  else if (tri.nb === oldNb) tri.nb = newNb;
  else if (tri.nc === oldNb) tri.nc = newNb;
}

function setNeighborAcross(t: TriRec, u: Corner, v: Corner, nb: TriRec | undefined): void {
  if ((t.b === u && t.c === v) || (t.c === u && t.b === v)) t.na = nb;
  else if ((t.c === u && t.a === v) || (t.a === u && t.c === v)) t.nb = nb;
  else if ((t.a === u && t.b === v) || (t.b === u && t.a === v)) t.nc = nb;
}

function neighborAcross(t: TriRec, u: Corner, v: Corner): TriRec | undefined {
  if ((t.b === u && t.c === v) || (t.c === u && t.b === v)) return t.na;
  if ((t.c === u && t.a === v) || (t.a === u && t.c === v)) return t.nb;
  if ((t.a === u && t.b === v) || (t.b === u && t.a === v)) return t.nc;
  return undefined;
}

function thirdVertex(t: TriRec, u: Corner, v: Corner): Corner {
  if (t.a !== u && t.a !== v) return t.a;
  if (t.b !== u && t.b !== v) return t.b;
  return t.c;
}

function triHasVertex(t: TriRec, v: Corner): boolean {
  return t.a === v || t.b === v || t.c === v;
}

function inCircumcircle(t: TriRec, p: Vec2, epsR2: number): boolean {
  const dx = p.x - t.cx;
  const dy = p.y - t.cy;
  return dx * dx + dy * dy <= t.r2 + epsR2;
}

/** Adds a neighbor to the cavity around p, unless it is there already or p is outside its circumcircle. */
function spreadCavity(cavity: TriRec[], nb: TriRec | undefined, p: Vertex, epsR2: number): void {
  if (nb?.alive && nb.cavityOf !== p && inCircumcircle(nb, p, epsR2)) {
    nb.cavityOf = p;
    cavity.push(nb);
  }
}

/**
 * Pure-TS Constrained Delaunay Triangulation:
 * 1. Spatial snake-sorted Bowyer-Watson Delaunay insertion with O(1) walking location.
 * 2. Sloan edge-flip constraint recovery for every breakline segment.
 * 3. Local Delaunay restoration on newly flipped non-constrained edges.
 */
function triangulateConstrained(
  vertices: readonly Vertex[],
  constraints: readonly SegConstraint[],
): VertexTriangle[] {
  const n = vertices.length;
  if (n < 3) return [];

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of vertices) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const dx = maxX - minX;
  const dy = maxY - minY;
  const span = Math.max(dx, dy, 1);
  const midX = (minX + maxX) * 0.5;
  const midY = (minY + maxY) * 0.5;

  // Super-triangle corners, numbered after the vertices (CCW).
  const margin = span * 25;
  const superTri = makeTriRec(
    { index: n, x: midX - margin, y: midY - margin },
    { index: n + 1, x: midX + margin, y: midY - margin },
    { index: n + 2, x: midX, y: midY + margin * 1.5 },
  );
  const isVertex = (corner: Corner): corner is Vertex => corner.index < n;
  const tris: TriRec[] = [superTri];
  const epsR2 = span * span * 1e-12;

  // Spatial snake sort so consecutive insertions are neighbors in the mesh.
  const bands = Math.max(1, Math.round(Math.sqrt(n)));
  const bandH = Math.max(dy / bands, 1e-9);
  const order = [...vertices].sort((p, q) => {
    const bp = Math.floor((p.y - minY) / bandH);
    const bq = Math.floor((q.y - minY) / bandH);
    if (bp !== bq) return bp - bq;
    return bp % 2 === 0 ? p.x - q.x : q.x - p.x;
  });

  let walkHint = superTri;

  const locateTriangle = (p: Vertex): TriRec | undefined => {
    let cur = walkHint.alive ? walkHint : tris.findLast((t) => t.alive);
    if (!cur) return undefined;

    const maxWalk = Math.min(tris.length, 4000);
    for (let step = 0; step < maxWalk; step++) {
      const t: TriRec = cur;
      const oAB = sideOf(t.a, t.b, p);
      if (oAB < -ORIENT_EPS && t.nc?.alive) {
        cur = t.nc;
        continue;
      }
      const oBC = sideOf(t.b, t.c, p);
      if (oBC < -ORIENT_EPS && t.na?.alive) {
        cur = t.na;
        continue;
      }
      const oCA = sideOf(t.c, t.a, p);
      if (oCA < -ORIENT_EPS && t.nb?.alive) {
        cur = t.nb;
        continue;
      }
      if (oAB >= -ORIENT_EPS && oBC >= -ORIENT_EPS && oCA >= -ORIENT_EPS) {
        return cur;
      }
      break;
    }

    // Fallback scan if walking encountered a numerical boundary.
    for (let i = tris.length - 1; i >= 0; i--) {
      const t = tris[i];
      if (!t || !t.alive) continue;
      if (
        sideOf(t.a, t.b, p) >= -ORIENT_EPS &&
        sideOf(t.b, t.c, p) >= -ORIENT_EPS &&
        sideOf(t.c, t.a, p) >= -ORIENT_EPS
      ) {
        return t;
      }
    }
    return cur;
  };

  for (const p of order) {
    const startTri = locateTriangle(p);
    if (!startTri) continue;

    startTri.cavityOf = p;
    const badList: TriRec[] = [startTri];

    // The list grows while it is walked, so the search spreads out from the start.
    for (const t of badList) {
      spreadCavity(badList, t.na, p, epsR2);
      spreadCavity(badList, t.nb, p, epsR2);
      spreadCavity(badList, t.nc, p, epsR2);
    }

    // Collect directed CCW boundary edges of the cavity.
    const boundary: { readonly u: Corner; readonly v: Corner; readonly extNb: TriRec | undefined; readonly oldBad: TriRec }[] = [];
    for (const t of badList) {
      if (t.na?.cavityOf !== p) boundary.push({ u: t.b, v: t.c, extNb: t.na, oldBad: t });
      if (t.nb?.cavityOf !== p) boundary.push({ u: t.c, v: t.a, extNb: t.nb, oldBad: t });
      if (t.nc?.cavityOf !== p) boundary.push({ u: t.a, v: t.b, extNb: t.nc, oldBad: t });
      t.alive = false;
    }

    const byStart = new Map<Corner, TriRec>();
    const byEnd = new Map<Corner, TriRec>();
    const created: { readonly tri: TriRec; readonly u: Corner; readonly v: Corner }[] = [];

    for (const edge of boundary) {
      const nt = makeTriRec(p, edge.u, edge.v);
      nt.na = edge.extNb;
      tris.push(nt);
      replaceNeighbor(edge.extNb, edge.oldBad, nt);
      byStart.set(edge.u, nt);
      byEnd.set(edge.v, nt);
      created.push({ tri: nt, u: edge.u, v: edge.v });
    }

    // Wire internal radial neighbors between newly created cavity triangles.
    for (const { tri: nt, u, v } of created) {
      // nt has vertices (p, u, v):
      // edge 0 (u, v) opposite a=p -> na (already wired to extNb)
      // edge 1 (v, p) opposite b=u -> nb (matches triangle with boundary edge starting at v)
      // edge 2 (p, u) opposite c=v -> nc (matches triangle with boundary edge ending at u)
      const nb1 = byStart.get(v);
      const nb2 = byEnd.get(u);
      if (nb1) nt.nb = nb1;
      if (nb2) nt.nc = nb2;
    }

    const [firstCreated] = created;
    if (firstCreated) walkHint = firstCreated.tri;
  }

  // Enforce constrained breakline edges via Sloan edge-flipping.
  if (constraints.length > 0) {
    const constrained = new Set<string>();
    const edgeToTris = new Map<string, [TriRec | undefined, TriRec | undefined]>();

    const registerTriEdges = (t: TriRec): void => {
      const pairs: readonly (readonly [Corner, Corner])[] = [
        [t.a, t.b],
        [t.b, t.c],
        [t.c, t.a],
      ];
      for (const [u, v] of pairs) {
        const k = edgeKey(u.index, v.index);
        const pair = edgeToTris.get(k);
        if (!pair) edgeToTris.set(k, [t, undefined]);
        else if (!pair[0]) pair[0] = t;
        else if (!pair[1] && pair[0] !== t) pair[1] = t;
      }
    };

    const unregisterTriEdges = (t: TriRec): void => {
      const pairs: readonly (readonly [Corner, Corner])[] = [
        [t.a, t.b],
        [t.b, t.c],
        [t.c, t.a],
      ];
      for (const [u, v] of pairs) {
        const k = edgeKey(u.index, v.index);
        const pair = edgeToTris.get(k);
        if (!pair) continue;
        if (pair[0] === t) pair[0] = pair[1];
        if (pair[1] === t || pair[0] === pair[1]) pair[1] = undefined;
        if (!pair[0] && !pair[1]) edgeToTris.delete(k);
      }
    };

    const vertexTri = new Map<Corner, TriRec>();
    for (const t of tris) {
      if (!t.alive) continue;
      registerTriEdges(t);
      vertexTri.set(t.a, t).set(t.b, t).set(t.c, t);
    }

    const flipEdge = (p: Corner, q: Corner): readonly [Corner, Corner] | null => {
      const k = edgeKey(p.index, q.index);
      const [t1, t2] = edgeToTris.get(k) ?? [];
      if (!t1 || !t2) return null;

      const r = thirdVertex(t1, p, q);
      const s = thirdVertex(t2, p, q);
      if (r === s) return null;

      // Verify strict convexity: diagonals (p, q) and (r, s) must strictly intersect.
      if (!segmentsProperlyIntersect(p, q, r, s)) {
        return null;
      }

      // External neighbors around quad (p, r, q, s).
      const nbPR = neighborAcross(t1, p, r);
      const nbRQ = neighborAcross(t1, r, q);
      const nbQS = neighborAcross(t2, q, s);
      const nbSP = neighborAcross(t2, s, p);

      unregisterTriEdges(t1);
      unregisterTriEdges(t2);

      // Changed in place: neighbours and the edge table point at these two, and their places in the list set the face order.
      Object.assign(t1, makeTriRec(r, s, p));
      Object.assign(t2, makeTriRec(s, r, q));

      // Wire neighbors for t1 (r, s, p) and t2 (s, r, q).
      setNeighborAcross(t1, r, s, t2);
      setNeighborAcross(t2, r, s, t1);

      setNeighborAcross(t1, p, r, nbPR);
      setNeighborAcross(t1, s, p, nbSP);
      replaceNeighbor(nbSP, t2, t1);

      setNeighborAcross(t2, r, q, nbRQ);
      replaceNeighbor(nbRQ, t1, t2);

      setNeighborAcross(t2, q, s, nbQS);

      registerTriEdges(t1);
      registerTriEdges(t2);
      vertexTri.set(p, t1);
      vertexTri.set(r, t1);
      vertexTri.set(s, t1);
      vertexTri.set(q, t2);
      return [r, s];
    };

    const findCrossingEdges = (u: Vertex, v: Vertex): [Corner, Corner][] => {
      // Find a triangle incident to u whose opposite edge crosses u -> v.
      const crossingAt = (t: TriRec): { tri: TriRec; p: Corner; q: Corner } | null => {
        if (!t.alive || !triHasVertex(t, u)) return null;
        const [p, q] = t.a === u ? [t.b, t.c] : t.b === u ? [t.c, t.a] : [t.a, t.b];
        return segmentsProperlyIntersect(u, v, p, q) ? { tri: t, p, q } : null;
      };
      let start: ReturnType<typeof crossingAt> = null;

      // Fan around u using BFS over incident triangles.
      const seed = vertexTri.get(u);
      if (seed && triHasVertex(seed, u)) {
        // A set visits triangles added during the walk, each of them once.
        const fan = new Set([seed]);
        for (const t of fan) {
          start = crossingAt(t);
          if (start) break;
          for (const nb of [t.na, t.nb, t.nc]) {
            if (nb?.alive && triHasVertex(nb, u)) fan.add(nb);
          }
        }
      }
      if (!start) {
        for (const t of tris) {
          start = crossingAt(t);
          if (start) break;
        }
      }
      if (!start) return [];

      let { tri, p, q } = start;
      const crossed: [Corner, Corner][] = [[p, q]];
      const guardLimit = tris.length + 10;
      for (let steps = 0; steps < guardLimit; steps++) {
        const nextTri = neighborAcross(tri, p, q);
        if (!nextTri?.alive) break;
        const w = thirdVertex(nextTri, p, q);
        if (w === v) break;
        if (segmentsProperlyIntersect(u, v, p, w)) {
          q = w;
          crossed.push([p, q]);
        } else if (segmentsProperlyIntersect(u, v, w, q)) {
          p = w;
          crossed.push([p, q]);
        } else {
          break;
        }
        tri = nextTri;
      }
      return crossed;
    };

    for (const { a: u, b: v } of constraints) {
      if (u === v) continue;
      const targetKey = edgeKey(u.index, v.index);
      if (edgeToTris.has(targetKey)) {
        constrained.add(targetKey);
        continue;
      }

      const crossing = findCrossingEdges(u, v);
      const newEdges: [Corner, Corner][] = [];
      let safety = crossing.length * crossing.length + 32;

      while (safety > 0) {
        safety -= 1;
        const edge = crossing.shift();
        if (!edge) break;
        const k = edgeKey(edge[0].index, edge[1].index);
        if (constrained.has(k) || !edgeToTris.has(k)) continue;
        const flipped = flipEdge(edge[0], edge[1]);
        if (!flipped) {
          crossing.push(edge);
          continue;
        }
        const [r, s] = flipped;
        if (edgeKey(r.index, s.index) === targetKey) {
          newEdges.push([r, s]);
        } else if (
          r !== u &&
          r !== v &&
          s !== u &&
          s !== v &&
          segmentsProperlyIntersect(u, v, r, s)
        ) {
          crossing.push([r, s]);
        } else {
          newEdges.push([r, s]);
        }
      }

      constrained.add(targetKey);

      // Restore Delaunay criterion on newly created non-constrained edges.
      for (let pass = 0; pass < 8; pass++) {
        let changed = false;
        for (const [i, [ep, eq]] of newEdges.entries()) {
          const ek = edgeKey(ep.index, eq.index);
          if (constrained.has(ek)) continue;
          const [t1, t2] = edgeToTris.get(ek) ?? [];
          if (!t1 || !t2) continue;
          const s = thirdVertex(t2, ep, eq);
          if (inCircumcircle(t1, s, -epsR2)) {
            const flipped = flipEdge(ep, eq);
            if (flipped) {
              newEdges[i] = [flipped[0], flipped[1]];
              changed = true;
            }
          }
        }
        if (!changed) break;
      }
    }
  }

  // Emit all alive triangles not touching super-triangle vertices.
  const faces: VertexTriangle[] = [];
  for (const { a, b, c, alive } of tris) {
    if (!alive) continue;
    if (!isVertex(a) || !isVertex(b) || !isVertex(c)) continue;
    if (sideOf(a, b, c) <= 1e-10) continue;
    faces.push({ a, b, c });
  }
  return faces;
}

function isFeatureLineInput(input: TinBreaklineInput): input is FeatureLine {
  return "vertices" in input;
}

function isPadExclusionConfig(
  pad: PadExclusionInput,
): pad is { readonly outline: readonly Vec2[]; readonly elevationMm?: number; readonly mode?: "hole" | "flat_pad" } {
  return !Array.isArray(pad) && typeof pad === "object" && pad !== null && "outline" in pad;
}

function slugId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `gs-${slug || "surface"}`;
}

/**
 * Build a constrained Delaunay `GradingSurface` from feature lines, spot points,
 * building-pad exclusions, and outer/hide boundaries.
 */
export function buildConstrainedTin(options: BuildConstrainedTinOptions): GradingSurface {
  const linearUnit: UnitFor<"length"> = options.linearUnit ?? "ft";
  const rawPts: { readonly id?: string; readonly xMm: number; readonly yMm: number; readonly zMm: number; readonly priority: number }[] = [];
  const rawPolylines: { readonly pts: readonly { readonly xMm: number; readonly yMm: number; readonly zMm: number }[]; readonly closed: boolean; readonly priority: number }[] = [];

  for (const p of options.points ?? []) {
    if (!Number.isFinite(p.xMm) || !Number.isFinite(p.yMm) || !Number.isFinite(p.elevationMm)) continue;
    rawPts.push({
      ...(p.id !== undefined ? { id: p.id } : {}),
      xMm: p.xMm,
      yMm: p.yMm,
      zMm: p.elevationMm,
      priority: p.priority ?? 0,
    });
  }

  for (const bl of options.breaklines ?? []) {
    if (isFeatureLineInput(bl)) {
      const resolved = resolveFeatureLinePoints(bl, options.elements);
      if (resolved.length < 2) continue;
      rawPolylines.push({
        pts: resolved.map((p) => ({ xMm: p.xMm, yMm: p.yMm, zMm: p.elevationMm })),
        closed: bl.closed,
        priority: bl.priority ?? 10,
      });
    } else {
      if (bl.points.length < 2) continue;
      rawPolylines.push({
        pts: bl.points.map((p) => ({ xMm: p.xMm, yMm: p.yMm, zMm: p.elevationMm })),
        closed: bl.closed === true,
        priority: bl.priority ?? 10,
      });
    }
  }

  // Handle pad exclusions (both hole outlines and flat-pad cutouts).
  const holePolygonsMm: Vec2[][] = [];
  for (const hide of options.hideBoundaries ?? []) {
    if (hide.length >= 3) holePolygonsMm.push([...hide]);
  }
  for (const pad of options.padExclusions ?? []) {
    const isCfg = isPadExclusionConfig(pad);
    const outline = isCfg ? pad.outline : pad;
    if (outline.length < 3) continue;
    const mode = isCfg ? (pad.mode ?? "hole") : "hole";
    const padElev = isCfg ? pad.elevationMm : undefined;
    if (mode === "hole") {
      holePolygonsMm.push([...outline]);
      if (padElev !== undefined && Number.isFinite(padElev)) {
        rawPolylines.push({
          pts: outline.map((p) => ({ xMm: p.x, yMm: p.y, zMm: padElev })),
          closed: true,
          priority: 20,
        });
      }
    } else if (padElev !== undefined && Number.isFinite(padElev)) {
      rawPolylines.push({
        pts: outline.map((p) => ({ xMm: p.x, yMm: p.y, zMm: padElev })),
        closed: true,
        priority: 25,
      });
    }
  }

  // Compute local shift origin in metres to maximize precision.
  let sumX = 0;
  let sumY = 0;
  let totalCount = 0;
  for (const p of rawPts) {
    sumX += p.xMm / MM_PER_M;
    sumY += p.yMm / MM_PER_M;
    totalCount += 1;
  }
  for (const pl of rawPolylines) {
    for (const p of pl.pts) {
      sumX += p.xMm / MM_PER_M;
      sumY += p.yMm / MM_PER_M;
      totalCount += 1;
    }
  }
  if (totalCount < 3) {
    return {
      id: options.id ?? slugId(options.name),
      name: options.name,
      role: options.role,
      linearUnit,
      sourceLinearUnit: linearUnit,
      points: [],
      faces: [],
    };
  }
  const originX = sumX / totalCount;
  const originY = sumY / totalCount;

  // Deduplicate vertices with priority precedence.
  const vertices: Vertex[] = [];
  const cellSize = DEDUP_TOL_M * 4;
  const grid = new Map<string, Vertex[]>();
  const addPoint = (xM: number, yM: number, zM: number, priority: number, preferredId?: string): Vertex => {
    const lx = xM - originX;
    const ly = yM - originY;
    const cx = Math.floor(lx / cellSize);
    const cy = Math.floor(ly / cellSize);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(`${cx + dx}:${cy + dy}`);
        if (!bucket) continue;
        for (const vertex of bucket) {
          if (Math.hypot(vertex.x - lx, vertex.y - ly) <= DEDUP_TOL_M) {
            if (priority > vertex.priority) {
              vertex.id = preferredId ?? vertex.id;
              vertex.z = zM;
              vertex.priority = priority;
            }
            return vertex;
          }
        }
      }
    }
    const index = vertices.length;
    const vertex: Vertex = { index, x: lx, y: ly, id: preferredId ?? `p${index + 1}`, z: zM, priority };
    vertices.push(vertex);
    const key = `${cx}:${cy}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push(vertex);
    else grid.set(key, [vertex]);
    return vertex;
  };

  for (const p of rawPts) {
    addPoint(p.xMm / MM_PER_M, p.yMm / MM_PER_M, p.zMm / MM_PER_M, p.priority, p.id);
  }

  const rawSegs: SegConstraint[] = [];
  for (const pl of rawPolylines) {
    const line = pl.pts.map((p) => addPoint(p.xMm / MM_PER_M, p.yMm / MM_PER_M, p.zMm / MM_PER_M, pl.priority));
    for (const [a, b] of polylineEdges(line, pl.closed)) {
      if (a !== b) rawSegs.push({ a, b, priority: pl.priority });
    }
  }

  // Split crossing breaklines at their intersection (higher priority sets z) and split at collinear interior vertices.
  const splitSegs: SegConstraint[] = [];
  const segSplits: Map<SegConstraint, { readonly t: number; readonly vertex: Vertex }[]> = new Map();
  const laterSegs = new Set(rawSegs);
  for (const s1 of rawSegs) {
    laterSegs.delete(s1);
    const { a, b } = s1;
    // A crossing found below can raise an end of s1. Its other crossings still use the heights it came with.
    const az = a.z;
    const bz = b.z;
    for (const s2 of laterSegs) {
      const { a: c, b: d } = s2;
      if (a === c || a === d || b === c || b === d) continue;
      const hit = segmentIntersectionT(a.x, a.y, b.x, b.y, c.x, c.y, d.x, d.y);
      if (!hit) continue;
      const ix = a.x + hit.t * (b.x - a.x);
      const iy = a.y + hit.t * (b.y - a.y);
      const iz = s1.priority >= s2.priority ? az + hit.t * (bz - az) : c.z + hit.u * (d.z - c.z);
      const prio = Math.max(s1.priority, s2.priority);
      const vertex = addPoint(ix + originX, iy + originY, iz, prio);
      const l1 = segSplits.get(s1) ?? [];
      l1.push({ t: hit.t, vertex });
      segSplits.set(s1, l1);
      const l2 = segSplits.get(s2) ?? [];
      l2.push({ t: hit.u, vertex });
      segSplits.set(s2, l2);
    }
  }

  for (const s of rawSegs) {
    const { a, b } = s;
    const splits = [...(segSplits.get(s) ?? [])];
    // Also check if any existing vertex sits strictly collinearly along segment (a, b).
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const abLen2 = abx * abx + aby * aby;
    if (abLen2 > 1e-12) {
      const abLen = Math.sqrt(abLen2);
      for (const vertex of vertices) {
        if (vertex === a || vertex === b) continue;
        const t = ((vertex.x - a.x) * abx + (vertex.y - a.y) * aby) / abLen2;
        if (t <= 1e-5 || t >= 1 - 1e-5) continue;
        const perp = Math.abs(sideOf(a, b, vertex)) / abLen;
        if (perp <= DEDUP_TOL_M) {
          splits.push({ t, vertex });
        }
      }
    }
    if (splits.length === 0) {
      splitSegs.push(s);
    } else {
      splits.sort((x, y) => x.t - y.t);
      let prev = s.a;
      for (const sp of splits) {
        if (sp.vertex !== prev) {
          splitSegs.push({ a: prev, b: sp.vertex, priority: s.priority });
          prev = sp.vertex;
        }
      }
      if (prev !== s.b) splitSegs.push({ a: prev, b: s.b, priority: s.priority });
    }
  }

  // Deduplicate constraint edges.
  const seenSeg = new Set<string>();
  const uniqueConstraints: SegConstraint[] = [];
  for (const s of splitSegs) {
    if (s.a === s.b) continue;
    const k = edgeKey(s.a.index, s.b.index);
    if (seenSeg.has(k)) continue;
    seenSeg.add(k);
    uniqueConstraints.push(s);
  }

  let faces = triangulateConstrained(vertices, uniqueConstraints);

  // Filter faces by outerBoundary and hide/hole boundaries using triangle centroid in model mm.
  const outerPoly = options.outerBoundary && options.outerBoundary.length >= 3 ? options.outerBoundary : null;
  if (outerPoly || holePolygonsMm.length > 0) {
    faces = faces.filter(({ a, b, c }) => {
      const cxMm = ((a.x + b.x + c.x) / 3 + originX) * MM_PER_M;
      const cyMm = ((a.y + b.y + c.y) / 3 + originY) * MM_PER_M;
      if (outerPoly && !pointInOrOnPolygon2d(cxMm, cyMm, outerPoly, 1)) return false;
      for (const hole of holePolygonsMm) {
        if (pointInPolygon2d(cxMm, cyMm, hole)) return false;
      }
      return true;
    });
  }

  // Compact unused vertices and convert coordinates into `linearUnit`.
  const outIndex = new Map<Vertex, number>();
  const outPoints: TinVertex[] = [];
  const outFaces: TinFace[] = [];
  const mapVert = (p: Vertex): number => {
    const hit = outIndex.get(p);
    if (hit !== undefined) return hit;
    const newIdx = outPoints.length;
    outIndex.set(p, newIdx);
    outPoints.push({
      id: p.id,
      easting: qty("length", to(qty("length", p.x + originX, "m"), linearUnit), linearUnit),
      northing: qty("length", to(qty("length", p.y + originY, "m"), linearUnit), linearUnit),
      elevation: qty("length", to(qty("length", p.z, "m"), linearUnit), linearUnit),
    });
    return newIdx;
  };
  for (const f of faces) {
    outFaces.push({ a: mapVert(f.a), b: mapVert(f.b), c: mapVert(f.c) });
  }

  return {
    id: options.id ?? slugId(options.name),
    name: options.name,
    role: options.role,
    linearUnit,
    sourceLinearUnit: linearUnit,
    points: outPoints,
    faces: outFaces,
  };
}

interface PointMm {
  /** Its place in the surface's point list, which is how faces name it. */
  readonly index: number;
  readonly id: string;
  readonly xMm: number;
  readonly yMm: number;
  readonly elevationMm: number;
}

function surfaceToPointsMm(surface: GradingSurface): PointMm[] {
  return surface.points.map((p, index) => ({
    index,
    id: p.id,
    xMm: to(p.easting, "mm"),
    yMm: to(p.northing, "mm"),
    elevationMm: to(p.elevation, "mm"),
  }));
}

interface PointTriangle {
  readonly a: PointMm;
  readonly b: PointMm;
  readonly c: PointMm;
}

/** The vertices of a merged surface, where points within 2 mm in plan share the first one added. */
function mergedVertices(linearUnit: UnitFor<"length">): { readonly points: readonly TinVertex[]; readonly add: (p: PointMm, id?: string) => number } {
  const points: TinVertex[] = [];
  const grid = new Map<string, { readonly index: number; readonly vertex: TinVertex }[]>();
  const cellMm = 20;

  const add = ({ id, xMm, yMm, elevationMm }: PointMm, vid = id): number => {
    const cx = Math.floor(xMm / cellMm);
    const cy = Math.floor(yMm / cellMm);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const bucket = grid.get(`${cx + dx}:${cy + dy}`);
        if (!bucket) continue;
        for (const { index, vertex } of bucket) {
          const ex = to(vertex.easting, "mm");
          const ey = to(vertex.northing, "mm");
          if (Math.hypot(ex - xMm, ey - yMm) <= 2) return index;
        }
      }
    }
    const index = points.length;
    const vertex: TinVertex = {
      id: vid,
      easting: qty("length", to(qty("length", xMm, "mm"), linearUnit), linearUnit),
      northing: qty("length", to(qty("length", yMm, "mm"), linearUnit), linearUnit),
      elevation: qty("length", to(qty("length", elevationMm, "mm"), linearUnit), linearUnit),
    };
    points.push(vertex);
    const key = `${cx}:${cy}`;
    const bucket = grid.get(key);
    if (bucket) bucket.push({ index, vertex });
    else grid.set(key, [{ index, vertex }]);
    return index;
  };
  return { points, add };
}

/** Chain single-sided boundary edges of a TIN into closed boundary loops (in vertex index space). */
function extractBoundaryLoops(faces: readonly TinFace[]): readonly (readonly number[])[] {
  const edgeCounts = new Map<string, { readonly u: number; readonly v: number; count: number }>();
  const addDirected = (u: number, v: number): void => {
    const k = edgeKey(u, v);
    const hit = edgeCounts.get(k);
    if (hit) hit.count += 1;
    else edgeCounts.set(k, { u, v, count: 1 });
  };
  for (const f of faces) {
    addDirected(f.a, f.b);
    addDirected(f.b, f.c);
    addDirected(f.c, f.a);
  }
  const adj = new Map<number, number[]>();
  const remaining = new Set<string>();
  for (const e of edgeCounts.values()) {
    if (e.count !== 1) continue;
    remaining.add(edgeKey(e.u, e.v));
    const lu = adj.get(e.u);
    if (lu) lu.push(e.v);
    else adj.set(e.u, [e.v]);
    const lv = adj.get(e.v);
    if (lv) lv.push(e.u);
    else adj.set(e.v, [e.u]);
  }

  const loops: number[][] = [];
  for (const startKey of [...remaining]) {
    if (!remaining.has(startKey)) continue;
    const [aStr, bStr] = startKey.split(":");
    const start = Number(aStr);
    const next = Number(bStr);
    if (!Number.isInteger(start) || !Number.isInteger(next)) continue;
    remaining.delete(startKey);
    const loop: number[] = [start, next];
    let curr = next;
    let prev = start;
    while (curr !== start) {
      const neighbors = adj.get(curr) ?? [];
      let picked = -1;
      for (const cand of neighbors) {
        if (cand === prev) continue;
        const ck = edgeKey(curr, cand);
        if (remaining.has(ck)) {
          picked = cand;
          remaining.delete(ck);
          break;
        }
      }
      if (picked < 0) break;
      if (picked === start) break;
      loop.push(picked);
      prev = curr;
      curr = picked;
    }
    if (loop.length >= 3) loops.push(loop);
  }
  return loops;
}

/**
 * Paste `overlaySurface` (e.g. proposed pad/grading) onto `baseSurface` (e.g. existing ground TIN).
 * Preserves the exact overlay triangles inside the overlay footprint and stitches a constrained
 * Delaunay mesh cleanly between the overlay perimeter and the surrounding base vertices.
 */
export function compositeSurfaces(
  baseSurface: GradingSurface,
  overlaySurface: GradingSurface,
  options?: CompositeSurfacesOptions,
): GradingSurface {
  const linearUnit: UnitFor<"length"> = options?.linearUnit ?? overlaySurface.linearUnit;
  const name = options?.name ?? `${baseSurface.name} + ${overlaySurface.name}`;
  const role: SurfaceRole = options?.role ?? overlaySurface.role;
  const id = options?.id ?? slugId(name);

  const basePts = surfaceToPointsMm(baseSurface);
  const ovPts = surfaceToPointsMm(overlaySurface);
  if (ovPts.length < 3 || overlaySurface.faces.length === 0) {
    return { ...baseSurface, id, name, role };
  }
  if (basePts.length < 3 || baseSurface.faces.length === 0) {
    return { ...overlaySurface, id, name, role };
  }

  const ovLoops = extractBoundaryLoops(overlaySurface.faces).map((loop) => loop.map((idx) => ovPts[idx]!));
  const ovPolys: Vec2[][] = ovLoops.map((loop) => loop.map((p) => ({ x: p.xMm, y: p.yMm })));

  // Exterior base points strictly outside the overlay boundary polygons.
  const exteriorBasePts: TinInputPoint[] = [];
  for (const p of basePts) {
    const insideAny = ovPolys.some((poly) => pointInOrOnPolygon2d(p.xMm, p.yMm, poly, 5));
    if (!insideAny) {
      exteriorBasePts.push({ id: `base-${p.id}`, xMm: p.xMm, yMm: p.yMm, elevationMm: p.elevationMm, priority: 1 });
    }
  }

  // Overlay boundary polylines serve as constrained stitching breaklines and hide boundaries for the exterior mesh.
  const overlayBoundaryBreaklines: TinBreaklinePolyline[] = ovLoops.map((loop) => ({
    points: loop.map((p) => ({ id: `ov-${p.id}`, xMm: p.xMm, yMm: p.yMm, elevationMm: p.elevationMm, priority: 20 })),
    closed: true,
    priority: 20,
  }));

  const exteriorSurface = buildConstrainedTin({
    id: `${id}-ext`,
    name: `${name} exterior`,
    role,
    linearUnit,
    points: exteriorBasePts,
    breaklines: overlayBoundaryBreaklines,
    hideBoundaries: ovPolys,
  });

  // Merge exterior triangles + exact original overlay triangles, deduplicating shared boundary vertices.
  const combined = mergedVertices(linearUnit);
  const combinedFaces: TinFace[] = [];

  // Insert overlay faces first so overlay vertices win at every seam edge.
  const ovMap = ovPts.map((p) => combined.add(p, `ov-${p.id}`));
  for (const f of overlaySurface.faces) {
    const a = ovMap[f.a];
    const b = ovMap[f.b];
    const c = ovMap[f.c];
    if (a !== undefined && b !== undefined && c !== undefined) {
      combinedFaces.push({ a, b, c });
    }
  }

  const extPts = surfaceToPointsMm(exteriorSurface);
  const extMap = extPts.map((p) => combined.add(p));
  for (const f of exteriorSurface.faces) {
    const a = extMap[f.a];
    const b = extMap[f.b];
    const c = extMap[f.c];
    if (a !== undefined && b !== undefined && c !== undefined && a !== b && b !== c && c !== a) {
      combinedFaces.push({ a, b, c });
    }
  }

  const sourceNotice = [...new Set([baseSurface.sourceNotice, overlaySurface.sourceNotice].filter(Boolean))].join("\n");
  return {
    id,
    name,
    role,
    linearUnit,
    sourceLinearUnit: linearUnit,
    ...(sourceNotice ? { sourceNotice } : {}),
    points: combined.points,
    faces: combinedFaces,
  };
}

function pointInTri2d(px: number, py: number, ax: number, ay: number, bx: number, by: number, cx: number, cy: number): boolean {
  const o1 = orient2d(ax, ay, bx, by, px, py);
  const o2 = orient2d(bx, by, cx, cy, px, py);
  const o3 = orient2d(cx, cy, ax, ay, px, py);
  const hasNeg = o1 < -1e-6 || o2 < -1e-6 || o3 < -1e-6;
  const hasPos = o1 > 1e-6 || o2 > 1e-6 || o3 > 1e-6;
  return !(hasNeg && hasPos);
}

/**
 * Incrementally rebuild only the dirty bounding box around an edited `FeatureLine`,
 * leaving all triangles outside the dirty region untouched and stitching cleanly at the seam.
 */
export function rebuildDirtyRegion(
  existingTin: GradingSurface,
  updatedFeatureLine: FeatureLine,
  padMarginMm = 5000,
  elements?: Readonly<Record<string, BimElement>>,
): DirtyRegionRebuildResult {
  const resolved = resolveFeatureLinePoints(updatedFeatureLine, elements);
  const ptsMm = surfaceToPointsMm(existingTin);

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of resolved) {
    if (p.xMm < minX) minX = p.xMm;
    if (p.yMm < minY) minY = p.yMm;
    if (p.xMm > maxX) maxX = p.xMm;
    if (p.yMm > maxY) maxY = p.yMm;
  }
  const margin = Math.max(0, padMarginMm);
  const dirtyBoundsMm: SurfaceBoundsMm = Number.isFinite(minX)
    ? { minX: minX - margin, minY: minY - margin, maxX: maxX + margin, maxY: maxY + margin }
    : { minX: 0, minY: 0, maxX: 0, maxY: 0 };

  if (!Number.isFinite(minX) || existingTin.faces.length === 0) {
    const rebuilt = buildConstrainedTin({
      id: existingTin.id,
      name: existingTin.name,
      role: existingTin.role,
      linearUnit: existingTin.linearUnit,
      points: ptsMm.map((p) => ({ id: p.id, xMm: p.xMm, yMm: p.yMm, elevationMm: p.elevationMm, priority: 1 })),
      breaklines: [updatedFeatureLine],
      elements,
    });
    return {
      surface: rebuilt,
      dirtyBoundsMm,
      untouchedFaceCount: 0,
      rebuiltFaceCount: rebuilt.faces.length,
      totalFaceCount: rebuilt.faces.length,
    };
  }

  const untouchedFaces: PointTriangle[] = [];
  const dirtyFaces: PointTriangle[] = [];
  const dirtyVerts = new Set<PointMm>();
  const linearUnit = existingTin.linearUnit;
  const out = mergedVertices(linearUnit);
  const outFaces: TinFace[] = [];

  for (const f of existingTin.faces) {
    const a = ptsMm[f.a];
    const b = ptsMm[f.b];
    const c = ptsMm[f.c];
    if (!a || !b || !c) continue;
    const fMinX = Math.min(a.xMm, b.xMm, c.xMm);
    const fMaxX = Math.max(a.xMm, b.xMm, c.xMm);
    const fMinY = Math.min(a.yMm, b.yMm, c.yMm);
    const fMaxY = Math.max(a.yMm, b.yMm, c.yMm);
    const overlaps =
      fMaxX >= dirtyBoundsMm.minX &&
      fMinX <= dirtyBoundsMm.maxX &&
      fMaxY >= dirtyBoundsMm.minY &&
      fMinY <= dirtyBoundsMm.maxY;
    if (overlaps) {
      dirtyFaces.push({ a, b, c });
      dirtyVerts.add(a).add(b).add(c);
    } else {
      untouchedFaces.push({ a, b, c });
      outFaces.push({ a: out.add(a), b: out.add(b), c: out.add(c) });
    }
  }

  // Extract seam edges shared between untouchedFaces and dirtyFaces.
  const untouchedEdgeSet = new Set<string>();
  for (const { a, b, c } of untouchedFaces) {
    untouchedEdgeSet.add(edgeKey(a.index, b.index));
    untouchedEdgeSet.add(edgeKey(b.index, c.index));
    untouchedEdgeSet.add(edgeKey(c.index, a.index));
  }

  const seamBreaklines: TinBreaklinePolyline[] = [];
  for (const f of dirtyFaces) {
    for (const [pu, pv] of [
      [f.a, f.b],
      [f.b, f.c],
      [f.c, f.a],
    ] as const) {
      if (untouchedEdgeSet.has(edgeKey(pu.index, pv.index))) {
        seamBreaklines.push({
          points: [
            { id: pu.id, xMm: pu.xMm, yMm: pu.yMm, elevationMm: pu.elevationMm, priority: 15 },
            { id: pv.id, xMm: pv.xMm, yMm: pv.yMm, elevationMm: pv.elevationMm, priority: 15 },
          ],
          closed: false,
          priority: 15,
        });
      }
    }
  }

  const dirtyPoints: TinInputPoint[] = [];
  for (const p of dirtyVerts) {
    dirtyPoints.push({ id: p.id, xMm: p.xMm, yMm: p.yMm, elevationMm: p.elevationMm, priority: 1 });
  }

  const rebuiltDirty = buildConstrainedTin({
    id: `${existingTin.id}-dirty`,
    name: `${existingTin.name} dirty`,
    role: existingTin.role,
    linearUnit: existingTin.linearUnit,
    points: dirtyPoints,
    breaklines: [...seamBreaklines, { ...updatedFeatureLine, priority: 25 }],
    elements,
  });

  const insideUntouchedFace = (x: number, y: number): boolean => {
    for (const { a, b, c } of untouchedFaces) {
      if (pointInTri2d(x, y, a.xMm, a.yMm, b.xMm, b.yMm, c.xMm, c.yMm)) return true;
    }
    return false;
  };

  // Add the rebuilt dirty faces that don't overlap the untouched ones.
  const dirtyOutPts = surfaceToPointsMm(rebuiltDirty);
  let rebuiltFaceCount = 0;
  for (const f of rebuiltDirty.faces) {
    const da = dirtyOutPts[f.a];
    const db = dirtyOutPts[f.b];
    const dc = dirtyOutPts[f.c];
    if (!da || !db || !dc) continue;
    if (insideUntouchedFace((da.xMm + db.xMm + dc.xMm) / 3, (da.yMm + db.yMm + dc.yMm) / 3)) continue;
    const a = out.add(da);
    const b = out.add(db);
    const c = out.add(dc);
    if (a !== b && b !== c && c !== a) {
      outFaces.push({ a, b, c });
      rebuiltFaceCount += 1;
    }
  }

  return {
    surface: {
      ...existingTin,
      linearUnit,
      points: out.points,
      faces: outFaces,
    },
    dirtyBoundsMm,
    untouchedFaceCount: untouchedFaces.length,
    rebuiltFaceCount,
    totalFaceCount: outFaces.length,
  };
}

const vec2Schema = z.object({ x: z.number().finite(), y: z.number().finite() }).strict();

const spotPointSchema = z
  .object({
    id: z.string().trim().min(1).max(120).optional(),
    xMm: z.number().finite(),
    yMm: z.number().finite(),
    elevationMm: z.number().finite(),
    priority: z.number().finite().optional(),
  })
  .strict();

export const buildGradingSurfaceCommandSchema = z
  .object({
    type: z.literal(BUILD_GRADING_SURFACE),
    sourceNotice: z.string().trim().min(1).max(2048).optional(),
    id: z.string().trim().min(1).max(120).optional(),
    name: z.string().trim().min(1).max(120),
    role: z.enum(["existing", "proposed", "unassigned"]).optional(),
    linearUnit: z.enum(["ft", "m", "mm", "in"]).optional(),
    /** Feature line element ids to triangulate; defaults to all non-parcel feature lines in the model. */
    featureLineIds: z.array(z.string().trim().min(1).max(120)).optional(),
    /** Additional spot elevations in model mm. */
    spotPoints: z.array(spotPointSchema).optional(),
    /** Spot elevation element ids (`civil.spot_elevation`) whose points become TIN vertices. Absent: none. */
    spotElevationIds: z.array(z.string().trim().min(1).max(120)).optional(),
    /** Optional building-pad exclusion hole polygons (model mm). */
    padExclusions: z.array(z.array(vec2Schema).min(3)).optional(),
    /** Optional outer clipping polygon (model mm). */
    outerBoundary: z.array(vec2Schema).min(3).optional(),
    /** Optional hide-boundary polygons (model mm). */
    hideBoundaries: z.array(z.array(vec2Schema).min(3)).optional(),
    /** Optional base grading surface id onto which the built surface is composited. */
    compositeBaseSurfaceId: z.string().trim().min(1).max(120).optional(),
    levelId: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export type BuildGradingSurfaceCommand = z.output<typeof buildGradingSurfaceCommandSchema>;

declare module "@permitzip/bim-kernel/commands" {
  interface PackCommandTypes {
    [BUILD_GRADING_SURFACE]: BuildGradingSurfaceCommand;
  }
}

function verifySpotVertices(surface: GradingSurface, named: ReadonlyMap<string, SpotElevation>, composite: boolean): void {
  const matched = new Set<string>();
  for (const point of surface.points) {
    // compositeSurfaces prefixes the overlay's point ids to distinguish them from the base.
    if (composite && !point.id.startsWith("ov-")) continue;
    const id = composite ? point.id.slice(3) : point.id;
    const spot = named.get(id);
    if (!spot) continue;
    const errorMm = Math.hypot(to(point.easting, "mm") - spot.xMm, to(point.northing, "mm") - spot.yMm, to(point.elevation, "mm") - spot.elevationMm);
    // Allow floating-point conversion noise only, never the TIN's geometric merge tolerance.
    if (matched.has(id) || !(errorMm <= 1e-6)) {
      refuse("invalid_value", `Spot elevation ${id} conflicts with another vertex. Check the id, position and height.`, [asElementId(id)]);
    }
    matched.add(id);
  }
  for (const id of named.keys()) {
    if (!matched.has(id)) {
      refuse("invalid_value", `Spot elevation ${id} did not form its own vertex. Check for coincident points or a boundary that clips the spot.`, [asElementId(id)]);
    }
  }
}

function executeBuildGradingSurface(model: ModelState, command: PackCommand): ExecuteResult {
  const parsed = buildGradingSurfaceCommandSchema.safeParse(command);
  if (!parsed.success) {
    refuse("invalid_value", `Invalid grading surface command: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
  }
  const data = parsed.data;
  const targetId = data.id ?? slugId(data.name);
  const id = asElementId(targetId);
  const reader = new TrackedReader(model);
  const existing = reader.find(id);
  if (existing && String(existing.kind) !== GRADING_SURFACE_KIND) {
    refuse("already_exists", `Element ID ${id} already belongs to a ${existing.kind}. Choose a different grading surface ID.`, [id]);
  }
  // Explicit choices must track only the supplied elements, including the empty DEM-only case.
  const selectedLines: FeatureLine[] = [];
  if (data.featureLineIds !== undefined) {
    for (const fid of data.featureLineIds) {
      const el = reader.find(asElementId(fid));
      const decoded = isLiveElement(el) ? decodeFeatureLineRecord(el) : null;
      if (!decoded?.ok) refuse("element_not_found", `Feature line ${fid} does not exist in the model.`);
      selectedLines.push(decoded.featureLine);
    }
  } else {
    for (const line of readFeatureLines(model.elements).featureLines) {
      if (!NON_GRADING_FEATURE_LINE_ROLES.has(line.role)) selectedLines.push(line);
    }
  }

  const spotPoints = [...(data.spotPoints ?? [])];
  const named = new Map<string, SpotElevation>();
  for (const sid of data.spotElevationIds ?? []) {
    if (named.has(sid)) continue;
    const el = reader.find(asElementId(sid));
    const spot = isLiveElement(el) && String(el.kind) === SPOT_ELEVATION_KIND ? readSpotElevation(el) : null;
    if (!spot) refuse("element_not_found", `Spot elevation ${sid} does not exist in the model. Place it first, or leave it out of spotElevationIds.`, [asElementId(sid)]);
    named.set(sid, spot);
    spotPoints.push({ id: spot.id, xMm: spot.xMm, yMm: spot.yMm, elevationMm: spot.elevationMm });
  }

  const role: SurfaceRole = data.role ?? "proposed";
  const linearUnit: UnitFor<"length"> = data.linearUnit ?? "ft";

  let built = buildConstrainedTin({
    id: targetId,
    name: data.name,
    role,
    linearUnit,
    ...(spotPoints.length > 0 ? { points: spotPoints } : {}),
    breaklines: selectedLines,
    ...(data.padExclusions ? { padExclusions: data.padExclusions } : {}),
    ...(data.outerBoundary ? { outerBoundary: data.outerBoundary } : {}),
    ...(data.hideBoundaries ? { hideBoundaries: data.hideBoundaries } : {}),
    elements: model.elements,
  });

  if (built.faces.length === 0) {
    refuse("invalid_value", `Could not triangulate grading surface ${data.name}: at least 3 non-collinear points are required.`);
  }

  if (data.compositeBaseSurfaceId !== undefined) {
    const record = reader.find(asElementId(data.compositeBaseSurfaceId));
    const base = isLiveElement(record) ? decodeGradingRecord(record) : null;
    if (!base?.ok) {
      refuse("element_not_found", `Composite base surface ${data.compositeBaseSurfaceId} does not exist in the model.`);
    }
    built = compositeSurfaces(base.surface, built, { id: targetId, name: data.name, role, linearUnit });
  }

  // A named survey or design value must still be a unique vertex after deduplication,
  // breakline priority, boundary clipping and optional overlay stitching.
  if (named.size) verifySpotVertices(built, named, data.compositeBaseSurfaceId !== undefined);

  const working = draftElements(model.elements);
  const levelInfo = data.levelId
    ? (() => {
        const lvl = working[data.levelId];
        return { levelId: data.levelId, levelName: lvl?.kind === "level" ? lvl.name : data.levelId };
      })()
    : undefined;

  working[id] = gradingSurfaceRecord(id, data.sourceNotice ? { ...built, sourceNotice: data.sourceNotice } : built, levelInfo);

  return finish(reader, working, [id], [], () => [], {
    summary: [
      `${existing ? "Updated" : "Built"} grading surface ${built.name} (${built.role}): ${built.points.length} vertices, ${built.faces.length} triangles.`,
    ],
  });
}

/** Command definition for `civil.build_grading_surface`. */
export const BUILD_GRADING_SURFACE_COMMAND: PackCommandDef = {
  type: BUILD_GRADING_SURFACE,
  schema: buildGradingSurfaceCommandSchema,
  execute(model, command) {
    return guard(() => executeBuildGradingSurface(model, command));
  },
};
