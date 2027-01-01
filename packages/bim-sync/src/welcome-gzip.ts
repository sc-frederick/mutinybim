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

  async inflate(member: Uint8Array<ArrayBuffer>, bytes: number, assembled: number) {
    this.pending += bytes + member.byteLength;
    if (assembled + this.pending > 512 * 1024 * 1024) throw new Error("Model too large");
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

export async function readWelcomeChunk(data: ArrayBuffer, reads = new WelcomeReads(), assembled = 0) {
  if (data.byteLength <= HEADER || data.byteLength > MAX_PART_BYTES) throw new Error("Invalid model part size");
  const header = new DataView(data);
  const index = header.getUint32(0), count = header.getUint32(4);
  if (index >= count || count > 65536) throw new Error("Invalid model part index");
  const member = new Uint8Array(data, HEADER);
  if (member.length < 20 || member[0] !== 31 || member[1] !== 139 || member[2] !== 8 || member[3] !== 0) {
    throw new Error("Invalid gzip header");
  }
  const bytes = new DataView(member.buffer, member.byteOffset + member.length - 4).getUint32(0, true);
  if (!bytes || bytes > MAX_PART_BYTES) throw new Error("Invalid model part size");
  const text = await reads.inflate(member, bytes, assembled);
  return { index, count, text, bytes, encoded: member.byteLength };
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
