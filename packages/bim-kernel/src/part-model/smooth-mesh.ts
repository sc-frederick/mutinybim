/**
 * Smooth surfaces from a coarse mesh (Catmull-Clark). Every number a vertex
 * carries, its place and any weights beside it, goes through the same rules,
 * so what is written at a few points varies smoothly over the whole surface.
 * Each step cuts a face into one face per corner. Pure arithmetic: the same
 * mesh gives the same bytes in every host.
 *
 * One step costs its faces. Nothing here knows what the surface is of.
 */

export interface FaceMesh {
  /** `stride` numbers per vertex, x y z first. */
  readonly values: Float64Array;
  readonly stride: number;
  /** Where each face's corners begin in `corners`, and the end of the last. */
  readonly starts: Uint32Array;
  /** Vertex numbers, counter-clockwise seen from outside. */
  readonly corners: Uint32Array;
  /** Two numbers per corner. Kept per corner, so a seam can meet itself. */
  readonly uvs: Float64Array;
  /** A tag per face, passed on to the faces it is cut into. */
  readonly tags: Uint16Array;
  /** Edges the surface breaks along, by `edgeKey`. An edge with one face always does. */
  readonly sharp: ReadonlySet<number>;
}

const KEY = 2 ** 26;
export const edgeKey = (a: number, b: number): number => (a < b ? a * KEY + b : b * KEY + a);

export interface FaceEdges {
  readonly count: number;
  /** The vertices at each edge's ends: 2 per edge. */
  readonly ends: Uint32Array;
  /** The corners it leaves from in its first and second face: 2 per edge, `NO_SIDE` where there is no second. */
  readonly sides: Uint32Array;
  /** The edge from each corner to the next one round its face. */
  readonly ofCorner: Uint32Array;
  readonly faceOfCorner: Uint32Array;
  readonly broken: Uint8Array;
  /** An edge with more than two faces, where no surface is smooth. -1: none. */
  readonly crowded: number;
}

export const NO_SIDE = 0xffffffff;

export function edgesOf({ starts, corners, sharp }: Pick<FaceMesh, "starts" | "corners" | "sharp">): FaceEdges {
  const faces = starts.length - 1;
  const known = new Map<number, number>();
  const ends = new Uint32Array(corners.length * 2);
  const sides = new Uint32Array(corners.length * 2).fill(NO_SIDE);
  const ofCorner = new Uint32Array(corners.length);
  const faceOfCorner = new Uint32Array(corners.length);
  let crowded = -1;
  for (let f = 0; f < faces; f++) {
    const first = starts[f] ?? 0;
    const end = starts[f + 1] ?? 0;
    for (let c = first; c < end; c++) {
      const a = corners[c] ?? 0;
      const b = corners[c + 1 < end ? c + 1 : first] ?? 0;
      const key = edgeKey(a, b);
      let e = known.get(key);
      if (e === undefined) {
        e = known.size;
        known.set(key, e);
        ends[e * 2] = a;
        ends[e * 2 + 1] = b;
        sides[e * 2] = c;
      } else if (sides[e * 2 + 1] === NO_SIDE) sides[e * 2 + 1] = c;
      else crowded = e;
      ofCorner[c] = e;
      faceOfCorner[c] = f;
    }
  }
  const broken = new Uint8Array(known.size);
  for (const [key, e] of known) broken[e] = sides[e * 2 + 1] === NO_SIDE || sharp.has(key) ? 1 : 0;
  return { count: known.size, ends, sides, ofCorner, faceOfCorner, broken, crowded };
}

