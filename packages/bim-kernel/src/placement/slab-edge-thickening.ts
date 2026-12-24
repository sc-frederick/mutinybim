import { DEFAULT_UNIT_SYSTEM, fineLengthText, lengthText, type UnitSystem } from "../display-units";
import { distanceToOutline } from "../geometry";
import { pointInPolygon } from "../drawing/polygon-clip";
import type { Slab, SlabEdgeRun, SlabEdgeThickening, Vec2 } from "../types";
import { closedEdges, consecutivePairs, last, type NonEmpty } from "../sequences";

/**
 * Turned-down and thickened slab edges: the one place that says which stretch
 * of a slab's outline a thickening follows, what its body is, and whether it
 * is valid. Plans, sections, 3D views, the mesh export and the takeoff all read
 * `readSlabEdgeThickenings`, so they cannot disagree.
 *
 * A thickening hangs below the slab's underside, so its volume never overlaps
 * the slab's own (`thickness` plan area): the two add. Its outer face is the
 * slab's edge; it extends `widthMm` inward (mitred at every corner of the run,
 * convex or reflex), and a tapered one narrows to `bottomWidthMm` at its bottom.
 *
 * Edge reference. A slab's outline has no vertex ids, so a run is bound by its
 * two end points (walking the outline counter-clockwise, whatever its stored
 * winding), its first edge's place and the outline's vertex count. A reader
 * resolves it against the slab's current outline:
 *  1. Both end points are still vertices: the run is the edges between them, so
 *     a vertex added along it (a split edge) is taken in and one removed from
 *     inside it is dropped from it.
 *  2. Otherwise, when the outline has as many vertices as when it was bound (a
 *     vertex dragged, the slab moved or turned), the run is the same edges by
 *     place: `rebound: "ordinal"`.
 *  3. Otherwise the edge is gone: the thickening stays on the slab, dormant
 *     (`state: "unresolved"`), with no body and no quantity, so undo, or an edit
 *     that brings the edge back, restores it, and `set_slab_edge_thickening`
 *     with `null` removes it.
 * `set_element_placement` refreshes the end points of every run that still
 * resolves (`rebindEdgeThickenings`), so rule 2 is only a fallback for an outline
 * a peer wrote without it.
 */

/** Widest or deepest a thickening is drawn or measured, mm. */
export const EDGE_THICKENING_MAX_MM = 5000;
/** Most thickenings one slab keeps. */
export const EDGE_THICKENINGS_MAX = 64;
/** How near a stored end point must be to an outline vertex to be that vertex, mm. */
const VERTEX_TOL_MM = 0.5;
/** The shortest a band's inner edge may get, mm: below it the offset has closed up. */
const MIN_INNER_MM = 1;
/** Smallest `1 + cos` between two edge normals at a mitre: past it the corner is too sharp to mitre. */
const MIN_MITRE_FACTOR = 1e-3;
const MM3_PER_M3 = 1e9;

/** One piece of a thickening's body: the band along one edge, in plan, at the underside and at its bottom. */
export interface EdgeThickeningSegment {
  /** The slab's edge: from the outline vertex to the next, counter-clockwise. */
  readonly outerA: Vec2;
  readonly outerB: Vec2;
  /** The inner edge at the slab's underside, `widthMm` in. */
  readonly innerTopA: Vec2;
  readonly innerTopB: Vec2;
  /** The inner edge at the bottom, `bottomWidthMm` in. */
  readonly innerBotA: Vec2;
  readonly innerBotB: Vec2;
}

export interface ResolvedEdgeThickening {
  readonly thickening: SlabEdgeThickening;
  /** Outline edges, counter-clockwise outline, in the order along the run. */
  readonly edges: readonly number[];
  /** Set when the run was found by its place rather than its end points. */
  readonly rebound?: "ordinal";
  readonly segments: readonly EdgeThickeningSegment[];
  /** The band's plan at the slab's underside: the run, then its inner edge back. Simple, counter-clockwise. */
  readonly topPlan: readonly Vec2[];
  /** The band's plan at its bottom. */
  readonly bottomPlan: readonly Vec2[];
  /** Length of the run along the slab's edge, mm. */
  readonly lengthMm: number;
  /** Concrete below the slab's underside, m³ (exact for both profiles). */
  readonly volumeM3: number;
}

