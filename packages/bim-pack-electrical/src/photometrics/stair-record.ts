import type { Vec2 } from "@permitzip/bim-kernel";

/**
 * What photometrics reads from a stored `architecture.stair`. Architecture owns
 * the kind; some records keep these fields flat, others under `placement` and `size`.
 */
export interface StairRecord {
  readonly id: string;
  readonly kind: "architecture.stair";
  readonly deleted?: boolean;
  readonly name?: string;
  readonly levelId?: string;
  readonly topLevelId?: string;
  readonly start?: Vec2;
  readonly end?: Vec2;
  readonly widthMm?: number;
  readonly risers?: number;
  readonly flight1Risers?: number;
  readonly form?: string;
  readonly turn?: string;
  readonly landingDepthMm?: number;
  readonly wellGapMm?: number;
  readonly values?: Readonly<Record<string, unknown>>;
  readonly placement?: { readonly levelId?: string; readonly start?: Vec2; readonly end?: Vec2 };
  readonly size?: { readonly widthMm?: number };
}

export const isStairRecord = (record: { readonly kind: string }): record is StairRecord => record.kind === "architecture.stair";
