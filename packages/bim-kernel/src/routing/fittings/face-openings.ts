// SPDX-License-Identifier: Apache-2.0
import type { ModelState } from "../../types";
import { add3, len3, scale3, segmentAxis } from "../geometry";
import { isFaceConnection } from "../topology";
import type { RunPoint, RunSegment } from "../types";
import { ringPoint, segmentRings, type FittingMesh, type Ring } from "./geometry";

const QUARTER = Math.PI / 2;
const EPS = 1e-8;

/** One value for each quarter of the ring. */
type QuarterCuts = readonly [number, number, number, number];
const UNCUT: QuarterCuts = [0, 0, 0, 0];
/** Each quarter of the ring, with the one after it. */
const QUARTERS = [[0, 1], [1, 2], [2, 3], [3, 0]] as const;

interface Opening {
  face: 0 | 1 | 2 | 3; // ring quadrants start on the left, top, right and bottom axes
  s: number;
  along: number;
  across: number;
  round: boolean;
}

/** Half the arc removed, in ringPoint's parameter. Project the connector
 * straight into the near skin: its width across a curved face is a chord. */
function angle(profile: Ring, opening: Opening, s: number): number {
  const { face, along, across, round } = opening;
  const offset = Math.abs(s - opening.s);
  const span = round ? offset >= along - EPS ? 0 : Math.sqrt(along * along - offset * offset) : across;
  const depth = len3(face % 2 ? profile.b : profile.a);
  const half = len3(face % 2 ? profile.a : profile.b);
  if (profile.shape === "rect") return Math.atan(Math.min(1, span / half));
  // A flat oval is a pair of semicircles joined by straight sides.
  const radius = Math.min(depth, half);
  const t = Math.min(half, span);
  const u = Math.max(0, t - (half - radius));
  return Math.atan2(t, depth - radius + Math.sqrt(Math.max(0, radius * radius - u * u)));
}

interface Section {
  s: number;
  center: RunPoint;
  vertices: Map<number, number>;
  cuts: QuarterCuts;
  after: QuarterCuts;
}

/**
 * The straight skin between fitting faces, with the connected ports cut out.
 * Coordinates follow fittingMesh (mm above the level unless lifted). No
 * guessed wall gauge, clearance or transition. Null keeps the normal fast
 * path, including for conventional takeoffs with their own fitting body.
 */
