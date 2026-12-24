import { measure, type Measure } from "@permitzip/bim-units";
import { closedEdges, consecutivePairs, ringNeighbours } from "../sequences";
import type { Vec2 } from "../types";
import type { DrawingUnderlay, ReferenceMeasurement, ReferenceMeasurementKind } from "./types";

export const REFERENCE_MEASUREMENTS_FEATURE = "spaces:reference-measurements";
export const REFERENCE_MEASUREMENT_MAX_POINTS = 200;
export const REFERENCE_MEASUREMENT_MAX_ROWS = 200;
export const REFERENCE_SOURCE_DIGEST = /^(sha256|preview-sha256):[a-f0-9]{64}$/;

export type ReferenceMeasurementStatus = "pending" | "accepted" | "omitted" | "stale" | "unverified";

/** Current bytes are checked separately from the model's pin. No observation means no verified acceptance. */
export function referenceMeasurementStatus(underlay: DrawingUnderlay, row: ReferenceMeasurement, observedDigest?: string): ReferenceMeasurementStatus {
  if (row.review === "omitted") return "omitted";
  const { source, calibration } = underlay;
  if (source.format !== "pdf" || source.provider !== row.source.provider || source.ref !== row.source.ref ||
      source.page !== row.source.page || source.sourceDigest !== row.source.sourceDigest ||
      calibration?.mmPerUnit !== row.calibration.mmPerUnit || (observedDigest !== undefined && observedDigest !== row.source.sourceDigest)) return "stale";
  return row.review === "accepted" && observedDigest === undefined ? "unverified" : row.review;
}

function cross(a: Vec2, b: Vec2, p: Vec2): number {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

function onSegment(a: Vec2, b: Vec2, p: Vec2): boolean {
  return p.x >= Math.min(a.x, b.x) && p.x <= Math.max(a.x, b.x) && p.y >= Math.min(a.y, b.y) && p.y <= Math.max(a.y, b.y);
}

function intersects(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const ac = cross(a, b, c), ad = cross(a, b, d), ca = cross(c, d, a), cb = cross(c, d, b);
  return (Math.sign(ac) * Math.sign(ad) < 0 && Math.sign(ca) * Math.sign(cb) < 0) ||
    (ac === 0 && onSegment(a, b, c)) || (ad === 0 && onSegment(a, b, d)) ||
    (ca === 0 && onSegment(c, d, a)) || (cb === 0 && onSegment(c, d, b));
}

/** Count picked points, measure a polyline, or close and measure one simple outline. */
export function measureReferencePoints(kind: ReferenceMeasurementKind, points: readonly Vec2[], pageSize: Vec2, mmPerUnit: number): Measure | string {
  const min = kind === "count" ? 1 : kind === "length" ? 2 : 3;
  const [origin] = points;
  if (origin === undefined || points.length < min) return `Pick at least ${min} point${min === 1 ? "" : "s"} on the page.`;
  if (points.length > REFERENCE_MEASUREMENT_MAX_POINTS) return "There are too many points for one measurement.";
  if (![pageSize.x, pageSize.y, mmPerUnit].every((v) => Number.isFinite(v) && v > 0) ||
      points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.y < 0 || p.x > pageSize.x || p.y > pageSize.y)) return "Every point must be on the calibrated page.";
  if (new Set(points.map((p) => `${p.x},${p.y}`)).size !== points.length) return "Pick each point once. The area closes itself.";
  if (kind === "count") return measure("count", points.length, "ea");
  if (kind === "length") {
    let length = 0;
    for (const [from, to] of consecutivePairs(points)) length += Math.hypot(to.x - from.x, to.y - from.y);
    const mm = length * mmPerUnit;
    return Number.isFinite(mm) && mm > 0 ? measure("length", mm, "mm") : "The length is not measurable.";
  }
  const edges = closedEdges(points);
  let twiceArea = 0;
  for (const [i, [prior, a, b]] of ringNeighbours(points).entries()) {
    if (cross(prior, a, b) === 0 && (onSegment(prior, a, b) || onSegment(a, b, prior))) return "The outline doubles back on itself.";
    // Translate to the first point to avoid cancellation for small outlines far from the origin.
    twiceArea += cross(origin, a, b);
    for (let j = i + 2; ; j++) {
      const other = edges[j];
      // The first and last edges share a corner.
      if (!other || (i === 0 && j === edges.length - 1)) break;
      if (intersects(a, b, ...other)) return "The outline crosses or touches itself.";
    }
  }
  const area = Math.abs(twiceArea) * 0.5 * mmPerUnit ** 2;
  return Number.isFinite(area) && area > 0 ? measure("area", area, "mm2") : "The outline encloses no measurable area.";
}
