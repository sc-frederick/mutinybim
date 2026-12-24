// SPDX-License-Identifier: Apache-2.0
import { sha384 as noble384, sha512 } from "@noble/hashes/sha2.js";
import { ARCHIVAL_CONTENT_DIGEST_ALGORITHM, sha256, toHex, type ContentDigest, type ContentDigestAlgorithm } from "./canonical";

// Command and script review checks are synchronous. Web Crypto is asynchronous.
// Keep the same wire format and default in browsers, workers and the isolated script runner.
const hashes = { sha256, sha384: noble384, sha512 } as const;

/** The same bytes as this realm's own Uint8Array. The hash library refuses a Buffer made in another realm, such as a test runner's. */
function inThisRealm(bytes: Uint8Array): Uint8Array {
  return Object.prototype.toString.call(bytes) === "[object Uint8Array]" ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes;
}

export function contentDigestOfSync(bytes: Uint8Array, algorithm: ContentDigestAlgorithm = ARCHIVAL_CONTENT_DIGEST_ALGORITHM): ContentDigest {
  return `${algorithm}:${toHex(hashes[algorithm](inThisRealm(bytes)))}`;
}

/** SHA-384 of bytes. */
export function sha384(bytes: Uint8Array): Uint8Array {
  return noble384(inThisRealm(bytes));
}

/** `sha384:<hex>` of bytes: the same pin `contentDigestOf(bytes, "sha384")` gives. */
export function sha384Digest(bytes: Uint8Array): ContentDigest {
  return contentDigestOfSync(bytes, "sha384");
}
