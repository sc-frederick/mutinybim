import type { Vec2 } from "../types";

/**
 * Convex hull of drawing-frame points, counter-clockwise. A leaf on purpose:
 * annotation and the view mapping both need it, and neither may import the
 * solid layer to get it.
 */
export function drawingHull(points: readonly Vec2[]): Vec2[] {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (pts.length < 3) return pts;
  const cross = (o: Vec2, a: Vec2, b: Vec2) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  // One side of the hull, without its last point: the other side starts there.
  const side = (along: readonly Vec2[]): Vec2[] => {
    const chain: Vec2[] = [];
    for (const p of along) {
      let b = chain.at(-1), a = chain.at(-2);
      while (a && b && cross(a, b, p) <= 0) {
        chain.pop();
        b = a;
        a = chain.at(-2);
      }
      chain.push(p);
    }
    return chain.slice(0, -1);
  };
  return [...side(pts), ...side([...pts].reverse())];
}

/** Where a ray from the outline's centre through `toward` leaves the outline. */
export function outlineRim(outline: readonly Vec2[], toward: Vec2): Vec2 | null {
  const first = outline[0];
  if (!first || outline.length < 3) return null;
  let cx = 0;
  let cy = 0;
  for (const p of outline) {
    cx += p.x;
    cy += p.y;
  }
  cx /= outline.length;
  cy /= outline.length;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (dx * dx + dy * dy < 1e-6) return null;
  let best = 0;
  let hit: Vec2 | null = null;
  let a = first;
  for (let i = 1; i <= outline.length; i++) {
    const b = outline[i] ?? first;
    const ex = b.x - a.x;
    const ey = b.y - a.y;
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-9) {
      a = b;
      continue;
    }
    const wx = a.x - cx;
    const wy = a.y - cy;
    const t = (wx * ey - wy * ex) / den;
    const u = (wx * dy - wy * dx) / den;
    if (t > best && u >= -1e-6 && u <= 1 + 1e-6) {
      best = t;
      hit = { x: cx + dx * t, y: cy + dy * t };
    }
    a = b;
  }
  return hit;
}
