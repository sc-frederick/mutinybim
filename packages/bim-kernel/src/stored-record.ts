import type { ReadResult } from "./graph/records";

/**
 * Reads a stored value with `isValid`, which calls `refuse` with the reason when it isn't one. The value comes back as
 * it was stored, unknown fields and all.
 */
export function readStored<T>(raw: unknown, isValid: (raw: unknown, refuse: (reason: string) => false) => raw is T): ReadResult<T> {
  let reason = "";
  const refuse = (why: string): false => {
    reason = why;
    return false;
  };
  return isValid(raw, refuse) ? { ok: true, value: raw } : { ok: false, reason };
}

/** A copy of `record` with `fields` written over it by name. A field given as undefined is removed. */
export function withStoredFields<T extends object>(record: T, fields: Readonly<Record<string, unknown>>): T {
  const out = { ...record };
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined) Reflect.deleteProperty(out, name);
    else Reflect.set(out, name, value);
  }
  return out;
}
