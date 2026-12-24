import type { Vec2 } from "../types";
import { areaRingsProblem } from "./area-holes";
import { closedEdges } from "../sequences";

/**
 * An area's outline and holes with fewer corners, for one that has more than a placement takes or repeats a corner:
 * corners on a straight line, or a hair from one another, taken out. Only when every corner of the original lies
 * within `toleranceMm` of the new rings and the net area moves by at most `areaShare`; else null, so nothing is
 * changed past what the caller allows. Each ring is simplified with the smallest step that works (0.01 mm first), so
 * as much of the drawn shape as possible is kept.
 */

export interface SimplifyAreaLimits {
  /** The most corners a ring may keep. */
  readonly maxPoints: number;
  /** Every original corner lies this close to its ring afterwards, mm. */
  readonly toleranceMm: number;
  /** The net area (outline less holes) moves by at most this share of itself. */
  readonly areaShare: number;
}

export interface SimplifiedArea {
  readonly outline: readonly Vec2[];
  readonly holes: readonly (readonly Vec2[])[];
  /** The farthest any original corner lies from the new rings, mm. */
  readonly deviationMm: number;
  /** How far the net area moved, as a share of the original's. */
  readonly areaShare: number;
}

/** The steps tried, mm, smallest first. Each is used only while it is within the caller's tolerance. */
const STEPS_MM = [0.01, 0.1, 0.5, 1, 2, 5, 10, 20, 50];

function signedArea(ring: readonly Vec2[]): number {
  let s = 0;
  for (const [a, b] of closedEdges(ring)) {
    s += a.x * b.y - b.x * a.y;
  }
  return s / 2;
}

function toSegment(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2)) : 0;
  return Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y);
}

interface Corner {
  readonly p: Vec2;
  /** The next corner round the ring. */
  next: Corner | null;
  keep: boolean;
}

/** Douglas–Peucker on the open chain round the ring from one corner to another: marks the corners between them to keep. */
function chain(start: Corner, end: Corner, step: number): void {
  const stack = [{ from: start, to: end }];
  for (let span = stack.pop(); span; span = stack.pop()) {
    const { from, to } = span;
    let far: Corner | null = null;
    let most = step;
    for (let c = from.next; c && c !== to; c = c.next) {
      const d = toSegment(c.p, from.p, to.p);
      if (d > most) {
        most = d;
        far = c;
      }
    }
    if (!far) continue;
    far.keep = true;
    stack.push({ from, to: far }, { from: far, to });
  }
}

/** A closed ring simplified at `step`: split at its first corner and the corner farthest from it. */
function ring(points: readonly Vec2[], step: number): Vec2[] {
  const corners = points.map((p): Corner => ({ p, next: null, keep: false }));
  const [first, second] = corners;
  if (!first || !second || points.length <= 3) return [...points];
  for (const [a, b] of closedEdges(corners)) a.next = b;
  const reach = ({ p }: Corner) => Math.hypot(p.x - first.p.x, p.y - first.p.y);
  let far = second;
  for (let c = second.next; c && c !== first; c = c.next) if (reach(c) > reach(far)) far = c;
  first.keep = far.keep = true;
  chain(first, far, step);
  chain(far, first, step);
  return corners.filter((c) => c.keep).map((c) => c.p);
}

/** The farthest any of `points` lies from the closed `ring`, stopping once past `limit`. */
function deviation(points: readonly Vec2[], kept: readonly Vec2[], limit: number): number {
  const edges = closedEdges(kept);
  let worst = 0;
  for (const p of points) {
    let best = Infinity;
    for (const [a, b] of edges) {
      best = Math.min(best, toSegment(p, a, b));
      if (best <= 0) break;
    }
    worst = Math.max(worst, best);
    if (worst > limit) return worst;
  }
  return worst;
}

const net = (outline: readonly Vec2[], holes: readonly (readonly Vec2[])[]): number => Math.abs(signedArea(outline)) - holes.reduce((s, h) => s + Math.abs(signedArea(h)), 0);

export function simplifyArea(outline: readonly Vec2[], holes: readonly (readonly Vec2[])[], limits: SimplifyAreaLimits): SimplifiedArea | null {
  const before = net(outline, holes);
  if (!(before > 0)) return null;
  const rings = [outline, ...holes];
  for (const step of STEPS_MM) {
    if (step > limits.toleranceMm) break;
    const cuts = rings.map((from) => ({ from, to: ring(from, step) }));
    const out = cuts.map((c) => c.to);
    if (out.some((r) => r.length < 3 || r.length > limits.maxPoints)) continue;
    const [o, ...h] = out as [Vec2[], ...Vec2[][]];
    if (areaRingsProblem(o, h)) continue;
    const share = Math.abs(net(o, h) - before) / before;
    if (share > limits.areaShare) continue;
    let worst = 0;
    for (const { from, to } of cuts) {
      worst = Math.max(worst, deviation(from, to, limits.toleranceMm));
      if (worst > limits.toleranceMm) break;
    }
    if (worst > limits.toleranceMm) continue;
    return { outline: o, holes: h, deviationMm: worst, areaShare: share };
  }
  return null;
}
