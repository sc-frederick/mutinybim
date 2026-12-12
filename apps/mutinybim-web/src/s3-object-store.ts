// SPDX-License-Identifier: Apache-2.0
/** Hosted file storage on an S3 endpoint with conditional PUT and ListObjectsV2. */
import { createHash, randomUUID } from "node:crypto";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import type { ListedObject, ObjectInfo, ObjectPage, ObjectStore } from "@permitzip/bim-object-store";
import { ObjectStoreUnavailable, ObjectTooLarge, type ObjectStoreOperation } from "@permitzip/bim-object-store/errors";
import { isObjectKey, parseObjectKey } from "@permitzip/bim-object-store/object-key";
import { MAX_PAGE } from "@permitzip/bim-object-store/paging";
import { err, ok } from "@permitzip/bim-object-store/result";
import { concat, discard, readAll } from "@permitzip/bim-object-store/streams";

export interface S3ObjectStoreOptions {
  readonly bucket: string;
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly pathStyle?: boolean;
  /** For tests. */
  readonly fetch?: (request: Request) => Promise<Response>;
}

interface S3ObjectStore extends ObjectStore {
  /** Fail startup if the service silently ignores write conditions. */
  checkWriteOnce(prefix: string): Promise<void>;
}

const DELETES_AT_ONCE = 8;
const encodeSegment = (segment: string) => encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const parser = new XMLParser({
  removeNSPrefix: true, parseTagValue: false, trimValues: false,
  isArray: (name) => name === "Contents" || name === "CommonPrefixes",
});

function invalidListing(): never {
  throw new Error("The bucket returned an incomplete listing.");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalidListing();
  // SAFETY: the XML parser returns plain objects, arrays or text. Only objects pass the check above.
  return value as Record<string, unknown>;
}

function xmlRecord(xml: string): Record<string, unknown> {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) return invalidListing();
  return record(parser.parse(xml));
}

/** ListObjectsV2 URL-encodes keys, but the continuation token is opaque. */
function listedKey(value: unknown, prefix: string): string {
  if (typeof value !== "string") return invalidListing();
  const key = decodeURIComponent(value.replace(/\+/g, "%20"));
  if (!key.startsWith(prefix)) return invalidListing();
  return key;
}

function listing(xml: string, prefix: string, delimited: boolean, limit: number, cursor?: string): ObjectPage {
  const page = record(xmlRecord(xml).ListBucketResult);
  const contents = page.Contents ?? [];
  const prefixes = page.CommonPrefixes ?? [];
  if (!Array.isArray(contents) || !Array.isArray(prefixes) || (!delimited && prefixes.length)) return invalidListing();
  const count = contents.length + prefixes.length;
  if (count > limit || (page.KeyCount !== undefined && String(count) !== page.KeyCount)) return invalidListing();
  if (page.IsTruncated !== "true" && page.IsTruncated !== "false") return invalidListing();
  const token = page.NextContinuationToken;
  if (page.IsTruncated === "true" && (typeof token !== "string" || !token.trim() || token === cursor)) return invalidListing();

  // Preserve the service's UTF-8 key order, including where it split the page.
  const objects: ListedObject[] = [];
  for (const item of contents) {
    const entry = record(item);
    const key = listedKey(entry.Key, prefix);
    const name = key.slice(prefix.length);
    if (!isObjectKey(key)) continue; // e.g. folder markers
    if (delimited && name.includes("/")) return invalidListing();
    const sizeBytes = Number(entry.Size);
    if (typeof entry.Size !== "string" || !/^\d+$/.test(entry.Size) || !Number.isSafeInteger(sizeBytes) ||
        typeof entry.LastModified !== "string" || Number.isNaN(Date.parse(entry.LastModified))) return invalidListing();
    objects.push({ key, name, sizeBytes, modifiedAt: new Date(entry.LastModified).toISOString() });
  }
  const folders: string[] = [];
  for (const item of prefixes) {
    const key = listedKey(record(item).Prefix, prefix);
    const name = key.slice(prefix.length, -1);
    if (!key.endsWith("/") || name.includes("/")) return invalidListing();
    if (isObjectKey(name)) folders.push(name);
  }
  return { objects, folders, ...(page.IsTruncated === "true" && typeof token === "string" ? { nextCursor: token } : {}) };
}

/** Keep response bodies, credentials and signed URLs out of error messages. */
class BucketError extends Error {}

