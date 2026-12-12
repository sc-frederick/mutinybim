/**
 * @jest-environment node
 */
/**
 * The S3 store. The request-level tests always run against a recorded fake.
 * The full ObjectStore contract runs against a real S3-compatible server
 * when one is given:
 *
 *   docker run -d --rm -p 127.0.0.1:19000:9000 -e RUSTFS_ACCESS_KEY=testkey -e RUSTFS_SECRET_KEY=testsecret123 rustfs/rustfs
 *   MUTINYBIM_TEST_S3_ENDPOINT=http://127.0.0.1:19000 MUTINYBIM_TEST_S3_KEY=testkey MUTINYBIM_TEST_S3_SECRET=testsecret123 \
 *     npx jest apps/mutinybim-web/__tests__/s3-object-store.test.ts
 */
import { randomUUID } from "node:crypto";
import { AwsClient } from "aws4fetch";
import { scopedObjectStore } from "@permitzip/bim-object-store/scoped";
import { parseObjectKey } from "@permitzip/bim-object-store/object-key";
import { ok, valueOrThrow } from "@permitzip/bim-object-store/result";
import { describeObjectStore } from "../../../packages/bim-object-store/__tests__/contract";
import { parseStorage, storageSummary } from "../src/config";
import { s3ObjectStore, type S3ObjectStoreOptions } from "../src/s3-object-store";

const bytes = (text: string) => new TextEncoder().encode(text);
const BASE: S3ObjectStoreOptions = { bucket: "files", endpoint: "https://s3.example.test", region: "us-east-1", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "not-a-real-secret" };

/** A fake bucket that answers from a script and records what was asked. */
function recorded(answer: (request: Request) => Response | Promise<Response>) {
  const seen: Request[] = [];
  const store = s3ObjectStore({ ...BASE, fetch: async (request) => {
    seen.push(request.clone());
    return answer(request);
  } });
  return { store, seen };
}

