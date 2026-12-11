/**
 * An ObjectStore on any S3-compatible bucket (AWS S3, Cloudflare R2, MinIO,
 * Supabase Storage's S3 endpoint, Backblaze B2, Wasabi, …), signed with
 * aws4fetch. Chosen with MUTINYBIM_WEB_STORAGE=s3 (config.ts); disk stays the
 * default.
 *
 * Write-once puts check with HEAD first and then send `If-None-Match: *`, so a
 * retried tool call never overwrites what is stored, even on a service that
 * ignores the header. Each body is hashed into `x-amz-content-sha256`, so the
 * service refuses bytes that changed on the way. Stored files carry their own
 * digests; a bucket's ETag is never read as one.
 */
import { createHash } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { assertObjectKey, folderPrefix, isObjectKey, readAll, type ListedObject, type ObjectInfo, type ObjectStore } from "@permitzip/bim-object-store";

export interface S3ObjectStoreOptions {
  readonly bucket: string;
  /** The service's address, e.g. https://s3.us-east-1.amazonaws.com, https://<account>.r2.cloudflarestorage.com or http://127.0.0.1:9000. */
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  /** `https://endpoint/bucket/key` instead of `https://bucket.endpoint/key` (MinIO, and buckets with dots in their names). */
  readonly pathStyle?: boolean;
  /** For tests. */
  readonly fetch?: (request: Request) => Promise<Response>;
}

/** Objects removed at once by deletePrefix. */
const DELETES_AT_ONCE = 8;

const encodeSegment = (segment: string) => encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
function xmlText(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (whole, name: string) => {
    if (name.startsWith("#x")) return String.fromCodePoint(parseInt(name.slice(2), 16));
    if (name.startsWith("#")) return String.fromCodePoint(parseInt(name.slice(1), 10));
    return XML_ENTITIES[name] ?? whole;
  });
}

/** Every `<tag>…</tag>` directly in `xml`, as text. */
function tags(xml: string, tag: string): string[] {
  return [...xml.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => m[1] ?? "");
}

/** A key from a listing made with `encoding-type=url`. */
function listedKey(raw: string): string {
  return decodeURIComponent(xmlText(raw).replace(/\+/g, "%20"));
}

/** An S3 error as one plain sentence; never includes credentials or signed URLs. */
async function s3Error(action: string, key: string, response: Response): Promise<Error> {
  const body = await response.text().catch(() => "");
  const code = tags(body, "Code")[0];
  return new Error(`The file store couldn't ${action} "${key}": the bucket answered ${response.status}${code ? ` ${xmlText(code)}` : ""}.`);
}