/** One step's new points, `stride` numbers each: the old vertices moved, then a point per edge, then one per face. */
function stepPoints({ starts, corners }: Pick<FaceMesh, "starts" | "corners">, values: Float64Array, stride: number, edges: FaceEdges): Float64Array {
  const vertices = values.length / stride;
  const faces = starts.length - 1;
  const { ends, sides, faceOfCorner, broken } = edges;
  const out = new Float64Array((vertices + edges.count + faces) * stride);
  const edgeAt = vertices * stride;
  const faceAt = (vertices + edges.count) * stride;
  for (let f = 0; f < faces; f++) {
    const n = (starts[f + 1] ?? 0) - (starts[f] ?? 0);
    for (let c = starts[f] ?? 0; c < (starts[f + 1] ?? 0); c++) for (let k = 0; k < stride; k++) out[faceAt + f * stride + k] = (out[faceAt + f * stride + k] ?? 0) + ((values[(corners[c] ?? 0) * stride + k] ?? 0) / n);
  }
  const valence = new Uint16Array(vertices);
  const around = new Uint16Array(vertices);
  const breaks = new Uint16Array(vertices);
  const smooth = new Float64Array(vertices * stride);
  const crease = new Float64Array(vertices * stride);
  for (let e = 0; e < edges.count; e++) {
    const a = ends[e * 2] ?? 0;
    const b = ends[e * 2 + 1] ?? 0;
    const cut = broken[e] === 1;
    const f0 = faceOfCorner[sides[e * 2] ?? 0] ?? 0;
    const f1 = cut ? 0 : (faceOfCorner[sides[e * 2 + 1] ?? 0] ?? 0);
    for (let k = 0; k < stride; k++) {
      const pa = values[a * stride + k] ?? 0;
      const pb = values[b * stride + k] ?? 0;
      out[edgeAt + e * stride + k] = cut ? (pa + pb) / 2 : (pa + pb + (out[faceAt + f0 * stride + k] ?? 0) + (out[faceAt + f1 * stride + k] ?? 0)) / 4;
      smooth[a * stride + k] = (smooth[a * stride + k] ?? 0) + (pa + pb);
      smooth[b * stride + k] = (smooth[b * stride + k] ?? 0) + (pa + pb);
      if (cut) {
        crease[a * stride + k] = (crease[a * stride + k] ?? 0) + pb;
        crease[b * stride + k] = (crease[b * stride + k] ?? 0) + pa;
      }
    }
    valence[a] = (valence[a] ?? 0) + 1;
    valence[b] = (valence[b] ?? 0) + 1;
    if (cut) {
      breaks[a] = (breaks[a] ?? 0) + 1;
      breaks[b] = (breaks[b] ?? 0) + 1;
    }
  }
  for (let c = 0; c < corners.length; c++) {
    const v = corners[c] ?? 0;
    around[v] = (around[v] ?? 0) + 1;
    for (let k = 0; k < stride; k++) smooth[v * stride + k] = (smooth[v * stride + k] ?? 0) + (out[faceAt + (faceOfCorner[c] ?? 0) * stride + k] ?? 0);
  }
  for (let v = 0; v < vertices; v++) {
    const n = valence[v] ?? 0;
    for (let k = 0; k < stride; k++) {
      const i = v * stride + k;
      const p = values[i] ?? 0;
      // The corner of a sheet, and where three breaks meet, stay put.
      out[i] = n === 0 || (breaks[v] ?? 0) > 2 || (around[v] === 1 && n === 2) ? p
        : breaks[v] === 2 ? (6 * p + (crease[i] ?? 0)) / 8
        : ((smooth[i] ?? 0) / n + (n - 3) * p) / n;
    }
  }
  return out;
}