export type EdgeThickeningState = "unresolved" | "invalid";

/** A thickening that is stored but draws and measures nothing, and why. */
export interface DormantEdgeThickening {
  readonly thickening: SlabEdgeThickening;
  /** `unresolved`: its edge is gone from the outline. `invalid`: it no longer fits the slab (too wide now, clashes with another). */
  readonly state: EdgeThickeningState;
  readonly reason: string;
}

export interface SlabEdgeThickeningRead {
  readonly resolved: readonly ResolvedEdgeThickening[];
  readonly dormant: readonly DormantEdgeThickening[];
  /** All resolved thickenings' concrete, m³. */
  readonly volumeM3: number;
}

const EMPTY: SlabEdgeThickeningRead = Object.freeze({ resolved: [], dormant: [], volumeM3: 0 });

const sub = (a: Vec2, b: Vec2): Vec2 => ({ x: a.x - b.x, y: a.y - b.y });
const dot = (a: Vec2, b: Vec2): number => a.x * b.x + a.y * b.y;
const cross = (a: Vec2, b: Vec2): number => a.x * b.y - a.y * b.x;

function signedArea(ring: readonly Vec2[]): number {
  let twice = 0;
  for (const [a, b] of closedEdges(ring)) {
    twice += a.x * b.y - b.x * a.y;
  }
  return twice / 2;
}

/** The outline walked counter-clockwise (interior on the left of every edge); the stored order when it already is. */
export function outlineCcw(outline: readonly Vec2[]): Vec2[] {
  return signedArea(outline) < 0 ? [...outline].reverse() : [...outline];
}

/** Which counter-clockwise edge a stored edge is (a clockwise outline is walked backwards), or the stored index itself. */
export function ccwEdgeOfStored(outline: readonly Vec2[], stored: number): number {
  const n = outline.length;
  return signedArea(outline) < 0 ? (((n - 2 - stored) % n) + n) % n : stored;
}

const near = (a: Vec2, b: Vec2): boolean => Math.hypot(a.x - b.x, a.y - b.y) <= VERTEX_TOL_MM;

/** An edge of a slab's counter-clockwise outline, from vertex `index` to the next. */
interface Edge {
  readonly index: number;
  readonly a: Vec2;
  readonly b: Vec2;
  readonly len: number;
  /** Unit normal into the slab (left of the counter-clockwise edge). Meaningless when the edge has no length. */
  readonly n: Vec2;
}

function edgesOf(ring: readonly Vec2[]): Edge[] {
  return closedEdges(ring).map(([a, b], index) => {
    const d = sub(b, a);
    const len = Math.hypot(d.x, d.y);
    return { index, a, b, len, n: { x: -d.y / len, y: d.x / len } };
  });
}

const hasNoLength = (e: Edge): boolean => e.len < 1e-6;

/** `count` edges (at least one) counter-clockwise from edge `first`. */
function runFrom(ring: readonly Edge[], first: number, count: number): NonEmpty<Edge> {
  const edgeAt = (k: number): Edge => {
    const edge = ring[(first + k) % ring.length];
    if (!edge) throw new TypeError(`A slab edge run starts at edge ${first}, which isn't in the outline.`);
    return edge;
  };
  return [edgeAt(0), ...Array.from({ length: count - 1 }, (_, k) => edgeAt(k + 1))];
}

function vertexOf(ring: readonly Vec2[], i: number): Vec2 {
  const vertex = ring[i % ring.length];
  if (!vertex) throw new TypeError(`The slab's outline has no vertex ${i}.`);
  return vertex;
}

/** The run of `count` edges starting at counter-clockwise edge `first`, as a binding. */
export function bindEdgeRun(ring: readonly Vec2[], first: number, count: number): SlabEdgeRun {
  const n = ring.length;
  return {
    from: { ...vertexOf(ring, first) },
    to: { ...vertexOf(ring, first + count) },
    ordinal: first % n,
    edgeCount: count,
    vertexCount: n,
  };
}

