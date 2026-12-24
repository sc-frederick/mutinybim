import { readStored, withStoredFields } from "../stored-record";

it("reads a stored value as it is, or gives the reason it was refused", () => {
  const isNamed = (raw: unknown, refuse: (reason: string) => false): raw is { readonly name: string } =>
    (typeof raw === "object" && raw !== null && "name" in raw && typeof raw.name === "string") || refuse("needs a name");
  const stored = { name: "a", later: 1 };
  const read = readStored(stored, isNamed);
  expect(read.ok && read.value).toBe(stored);
  expect(readStored({}, isNamed)).toEqual({ ok: false, reason: "needs a name" });
});

it("writes and removes fields without moving the others or changing the original", () => {
  const record = { id: "a", note: "x", tail: 1 };
  const next = withStoredFields(record, { note: "y", tail: undefined, extra: 2 });
  expect(JSON.stringify(next)).toBe('{"id":"a","note":"y","extra":2}');
  expect(Object.hasOwn(next, "tail")).toBe(false);
  expect(record).toEqual({ id: "a", note: "x", tail: 1 });
});
