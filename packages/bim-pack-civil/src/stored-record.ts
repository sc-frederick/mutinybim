import type { ModelElementBase } from "@permitzip/bim-kernel";

/**
 * A stored civil record, for `AddOnElementTypes`. Matching its `kind` proves
 * nothing about the other fields: a model keeps a record even when it is
 * incomplete. They stay `unknown` until the kind's decoder has read them.
 * Leave out `levelId` and `classId`: shared code reads them as text on any kind
 * that lists them.
 */
export type StoredRecord<Kind extends string, Field extends string> = ModelElementBase & {
  readonly kind: Kind;
} & {
  readonly [F in Exclude<Field, keyof ModelElementBase>]?: unknown;
};