interface Resolution {
  readonly edges: NonEmpty<Edge>;
  readonly rebound?: "ordinal";
}

function resolveRun(ring: readonly Edge[], run: SlabEdgeRun): Resolution | null {
  const n = ring.length;
  const i = ring.findIndex((e) => near(e.a, run.from));
  const j = ring.findIndex((e) => near(e.a, run.to));
  if (i >= 0 && j >= 0 && i !== j) return { edges: runFrom(ring, i, (j - i + n) % n) };
  if (n === run.vertexCount && run.edgeCount >= 1 && run.edgeCount < n && run.ordinal >= 0 && run.ordinal < n) {
    return { edges: runFrom(ring, run.ordinal, run.edgeCount), rebound: "ordinal" };
  }
  return null;
}

/** A thickening's own dimension problem, in words, or null. Checked before any geometry. */
export function edgeThickeningDimensionProblem(t: Pick<SlabEdgeThickening, "widthMm" | "depthMm" | "profile" | "bottomWidthMm">, units: UnitSystem = DEFAULT_UNIT_SYSTEM): string | null {
  const dim = (v: unknown, name: string): string | null => {
    if (typeof v !== "number" || !Number.isFinite(v)) return `${name} must be a number`;
    if (v <= 0) return `${name} must be more than 0`;
    if (v > EDGE_THICKENING_MAX_MM) return `${name} can be at most ${lengthText(EDGE_THICKENING_MAX_MM, units, { round: "down" })}`;
    return null;
  };
  if (t.profile !== "rectangular" && t.profile !== "tapered") return `Its profile "${String(t.profile)}" isn't one this version draws (rectangular or tapered)`;
  const w = dim(t.widthMm, "The width");
  if (w) return w;
  const d = dim(t.depthMm, "The depth below the slab");
  if (d) return d;
  if (t.profile === "tapered") {
    if (t.bottomWidthMm === undefined) return "A tapered edge needs a bottom width";
    const b = dim(t.bottomWidthMm, "The bottom width");
    if (b) return b;
    if (t.bottomWidthMm >= t.widthMm) return "A tapered edge's bottom width must be less than its width";
  } else if (t.bottomWidthMm !== undefined) {
    return "Only a tapered edge has a bottom width";
  }
  return null;
}

/** A vertex of a run and the way its inner point lies from it: `dir * dist / k` for a band `dist` wide. */
interface Corner {
  readonly at: Vec2;
  readonly dir: Vec2;
  readonly k: number;
}

/**
 * The corner at one end of `edge`: where its offset line meets its neighbour's
 * (a mitre), or square off its end without one. Null when it is too sharp to mitre.
 */
function cornerAt(at: Vec2, edge: Edge, neighbour: Edge | null): Corner | null {
  if (!neighbour) return { at, dir: edge.n, k: 1 };
  const k = 1 + dot(edge.n, neighbour.n);
  if (k < MIN_MITRE_FACTOR) return null;
  return { at, dir: { x: edge.n.x + neighbour.n.x, y: edge.n.y + neighbour.n.y }, k };
}

const inset = ({ at, dir, k }: Corner, dist: number): Vec2 => ({ x: at.x + (dir.x * dist) / k, y: at.y + (dir.y * dist) / k });

/** The properly crossing test of two segments: they cross at a point inside both, not at an end or along each other. */
function crosses(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const eps = 1e-9;
  const d1 = cross(sub(b, a), sub(c, a));
  const d2 = cross(sub(b, a), sub(d, a));
  const d3 = cross(sub(d, c), sub(a, c));
  const d4 = cross(sub(d, c), sub(b, c));
  const s = (v: number, scale: number) => (Math.abs(v) <= eps * scale ? 0 : Math.sign(v));
  const la = Math.hypot(b.x - a.x, b.y - a.y);
  const lc = Math.hypot(d.x - c.x, d.y - c.y);
  const s1 = s(d1, la * (lc + 1));
  const s2 = s(d2, la * (lc + 1));
  const s3 = s(d3, lc * (la + 1));
  const s4 = s(d4, lc * (la + 1));
  return s1 * s2 < 0 && s3 * s4 < 0;
}

