// SPDX-License-Identifier: Apache-2.0
import { clippedFaceContact, isReferenceTriangle } from "@permitzip/bim-kernel";
import { aabbOfPoints, p3, triangleNormal, type Aabb, type Convex, type P3 } from "./convex";

const dot = (p: P3, n: P3) => p.x * n.x + p.y * n.y + p.z * n.z;

/** A face and its bounds, kept flat because every run is tested against every face. */
interface Face {
  readonly a: P3; readonly b: P3; readonly c: P3;
  readonly x0: number; readonly y0: number; readonly z0: number; readonly x1: number; readonly y1: number; readonly z1: number;
}

// Slices supply immutable occurrence arrays of at most 2,048 faces. Read and
// validate the whole occurrence once, including triangles outside this
// particular candidate run. Null when any face is unusable.
const facesByOccurrence = new WeakMap<readonly number[], readonly Face[] | null>();

/** The point whose x is at `i` in flat coordinates, or undefined past their end. */
function pointAt(xyz: readonly number[], i: number): P3 | undefined {
  const x = xyz[i], y = xyz[i + 1], z = xyz[i + 2];
  return x === undefined || y === undefined || z === undefined ? undefined : p3(x, y, z);
}

function readFaces(xyz: readonly number[]): readonly Face[] | null {
  const faces: Face[] = [];
  for (let i = 0; i < xyz.length; i += 9) {
    const a = pointAt(xyz, i), b = pointAt(xyz, i + 3), c = pointAt(xyz, i + 6);
    if (!a || !b || !c) return null;
    const corners = [a, b, c];
    if (!isReferenceTriangle(corners)) return null;
    const { min, max } = aabbOfPoints(corners);
    faces.push({ a, b, c, x0: min.x, y0: min.y, z0: min.z, x1: max.x, y1: max.y, z1: max.z });
  }
  return faces;
}

function facesOf(xyz: readonly number[]): readonly Face[] | null {
  let faces = facesByOccurrence.get(xyz);
  if (faces === undefined) {
    faces = readFaces(xyz);
    facesByOccurrence.set(xyz, faces);
  }
  return faces;
}

/** A point on a crossing, null for a miss, undefined if the bounds review
 * must stand. An entire run inside the bounds could lie inside material
 * without crossing a face. Never call that clear on surface evidence alone. */
export function linkedFaceCrossing(pieces: readonly Convex[], box: Aabb, xyz: readonly number[], tolerance: number): P3 | null | undefined {
  if (!pieces.length) return undefined;
  const faces = facesOf(xyz);
  if (!faces?.length) return undefined;
  let enclosed = false;
  for (const piece of pieces) {
    const { min, max } = aabbOfPoints(piece.points);
    if (min.x >= box.min.x && min.y >= box.min.y && min.z >= box.min.z &&
        max.x <= box.max.x && max.y <= box.max.y && max.z <= box.max.z) enclosed = true;
    const ranges = piece.normals.map(n => {
      const values = piece.points.map(p => dot(p, n));
      return { n, lo: Math.min(...values) + tolerance, hi: Math.max(...values) - tolerance };
    });
    if (ranges.length < 3 || ranges.some(({ lo, hi }) => lo >= hi)) return undefined;
    const planes = ranges.flatMap(({ n, lo, hi }) => [
      { normal: n, constant: -lo }, { normal: p3(-n.x, -n.y, -n.z), constant: hi },
    ]);
    for (const face of faces) {
      if (face.x1 <= min.x || face.x0 >= max.x ||
          face.y1 <= min.y || face.y0 >= max.y ||
          face.z1 <= min.z || face.z0 >= max.z) continue;
      const contact = clippedFaceContact([face.a, face.b, face.c], planes);
      if (contact?.kind === "interior") return contact.pointMm;
    }
  }
  return enclosed ? undefined : null;
}

// Only suppress a clearance review when the occurrence is a closed shell.
// An open subset of valid triangles can miss the zone. Require one reverse
// edge per edge, without snapping cracks shut, and the exact indexed bounds.
// Cache by the immutable occurrence so many zones can share the same roof.
const closedBounds = new WeakMap<readonly number[], Aabb | null>();
function shellBounds(faces: readonly Face[]): Aabb | null {
  const edges = new Map<string, P3>();
  const points: P3[] = [];
  const vertex = (p: P3) => `${p.x},${p.y},${p.z}`;
  /** False when another face already runs along this edge the same way. */
  const addEdge = (from: P3, to: P3, normal: P3): boolean => {
    const edge = `${vertex(from)}|${vertex(to)}`;
    if (edges.has(edge)) return false;
    edges.set(edge, normal);
    return true;
  };
  for (const { a, b, c } of faces) {
    const normal = triangleNormal(a, b, c);
    if (!normal) return null;
    if (!addEdge(a, b, normal) || !addEdge(b, c, normal) || !addEdge(c, a, normal)) return null;
    points.push(a, b, c);
  }
  for (const [edge, normal] of edges) {
    const [a, b] = edge.split("|");
    const adjacent = edges.get(`${b}|${a}`);
    // Reversed copies and double-sided sheets also pair every edge.
    // Faces folded flat onto one another give no evidence of a solid.
    if (!adjacent || dot(normal, adjacent) <= -1 + 1e-9) return null;
  }
  return aabbOfPoints(points);
}

/** The zone is already inset by the clearance tolerance. A face crossing,
 * possible containment, or incomplete evidence leaves the review in place. */
export function linkedClearanceMiss(zone: Convex, box: Aabb, xyz: readonly number[]): boolean {
  const faces = facesOf(xyz);
  if (!faces || linkedFaceCrossing([zone], box, xyz, 0) !== null) return false;
  let bounds = closedBounds.get(xyz);
  if (bounds === undefined) {
    bounds = shellBounds(faces);
    closedBounds.set(xyz, bounds);
  }
  return bounds !== null && (["x", "y", "z"] as const).every(axis =>
    bounds.min[axis] === box.min[axis] && bounds.max[axis] === box.max[axis]);
}

/** Highest face at the placement point in world mm. Same projected triangle
 * test as linked point samples. Never assume a height for a vertical face,
 * an invalid occurrence, or a point outside the measured surface. */
export function linkedTopAt(xyz: readonly number[], x: number, y: number): number | undefined {
  let top: number | undefined;
  for (const { a, b, c } of facesOf(xyz) ?? []) {
    const bx = b.x - a.x, by = b.y - a.y;
    const cx = c.x - a.x, cy = c.y - a.y;
    const det = bx * cy - cx * by;
    if (Math.abs(det) < 1e-9) continue;
    const u = ((x - a.x) * cy - (y - a.y) * cx) / det;
    const v = (bx * (y - a.y) - by * (x - a.x)) / det;
    if (!(u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9)) continue;
    const z = a.z + u * (b.z - a.z) + v * (c.z - a.z);
    if (top === undefined || z > top) top = z;
  }
  return top;
}