export function faceOpeningMesh(elements: ModelState["elements"], seg: RunSegment,
  options: { profile?: Ring; radialSegments?: number; floorMm?: number; splitCreases?: boolean } = {}): FittingMesh | null {
  if (!seg.branches.length || seg.flex || seg.start.z !== seg.end.z) return null;
  const holes: Opening[] = [];
  for (const id of seg.branches) {
    const tap = elements[id];
    if (tap?.kind !== "run_fitting" || tap.host?.segmentId !== seg.id) continue;
    const [port] = tap.ports;
    if (!port || !isFaceConnection(elements, tap)) continue;
    const { face, s, side } = tap.host;
    const size = port.size;
    if (size.shape !== "rect" && size.shape !== "round") continue;
    const width = size.shape === "rect" ? size.width : size.diameter;
    const height = size.shape === "rect" ? size.height : size.diameter;
    holes.push({ face: face === "top" ? 1 : face === "bottom" ? 3 : side === 1 ? 0 : 2, s,
      along: (face ? height : width) / 2, across: (face ? width : height) / 2, round: size.shape === "round" });
  }
  if (!holes.length) return null;
  const { start, lengthMm } = segmentRings(elements, seg);
  if (lengthMm <= 0) return null;
  const profile = options.profile ?? start;
  const axis = segmentAxis(seg);
  const first = Math.hypot(start.center.x - seg.start.x, start.center.y - seg.start.y);
  const last = first + lengthMm;
  const count = Math.min(64, Math.max(2, Math.ceil((options.radialSegments || 32) / 4)));
  const samples = profile.shape === "rect" ? 2 : count;

  // Only a port edge or a circular rim sample needs a new cross-section.
  // Sweep stations in order, considering only ports crossing this strip.
  const stops = new Set([first, last]);
  for (const hole of holes) {
    const n = hole.round ? 2 * count : 1;
    for (let i = 0; i <= n; i++) {
      const s = hole.s - hole.along * Math.cos(Math.PI * i / n);
      if (s > first && s < last) stops.add(s);
    }
  }
  holes.sort((a, b) => (a.s - a.along) - (b.s - b.along));
  const positions: number[] = [];
  const indices: number[] = [];
  const point = (p: RunPoint) => positions.push(p.x, p.y, p.z + (options.floorMm ?? 0)) / 3 - 1;
  const vertex = (section: Section, phi: number) => {
    const key = Math.round((phi >= 4 * QUARTER - EPS ? 0 : phi) / EPS);
    let index = section.vertices.get(key);
    if (index === undefined) {
      index = point(ringPoint({ ...profile, center: section.center }, phi));
      section.vertices.set(key, index);
    }
    return index;
  };

  // A quarter of the ring can be cut from either end. Include the rim
  // vertices of *both* adjoining strips so that no T junctions remain.
  function arc(section: Section, [q, next]: (typeof QUARTERS)[number], cuts: QuarterCuts) {
    const lo = q * QUARTER + cuts[q];
    const hi = (q + 1) * QUARTER - cuts[next];
    if (hi < lo - EPS) return [];
    const angles = [lo, hi, q * QUARTER + section.cuts[q], (q + 1) * QUARTER - section.cuts[next]];
    for (let i = 1; i < samples; i++) angles.push((q + i / samples) * QUARTER);
    let previous = -Infinity;
    return angles.filter(a => a >= lo - EPS && a <= hi + EPS).sort((a, b) => a - b)
      .filter((a) => {
        const distinct = a > previous + EPS;
        previous = a;
        return distinct;
      })
      .map(a => ({ angle: a, index: vertex(section, a) }));
  }
  function cap(section: Section, end: boolean) {
    // A viewer that averages incident normals needs an independent cap rim.
    const rim = options.splitCreases ? { ...section, vertices: new Map<number, number>() } : section;
    const center = point(section.center);
    for (const quarter of QUARTERS) {
      let previous: number | undefined;
      for (const { index } of arc(rim, quarter, UNCUT)) {
        if (previous !== undefined) indices.push(center, end ? previous : index, end ? index : previous);
        previous = index;
      }
    }
  }
  const active = new Set<Opening>();
  function cutsAt(s: number): QuarterCuts {
    const cuts: [number, number, number, number] = [...UNCUT];
    for (const hole of active) cuts[hole.face] = Math.max(cuts[hole.face], angle(profile, hole, s));
    return cuts;
  }
  let prev: Section | undefined;
  let next = 0;
  for (const s of [...stops].sort((a, b) => a - b)) {
    if (prev && s - prev.s < EPS) continue;
    const before = cutsAt(s);
    for (const hole of active) if (hole.s + hole.along <= s + EPS) active.delete(hole);
    for (let hole = holes[next]; hole && hole.s - hole.along <= s + EPS; hole = holes[++next]) active.add(hole);
    const after = cutsAt(s);
    const cuts: QuarterCuts = [Math.max(before[0], after[0]), Math.max(before[1], after[1]), Math.max(before[2], after[2]), Math.max(before[3], after[3])];
    const section: Section = { s, center: add3(seg.start, scale3(axis, s)), vertices: new Map(), after, cuts };
    if (!prev) cap(section, false);
    else {
      for (const quarter of QUARTERS) {
        const near = arc(prev, quarter, prev.after);
        const far = arc(section, quarter, before);
        let [a] = near;
        let [b] = far;
        if (!a || !b) continue;
        // Stitch the two ordered arcs even when a curved rim passes a sample.
        let i = 1, j = 1;
        for (;;) {
          const nextA = near[i];
          const nextB = far[j];
          if (nextA && (!nextB || nextA.angle <= nextB.angle)) {
            indices.push(a.index, nextA.index, b.index);
            a = nextA;
            i++;
          } else if (nextB) {
            indices.push(a.index, nextB.index, b.index);
            b = nextB;
            j++;
          } else break;
        }
      }
    }
    prev = section;
  }
  if (prev) cap(prev, true);
  if (options.splitCreases && profile.shape === "rect") {
    // Every triangle is planar with its neighbours up to a sharp corner.
    const flat: number[] = [];
    for (const i of indices) flat.push(positions[3 * i]!, positions[3 * i + 1]!, positions[3 * i + 2]!);
    return { positions: flat, indices: indices.map((_, i) => i) };
  }
  return { positions, indices };
}
