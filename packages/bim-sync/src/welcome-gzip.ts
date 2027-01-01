// SPDX-License-Identifier: Apache-2.0
/** A binary message starts with two big-endian uint32s (index, count),
 * then exactly one gzip member containing a UTF-8 slice of the welcome. */

import { MAX_HELD_PARTS } from "./protocol";

const HEADER = 8;
const MAX_PART_BYTES = 1024 * 1024;

interface Part {
  readonly text: string;
  readonly bytes: number;
  compressed?: Promise<Uint8Array>;
  digest?: string;
}

/** Keep record groups independent, even if an earlier record changes length. */
export function welcomeChunks(groups: readonly string[]): Part[] {
  const parts: Part[] = [];
  for (const group of groups) {
    for (let at = 0; at < group.length;) {
      let end = Math.min(at + 256 * 1024, group.length);
      // Encoding a lone surrogate would silently replace it.
      if (end < group.length && /[\uD800-\uDBFF]/.test(group.charAt(end - 1))) end--;
      const text = group.slice(at, end);
      parts.push({ text, bytes: Buffer.byteLength(text) });
      at = end;
    }
  }
  // Leave room for the per-reader suffix. On large models combine nearby
  // groups so the existing bounded hello can name every gzip member. Keep
  // the same byte ceiling as a worst-case 256 Ki-character UTF-8 fragment.
  const stride = Math.ceil(parts.length / (MAX_HELD_PARTS - 1));
  if (stride <= 1) return parts;
  const packed: Part[] = [];
  for (const [i, part] of parts.entries()) {
    const prior = packed.at(-1);
    if (!prior || i % stride === 0 || prior.bytes + part.bytes > 768 * 1024) packed.push(part);
    else packed[packed.length - 1] = { text: prior.text + part.text, bytes: prior.bytes + part.bytes };
  }
  return packed;
}

interface Socket {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount: number;
  send(data: Uint8Array, options: { compress: false }): void;
  terminate(): void;
}

export interface WelcomeSender {
  start(parts: readonly Part[], held?: ReadonlySet<string>): void;
  /** Only a replacement welcome drains the previously held messages. */
  cancel(): (() => void) | undefined;
}

/** Resolve async zlib only on Node hosts.
 * All later text waits behind the welcome, including sends outside the hub. */
export function welcomeSender(socket: Socket, plain: (text: string) => void, onSent?: () => void) {
  const { gzip } = process.getBuiltinModule("node:zlib");
  let active: (() => boolean) | undefined;
  let pending = 0;
  let queued = 0;
  let after: string[] = [];

  function cancel() {
    active = undefined;
    pending = queued = 0;
    const held = after;
    after = [];
    if (held.length) return () => { for (const text of held) plain(text); };
    return undefined;
  }

  function start(parts: readonly Part[], held?: ReadonlySet<string>) {
    pending = parts.reduce((sum, part) => sum + part.bytes, 0);
    const current = () => active === current && socket.readyState === socket.OPEN;
    active = current;
    function prepare(index: number) {
      const part = parts[index];
      if (!part || part.compressed) return;
      // Share the in-flight work too. A failed attempt must not poison a revision.
      part.compressed = new Promise<Uint8Array>((resolve, reject) => {
        gzip(part.text, { level: 2, chunkSize: 64 * 1024 }, (error, bytes) => error ? reject(error) : resolve(bytes));
      });
      void part.compressed.catch(() => { delete part.compressed; });
    }

    async function write() {
      // At most four jobs in the worker pool per transfer, in wire order.
      for (let i = 0; i < 4 && current(); i++) prepare(i);
      for (const [index, part] of parts.entries()) {
        if (!current()) return;
        const bytes = await part.compressed;
        if (!current()) return;
        if (!bytes) throw new Error("Could not compress the model");
        // Compare only against the exact bytes already selected for this reader.
        // A claim never looks up a record, a revision or somebody else's cache.
        let payload = bytes;
        if (held) {
          const digest = part.digest ??= "sha384:" + process.getBuiltinModule("node:crypto").createHash("sha384").update(bytes).digest("hex");
          if (held.has(digest)) payload = Buffer.from(digest);
        }
        const frame = Buffer.allocUnsafe(HEADER + payload.length);
        frame.writeUInt32BE(index);
        frame.writeUInt32BE(parts.length, 4);
        frame.set(payload, HEADER);
        pending -= part.bytes;
        socket.send(frame, { compress: false });
        if (current()) prepare(index + 4);
      }
      if (!current()) return;
      onSent?.();
      cancel()?.();
    }
    void write().catch(() => {
      if (!current()) return;
      cancel();
      socket.terminate();
    });
  }
  return {
    welcomeSender: { start, cancel },
    waitingBytes: () => socket.bufferedAmount + pending + queued,
    send(text: string) {
      if (!active) return plain(text);
      after.push(text);
      queued += Buffer.byteLength(text);
    },
  };
}

