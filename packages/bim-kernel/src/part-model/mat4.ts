import type { Mat4Tuple, TriangleMesh, Vec3Tuple } from "@permitzip/bim-geometry";

// These helpers mirror bim-geometry/src/program.ts and keep the kernel free of its runtime imports.
export const IDENTITY_MAT4: Mat4Tuple = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** The product a · b of two column-major affine matrices (apply b, then a). */
export function mulMat4(a: Mat4Tuple, b: Mat4Tuple): Mat4Tuple {
  const out: [...Mat4Tuple] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) out[c * 4 + r] = (out[c * 4 + r] ?? 0) + (a[k * 4 + r] ?? 0) * (b[c * 4 + k] ?? 0);
  return out;
}

/** A point moved by a column-major affine matrix. */
export function applyMat4(m: Mat4Tuple, p: Vec3Tuple): Vec3Tuple {
  return [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
}

const EMPTY_MESH: Pick<TriangleMesh, "bounds"> = {
  bounds: { min: [0, 0, 0], max: [0, 0, 0] },
};

/** Bounds of a position array. */
export function meshBounds(positions: Float32Array): TriangleMesh["bounds"] {
  if (positions.length === 0) return EMPTY_MESH.bounds;
  let x0 = Infinity;
  let y0 = Infinity;
  let z0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  let z1 = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i] ?? 0;
    const y = positions[i + 1] ?? 0;
    const z = positions[i + 2] ?? 0;
    if (x < x0) x0 = x;
    if (y < y0) y0 = y;
    if (z < z0) z0 = z;
    if (x > x1) x1 = x;
    if (y > y1) y1 = y;
    if (z > z1) z1 = z;
  }
  return { min: [x0, y0, z0], max: [x1, y1, z1] };
}
