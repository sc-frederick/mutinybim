// SPDX-License-Identifier: Apache-2.0
/**
 * An object store on a disk folder: each key is a file under the folder, its
 * segments the folders on the way. Node only.
 *
 * A write goes to a file in `<root>/.partial/` first and is then moved into
 * place, so a failed or interrupted write never leaves part of a file under
 * its key. A write-once put moves it with a hard link, which fails when the
 * key is already there, so two writers racing for one key can't both win. On
 * a filesystem without hard links it copies instead, still refusing a key
 * that is already there.
 */
import { randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { copyFile, link, mkdir, open, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { assertObjectKey, folderPrefix, isObjectKey, type ListedObject, type ObjectInfo, type ObjectStore } from "./index";

/** Where writes in progress are kept, at the store's top. No key may start with it. */
const PARTIAL = ".partial";

function errorCode(err: unknown): unknown {
  return typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
}
const isMissing = (err: unknown) => errorCode(err) === "ENOENT" || errorCode(err) === "ENOTDIR";
/** A filesystem that can't hard-link (some network and mounted volumes). */
const noHardLinks = (err: unknown) => ["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"].includes(String(errorCode(err)));

/** Put `partial` at `target` unless something is already there: true when it was. */
async function placeOnce(partial: string, target: string): Promise<boolean> {
  try {
    await link(partial, target);
    return false;
  } catch (err) {
    if (errorCode(err) === "EEXIST") return true;
    if (!noHardLinks(err)) throw err;
  }
  try {
    await copyFile(partial, target, constants.COPYFILE_EXCL);
    return false;
  } catch (err) {
    if (errorCode(err) === "EEXIST") return true;
    throw err;
  }
}

/** Where `key` is, or would be, kept by `diskObjectStore(root)` (for a local server's file:// links). Throws for a key no store accepts. */
export function diskPathOf(root: string, key: string): string {
  assertObjectKey(key);
  const segments = key.split("/");
  if (segments[0] === PARTIAL) throw new Error(`"${key}" can't be a stored file's name: "${PARTIAL}" is kept for writes in progress.`);
  return path.join(path.resolve(root), ...segments);
}

/** An object store on the folder `root` (made when first written to). */
export function diskObjectStore(root: string): ObjectStore {
  const base = path.resolve(root);
  const fileOf = (key: string) => diskPathOf(base, key);

  function folderOf(folder: string): string {
    return folderPrefix(folder) === "" ? base : fileOf(folder);
  }

  const infoOf = (key: string, info: { size: number; mtime: Date }): ObjectInfo => ({ key, sizeBytes: info.size, modifiedAt: info.mtime.toISOString() });

  async function head(key: string): Promise<ObjectInfo | null> {
    try {
      const info = await stat(fileOf(key));
      return info.isFile() ? infoOf(key, info) : null;
    } catch (err) {
      if (isMissing(err)) return null;
      throw err;
    }
  }

  return {
    head,

    async put(key, body, options) {
      const target = fileOf(key);
      if (options?.ifAbsent && (await head(key))) {
        if (!(body instanceof Uint8Array)) await body.cancel();
        return { existed: true };
      }
      const partials = path.join(base, PARTIAL);
      await mkdir(partials, { recursive: true });
      const partial = path.join(partials, randomUUID());
      try {
        if (body instanceof Uint8Array) await writeFile(partial, body, { flag: "wx" });
        else await pipeline(Readable.fromWeb(body as NodeReadableStream<Uint8Array>), createWriteStream(partial, { flags: "wx" }));
        await mkdir(path.dirname(target), { recursive: true });
        if (!options?.ifAbsent) {
          await rename(partial, target);
          return { existed: false };
        }
        return { existed: await placeOnce(partial, target) };
      } finally {
        await rm(partial, { force: true });
      }
    },

    async get(key) {
      let handle;
      try {
        handle = await open(fileOf(key), "r");
      } catch (err) {
        if (isMissing(err) || errorCode(err) === "EISDIR") return null;
        throw err;
      }
      const info = await handle.stat();
      if (!info.isFile()) {
        await handle.close();
        return null;
      }
      const body = Readable.toWeb(handle.createReadStream()) as unknown as ReadableStream<Uint8Array>;
      return { info: infoOf(key, info), body };
    },

    async getBytes(key) {
      try {
        return new Uint8Array(await readFile(fileOf(key)));
      } catch (err) {
        if (isMissing(err) || errorCode(err) === "EISDIR") return null;
        throw err;
      }
    },

    async list(folder) {
      const dir = folderOf(folder);
      const prefix = folderPrefix(folder);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (err) {
        if (isMissing(err)) return { objects: [], folders: [] };
        throw err;
      }
      const objects: ListedObject[] = [];
      const folders: string[] = [];
      for (const name of names.sort()) {
        if ((prefix === "" && name === PARTIAL) || !isObjectKey(name)) continue;
        let info;
        try {
          info = await stat(path.join(dir, name));
        } catch (err) {
          if (isMissing(err)) continue;
          throw err;
        }
        if (info.isFile()) objects.push({ ...infoOf(`${prefix}${name}`, info), name });
        else if (info.isDirectory()) folders.push(name);
      }
      return { objects, folders };
    },

    async delete(key) {
      try {
        await unlink(fileOf(key));
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
    },

    async deletePrefix(folder) {
      assertObjectKey(folder);
      await rm(fileOf(folder), { recursive: true, force: true });
    },
  };
}