function selfIntersects(poly: readonly Vec2[]): boolean {
  const edges = closedEdges(poly);
  for (const [j, [c, d]] of edges.entries()) {
    for (const [i, [a, b]] of edges.entries()) {
      // Edges next to each other share a vertex, the last and the first too.
      if (i >= j - 1) break;
      if (i === 0 && j === edges.length - 1) continue;
      if (crosses(a, b, c, d)) return true;
    }
  }
  return false;
}

const strictlyInside = (p: Vec2, poly: readonly Vec2[]): boolean => pointInPolygon(p, poly, 0) && distanceToOutline(p, poly) > VERTEX_TOL_MM;

/** Two convex quads share area: no axis along one's sides separates them by more than the vertex tolerance (touching along an edge or at a point is not sharing). */
function quadsOverlap(a: readonly Vec2[], b: readonly Vec2[]): boolean {
  for (const poly of [a, b]) {
    for (const [p, q] of closedEdges(poly)) {
      const len = Math.hypot(q.x - p.x, q.y - p.y);
      if (len < 1e-9) continue;
      const axis = { x: -(q.y - p.y) / len, y: (q.x - p.x) / len };
      const range = (r: readonly Vec2[]): [number, number] => {
        const d = r.map((v) => dot(v, axis));
        return [Math.min(...d), Math.max(...d)];
      };
      const [a0, a1] = range(a);
      const [b0, b1] = range(b);
      if (Math.min(a1, b1) - Math.max(a0, b0) <= VERTEX_TOL_MM) return false;
    }
  }
  return true;
}

/** The band's convex pieces at the underside, one per slab edge it follows. */
const quadsOf = (segments: readonly EdgeThickeningSegment[]): Vec2[][] => segments.map((s) => [s.outerA, s.outerB, s.innerTopB, s.innerTopA]);

interface Built {
  readonly segments: EdgeThickeningSegment[];
  readonly topPlan: Vec2[];
  readonly bottomPlan: Vec2[];
  readonly volumeM3: number;
  readonly lengthMm: number;
}

function stripPlan(outer: readonly Vec2[], inner: readonly Vec2[]): Vec2[] {
  return [...outer, ...[...inner].reverse()];
}