/** The mesh after one step: four-sided faces, one for each corner there was. */
export function refineMesh(mesh: FaceMesh): FaceMesh {
  const { values, stride, starts, corners, uvs, tags } = mesh;
  const edges = edgesOf(mesh);
  const vertices = values.length / stride;
  const faces = starts.length - 1;
  const next = new Uint32Array(corners.length * 4);
  const nextUvs = new Float64Array(corners.length * 8);
  const nextTags = new Uint16Array(corners.length);
  for (let f = 0; f < faces; f++) {
    const first = starts[f] ?? 0;
    const end = starts[f + 1] ?? 0;
    let u = 0;
    let v = 0;
    for (let c = first; c < end; c++) {
      u += (uvs[c * 2] ?? 0) / (end - first);
      v += (uvs[c * 2 + 1] ?? 0) / (end - first);
    }
    for (let c = first; c < end; c++) {
      const after = c + 1 < end ? c + 1 : first;
      const before = c > first ? c - 1 : end - 1;
      const cu = uvs[c * 2] ?? 0;
      const cv = uvs[c * 2 + 1] ?? 0;
      next[c * 4] = corners[c] ?? 0;
      next[c * 4 + 1] = vertices + (edges.ofCorner[c] ?? 0);
      next[c * 4 + 2] = vertices + edges.count + f;
      next[c * 4 + 3] = vertices + (edges.ofCorner[before] ?? 0);
      nextUvs[c * 8] = cu;
      nextUvs[c * 8 + 1] = cv;
      nextUvs[c * 8 + 2] = (cu + (uvs[after * 2] ?? 0)) / 2;
      nextUvs[c * 8 + 3] = (cv + (uvs[after * 2 + 1] ?? 0)) / 2;
      nextUvs[c * 8 + 4] = u;
      nextUvs[c * 8 + 5] = v;
      nextUvs[c * 8 + 6] = (cu + (uvs[before * 2] ?? 0)) / 2;
      nextUvs[c * 8 + 7] = (cv + (uvs[before * 2 + 1] ?? 0)) / 2;
      nextTags[c] = tags[f] ?? 0;
    }
  }
  const sharp = new Set<number>();
  for (let e = 0; e < edges.count; e++) {
    if (!edges.broken[e]) continue;
    sharp.add(edgeKey(edges.ends[e * 2] ?? 0, vertices + e));
    sharp.add(edgeKey(edges.ends[e * 2 + 1] ?? 0, vertices + e));
  }
  return { values: stepPoints(mesh, values, stride, edges), stride, starts: Uint32Array.from({ length: corners.length + 1 }, (_, i) => i * 4), corners: next, uvs: nextUvs, tags: nextTags, sharp };
}

/**
 * Where a vertex ends up after steps without end, from its own and its
 * neighbours' values one step or more on: `near` is 4 × its edge neighbours
 * and 1 × the vertices across its faces, `crease` its neighbours along breaks.
 */
function limitOf(p: number, near: number, crease: number, valence: number, faces: number, breaks: number): number {
  if (valence === 0 || breaks > 2 || (faces === 1 && valence === 2)) return p;
  return breaks === 2 ? (4 * p + crease) / 6 : (valence * valence * p + near) / (valence * (valence + 5));
}

/** Every vertex moved to the smooth surface itself. All faces four-sided. */
export function limitMesh(mesh: FaceMesh): FaceMesh {
  const { values, stride, corners } = mesh;
  const count = values.length / stride;
  const edges = edgesOf(mesh);
  const near = new Float64Array(values.length);
  const crease = new Float64Array(values.length);
  const valence = new Uint16Array(count);
  const faces = new Uint16Array(count);
  const breaks = new Uint16Array(count);
  for (let i = 0; i < edges.count * 2; i++) {
    const v = edges.ends[i] ?? 0;
    const other = edges.ends[i ^ 1] ?? 0;
    const cut = edges.broken[i >> 1] === 1;
    valence[v] = (valence[v] ?? 0) + 1;
    if (cut) breaks[v] = (breaks[v] ?? 0) + 1;
    for (let k = 0; k < stride; k++) {
      near[v * stride + k] = (near[v * stride + k] ?? 0) + 4 * (values[other * stride + k] ?? 0);
      if (cut) crease[v * stride + k] = (crease[v * stride + k] ?? 0) + (values[other * stride + k] ?? 0);
    }
  }
  for (let c = 0; c < corners.length; c++) {
    const v = corners[c] ?? 0;
    faces[v] = (faces[v] ?? 0) + 1;
    const across = corners[c - (c % 4) + ((c + 2) % 4)] ?? 0;
    for (let k = 0; k < stride; k++) near[v * stride + k] = (near[v * stride + k] ?? 0) + (values[across * stride + k] ?? 0);
  }
  const out = new Float64Array(values.length);
  for (let v = 0; v < count; v++) for (let k = 0; k < stride; k++) {
    const i = v * stride + k;
    out[i] = limitOf(values[i] ?? 0, near[i] ?? 0, crease[i] ?? 0, valence[v] ?? 0, faces[v] ?? 0, breaks[v] ?? 0);
  }
  return { ...mesh, values: out };
}

