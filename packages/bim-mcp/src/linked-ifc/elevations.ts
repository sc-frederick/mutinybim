// SPDX-License-Identifier: Apache-2.0
import type { LinkedPointSample } from "@permitzip/bim-script";
import { z } from "zod";

export type Probe = Pick<LinkedPointSample, "xMm" | "yMm">;
export const probesSchema: z.ZodType<Probe[]> = z.array(z.looseObject({ xMm: z.number(), yMm: z.number() }));
type Hit = Pick<LinkedPointSample["hits"][number], "globalId" | "ifcClass" | "zMm">;
export type Column = { hits: Hit[]; partial: boolean };

/** Vertical lines against indexed, world-mm fragment triangles. Keep each
 * occurrence separate, including coincident faces from different elements. */
export class Elevations {
  readonly columns: Column[];
  // Fragment ids distinguish separate occurrences even in a file that repeats a GlobalId.
  // Index only accepted hits, and keep the worker-local ids out of the public readback.
  private readonly lines: readonly ({ readonly point: Probe; readonly column: Column; readonly byOccurrence: Map<number, Hit> })[];
  private remaining = 1_000_000;

  constructor(points: readonly Probe[]) {
    this.lines = points.map((point) => ({ point, column: { hits: [], partial: false }, byOccurrence: new Map() }));
    this.columns = this.lines.map((line) => line.column);
  }

  incomplete() {
    for (const column of this.columns) column.partial = true;
  }

  add(localId: number, globalId: string, ifcClass: string, xyz: Float64Array, indices?: ArrayLike<number>) {
    const n = indices?.length ?? xyz.length / 3;
    if (!n || xyz.length % 3 || n % 3 || (this.remaining -= n / 3) < 0) return this.incomplete();
    for (let i = 0; i < n; i += 3) {
      const a = (indices?.[i] ?? i) * 3, b = (indices?.[i + 1] ?? i + 1) * 3, c = (indices?.[i + 2] ?? i + 2) * 3;
      const ax = xyz[a], ay = xyz[a + 1], az = xyz[a + 2];
      const bx = xyz[b], by = xyz[b + 1], bz = xyz[b + 2];
      const cx = xyz[c], cy = xyz[c + 1], cz = xyz[c + 2];
      // An index can name a vertex the mesh doesn't have.
      if (ax === undefined || ay === undefined || az === undefined || bx === undefined || by === undefined || bz === undefined ||
        cx === undefined || cy === undefined || cz === undefined) return this.incomplete();
      const abx = bx - ax, aby = by - ay, acx = cx - ax, acy = cy - ay;
      const det = abx * acy - acx * aby;
      if (!Number.isFinite(det) || !Number.isFinite(az + bz + cz)) return this.incomplete();
      if (Math.abs(det) < 1e-9) continue; // Vertical faces have no elevation over a plan area.
      for (const { point: { xMm, yMm }, column, byOccurrence } of this.lines) {
        const u = ((xMm - ax) * acy - (yMm - ay) * acx) / det;
        const v = (abx * (yMm - ay) - aby * (xMm - ax)) / det;
        if (!(u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9)) continue;
        const elevation = az + u * (bz - az) + v * (cz - az);
        let hit = byOccurrence.get(localId);
        if (!hit) {
          if (column.hits.length >= 16) { column.partial = true; continue; }
          hit = { globalId, ifcClass, zMm: [] };
          byOccurrence.set(localId, hit);
          column.hits.push(hit);
        }
        // Both triangles sharing an edge can return the same intersection.
        if (hit.zMm.some(existing => Math.abs(existing - elevation) < 0.01)) continue;
        if (hit.zMm.length >= 8) { column.partial = true; continue; }
        hit.zMm.push(elevation);
        hit.zMm.sort((l, r) => l - r);
      }
    }
  }
}