export function s3ObjectStore(options: S3ObjectStoreOptions): ObjectStore {
  const endpoint = new URL(options.endpoint);
  const aws = new AwsClient({
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
    service: "s3",
    region: options.region,
    retries: 0,
  });
  const send = options.fetch ?? ((request: Request) => fetch(request));

  function urlOf(key: string | null, query: Record<string, string> = {}): URL {
    const path = key === null ? "" : key.split("/").map(encodeSegment).join("/");
    const url = new URL(endpoint.origin);
    if (options.pathStyle) url.pathname = `/${encodeSegment(options.bucket)}/${path}`;
    else {
      url.host = `${options.bucket}.${endpoint.host}`;
      url.pathname = `/${path}`;
    }
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    return url;
  }

  async function request(url: URL, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> {
    const signed = await aws.sign(url.toString(), { ...init });
    return send(signed);
  }

  function infoFrom(key: string, response: Response): ObjectInfo {
    const modified = response.headers.get("last-modified");
    return {
      key,
      sizeBytes: Number(response.headers.get("content-length") ?? 0),
      modifiedAt: new Date(modified && !Number.isNaN(Date.parse(modified)) ? modified : Date.now()).toISOString(),
    };
  }

  async function head(key: string): Promise<ObjectInfo | null> {
    assertObjectKey(key);
    const response = await request(urlOf(key), { method: "HEAD" });
    if (response.status === 404) return null;
    if (!response.ok) throw await s3Error("read", key, response);
    return infoFrom(key, response);
  }

  /** Every object under `prefix` (one page at a time), with the folders directly under it when `delimited`. */
  async function* listPages(prefix: string, delimited: boolean): AsyncGenerator<{ objects: ListedObject[]; folders: string[] }> {
    let token: string | null = null;
    do {
      const query: Record<string, string> = { "list-type": "2", prefix, "encoding-type": "url" };
      if (delimited) query.delimiter = "/";
      if (token) query["continuation-token"] = token;
      const response = await request(urlOf(null, query), { method: "GET" });
      if (!response.ok) throw await s3Error("list", prefix || "/", response);
      const xml = await response.text();
      const objects: ListedObject[] = [];
      for (const entry of tags(xml, "Contents")) {
        const key = listedKey(tags(entry, "Key")[0] ?? "");
        const name = key.slice(prefix.length);
        if (!key.startsWith(prefix) || (delimited && name.includes("/")) || !isObjectKey(key)) continue;
        const modified = tags(entry, "LastModified")[0];
        objects.push({ key, name, sizeBytes: Number(tags(entry, "Size")[0] ?? 0), modifiedAt: new Date(modified && !Number.isNaN(Date.parse(modified)) ? modified : 0).toISOString() });
      }
      const folders = tags(xml, "CommonPrefixes")
        .map((entry) => listedKey(tags(entry, "Prefix")[0] ?? "").slice(prefix.length).replace(/\/$/, ""))
        .filter((name) => name !== "" && !name.includes("/") && isObjectKey(name));
      yield { objects, folders };
      token = tags(xml, "IsTruncated")[0] === "true" ? xmlText(tags(xml, "NextContinuationToken")[0] ?? "") || null : null;
    } while (token);
  }

  async function remove(key: string): Promise<void> {
    const response = await request(urlOf(key), { method: "DELETE" });
    if (!response.ok && response.status !== 404) throw await s3Error("remove", key, response);
  }

  return {
    head,

    async put(key, body, putOptions) {
      assertObjectKey(key);
      if (putOptions?.ifAbsent && (await head(key))) {
        if (!(body instanceof Uint8Array)) await body.cancel();
        return { existed: true };
      }
      // A single PUT needs its length up front, so a streamed body is read whole first.
      const bytes = body instanceof Uint8Array ? body : await readAll(body);
      const headers: Record<string, string> = {
        "content-type": putOptions?.contentType ?? "application/octet-stream",
        "x-amz-content-sha256": createHash("sha256").update(bytes).digest("hex"),
      };
      if (putOptions?.ifAbsent) headers["if-none-match"] = "*";
      const response = await request(urlOf(key), { method: "PUT", headers, body: bytes as Uint8Array<ArrayBuffer> });
      if (putOptions?.ifAbsent && response.status === 412) return { existed: true };
      // Another write to the same key was in flight; whichever finished first is kept.
      if (putOptions?.ifAbsent && response.status === 409 && (await head(key))) return { existed: true };
      if (!response.ok) throw await s3Error("store", key, response);
      return { existed: false };
    },

    async get(key) {
      assertObjectKey(key);
      const response = await request(urlOf(key), { method: "GET" });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok || !response.body) throw await s3Error("read", key, response);
      return { info: infoFrom(key, response), body: response.body };
    },

    async getBytes(key) {
      assertObjectKey(key);
      const response = await request(urlOf(key), { method: "GET" });
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      if (!response.ok) throw await s3Error("read", key, response);
      return new Uint8Array(await response.arrayBuffer());
    },

    async list(folder) {
      const prefix = folderPrefix(folder);
      const objects: ListedObject[] = [];
      const folders = new Set<string>();
      for await (const page of listPages(prefix, true)) {
        objects.push(...page.objects);
        for (const name of page.folders) folders.add(name);
      }
      return { objects: objects.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)), folders: [...folders].sort() };
    },

    async delete(key) {
      assertObjectKey(key);
      await remove(key);
    },

    async deletePrefix(folder) {
      assertObjectKey(folder);
      for await (const page of listPages(`${folder}/`, false)) {
        const keys = page.objects.map((o) => o.key);
        for (let at = 0; at < keys.length; at += DELETES_AT_ONCE) await Promise.all(keys.slice(at, at + DELETES_AT_ONCE).map(remove));
      }
    },

    async signReadUrl(key, signOptions) {
      assertObjectKey(key);
      const seconds = Math.floor(signOptions.expiresInSeconds);
      if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 7 * 24 * 60 * 60) throw new Error("A signed link lasts between 1 second and 7 days.");
      const query: Record<string, string> = { "X-Amz-Expires": String(seconds) };
      if (signOptions.downloadName) query["response-content-disposition"] = `attachment; filename="${signOptions.downloadName.replace(/["\\\r\n]/g, "")}"`;
      if (signOptions.contentType) query["response-content-type"] = signOptions.contentType;
      const signed = await aws.sign(urlOf(key, query).toString(), { method: "GET", aws: { signQuery: true } });
      return signed.url;
    },
  };
}