const FIT_STEPS = 14;
/** Past 1 the fit closes faster, and under 2 it always closes. */
const FIT_PUSH = 1.5;

/**
 * The mesh moved so its smooth surface goes through the places its vertices
 * were written at, instead of inside them. Costs `FIT_STEPS` steps of the
 * coarse mesh, whatever it is drawn at.
 */
export function fitMesh(mesh: FaceMesh): FaceMesh {
  const { values, stride, corners } = mesh;
  const edges = edgesOf(mesh);
  const vertices = values.length / stride;
  const goal = new Float64Array(vertices * 3);
  for (let v = 0; v < vertices; v++) for (let k = 0; k < 3; k++) goal[v * 3 + k] = values[v * stride + k] ?? 0;
  const places = goal.slice();
  const near = new Float64Array(vertices * 3);
  const crease = new Float64Array(vertices * 3);
  const valence = new Uint16Array(vertices);
  const faces = new Uint16Array(vertices);
  const breaks = new Uint16Array(vertices);
  for (let i = 0; i < edges.count * 2; i++) {
    valence[edges.ends[i] ?? 0] = (valence[edges.ends[i] ?? 0] ?? 0) + 1;
    if (edges.broken[i >> 1]) breaks[edges.ends[i] ?? 0] = (breaks[edges.ends[i] ?? 0] ?? 0) + 1;
  }
  for (const v of corners) faces[v] = (faces[v] ?? 0) + 1;
  for (let step = 0; step < FIT_STEPS; step++) {
    const points = stepPoints(mesh, places, 3, edges);
    near.fill(0);
    crease.fill(0);
    for (let i = 0; i < edges.count * 2; i++) {
      const v = edges.ends[i] ?? 0;
      for (let k = 0; k < 3; k++) {
        const p = points[(vertices + (i >> 1)) * 3 + k] ?? 0;
        near[v * 3 + k] = (near[v * 3 + k] ?? 0) + 4 * p;
        if (edges.broken[i >> 1]) crease[v * 3 + k] = (crease[v * 3 + k] ?? 0) + p;
      }
    }
    for (let c = 0; c < corners.length; c++) for (let k = 0; k < 3; k++) near[(corners[c] ?? 0) * 3 + k] = (near[(corners[c] ?? 0) * 3 + k] ?? 0) + (points[(vertices + edges.count + (edges.faceOfCorner[c] ?? 0)) * 3 + k] ?? 0);
    for (let v = 0; v < vertices; v++) for (let k = 0; k < 3; k++) {
      const i = v * 3 + k;
      places[i] = (places[i] ?? 0) + FIT_PUSH * ((goal[i] ?? 0) - limitOf(points[i] ?? 0, near[i] ?? 0, crease[i] ?? 0, valence[v] ?? 0, faces[v] ?? 0, breaks[v] ?? 0));
    }
  }
  const out = values.slice();
  for (let v = 0; v < vertices; v++) for (let k = 0; k < 3; k++) out[v * stride + k] = places[v * 3 + k] ?? 0;
  return { ...mesh, values: out };
}

/** The vertices a renderer needs: one per vertex, side of a break, and place in a tag's uvs. */
export interface SplitVertices {
  /** The mesh vertex each one stands at. */
  readonly vertex: Uint32Array;
  /** Unit normals, 3 each. */
  readonly normals: Float32Array;
  /** A corner that has it, whose uv and face tag are its own. */
  readonly corner: Uint32Array;
  /** The split vertex at each corner. */
  readonly ofCorner: Uint32Array;
}

