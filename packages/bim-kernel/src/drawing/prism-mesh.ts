import { signedPolygonArea } from "../placement/area-pieces";
import type { HollowPrism } from "../part-model/engine";
import type { Vec3 } from "../parts";
import type { Vec2 } from "../types";
import { triangulateSimplePolygon } from "./polygon-clip";

/** Three corners of a ring, by index. */
type Triangle = readonly [number, number, number];

/**
 * A simple outline pushed up from z0 to z1 as a closed mesh, faces turned out: its top and bottom triangulated, one
 * quad per side. Null when the triangles don't cover it exactly from its own corners (then the caller draws its hull).
 * `place` moves each corner into the caller's frame; it must not mirror them.
 */
export function prismMesh(outline: readonly Vec2[], z0: number, z1: number, place = (x: number, y: number, z: number): Vec3 => [x, y, z]): { positions: Float64Array; indices: Uint32Array } | null {
  const ring = signedPolygonArea(outline) < 0 ? [...outline].reverse() : [...outline];
  const n = ring.length;
  const at = new Map(ring.map((p, i) => [`${p.x},${p.y}`, i]));
  const tris = triangulateSimplePolygon(ring, true);
  if (tris.length !== n - 2) return null;
  const caps: Triangle[] = [];
  let covered = 0;
  for (const tri of tris) {
    const [a, b, c] = tri.map((p) => at.get(`${p.x},${p.y}`));
    if (a === undefined || b === undefined || c === undefined) return null;
    caps.push([a, b, c]);
    covered += signedPolygonArea(tri);
  }
  const area = signedPolygonArea(ring);
  if (!(z1 > z0 && area > 0) || Math.abs(covered - area) > 1e-6 * Math.max(1, area)) return null;
  const positions = new Float64Array(n * 6);
  ring.forEach((p, i) => {
    positions.set(place(p.x, p.y, z0), i * 3);
    positions.set(place(p.x, p.y, z1), (n + i) * 3);
  });
  return { positions, indices: prismIndices(n, caps) };
}

/** The two proven convex end rings of a translated loft in their local frame.
 * Use the actual displaced ends even when the sketch grid rounded a corner. */
export function convexPrismMesh([a, b]: HollowPrism): { positions: Float64Array; indices: Uint32Array } {
  const n = a.length;
  const positions = new Float64Array(6 * n);
  // Orient the first ring toward the other end, including reflected features.
  const [[x, y, z], [ux, uy, uz], [vx, vy, vz]] = a;
  const [[dx, dy, dz]] = b;
  const span = (dx - x) * ((uy - y) * (vz - z) - (uz - z) * (vy - y))
    + (dy - y) * ((uz - z) * (vx - x) - (ux - x) * (vz - z))
    + (dz - z) * ((ux - x) * (vy - y) - (uy - y) * (vx - x));
  const [bottom, top] = span < 0 ? [[...a].reverse(), [...b].reverse()] : [a, b];
  bottom.forEach((p, i) => positions.set(p, i * 3));
  top.forEach((p, i) => positions.set(p, (n + i) * 3));
  const caps = Array.from({ length: n - 2 }, (_, i): Triangle => [0, i + 1, i + 2]);
  return { positions, indices: prismIndices(n, caps) };
}

function prismIndices(n: number, caps: readonly Triangle[]): Uint32Array {
  const indices: number[] = [];
  for (const [a, b, c] of caps) {
    indices.push(a, c, b, n + a, n + b, n + c);
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    indices.push(i, j, n + j, i, n + j, n + i);
  }
  return Uint32Array.from(indices);
}