/** A thickening's body along `edges`. `before` and `after` are the edges its ends are mitred against; null leaves an end square. */
function build(
  ring: readonly Vec2[],
  holes: readonly (readonly Vec2[])[],
  t: SlabEdgeThickening,
  edges: NonEmpty<Edge>,
  before: Edge | null,
  after: Edge | null,
  units: UnitSystem,
): Built | string {
  const flat = edges.find(hasNoLength);
  if (flat) return `edge ${flat.index + 1} has no length`;
  const tooSharp = "a corner is too sharp to mitre";
  const first = cornerAt(edges[0].a, edges[0], before);
  if (!first) return tooSharp;
  const bands: { readonly edge: Edge; readonly start: Corner; readonly end: Corner }[] = [];
  let start = first;
  for (const [i, edge] of edges.entries()) {
    const end = cornerAt(edge.b, edge, edges[i + 1] ?? after);
    if (!end) return tooSharp;
    bands.push({ edge, start, end });
    start = end;
  }

  // Only a tapered edge has a bottom width of its own.
  const bottomWidth = t.bottomWidthMm ?? t.widthMm;
  // The offset must keep running the way the edge does: a band wider than the edge allows turns back on itself.
  for (const { edge: e, start, end } of bands) {
    const innerLength = (w: number) => dot(sub(inset(end, w), inset(start, w)), { x: (e.b.x - e.a.x) / e.len, y: (e.b.y - e.a.y) / e.len });
    for (const w of [t.widthMm, bottomWidth]) {
      if (innerLength(w) < MIN_INNER_MM) {
        const shrink = e.len - innerLength(1);
        const most = shrink > 0 ? Math.floor(((e.len - MIN_INNER_MM) / shrink) * 10) / 10 : null;
        return `${fineLengthText(w, units)} is too wide for edge ${e.index + 1}: its inner side closes up${most !== null && most > 0 ? ` (at most ${lengthText(most, units, { round: "down" })} there)` : ""}`;
      }
    }
  }

  const corners: NonEmpty<Corner> = [first, ...bands.map((band) => band.end)];
  const outer = corners.map((c) => c.at);
  const top = corners.map((c) => inset(c, t.widthMm));
  const bottom = corners.map((c) => inset(c, bottomWidth));
  const mid = corners.map((c) => inset(c, (t.widthMm + bottomWidth) / 2));
  const topPlan = stripPlan(outer, top);
  const bottomPlan = stripPlan(outer, bottom);
  if (selfIntersects(topPlan) || selfIntersects(bottomPlan)) return "its inner side crosses itself; make it narrower";

  // It stays inside the slab: no part of its inner side or ends may cross the outline or a hole.
  const ends = [first, last(corners)].map((c) => [c.at, inset(c, t.widthMm)] as const);
  const boundaryEdges = [ring, ...holes].flatMap((boundary) => closedEdges(boundary));
  for (const [a, b] of [...consecutivePairs(top), ...ends]) {
    if (boundaryEdges.some(([c, d]) => crosses(a, b, c, d))) return "it would reach past the slab's other edges or into a hole; make it narrower";
  }
  for (const h of holes) {
    if (h.some((v) => strictlyInside(v, topPlan))) return "a hole in the slab lies under it; make it narrower";
  }
  for (const q of [...top, ...bottom]) {
    if (!pointInPolygon(q, ring, 0.01) || holes.some((h) => strictlyInside(q, h))) return "its inner side would fall outside the slab or inside a hole; make it narrower";
  }

  const segments: EdgeThickeningSegment[] = bands.map(({ start, end }) => ({
    outerA: start.at,
    outerB: end.at,
    innerTopA: inset(start, t.widthMm),
    innerTopB: inset(end, t.widthMm),
    innerBotA: inset(start, bottomWidth),
    innerBotB: inset(end, bottomWidth),
  }));
  // The band's plan changes by a square law between its underside and bottom: Simpson's rule on three plans is exact.
  const area = (poly: readonly Vec2[]) => Math.abs(signedArea(poly));
  const volumeMm3 = (t.depthMm / 6) * (area(topPlan) + 4 * area(stripPlan(outer, mid)) + area(bottomPlan));
  let lengthMm = 0;
  for (const e of edges) lengthMm += e.len;
  return { segments, topPlan, bottomPlan, volumeM3: volumeMm3 / MM3_PER_M3, lengthMm };
}

function slabHoles(slab: Slab): readonly (readonly Vec2[])[] {
  return slab.placement?.kind === "area" && slab.placement.holes ? slab.placement.holes : [];
}

// Refusal text depends on display units even when the slab itself is unchanged.
const cache = new WeakMap<Slab, Partial<Record<UnitSystem, SlabEdgeThickeningRead>>>();

/**
 * Every thickening a slab keeps, resolved against its current outline: the
 * ones with a body and a volume, and the dormant ones with why. A slab with
 * none (every slab drawn before this) answers an empty read.
 */
export function readSlabEdgeThickenings(slab: Slab, units: UnitSystem = DEFAULT_UNIT_SYSTEM): SlabEdgeThickeningRead {
  const list = slab.edgeThickenings;
  if (!list || list.length === 0) return EMPTY;
  const prior = cache.get(slab);
  const hit = prior?.[units];
  if (hit) return hit;
  const read = compute(slab, list, units);
  cache.set(slab, { ...prior, [units]: read });
  return read;
}

