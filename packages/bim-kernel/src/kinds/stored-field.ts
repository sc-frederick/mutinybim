/** Any stored record, read by field name without assuming its kind's shape. */
export type AnyRecord = { readonly [field: string]: unknown };

export function asAnyRecord(el: object): AnyRecord {
  return el as AnyRecord;
}

/** A record's own field, as stored, without assuming its shape. Records are plain parsed objects, so a plain read is an own read (a hot path: no `hasOwnProperty`). */
export function storedField(el: object, name: string): unknown {
  return asAnyRecord(el)[name];
}