/** Normals smooth across every edge that isn't a break, and vertices split where the normals, uvs or tags part. */
export function splitVertices(mesh: FaceMesh): SplitVertices {
  const { values, stride, starts, corners, uvs, tags } = mesh;
  const edges = edgesOf(mesh);
  const { faceOfCorner } = edges;
  const after = (c: number) => (c + 1 < (starts[(faceOfCorner[c] ?? 0) + 1] ?? 0) ? c + 1 : (starts[faceOfCorner[c] ?? 0] ?? 0));
  const group = Uint32Array.from(corners, (_, c) => c);
  const root = (from: number): number => {
    let c = from;
    while (group[c] !== c) c = group[c] = group[group[c] ?? 0] ?? 0;
    return c;
  };
  const join = (a: number, b: number) => {
    const ra = root(a);
    const rb = root(b);
    group[Math.max(ra, rb)] = Math.min(ra, rb);
  };
  for (let e = 0; e < edges.count; e++) {
    if (edges.broken[e]) continue;
    const a = edges.sides[e * 2] ?? 0;
    const b = edges.sides[e * 2 + 1] ?? 0;
    join(a, after(b));
    join(after(a), b);
  }
  const sums = new Float64Array(corners.length * 3);
  for (let f = 0; f + 1 < starts.length; f++) {
    let x = 0;
    let y = 0;
    let z = 0;
    for (let c = starts[f] ?? 0; c < (starts[f + 1] ?? 0); c++) {
      const p = (corners[c] ?? 0) * stride;
      const q = (corners[after(c)] ?? 0) * stride;
      x += ((values[p + 1] ?? 0) - (values[q + 1] ?? 0)) * ((values[p + 2] ?? 0) + (values[q + 2] ?? 0));
      y += ((values[p + 2] ?? 0) - (values[q + 2] ?? 0)) * ((values[p] ?? 0) + (values[q] ?? 0));
      z += ((values[p] ?? 0) - (values[q] ?? 0)) * ((values[p + 1] ?? 0) + (values[q + 1] ?? 0));
    }
    for (let c = starts[f] ?? 0; c < (starts[f + 1] ?? 0); c++) {
      const r = root(c) * 3;
      sums[r] = (sums[r] ?? 0) + x;
      sums[r + 1] = (sums[r + 1] ?? 0) + y;
      sums[r + 2] = (sums[r + 2] ?? 0) + z;
    }
  }
  const firstAt = new Int32Array(values.length / stride).fill(-1);
  const nextAt: number[] = [];
  const cornerOf: number[] = [];
  const ofCorner = new Uint32Array(corners.length);
  const same = (a: number, b: number) => root(a) === root(b) && tags[faceOfCorner[a] ?? 0] === tags[faceOfCorner[b] ?? 0] &&
    Math.abs((uvs[a * 2] ?? 0) - (uvs[b * 2] ?? 0)) < 1e-6 && Math.abs((uvs[a * 2 + 1] ?? 0) - (uvs[b * 2 + 1] ?? 0)) < 1e-6;
  for (let c = 0; c < corners.length; c++) {
    const v = corners[c] ?? 0;
    let at = firstAt[v] ?? 0;
    while (at >= 0 && !same(cornerOf[at] ?? 0, c)) at = nextAt[at] ?? 0;
    if (at < 0) {
      at = cornerOf.length;
      cornerOf.push(c);
      nextAt.push(firstAt[v] ?? 0);
      firstAt[v] = at;
    }
    ofCorner[c] = at;
  }
  const normals = new Float32Array(cornerOf.length * 3);
  cornerOf.forEach((c, i) => {
    const r = root(c) * 3;
    const l = Math.sqrt((sums[r] ?? 0) ** 2 + (sums[r + 1] ?? 0) ** 2 + (sums[r + 2] ?? 0) ** 2);
    for (let k = 0; k < 3; k++) normals[i * 3 + k] = l > 0 ? (sums[r + k] ?? 0) / l : k === 2 ? 1 : 0;
  });
  return { vertex: Uint32Array.from(cornerOf, (c) => corners[c] ?? 0), normals, corner: Uint32Array.from(cornerOf), ofCorner };
}
