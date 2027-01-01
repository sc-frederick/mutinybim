// SPDX-License-Identifier: Apache-2.0
/** A binary message starts with two big-endian uint32s (index, count),
 * then exactly one gzip member containing a UTF-8 slice of the welcome. */

const HEADER = 8;
const MAX_PART_BYTES = 1024 * 1024;

interface Part {
  readonly text: string;
  readonly bytes: number;
  compressed?: Promise<Uint8Array>;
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
  return parts;
}

interface Socket {
  readonly readyState: number;
  readonly OPEN: number;
  readonly bufferedAmount: number;
  send(data: Uint8Array, options: { compress: false }): void;
  terminate(): void;
}

export interface WelcomeSender {
  start(parts: readonly Part[]): void;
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

  function start(parts: readonly Part[]) {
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
        const frame = Buffer.allocUnsafe(HEADER + bytes.length);
        frame.writeUInt32BE(index);
        frame.writeUInt32BE(parts.length, 4);
        frame.set(bytes, HEADER);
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

/** Binary frames can carry only a fragment of a welcome. Bound output as it
 * streams, before allocating a string, and read to EOF for gzip integrity. */
export async function readWelcomeChunk(data: ArrayBuffer) {
  if (data.byteLength <= HEADER || data.byteLength > MAX_PART_BYTES) throw new Error("Invalid model part size");
  const header = new DataView(data);
  const index = header.getUint32(0), count = header.getUint32(4);
  if (index >= count || count > 65536) throw new Error("Invalid model part index");
  const text = await inflate(new Uint8Array(data, HEADER));
  return { index, count, text };
}

async function inflate(member: Uint8Array<ArrayBuffer>) {
  // The sender emits the fixed ten-byte gzip header without optional fields.
  if (member.length < 20 || member[0] !== 31 || member[1] !== 139 || member[2] !== 8 || member[3] !== 0) {
    throw new Error("Invalid gzip header");
  }
  if (typeof process !== "undefined" && typeof process.getBuiltinModule === "function") {
    // Node 22 gunzip and DecompressionStream accept concatenated members.
    // Stop at the first deflate end marker and verify its exact trailer.
    const { createInflateRaw, crc32 } = process.getBuiltinModule("node:zlib");
    const stream = createInflateRaw({ chunkSize: 64 * 1024 });
    const body = member.subarray(10, -8);
    const trailer = new DataView(member.buffer, member.byteOffset + member.length - 8);
    stream.end(body);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      if (!Buffer.isBuffer(chunk) || (size += chunk.length) > MAX_PART_BYTES) throw new Error("Invalid model part size");
      chunks.push(chunk);
    }
    const output = Buffer.concat(chunks, size);
    if (stream.bytesWritten !== body.length || !size || size !== trailer.getUint32(4, true) || crc32(output) !== trailer.getUint32(0, true)) {
      throw new Error("Invalid gzip trailer");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(output);
  }
  const reader = new Blob([member]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "", bytes = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    bytes += chunk.value.byteLength;
    if (bytes > MAX_PART_BYTES) {
      await reader.cancel();
      throw new Error("Model part too large");
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
  text += decoder.decode();
  if (!text) throw new Error("Empty model part");
  return text;
}