describe("s3 store requests", () => {
  it("signs requests and addresses the bucket by host, or by path when asked", async () => {
    const { store, seen } = recorded(() => new Response(null, { status: 404 }));
    expect(await store.head("alex/sets/a b+c.pdf")).toEqual(ok(null));
    expect(seen[0]?.url).toBe("https://files.s3.example.test/alex/sets/a%20b%2Bc.pdf");
    expect(seen[0]?.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
    const paths: string[] = [];
    const pathStyle = s3ObjectStore({ ...BASE, endpoint: "http://127.0.0.1:9000", pathStyle: true, fetch: async (r) => {
      paths.push(r.url);
      return new Response(null, { status: 404 });
    } });
    await pathStyle.head("k");
    expect(paths).toEqual(["http://127.0.0.1:9000/files/k"]);
  });

  it("writes once: checks first, sends If-None-Match, and reads 412 as already stored", async () => {
    const { store, seen } = recorded((r) => new Response(null, { status: r.method === "HEAD" ? 404 : 412 }));
    expect(await store.put("k", bytes("x"), { ifAbsent: true, contentType: "application/pdf" })).toEqual(ok({ existed: true }));
    const put = seen.find((r) => r.method === "PUT");
    expect(put?.headers.get("if-none-match")).toBe("*");
    expect(put?.headers.get("content-type")).toBe("application/pdf");
    // The body's own SHA-256, so the bucket refuses bytes that changed on the way.
    expect(put?.headers.get("x-amz-content-sha256")).toBe("2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881");

    const stored = recorded((r) => new Response(null, r.method === "HEAD" ? { status: 200, headers: { "content-length": "1" } } : { status: 500 }));
    expect(await stored.store.put("k", bytes("x"), { ifAbsent: true })).toEqual(ok({ existed: true }));
    expect(stored.seen.map((r) => r.method)).toEqual(["HEAD"]);

    const plain = recorded(() => new Response(null, { status: 200 }));
    expect(await plain.store.put("k", bytes("x"))).toEqual(ok({ existed: false }));
    expect(plain.seen.map((r) => [r.method, r.headers.get("if-none-match")])).toEqual([["PUT", null]]);
  });

  it("passes through a page and its cursor, decoding keys and folders", async () => {
    const pages = [
      `<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t&amp;2</NextContinuationToken>
        <Contents><Key>f/a%20%26%20b.pdf</Key><Size>3</Size><LastModified>2026-12-01T10:00:00.000Z</LastModified></Contents>
        <CommonPrefixes><Prefix>f/sub/</Prefix></CommonPrefixes></ListBucketResult>`,
      `<ListBucketResult><IsTruncated>false</IsTruncated>
        <Contents><Key>f/b.txt</Key><Size>5</Size><LastModified>2026-12-02T10:00:00.000Z</LastModified></Contents>
        <CommonPrefixes><Prefix>f/..%2F</Prefix></CommonPrefixes></ListBucketResult>`,
    ];
    const { store, seen } = recorded(() => new Response(pages.shift() ?? "", { status: 200 }));
    expect(valueOrThrow(await store.list("f", { limit: 2 }))).toEqual({
      objects: [
        { key: "f/a & b.pdf", name: "a & b.pdf", sizeBytes: 3, modifiedAt: "2026-12-01T10:00:00.000Z" },
      ],
      folders: ["sub"], nextCursor: "t&2",
    });
    expect(valueOrThrow(await store.list("f", { limit: 2, cursor: "t&2" }))).toEqual({
      objects: [{ key: "f/b.txt", name: "b.txt", sizeBytes: 5, modifiedAt: "2026-12-02T10:00:00.000Z" }],
      folders: [],
    });
    const first = new URL(seen[0]?.url ?? "");
    expect(first.searchParams.get("max-keys")).toBe("2");
    expect([first.searchParams.get("prefix"), first.searchParams.get("delimiter"), first.searchParams.get("encoding-type")]).toEqual(["f/", "/", "url"]);
    expect(new URL(seen[1]?.url ?? "").searchParams.get("continuation-token")).toBe("t&2");
  });

  it("signs a short-lived download link and refuses a long one", async () => {
    const { store } = recorded(() => new Response(null, { status: 500 }));
    const url = new URL(valueOrThrow(await store.signReadUrl!("alex/x.pdf", { expiresInSeconds: 300, downloadName: 'Set "A".pdf', contentType: "application/pdf" })));
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/);
    expect(url.searchParams.get("response-content-disposition")).toBe('attachment; filename="Set A.pdf"');
    expect(url.toString()).not.toContain(BASE.secretAccessKey);
    expect(await store.signReadUrl!("k", { expiresInSeconds: 8 * 24 * 60 * 60 })).toMatchObject({ ok: false });
    const unnamed = valueOrThrow(await store.signReadUrl!("k", { expiresInSeconds: 60 }));
    expect(new URL(unnamed).searchParams.get("response-content-disposition")).toBe("attachment");
  });

  it("names the action, key and the bucket's error code, and nothing secret", async () => {
    const { store } = recorded(() => new Response("<Error><Code>AccessDenied</Code><Message>no</Message></Error>", { status: 403 }));
    expect(await store.getBytes("alex/x.pdf")).toMatchObject({
      ok: false, error: { _tag: "ObjectStoreUnavailable", operation: "get", key: "alex/x.pdf", backend: "s3", detail: "the bucket answered 403 AccessDenied" },
    });
  });

  it.each(["<html>unavailable</html>", "<ListBucketResult><IsTruncated>false</IsTruncated>",
    "<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>",
    "<ListBucketResult><IsTruncated>false</IsTruncated><KeyCount>1</KeyCount></ListBucketResult>",
    "<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>same</NextContinuationToken></ListBucketResult>",
  ])("refuses an incomplete listing: %s", async (xml) => {
    const { store } = recorded(() => new Response(xml));
    expect(await store.list("f", { cursor: "same" })).toMatchObject({ ok: false, error: { _tag: "ObjectStoreUnavailable" } });
  });

  it.each(["100", "1"])("limits bytes before and during a read (advertised size %s)", async (length) => {
    const cancel = jest.fn();
    const pull = jest.fn((c: ReadableStreamDefaultController<Uint8Array>) => c.enqueue(bytes("abc")));
    const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    const store = s3ObjectStore({ ...BASE, fetch: async () => new Response(stream, { headers: { "content-length": length } }) });
    expect(await store.getBytes("receipt", { maxBytes: 4 })).toMatchObject({
      ok: false, error: { _tag: "ObjectTooLarge", sizeBytes: length === "100" ? 100 : 6, maxBytes: 4 },
    });
    expect(pull).toHaveBeenCalledTimes(length === "100" ? 0 : 2);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("refuses a bucket that ignores the write condition and cleans up its probe", async () => {
    const { store, seen } = recorded(() => new Response(null, { status: 200 }));
    await expect(store.checkWriteOnce("assistant-files")).rejects.toThrow("If-None-Match");
    expect(seen.map((r) => r.method)).toEqual(["PUT", "PUT", "DELETE"]);
    expect(new Set(seen.map((r) => r.url)).size).toBe(1);
  });
});

describe("MUTINYBIM_WEB_STORAGE settings", () => {
  const s3 = {
    MUTINYBIM_WEB_STORAGE: "s3", MUTINYBIM_WEB_STORAGE_BUCKET: "files", MUTINYBIM_WEB_STORAGE_ENDPOINT: "https://acct.r2.cloudflarestorage.com/",
    MUTINYBIM_WEB_STORAGE_ACCESS_KEY_ID: "AKIDEXAMPLE", MUTINYBIM_WEB_STORAGE_SECRET_ACCESS_KEY: "secret-value-123",
  };

  it("keeps files on disk unless told otherwise", () => {
    expect(parseStorage({})).toEqual({ kind: "disk" });
    expect(parseStorage({ MUTINYBIM_WEB_STORAGE: "DISK" })).toEqual({ kind: "disk" });
    expect(storageSummary(undefined)).toBe("disk");
  });

  it("reads a bucket, streaming downloads by default", () => {
    expect(parseStorage(s3)).toEqual({ kind: "s3", bucket: "files", endpoint: "https://acct.r2.cloudflarestorage.com", region: "us-east-1", pathStyle: false,
      accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret-value-123", downloads: "stream" });
    expect(parseStorage({ ...s3, MUTINYBIM_WEB_STORAGE_REGION: "auto", MUTINYBIM_WEB_STORAGE_PATH_STYLE: "true", MUTINYBIM_WEB_STORAGE_DOWNLOADS: "signed" }))
      .toMatchObject({ region: "auto", pathStyle: true, downloads: "signed" });
    expect(parseStorage({ ...s3, MUTINYBIM_WEB_STORAGE_ENDPOINT: "http://127.0.0.1:9000" })).toMatchObject({ endpoint: "http://127.0.0.1:9000" });
  });

  it("keeps the endpoint path on object, listing and signed requests", async () => {
    const config = parseStorage({ ...s3, MUTINYBIM_WEB_STORAGE_ENDPOINT: "https://project.example.test/storage/v1/s3/", MUTINYBIM_WEB_STORAGE_PATH_STYLE: "1" });
    if (config.kind !== "s3") throw new Error("Expected bucket configuration.");
    const paths: string[] = [];
    const store = s3ObjectStore({ ...config, fetch: async (r) => {
      paths.push(new URL(r.url).pathname);
      return new Response(null, { status: 404 });
    } });
    await store.head("k");
    await store.list("");
    const url = valueOrThrow(await store.signReadUrl!("k", { expiresInSeconds: 60 }));
    expect(paths).toEqual(["/storage/v1/s3/files/k", "/storage/v1/s3/files/"]);
    expect(new URL(url).pathname).toBe(paths[0]);
  });

  it("refuses an incomplete or unsafe bucket setting without repeating a key", () => {
    const problems = [
      { MUTINYBIM_WEB_STORAGE: "gcs" },
      { ...s3, MUTINYBIM_WEB_STORAGE_SECRET_ACCESS_KEY: "" },
      { ...s3, MUTINYBIM_WEB_STORAGE_ENDPOINT: "http://storage.example.com" },
      { ...s3, MUTINYBIM_WEB_STORAGE_ENDPOINT: "not a url" },
      { ...s3, MUTINYBIM_WEB_STORAGE_ENDPOINT: "https://example.test/?secret-value-123" },
      { ...s3, MUTINYBIM_WEB_STORAGE_BUCKET: "../files" },
      { ...s3, MUTINYBIM_WEB_STORAGE_DOWNLOADS: "public" },
    ];
    for (const env of problems) {
      let message = "";
      try {
        parseStorage(env);
      } catch (err) {
        message = String(err);
      }
      expect(message).toMatch(/MUTINYBIM_WEB_STORAGE/);
      expect(message).not.toContain("secret-value-123");
    }
  });

  it("logs the bucket and endpoint host, never a key", () => {
    const summary = JSON.stringify(storageSummary(parseStorage(s3)));
    expect(summary).toBe(JSON.stringify({ kind: "s3", bucket: "files", endpoint: "acct.r2.cloudflarestorage.com", downloads: "stream" }));
    expect(summary).not.toMatch(/AKIDEXAMPLE|secret-value/);
  });
});

const endpoint = process.env.MUTINYBIM_TEST_S3_ENDPOINT;
if (endpoint) {
  const live: S3ObjectStoreOptions = {
    bucket: `mutinybim-test-${randomUUID().slice(0, 8)}`,
    endpoint,
    region: process.env.MUTINYBIM_TEST_S3_REGION ?? "us-east-1",
    accessKeyId: process.env.MUTINYBIM_TEST_S3_KEY ?? "",
    secretAccessKey: process.env.MUTINYBIM_TEST_S3_SECRET ?? "",
    pathStyle: true,
  };
  beforeAll(async () => {
    const aws = new AwsClient({ accessKeyId: live.accessKeyId, secretAccessKey: live.secretAccessKey, service: "s3", region: live.region });
    const made = await aws.fetch(`${endpoint.replace(/\/$/, "")}/${live.bucket}`, { method: "PUT" });
    if (!made.ok) throw new Error(`Couldn't make the test bucket: ${made.status} ${await made.text()}`);
  });
  const bucket = s3ObjectStore(live);
  describeObjectStore("s3 (live)", () => scopedObjectStore(bucket, valueOrThrow(parseObjectKey(`run-${randomUUID()}`))));

  test("a signed link downloads the stored bytes without the app (live)", async () => {
    const store = scopedObjectStore(bucket, valueOrThrow(parseObjectKey(`run-${randomUUID()}`)));
    await store.put("set.pdf", bytes("%PDF-1.7 signed"), { contentType: "application/pdf" });
    const url = valueOrThrow(await store.signReadUrl!("set.pdf", { expiresInSeconds: 60, downloadName: "set.pdf" }));
    const response = await fetch(url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("%PDF-1.7 signed");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="set.pdf"');
  });
} else {
  test.skip("the ObjectStore contract against a real S3-compatible server (set MUTINYBIM_TEST_S3_ENDPOINT)", () => {});
}
