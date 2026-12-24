// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { sha384, sha384Digest } from "../src";
import { contentDigestOf } from "../src/authorship";
import { contentDigestOfSync } from "../src/authorship/content-digest";

it.each([
  ["sha256", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
  ["sha384", "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7"],
  ["sha512", "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"],
] as const)("computes the %s known answer for abc from only the supplied byte window", (algorithm, hex) => {
  const bytes = new TextEncoder().encode("XabcY").subarray(1, 4);
  expect(contentDigestOfSync(bytes, algorithm)).toBe(`${algorithm}:${hex}`);
});

it("matches node's SHA-384 for every length around the 128-byte block and its 112-byte padding edge", () => {
  for (let n = 0; n <= 300; n++) {
    const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 131 + n) & 0xff);
    expect(contentDigestOfSync(bytes, "sha384")).toBe(`sha384:${createHash("sha384").update(bytes).digest("hex")}`);
  }
});

it("matches Web Crypto's SHA-384 for a 3 MB file", async () => {
  const big = Uint8Array.from({ length: 3_000_000 }, (_, i) => (i * 2654435761) >>> 24);
  expect(contentDigestOfSync(big, "sha384")).toBe(await contentDigestOf(big, "sha384"));
});

it("reads only the given window of a Buffer made in another realm", () => {
  const bytes: Uint8Array = runInNewContext("class Buffer extends Uint8Array {} Buffer.of(88, 97, 98, 99, 89).subarray(1, 4)");
  expect(bytes instanceof Uint8Array).toBe(false);
  expect(contentDigestOfSync(bytes, "sha384")).toBe(contentDigestOfSync(new TextEncoder().encode("abc"), "sha384"));
});

it("gives add-ons the raw and the tagged SHA-384 from the package root", () => {
  const abc = new TextEncoder().encode("XabcY").subarray(1, 4);
  const hex = "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7";
  expect(sha384(abc)).toHaveLength(48);
  expect(Buffer.from(sha384(abc)).toString("hex")).toBe(hex);
  expect(sha384Digest(abc)).toBe(`sha384:${hex}`);
});