/** One socket's outstanding work. Charge declared output before starting
 * each stream and enforce it again on the actual decoded bytes. Completed
 * parts keep their reservation until the client takes them in wire order. */
export class WelcomeReads {
  private pending = 0;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private stopped = false;

  cancel(): void { this.stopped = true; }

  release(part: { bytes: number; encoded: number }): void {
    this.pending -= part.bytes + part.encoded;
  }

  reserve(bytes: number, encoded: number, assembled: number): void {
    this.pending += bytes + encoded;
    if (assembled + this.pending > 512 * 1024 * 1024) throw new Error("Model too large");
  }

  async inflate(member: Uint8Array<ArrayBuffer>, bytes: number) {
    // Cap live zlib contexts even for thousands of tiny messages.
    if (this.active >= 128) await new Promise<void>(resolve => this.waiting.push(resolve));
    else this.active++;
    try {
      if (this.stopped) throw new Error("Model transfer cancelled");
      return await inflate(member, bytes, () => this.stopped);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}

/** Owned by one SyncClient. Never evict an advertised part during a transfer:
 * the server may still reference it. Prune old parts after the last frame. */
export class WelcomeCache {
  private readonly parts = new Map<string, Uint8Array<ArrayBuffer>>();
  private readonly used = new Set<string>();
  private bytes = 0;

  claims(): string[] { return [...this.parts.keys()]; }

  lookup(reference: string) { return this.parts.get(reference); }

  async verify(member: Uint8Array<ArrayBuffer>, reference: string | null) {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-384", member));
    const digest = "sha384:" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    if (reference && reference !== digest) throw new Error("Wrong model part");
    return digest;
  }

  keep(index: number, count: number, member: Uint8Array<ArrayBuffer>, digest: string) {
    if (index === 0) this.used.clear();
    if (!this.parts.has(digest) && this.parts.size < MAX_HELD_PARTS && this.bytes + member.buffer.byteLength <= 8 * 1024 * 1024) {
      this.parts.set(digest, member);
      this.bytes += member.buffer.byteLength;
    }
    if (this.parts.has(digest)) this.used.add(digest);
    if (index + 1 === count) {
      for (const [key, old] of this.parts) {
        if (this.used.has(key)) continue;
        this.parts.delete(key);
        this.bytes -= old.buffer.byteLength;
      }
    }
  }
}

export async function readWelcomeChunk(data: ArrayBuffer, reads = new WelcomeReads(), assembled = 0, cache?: WelcomeCache) {
  if (data.byteLength <= HEADER || data.byteLength > MAX_PART_BYTES) throw new Error("Invalid model part size");
  const header = new DataView(data);
  const index = header.getUint32(0), count = header.getUint32(4);
  if (index >= count || count > 65536) throw new Error("Invalid model part index");
  // Capture references at arrival, before a preceding transfer can prune
  // them. Only the ordered consumer updates the cache.
  const payload = new Uint8Array(data, HEADER);
  if (payload[0] === 0x73 && payload.length !== 103) throw new Error("Invalid model reference");
  const reference = payload[0] === 0x73 ? new TextDecoder().decode(payload) : null;
  const member = reference ? cache?.lookup(reference) : payload;
  if (!member) throw new Error("Missing model part");
  if (member.length < 20 || member[0] !== 31 || member[1] !== 139 || member[2] !== 8 || member[3] !== 0) {
    throw new Error("Invalid gzip header");
  }
  const bytes = new DataView(member.buffer, member.byteOffset + member.length - 4).getUint32(0, true);
  if (!bytes || bytes > MAX_PART_BYTES) throw new Error("Invalid model part size");
  reads.reserve(bytes, member.byteLength, assembled);
  const [text, digest] = await Promise.all([reads.inflate(member, bytes), cache?.verify(member, reference)]);
  const keep = cache && digest ? () => cache.keep(index, count, member, digest) : undefined;
  return { index, count, text, bytes, encoded: member.byteLength, keep };
}

async function inflate(member: Uint8Array<ArrayBuffer>, expected: number, stopped: () => boolean) {
  // Feed bounded slices. A forged trailer must not let one write expand an
  // entire compressed bomb before the first read can check the limit.
  let at = 0;
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (at >= member.length || stopped()) return controller.close();
      controller.enqueue(member.subarray(at, at + 1024));
      at += 1024;
    },
  });
  const reader = source.pipeThrough(new DecompressionStream("gzip")).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "", bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (stopped() || bytes > expected) {
      await reader.cancel();
      throw new Error("Invalid model part size");
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  // Node 22 accepts concatenated members. ISIZE describes only the final
  // member, so a preceding nonempty member cannot pass this check.
  if (bytes !== expected) throw new Error("Invalid gzip trailer");
  return text + decoder.decode();
}