async function check(response: Response): Promise<void> {
  if (response.ok) return;
  let code = "";
  try {
    const value = record(xmlRecord(await response.text()).Error).Code;
    if (typeof value === "string" && /^[A-Za-z0-9_]{1,64}$/.test(value)) code = ` ${value}`;
  } catch { /* HEAD has no body, and a proxy can send HTML. */ }
  throw new BucketError(`the bucket answered ${response.status}${code}`);
}

function failed(operation: ObjectStoreOperation, key: string, cause: unknown) {
  const detail = cause instanceof BucketError ? cause.message : "the bucket request failed or returned an invalid response";
  return err(new ObjectStoreUnavailable(operation, key, "s3", detail, cause));
}

function infoFrom(key: string, response: Response): ObjectInfo {
  const modified = response.headers.get("last-modified");
  const contentType = response.headers.get("content-type");
  return {
    key, sizeBytes: Number(response.headers.get("content-length") ?? 0),
    modifiedAt: new Date(modified && !Number.isNaN(Date.parse(modified)) ? modified : Date.now()).toISOString(),
    ...(contentType ? { contentType } : {}),
  };
}

/** A bucket store. The web host checks conditional writes before accepting requests. */
export function s3ObjectStore(options: S3ObjectStoreOptions): S3ObjectStore {
  const endpoint = new URL(options.endpoint);
  const root = endpoint.pathname.replace(/\/+$/, "");
  // Disk-only hosts never load the signer.
  const aws = import("aws4fetch").then(({ AwsClient }) => new AwsClient({
    accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey,
    sessionToken: options.sessionToken, service: "s3", region: options.region, retries: 0,
  }));
  const send = options.fetch ?? ((request: Request) => fetch(request));

  function urlOf(key: string, query: Record<string, string> = {}): URL {
    const path = key.split("/").map(encodeSegment).join("/");
    const url = new URL(endpoint.origin);
    if (options.pathStyle) url.pathname = `${root}/${encodeSegment(options.bucket)}/${path}`;
    else {
      url.hostname = `${options.bucket}.${endpoint.hostname}`;
      url.pathname = `${root}/${path}`;
    }
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return url;
  }

  async function request(url: URL, init: RequestInit): Promise<Response> {
    return send(await (await aws).sign(url, { ...init, redirect: "error" }));
  }

  async function head(key: string): Promise<ObjectInfo | null> {
    const response = await request(urlOf(key), { method: "HEAD" });
    if (response.status === 404) return null;
    await check(response);
    return infoFrom(key, response);
  }

  async function upload(key: string, bytes: Uint8Array, contentType: string, ifAbsent: boolean): Promise<Response> {
    const headers = {
      "content-type": contentType,
      "x-amz-content-sha256": createHash("sha256").update(bytes).digest("hex"),
      ...(ifAbsent ? { "if-none-match": "*" } : {}),
    };
    // Fetch needs an ArrayBuffer-backed view. Only shared buffers need a copy.
    const body = bytes.buffer instanceof ArrayBuffer
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
    return request(urlOf(key), { method: "PUT", headers, body });
  }

  async function pageOf(prefix: string, delimited: boolean, limit: number, cursor?: string): Promise<ObjectPage> {
    const query: Record<string, string> = { "list-type": "2", prefix, "encoding-type": "url", "max-keys": String(limit) };
    if (delimited) query.delimiter = "/";
    if (cursor !== undefined) query["continuation-token"] = cursor;
    const response = await request(urlOf("", query), { method: "GET" });
    await check(response);
    return listing(await response.text(), prefix, delimited, limit, cursor);
  }

  async function remove(key: string): Promise<void> {
    const response = await request(urlOf(key), { method: "DELETE" });
    if (response.status !== 404) await check(response);
    await response.body?.cancel();
  }

  const store: S3ObjectStore = {
    // A HEAD alone cannot prevent two writers from winning. Exercise the
    // actual conditional PUT on a disposable key before storing issued sets.
    async checkWriteOnce(prefix) {
      const key = `${prefix}/.write-check-${randomUUID()}`;
      if (!isObjectKey(key)) throw new Error("Invalid bucket folder.");
      const first = await upload(key, new Uint8Array([1]), "application/octet-stream", true);
      await check(first);
      try {
        const second = await upload(key, new Uint8Array([2]), "application/octet-stream", true);
        await second.body?.cancel();
        if (second.status !== 412) throw new Error("Choose a bucket that enforces If-None-Match: * on uploads. Issued files must be write-once.");
      } finally {
        await remove(key);
      }
    },

    async head(key) {
      const parsed = parseObjectKey(key);
      if (!parsed.ok) return parsed;
      try { return ok(await head(key)); } catch (cause) { return failed("head", key, cause); }
    },

    async put(key, body, putOptions) {
      const parsed = parseObjectKey(key);
      if (!parsed.ok) {
        await discard(body);
        return parsed;
      }
      try {
        // A retry doesn't need to consume the incoming stream.
        if (putOptions?.ifAbsent && await head(key)) {
          await discard(body);
          return ok({ existed: true });
        }
        const bytes = body instanceof Uint8Array ? body : await readAll(body);
        const response = await upload(key, bytes, putOptions?.contentType ?? "application/octet-stream", !!putOptions?.ifAbsent);
        if (putOptions?.ifAbsent && (response.status === 412 || response.status === 409)) {
          await response.body?.cancel();
          if (response.status === 412 || await head(key)) return ok({ existed: true });
        }
        await check(response);
        return ok({ existed: false });
      } catch (cause) {
        await discard(body);
        return failed("put", key, cause);
      }
    },

    async get(key) {
      const parsed = parseObjectKey(key);
      if (!parsed.ok) return parsed;
      try {
        const response = await request(urlOf(key), { method: "GET" });
        if (response.status === 404) {
          await response.body?.cancel();
          return ok(null);
        }
        await check(response);
        if (!response.body) throw new BucketError("the bucket sent no file");
        return ok({ info: infoFrom(key, response), body: response.body });
      } catch (cause) { return failed("get", key, cause); }
    },

    async getBytes(key, options) {
      const got = await store.get(key);
      if (!got.ok) return got;
      if (!got.value) return ok(null);
      const { info, body } = got.value;
      const max = options?.maxBytes;
      if (max !== undefined && info.sizeBytes > max) {
        await discard(body);
        return err(new ObjectTooLarge(key, info.sizeBytes, max));
      }
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
          size += next.value.byteLength;
          if (max !== undefined && size > max) {
            await reader.cancel().catch(() => undefined);
            return err(new ObjectTooLarge(key, size, max));
          }
          chunks.push(next.value);
        }
        return ok(concat(chunks, size));
      } catch (cause) { return failed("get", key, cause); }
    },

    async list(folder, options) {
      const parsed = folder === "" ? ok("") : parseObjectKey(folder);
      if (!parsed.ok) return parsed;
      const asked = options?.limit;
      const limit = asked !== undefined && Number.isFinite(asked) ? Math.max(1, Math.min(MAX_PAGE, Math.floor(asked))) : MAX_PAGE;
      try { return ok(await pageOf(folder ? `${folder}/` : "", true, limit, options?.cursor)); }
      catch (cause) { return failed("list", folder, cause); }
    },

    async delete(key) {
      const parsed = parseObjectKey(key);
      if (!parsed.ok) return parsed;
      try { return ok(await remove(key)); } catch (cause) { return failed("delete", key, cause); }
    },

    async deletePrefix(folder) {
      const parsed = parseObjectKey(folder);
      if (!parsed.ok) return parsed;
      try {
        let cursor: string | undefined;
        do {
          const page = await pageOf(`${folder}/`, false, MAX_PAGE, cursor);
          for (let at = 0; at < page.objects.length; at += DELETES_AT_ONCE) {
            await Promise.all(page.objects.slice(at, at + DELETES_AT_ONCE).map(({ key }) => remove(key)));
          }
          cursor = page.nextCursor;
        } while (cursor !== undefined);
        return ok(undefined);
      } catch (cause) { return failed("deletePrefix", folder, cause); }
    },

    async signReadUrl(key, signOptions) {
      const parsed = parseObjectKey(key);
      if (!parsed.ok) return parsed;
      const seconds = signOptions.expiresInSeconds;
      if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 604800) {
        return failed("signReadUrl", key, new BucketError("a signed link lasts between 1 second and 7 days"));
      }
      const name = signOptions.downloadName?.replace(/[^a-zA-Z0-9._ -]/g, "").replace(/^[. -]+/, "").trim().slice(0, 170);
      const query: Record<string, string> = {
        "X-Amz-Expires": String(seconds),
        "response-content-disposition": name ? `attachment; filename="${name}"` : "attachment",
        "response-cache-control": "private, no-store",
      };
      if (signOptions.contentType) query["response-content-type"] = signOptions.contentType;
      try {
        const signed = await (await aws).sign(urlOf(key, query), { method: "GET", aws: { signQuery: true } });
        return ok(signed.url);
      } catch (cause) { return failed("signReadUrl", key, cause); }
    },
  };
  return store;
}