function compute(slab: Slab, list: readonly SlabEdgeThickening[], units: UnitSystem): SlabEdgeThickeningRead {
  const dormant: DormantEdgeThickening[] = [];
  const ring = outlineCcw(slab.outline);
  const holes = slabHoles(slab);
  const gone = (t: SlabEdgeThickening, state: EdgeThickeningState, reason: string) => dormant.push({ thickening: t, state, reason });
  if (ring.length < 3) {
    for (const t of list) gone(t, "unresolved", "the slab has no outline");
    return { resolved: [], dormant, volumeM3: 0 };
  }
  const edges = edgesOf(ring);
  // 1. Find each run's edges; an edge two thickenings claim belongs to the first.
  const claimed = new Map<number, string>();
  const found: Array<{ t: SlabEdgeThickening; res: Resolution }> = [];
  for (const t of list) {
    const problem = edgeThickeningDimensionProblem(t, units);
    if (problem) {
      gone(t, "invalid", problem);
      continue;
    }
    const res = resolveRun(edges, t.run);
    if (!res) {
      gone(t, "unresolved", "its edge is no longer in the slab's outline");
      continue;
    }
    const clash = res.edges.find((e) => claimed.has(e.index));
    if (clash) {
      gone(t, "invalid", `its edge ${clash.index + 1} already has the thickening ${claimed.get(clash.index)}`);
      continue;
    }
    for (const e of res.edges) claimed.set(e.index, t.id);
    found.push({ t, res });
  }
  // 2. Build each body. Where a run meets another thickened run at a corner, both end on the corner's mitre; a free end is square.
  const thickened = (e: Edge | undefined): Edge | null => (e && claimed.has(e.index) && !hasNoLength(e) ? e : null);
  const resolved: ResolvedEdgeThickening[] = [];
  for (const { t, res } of found) {
    const before = edges.at(res.edges[0].index - 1);
    const after = edges[(last(res.edges).index + 1) % edges.length];
    const built = build(ring, holes, t, res.edges, thickened(before), thickened(after), units);
    if (typeof built === "string") {
      gone(t, "invalid", built);
      continue;
    }
    const mine = quadsOf(built.segments);
    const later = resolved.find((r) => quadsOf(r.segments).some((q) => mine.some((m) => quadsOverlap(q, m))));
    if (later) {
      gone(t, "invalid", `its band would overlap the thickening ${later.thickening.id}`);
      continue;
    }
    resolved.push({ thickening: t, edges: res.edges.map((e) => e.index), ...(res.rebound ? { rebound: res.rebound } : {}), ...built });
  }
  return { resolved, dormant, volumeM3: resolved.reduce((s, r) => s + r.volumeM3, 0) };
}

/** The list with every run that still resolves rebound to the new outline; one that doesn't is kept as it was (dormant, restored if its edge returns). */
export function rebindEdgeThickenings(oldOutline: readonly Vec2[], newOutline: readonly Vec2[], list: readonly SlabEdgeThickening[]): readonly SlabEdgeThickening[] {
  const oldEdges = edgesOf(outlineCcw(oldOutline));
  const ring = outlineCcw(newOutline);
  if (ring.length < 3) return list;
  const newEdges = edgesOf(ring);
  return list.map((t) => {
    // Where it was drawn: by its end points on the old outline (a vertex dragged keeps its place), else on the new one.
    const res = (oldEdges.length === newEdges.length ? resolveRun(oldEdges, t.run) : null) ?? resolveRun(newEdges, t.run);
    if (!res) return t;
    return { ...t, run: bindEdgeRun(ring, res.edges[0].index, res.edges.length) };
  });
}

/** Stored-order edge indices (edge i runs from outline vertex i to the next) as a binding on the slab's counter-clockwise outline, or a problem. */
export function runFromStoredEdges(outline: readonly Vec2[], first: number, count: number): SlabEdgeRun | string {
  const n = outline.length;
  if (n < 3) return "the slab has no outline";
  if (!Number.isInteger(first) || first < 0 || first >= n) return `edge ${first} isn't in this slab: its outline has edges 0 to ${n - 1}`;
  if (!Number.isInteger(count) || count < 1) return "A run covers at least one edge";
  if (count >= n) return `A run covers at most ${n - 1} of the slab's ${n} edges; thicken the whole edge in two runs`;
  // The run's first counter-clockwise edge: a clockwise outline is walked backwards, so its last stored edge is the run's first.
  const ccwFirst = ccwEdgeOfStored(outline, signedArea(outline) < 0 ? (first + count - 1) % n : first);
  const ring = outlineCcw(outline);
  const flat = runFrom(edgesOf(ring), ccwFirst, count).findIndex(hasNoLength);
  if (flat >= 0) return `edge ${(first + flat) % n} has no length`;
  return bindEdgeRun(ring, ccwFirst, count);
}
