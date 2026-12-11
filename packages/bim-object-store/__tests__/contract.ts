// SPDX-License-Identifier: Apache-2.0
/**
 * What every ObjectStore must do, as a Jest suite. Run it against a new
 * backend with `describeObjectStore("my store", () => myStore())`; `make` is
 * called once per test and should return an empty store.
 */
import { readAll, streamOf, type ObjectStore } from "../src/index";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array | null) => (data ? new TextDecoder().decode(data) : null);

export function describeObjectStore(name: string, make: () => ObjectStore | Promise<ObjectStore>): void {
  describe(`${name} store`, () => {
    it("stores, reads and describes an object", async () => {
      const store = await make();
      expect(await store.put("a/b/c.txt", bytes("hello"), { contentType: "text/plain" })).toEqual({ existed: false });
      expect(text(await store.getBytes("a/b/c.txt"))).toBe("hello");
      const head = await store.head("a/b/c.txt");
      expect(head).toEqual({ key: "a/b/c.txt", sizeBytes: 5, modifiedAt: expect.any(String) });
      expect(Number.isNaN(Date.parse(head?.modifiedAt ?? ""))).toBe(false);
      const got = await store.get("a/b/c.txt");
      expect(got?.info).toEqual(head);
      expect(text(got ? await readAll(got.body) : null)).toBe("hello");
    });

    it("answers null for what isn't stored, including folders", async () => {
      const store = await make();
      await store.put("a/b.txt", bytes("x"));
      for (const key of ["nothing", "a", "a/b.txt/c"]) {
        expect(await store.head(key)).toBeNull();
        expect(await store.get(key)).toBeNull();
        expect(await store.getBytes(key)).toBeNull();
      }
    });

    it("stores a stream", async () => {
      const store = await make();
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(bytes("one "));
          c.enqueue(bytes("two"));
          c.close();
        },
      });
      await store.put("streamed.bin", body);
      expect(text(await store.getBytes("streamed.bin"))).toBe("one two");
    });

    it("writes once with ifAbsent and overwrites without it", async () => {
      const store = await make();
      expect(await store.put("k", bytes("first"), { ifAbsent: true })).toEqual({ existed: false });
      expect(await store.put("k", bytes("second"), { ifAbsent: true })).toEqual({ existed: true });
      expect(await store.put("k", streamOf(bytes("third")), { ifAbsent: true })).toEqual({ existed: true });
      expect(text(await store.getBytes("k"))).toBe("first");
      expect(await store.put("k", bytes("fourth"))).toEqual({ existed: false });
      expect(text(await store.getBytes("k"))).toBe("fourth");
    });

    it("lets one of two racing write-once puts win", async () => {
      const store = await make();
      const results = await Promise.all([store.put("race", bytes("a"), { ifAbsent: true }), store.put("race", bytes("b"), { ifAbsent: true })]);
      expect(results.filter((r) => !r.existed)).toHaveLength(1);
      expect(["a", "b"]).toContain(text(await store.getBytes("race")));
    });

    it("lists what is directly under a folder, in name order", async () => {
      const store = await make();
      await store.put("top.txt", bytes("1"));
      await store.put("f/b.txt", bytes("22"));
      await store.put("f/a.txt", bytes("333"));
      await store.put("f/sub/deep.txt", bytes("4"));
      await store.put("f/sub2/x/y.txt", bytes("5"));
      const listed = await store.list("f");
      expect(listed.objects.map((o) => [o.name, o.key, o.sizeBytes])).toEqual([["a.txt", "f/a.txt", 3], ["b.txt", "f/b.txt", 2]]);
      expect(listed.folders).toEqual(["sub", "sub2"]);
      const top = await store.list("");
      expect(top.objects.map((o) => o.key)).toEqual(["top.txt"]);
      expect(top.folders).toEqual(["f"]);
      expect(await store.list("missing")).toEqual({ objects: [], folders: [] });
      expect(await store.list("top.txt")).toEqual({ objects: [], folders: [] });
    });

    it("deletes an object and a folder, and ignores what isn't there", async () => {
      const store = await make();
      await store.put("f/a.txt", bytes("1"));
      await store.put("f/sub/b.txt", bytes("2"));
      await store.put("g/c.txt", bytes("3"));
      await store.put("fg/d.txt", bytes("4"));
      await store.delete("f/a.txt");
      await store.delete("f/a.txt");
      expect(await store.head("f/a.txt")).toBeNull();
      await store.deletePrefix("f");
      await store.deletePrefix("f");
      expect(await store.head("f/sub/b.txt")).toBeNull();
      expect(text(await store.getBytes("g/c.txt"))).toBe("3");
      expect(text(await store.getBytes("fg/d.txt"))).toBe("4");
    });

    it("refuses keys that would leave the store, before touching anything", async () => {
      const store = await make();
      for (const key of ["../escape", "/abs", "a/../../b", "a\\b"]) {
        await expect(store.put(key, bytes("x"))).rejects.toThrow(/can't be a stored file's name/);
        await expect(store.head(key)).rejects.toThrow(/can't be a stored file's name/);
        await expect(store.getBytes(key)).rejects.toThrow(/can't be a stored file's name/);
        await expect(store.delete(key)).rejects.toThrow(/can't be a stored file's name/);
        await expect(store.list(key)).rejects.toThrow(/can't be a stored file's name/);
        await expect(store.deletePrefix(key)).rejects.toThrow(/can't be a stored file's name/);
      }
      await expect(store.deletePrefix("")).rejects.toThrow(/can't be a stored file's name/);
    });
  });
}
