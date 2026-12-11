/**
 * @jest-environment node
 */
// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isObjectKey, memoryObjectStore, scopedObjectStore } from "../src/index";
import { diskObjectStore } from "../src/disk";
import { describeObjectStore } from "./contract";

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array | null) => (data ? new TextDecoder().decode(data) : null);

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "object-store-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("object keys", () => {
  it.each(["a", "a/b.pdf", ".model-files-backfilled-v1", "alex/sets/projects/p/building-model/x.json"])("accepts %p", (key) => {
    expect(isObjectKey(key)).toBe(true);
  });
  it.each(["", "/a", "a/", "a//b", "../a", "a/../b", "a/./b", ".", "..", "a\\b", "a\u0000b", "a\nb", "x".repeat(1025)])("refuses %p", (key) => {
    expect(isObjectKey(key)).toBe(false);
  });
});

describeObjectStore("memory", () => memoryObjectStore());
describeObjectStore("disk", () => diskObjectStore(path.join(dir, "store")));

describe("scoped store", () => {
  it("keeps keys relative to its folder and can't reach outside it", async () => {
    const whole = memoryObjectStore();
    await whole.put("other/secret.txt", bytes("no"));
    const alex = scopedObjectStore(whole, "alex/sets");
    await alex.put("a/b.pdf", bytes("pdf"));
    expect(text(await whole.getBytes("alex/sets/a/b.pdf"))).toBe("pdf");
    expect(await alex.head("a/b.pdf")).toEqual(expect.objectContaining({ key: "a/b.pdf", sizeBytes: 3 }));
    expect((await alex.list("a")).objects.map((o) => [o.key, o.name])).toEqual([["a/b.pdf", "b.pdf"]]);
    expect((await alex.list("")).folders).toEqual(["a"]);
    await expect(alex.getBytes("../../other/secret.txt")).rejects.toThrow(/can't be a stored file's name/);
    await alex.deletePrefix("a");
    expect(whole.size).toBe(1);
    expect(alex.signReadUrl).toBeUndefined();
  });
});

describe("disk store", () => {
  it("keeps files at their key's path, and never lists or accepts its write folder", async () => {
    const root = path.join(dir, "store");
    const store = diskObjectStore(root);
    await store.put("a/b.txt", bytes("x"));
    expect(text(await store.getBytes("a/b.txt"))).toBe("x");
    expect(await readdir(path.join(root, "a"))).toEqual(["b.txt"]);
    expect(await readdir(path.join(root, ".partial"))).toEqual([]);
    expect((await store.list("")).folders).toEqual(["a"]);
    await expect(store.put(".partial/x", bytes("x"))).rejects.toThrow(/kept for writes in progress/);
  });

  it("leaves nothing under the key when a streamed write fails", async () => {
    const store = diskObjectStore(path.join(dir, "store"));
    const failing = new ReadableStream<Uint8Array>({
      pull(c) {
        c.enqueue(bytes("part"));
        c.error(new Error("connection dropped"));
      },
    });
    await expect(store.put("half.bin", failing)).rejects.toThrow("connection dropped");
    expect(await store.head("half.bin")).toBeNull();
    expect(await readdir(path.join(dir, "store", ".partial"))).toEqual([]);
  });

  it("still writes once on a filesystem without hard links", async () => {
    const fsp = jest.requireActual<typeof import("node:fs/promises")>("node:fs/promises");
    jest.spyOn(fsp, "link").mockRejectedValue(Object.assign(new Error("not supported"), { code: "EPERM" }));
    const store = diskObjectStore(path.join(dir, "store"));
    expect(await store.put("once", bytes("first"), { ifAbsent: true })).toEqual({ existed: false });
    expect(await store.put("once", bytes("second"), { ifAbsent: true })).toEqual({ existed: true });
    expect(text(await store.getBytes("once"))).toBe("first");
    expect(fsp.link).toHaveBeenCalled();
  });

  it("reads files that were already on disk", async () => {
    const root = path.join(dir, "store");
    await mkdir(path.join(root, "old"), { recursive: true });
    await writeFile(path.join(root, "old", "set.pdf"), "pdf");
    const store = diskObjectStore(root);
    expect(text(await store.getBytes("old/set.pdf"))).toBe("pdf");
    expect((await store.list("old")).objects.map((o) => o.name)).toEqual(["set.pdf"]);
  });
});
