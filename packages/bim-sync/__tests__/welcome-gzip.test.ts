/** @jest-environment node */
import { createHash } from "node:crypto";
import { joinPieces, writeInPieces } from "../src/hub";
import { clientMessageSchema, MAX_HELD_PARTS } from "../src/protocol";
import { gzipSync, gunzipSync } from "node:zlib";
import { asElementId, asRevision, DEFAULT_SETTINGS, type ModelState } from "@permitzip/bim-kernel";
import { AgentSession, clientProtocol, InMemoryCommitStore, PROTOCOL_FEATURES, Sequencer, SyncClient, SyncHub, welcomeSender } from "../src";
import { readWelcomeChunk, WelcomeReads, WelcomeCache, welcomeChunks } from "../src/welcome-gzip";

const actor = { id: "sam", kind: "human", name: "Sam" } as const;
const model: ModelState = {
  modelId: "large", revision: asRevision(0), connections: [], settings: DEFAULT_SETTINGS,
  elements: Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`L${i}`, {
    id: asElementId(`L${i}`), kind: "level", name: `Visible 🏢 ${"x".repeat(200)}`, elevationMm: i, version: 1, authoredRev: {},
  }])),
};
const hello = (binary = true) => JSON.stringify({
  type: "hello", actor, lastRevision: -1, modelId: model.modelId,
  protocol: clientProtocol(binary ? [PROTOCOL_FEATURES.welcomeGzip] : []),
});

function line(onBinary?: (data: Uint8Array) => void, onText?: (data: string) => void) {
  const frames: (string | Uint8Array)[] = [];
  const socket = {
    readyState: 1, OPEN: 1, bufferedAmount: 3, terminate: jest.fn(),
    send(data: Uint8Array) { frames.push(data); onBinary?.(data); },
  };
  const conn = { id: actor.id, ...welcomeSender(socket, data => { frames.push(data); onText?.(data); }) };
  return { frames, socket, conn };
}

async function serve() {
  return new SyncHub(await Sequencer.start(new InMemoryCommitStore(model)));
}

test("only a capable transport advertises gzip, and text works in either direction", async () => {
  const hub = await serve();
  const { conn, frames } = line();
  hub.join(conn);
  await hub.handle(conn, hello(false));
  expect(frames.length).toBeGreaterThan(1);
  expect(frames.every(frame => typeof frame === "string")).toBe(true);
  const sent: string[] = [];
  const client = new SyncClient({ send: raw => sent.push(raw), close: jest.fn() }, actor);
  try {
    client.opened();
    expect(sent[0]).not.toContain(PROTOCOL_FEATURES.welcomeGzip);
    client.closed();
    client.opened(true);
    expect(sent[1]).toContain(PROTOCOL_FEATURES.welcomeGzip);
    const textOnly = { id: "old", send: (raw: string) => client.receiveSocket(raw) };
    hub.join(textOnly);
    await hub.handle(textOnly, hello());
    expect(client.confirmedModel()).toEqual(model);
  } finally { client.dispose(); }
});

test("filter first, include queued UTF-8 bytes and deliver later messages after the welcome", async () => {
  const hub = await serve();
  const order: string[] = [];
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const client = new SyncClient({ send: jest.fn(), close: jest.fn() }, actor, {
    onStatus: status => order.push(status),
    onWriteAccess: canWrite => { if (canWrite === false) { order.push("read-only"); finish(); } },
  });
  client.opened(true);
  const receive = (data: Uint8Array) => client.receiveSocket(Uint8Array.from(data).buffer);
  const { conn, frames } = line(receive, raw => client.receiveSocket(raw));
  const filtered = { ...conn, filterBeforeSplit: (raw: string) => raw.replaceAll("Visible", "Filtered") };
  hub.join(filtered);
  try {
    await hub.handle(filtered, hello());
    const before = conn.waitingBytes();
    expect(before).toBeGreaterThan(256 * 1024);
    const notice = JSON.stringify({ type: "model_access", canWrite: false, reason: "é" });
    conn.send(notice);
    expect(conn.waitingBytes()).toBe(before + Buffer.byteLength(notice));
    await done;
    expect(order.slice(-2)).toEqual(["live", "read-only"]);
    expect(conn.waitingBytes()).toBe(3);
    expect(frames.at(-1)).toBe(notice);
    const data = frames.flatMap(frame => typeof frame === "string" ? [] : [gunzipSync(frame.subarray(8)).toString()]).join("");
    expect(data).toContain("Filtered 🏢");
    expect(data).not.toContain("Visible");
    expect(client.confirmedModel()?.elements).toEqual(JSON.parse(data).model.elements);
  } finally { client.dispose(); }
});

test("revocation during a send cancels outstanding parts and queued text", async () => {
  const hub = await serve();
  let revoked!: () => void;
  const done = new Promise<void>(resolve => { revoked = resolve; });
  const { conn, frames } = line(() => { hub.revoke(actor.id, "access removed"); revoked(); });
  hub.join(conn);
  await hub.handle(conn, hello());
  conn.send("queued");
  await done;
  expect(frames).toEqual([expect.any(Uint8Array), JSON.stringify({ type: "denied", reason: "access removed" })]);
  expect(conn.waitingBytes()).toBe(3);
});

test("a new transfer replaces the first one and keeps Unicode intact at a chunk boundary", async () => {
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const { conn, frames } = line(undefined, finish);
  conn.welcomeSender.start(welcomeChunks(["stale"]));
  const text = "x".repeat(256 * 1024 - 1) + "🏢";
  conn.welcomeSender.start(welcomeChunks([text]));
  conn.send("after");
  await done;
  expect(frames.flatMap(frame => typeof frame === "string" ? [] : [gunzipSync(frame.subarray(8)).toString()]).join("")).toBe(text);
});

test("a replacement small enough for text also retires pending compression before draining the queue", async () => {
  const hub = await serve();
  const { conn, frames } = line();
  const replacement = JSON.stringify({ type: "welcome", model: { ...model, elements: {} } });
  const filtered = { ...conn, filterBeforeSplit: () => {
    conn.welcomeSender.start(welcomeChunks(["stale"]));
    conn.send("queued");
    return replacement;
  } };
  hub.join(filtered);
  await hub.handle(filtered, hello());
  expect(frames).toEqual([replacement, "queued"]);
  expect(conn.waitingBytes()).toBe(3);
});

test.each(["truncated", "corrupt", "oversized"])("a %s gzip part breaks only its own socket", async problem => {
  const bytes = gzipSync(problem === "oversized" ? "x".repeat(1024 * 1024 + 1) : "part");
  const data = new Uint8Array(8 + bytes.length);
  data[7] = 2;
  data.set(bytes, 8);
  if (problem === "corrupt") data[8] = 0;
  const part = problem === "truncated" ? data.slice(0, -3).buffer : data.buffer;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const close = jest.fn(() => finish());
  const client = new SyncClient({ send: jest.fn(), close }, actor);
  try {
    client.opened(true);
    client.receiveSocket(part);
    client.closed();
    client.opened(true);
    client.receiveSocket(part);
    await done;
    expect(close).toHaveBeenCalledTimes(1);
    expect(client.confirmedModel()).toBeNull();
  } finally { client.dispose(); }
});

test("listener failures surface without closing the socket or losing queued messages", async () => {
  const calls: unknown[] = [];
  const prior = Object.getOwnPropertyDescriptor(globalThis, "reportError");
  Object.defineProperty(globalThis, "reportError", { configurable: true, value: (error: unknown) => calls.push(error) });
  const close = jest.fn();
  const viewError = new Error("view listener");
  const textError = new Error("text listener");
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const client = new SyncClient({ send: jest.fn(), close }, actor, {
    onView() { throw viewError; },
    onWriteAccess(canWrite) { if (canWrite === false) finish(); },
  });
  try {
    client.opened(true);
    const hub = await serve();
    const { conn, socket } = line(data => client.receiveSocket(Uint8Array.from(data).buffer), raw => {
      if (raw === "throws") client.receiveSocket(raw, () => { throw textError; });
      else client.receiveSocket(raw);
    });
    const sent = jest.spyOn(socket, "send");
    hub.join(conn);
    await hub.handle(conn, hello());
    conn.send("throws");
    conn.send(JSON.stringify({ type: "model_access", canWrite: false }));
    await done;
    expect(sent).toHaveBeenCalledWith(expect.any(Uint8Array), { compress: false });
    expect(calls).toEqual([viewError, textError]);
    expect(close).not.toHaveBeenCalled();
    expect(client.confirmedModel()).toEqual(model);
  } finally {
    client.dispose();
    if (prior) Object.defineProperty(globalThis, "reportError", prior);
    else Reflect.deleteProperty(globalThis, "reportError");
  }
});

test("a shared revision keeps each reader's permissions and filtered content separate", async () => {
  const hub = await serve();
  async function read(id: string, canWrite: boolean, label?: string) {
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const { conn, frames } = line(undefined, text => { if (text === "end") finish(); });
    const reader = { ...conn, id, filterBeforeSplit: label ? (raw: string) => raw.replaceAll("Visible", label) : undefined };
    hub.join(reader, { actorId: id, canWrite, canManage: canWrite, canonicalActor: { ...actor, id } });
    await hub.handle(reader, JSON.stringify({ ...JSON.parse(hello()), actor: { ...actor, id } }));
    reader.send("end");
    await done;
    hub.leave(reader);
    return JSON.parse(frames.flatMap(frame => typeof frame === "string" ? [] : [gunzipSync(frame.subarray(8)).toString()]).join(""));
  }
  const copies = await Promise.all([read("ann", true), read("bob", false), read("cy", false, "Hidden"), read("di", false, "Masked")]);
  expect(copies.map(w => [w.actor.id, w.canWrite, w.model.elements.L0.name.split(" ")[0]])).toEqual([
    ["ann", true, "Visible"], ["bob", false, "Visible"], ["cy", false, "Hidden"], ["di", false, "Masked"],
  ]);
});

test("an edit reuses only unchanged authorized gzip groups from the previous revision", async () => {
  const sequencer = await Sequencer.start(new InMemoryCommitStore(model));
  const hub = new SyncHub(sequencer);
  async function read() {
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const { conn, frames } = line(undefined, text => { if (text === "end") finish(); });
    const start = jest.spyOn(conn.welcomeSender, "start");
    hub.join(conn);
    await hub.handle(conn, hello());
    conn.send("end");
    await done;
    hub.leave(conn);
    const parts = start.mock.calls[0]![0];
    const copy = JSON.parse(frames.flatMap(f => typeof f === "string" ? [] : [gunzipSync(f.subarray(8)).toString()]).join(""));
    return { copy, parts };
  }
  const before = await read();
  const edited = { ...model, revision: asRevision(1), elements: {
    ...model.elements, L0: { ...model.elements.L0!, name: "Updated" },
  } };
  jest.spyOn(sequencer, "headSnapshot").mockResolvedValue({ model: edited });
  const after = await read();
  expect(after.copy.model).toEqual(edited);
  const matching = after.parts.slice(0, -1).filter((part, i) => part.text === before.parts[i]?.text);
  expect(matching.length).toBeGreaterThan(1);
  for (const part of matching) expect(before.parts.some(old => old.compressed === part.compressed)).toBe(true);
  expect(after.parts.at(-1)).not.toBe(before.parts.at(-1));
});

test.each(["another member", "padding", "junk", "wrong checksum", "empty"])("reject a gzip part with %s", async kind => {
  const bytes = gzipSync(kind === "empty" ? "" : "abc");
  if (kind === "wrong checksum") bytes.writeUInt32LE(0, bytes.length - 8);
  const extra = kind === "another member" ? gzipSync("def") : kind === "padding" ? Buffer.alloc(8) : kind === "junk" ? Buffer.from("JUNK") : Buffer.alloc(0);
  const frame = Uint8Array.from(Buffer.concat([Buffer.alloc(8), bytes, extra]));
  frame[7] = 2;
  await expect(readWelcomeChunk(frame.buffer)).rejects.toThrow();
});

function binaryPart(text: string, index: number, count: number) {
  const bytes = gzipSync(text);
  const frame = new Uint8Array(8 + bytes.length);
  const header = new DataView(frame.buffer);
  header.setUint32(0, index);
  header.setUint32(4, count);
  frame.set(bytes, 8);
  return frame.buffer;
}

test("a busy page starts all available reads before the first returns and joins them in order", async () => {
  const start = jest.spyOn(WelcomeReads.prototype, "inflate");
  let release!: (text: string) => void;
  start.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const order: number[] = [];
  const client = new SyncClient({ send: jest.fn(), close: jest.fn() }, actor, { onModelArriving: n => order.push(n) });
  try {
    client.opened(true);
    const wanted = { ...model, elements: {} };
    const raw = JSON.stringify({ type: "welcome", model: wanted });
    const count = 84;
    for (let i = 0; i < count; i++) {
      client.receiveSocket(binaryPart(i === count - 1 ? raw.slice(i) : raw.charAt(i), i, count));
    }
    client.receiveSocket("after", () => order.push(2));
    await Promise.resolve();
    expect(start).toHaveBeenCalledTimes(count);
    expect(order).toEqual([]);
    release(raw.charAt(0));
    await client["reading"];
    expect(client.confirmedModel()).toEqual(wanted);
    expect(order).toEqual([...Array.from({ length: count }, (_, i) => (i + 1) / count), 2]);
  } finally { client.dispose(); }
});

test("a later decode failure is observed immediately, even when an old socket's first read is pending", async () => {
  let release!: (text: string) => void;
  jest.spyOn(WelcomeReads.prototype, "inflate").mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const close = jest.fn(), progress = jest.fn();
  const client = new SyncClient({ send: jest.fn(), close }, actor, { onModelArriving: progress });
  try {
    client.opened(true);
    client.receiveSocket(binaryPart("{", 0, 2));
    client.receiveSocket(new ArrayBuffer(0));
    const pending = client["reading"];
    await new Promise<void>(resolve => setImmediate(resolve));
    client.closed();
    client.opened(true);
    release("{");
    await pending;
    expect(close).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    expect(client["welcomeParts"]).toBeNull();
  } finally { client.dispose(); }
});

test("a refusal behind parts still being read reaches the page, and the download cannot undo it", async () => {
  const held: ((text: string) => void)[] = [];
  jest.spyOn(WelcomeReads.prototype, "inflate").mockImplementation(() => new Promise(resolve => { held.push(resolve); }));
  const onDenied = jest.fn(), onView = jest.fn();
  const client = new SyncClient({ send: jest.fn(), close: jest.fn() }, actor, { onDenied, onView });
  try {
    client.opened(true);
    const raw = JSON.stringify({ type: "welcome", model: { ...model, elements: {} } });
    client.receiveSocket(binaryPart(raw.slice(0, 9), 0, 2));
    client.receiveSocket(binaryPart(raw.slice(9), 1, 2));
    const pending = client["reading"];
    client.receiveSocket(JSON.stringify({ type: "denied", reason: "access removed" }));
    client.closed();
    expect(onDenied).toHaveBeenCalledWith("access removed");
    held[0]!(raw.slice(0, 9));
    held[1]!(raw.slice(9));
    await pending;
    expect(onView).not.toHaveBeenCalled();
    expect(client.confirmedModel()).toBeNull();
  } finally { client.dispose(); }
});

test("in-flight and completed out-of-order parts share the assembled model's byte budget", async () => {
  const reads = new WelcomeReads();
  const part = binaryPart("a".repeat(1024), 0, 2);
  const assembled = 512 * 1024 * 1024 - 1500;
  const first = readWelcomeChunk(part, reads, assembled);
  await expect(readWelcomeChunk(part, reads, assembled)).rejects.toThrow("Model too large");
  expect((await first).bytes).toBe(1024);
});

test.each([undefined, "not json", ""])("legacy settings %p do not prevent opening a model", settings => {
  const client = new SyncClient({ send: jest.fn(), close: jest.fn() }, actor);
  try {
    client.opened();
    client.receive(JSON.stringify({ type: "welcome", model: { ...model, elements: {}, settings } }));
    expect(client.confirmedModel()?.modelId).toBe(model.modelId);
  } finally { client.dispose(); }
});

test("a forged small trailer cannot bypass the streaming size check", async () => {
  const frame = binaryPart("x".repeat(2 * 1024 * 1024), 0, 2);
  new DataView(frame).setUint32(frame.byteLength - 4, 1, true);
  await expect(readWelcomeChunk(frame)).rejects.toThrow();
});

test.each([
  ["localhost", false], ["dev.LOCALHOST", false], ["127.0.0.1", false], ["[::1]", false],
  ["localhost.example.com", true], ["models.example.com", true],
] as const)("agent hello uses the socket destination %s to choose compression", async (host, gzip) => {
  let hello = "";
  const session = await AgentSession.open({
    url: `ws://${host}:8080/sync`, modelId: model.modelId, actor, token: "test",
    socketFactory(_url, handlers) {
      queueMicrotask(() => handlers.onOpen());
      return {
        binary: true, close: jest.fn(),
        send(raw) {
          hello = raw;
          queueMicrotask(() => handlers.onMessage(JSON.stringify({ type: "welcome", model })));
        },
      };
    },
  });
  try {
    expect(hello).toContain(PROTOCOL_FEATURES.welcomeParts);
    expect(hello.includes(PROTOCOL_FEATURES.welcomeGzip)).toBe(gzip);
  } finally { session.close(); }
});

/** Use a fresh hub for every send, as after a server restart. */
async function download(request: string, filter?: (raw: string) => string, canWrite?: boolean): Promise<ArrayBuffer[]> {
  const hub = await serve();
  let finish!: () => void;
  const flushed = new Promise<void>(resolve => { finish = resolve; });
  const { conn, frames } = line(undefined, text => { if (text === "end") finish(); });
  const reader = { ...conn, filterBeforeSplit: filter };
  hub.join(reader, canWrite === undefined ? undefined : { actorId: actor.id, canWrite, reportWriteAccess: true });
  await hub.handle(reader, request);
  reader.send("end");
  await flushed;
  hub.leave(reader);
  return frames.flatMap(frame => typeof frame === "string" ? [] : [Uint8Array.from(frame).buffer]);
}

const reference = (frame: ArrayBuffer) => new Uint8Array(frame)[8] === 0x73;

test("cut, retry on a restarted server, then reconnect unchanged and forget claims on access loss", async () => {
  const sent: string[] = [];
  let advance!: () => void;
  const part = () => new Promise<void>(resolve => { advance = resolve; });
  const client = new SyncClient({ send: raw => sent.push(raw), close: jest.fn() }, actor, {
    onModelArriving: () => advance(),
  });
  function request() {
    client.opened(true);
    return sent.pop() ?? "";
  }
  async function read(frames: ArrayBuffer[]) {
    for (const frame of frames) {
      const arrived = part();
      client.receiveSocket(frame);
      await arrived;
    }
  }
  try {
    const cold = await download(request());
    expect(cold.some(reference)).toBe(false);
    const half = Math.floor(cold.length / 2);
    expect(half).toBeGreaterThan(0);
    await read(cold.slice(0, half));
    expect(client.confirmedModel()).toBeNull();
    client.closed();
    const retry = await download(request());
    expect(retry.slice(0, half).every(reference)).toBe(true);
    expect(retry.slice(half).some(reference)).toBe(false);
    await read(retry);
    expect(client.confirmedModel()).toEqual(model);
    client.closed();
    const warm = await download(request());
    // A new in-memory store assigns a new copy generation in the suffix.
    expect(warm.slice(0, -1).every(reference)).toBe(true);
    expect(reference(warm[warm.length - 1]!)).toBe(false);
    await read(warm);
    expect(client.confirmedModel()).toEqual(model);
    client.closed(4403);
    expect(request()).not.toContain("heldParts");
    await read(cold);
    client.receive(JSON.stringify({ type: "model_access", canWrite: false }));
    client.closed();
    expect(request()).not.toContain("heldParts");
    await read(cold);
    client.closed(4401, "sign-in expiring");
    client.setToken("refreshed");
    const renewed = request();
    expect(renewed).toContain("heldParts");
    expect(renewed).toContain("refreshed");
    // Access can change while disconnected, without a model_access event.
    const downgraded = await download(renewed, undefined, false);
    expect(downgraded.some(reference)).toBe(true);
    await read(downgraded);
    expect(client.canWrite()).toBe(false);
    client.closed();
    expect(request()).not.toContain("heldParts");
    await read(await download(hello(), undefined, false));
    client.closed(4401, "You signed out.");
    expect(request()).not.toContain("heldParts");
    await read(cold);
    client.setToken(undefined);
    client.closed();
    expect(request()).not.toContain("heldParts");
  } finally { client.dispose(); }
});

test("only this reader's filtered bytes can match, including when another reader names their exact digest", async () => {
  const original = await download(hello());
  const digests = original.map(frame => "sha384:" + createHash("sha384").update(new Uint8Array(frame, 8)).digest("hex"));
  const claims = (heldParts: string[], reuse = true) => JSON.stringify({
    ...JSON.parse(hello()), heldParts,
    protocol: clientProtocol([PROTOCOL_FEATURES.welcomeGzip, ...(reuse ? [PROTOCOL_FEATURES.welcomeReuse] : [])]),
  });
  expect((await download(claims(digests, false))).some(reference)).toBe(false);
  expect((await download(claims(["sha384:" + "0".repeat(96)]))).some(reference)).toBe(false);
  const hide = (raw: string) => raw.replaceAll("Visible", "Public");
  const authorized = await download(hello(), hide);
  const attempted = await download(claims(digests), hide);
  expect(attempted.length).toBeGreaterThan(1);
  expect(attempted.some(reference)).toBe(false);
  const payload = (frames: ArrayBuffer[]) => JSON.parse(frames.map(frame => gunzipSync(new Uint8Array(frame, 8)).toString()).join("")).model;
  expect(payload(attempted)).toEqual(payload(authorized));
  expect(JSON.stringify(payload(attempted))).not.toContain("Visible");
  expect(clientMessageSchema.safeParse(JSON.parse(claims(digests))).success).toBe(true);
  for (const invalid of [Array(385).fill(digests[0]), ["sha384:" + "0".repeat(97)], ["sha384:" + "X".repeat(96)]]) {
    expect(clientMessageSchema.safeParse(JSON.parse(claims(invalid))).success).toBe(false);
  }
});

test("a lost reference breaks the line and the next hello asks for complete parts", async () => {
  const sent: string[] = [];
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  const client = new SyncClient({ send: raw => sent.push(raw), close: () => finish() }, actor);
  try {
    client.opened(true);
    const frame = new Uint8Array(111);
    frame[7] = 2;
    frame.set(new TextEncoder().encode("sha384:" + "a".repeat(96)), 8);
    client.receiveSocket(frame.buffer);
    await closed;
    client.closed();
    client.opened(true);
    expect(sent.at(-1)).not.toContain("heldParts");
  } finally { client.dispose(); }
});

test("the client limits retained bytes and verifies the cached bytes again on a hit", async () => {
  const cache = new WelcomeCache();
  const data = gzipSync("member");
  const original = new Uint8Array(8 + data.length);
  original[7] = 2;
  original.set(data, 8);
  (await readWelcomeChunk(original.buffer, undefined, 0, cache)).keep?.();
  const [digest] = cache.claims();
  expect(digest).toMatch(/^sha384:/);
  const frame = new Uint8Array(111);
  frame[7] = 2;
  frame.set(new TextEncoder().encode(digest), 8);
  original[12] = 1; // Valid gzip with a different timestamp.
  await expect(readWelcomeChunk(frame.buffer, undefined, 0, cache)).rejects.toThrow("Wrong model part");
  const large = new WelcomeCache();
  for (let i = 0; i < 10; i++) large.keep(i, 10, new Uint8Array(1024 * 1024), String(i));
  expect(large.claims()).toHaveLength(8);
});

test("early insertions and deletions preserve later pieces and the exact serialized model", () => {
  const message = { type: "welcome", model };
  const original = writeInPieces(message);
  expect(original.length).toBeGreaterThan(3);
  const { L1: removed, ...rest } = model.elements;
  for (const elements of [rest, { first: removed!, ...model.elements }]) {
    const edited = { ...message, model: { ...model, elements } };
    const pieces = writeInPieces(edited);
    expect(joinPieces(pieces)).toBe(JSON.stringify(edited));
    expect(pieces.slice(2)).toEqual(original.slice(2));
  }
});

test.each(["denied", "area", "bad part", "handoff", "access check"])("claims after %s", async event => {
  const send = jest.fn(), close = jest.fn();
  const client = new SyncClient({ send, close }, actor);
  try {
    client.opened(true);
    client.receiveSocket(binaryPart("{", 0, 2));
    await client["reading"];
    expect(client["cache"].claims()).toHaveLength(1);
    if (event === "denied") client.receive(JSON.stringify({ type: "denied", reason: "access revoked" }));
    if (event === "area") client.setInterest({ areas: [{ level: "L1" }] });
    if (event === "bad part") {
      client.receiveSocket(new ArrayBuffer(8));
      await client["reading"];
      expect(close).toHaveBeenCalledTimes(1);
    }
    client.closed(event === "handoff" ? 4001 : event === "access check" ? 4002 : 1006);
    client.opened(true);
    expect(send.mock.calls.at(-1)?.[0].includes("heldParts")).toBe(event === "handoff" || event === "access check");
  } finally { client.dispose(); }
});

test("omit claims that would take a hello past the authority's pre-auth limit", () => {
  const sent: string[] = [];
  const client = new SyncClient({ send: raw => sent.push(raw), close: jest.fn() }, actor);
  try {
    const cache = client["cache"];
    for (let i = 0; i <= MAX_HELD_PARTS; i++) {
      cache.keep(i, MAX_HELD_PARTS + 1, new Uint8Array(1), "sha384:" + i.toString(16).padStart(96, "0"));
    }
    expect(cache.claims()).toHaveLength(MAX_HELD_PARTS);
    client.opened(true);
    expect(sent[0]).toContain("heldParts");
    client.closed();
    client.setToken("é".repeat(15000));
    client.opened(true);
    expect(sent[1]).not.toContain("heldParts");
    expect(Buffer.byteLength(sent[1] ?? "")).toBeLessThanOrEqual(65536);
  } finally { client.dispose(); }
});

test("a reference is captured before an earlier transfer prunes the cache", async () => {
  const cache = new WelcomeCache();
  const frame = binaryPart("retained", 0, 2);
  (await readWelcomeChunk(frame, undefined, 0, cache)).keep?.();
  const [digest] = cache.claims();
  const ref = new Uint8Array(111);
  ref[7] = 2;
  ref.set(new TextEncoder().encode(digest), 8);
  const pending = readWelcomeChunk(ref.buffer, undefined, 0, cache);
  cache.keep(0, 1, new Uint8Array(1), "other");
  expect(cache.claims()).not.toContain(digest);
  const part = await pending;
  expect(part.text).toBe("retained");
  expect(cache.claims()).not.toContain(digest);
  part.keep?.();
  expect(cache.claims()).toContain(digest);
});

test("large model groups fit the existing claim count without truncating text or digests", () => {
  const groups = Array.from({ length: 1080 }, (_, i) => "é" + i);
  const parts = welcomeChunks(groups);
  expect(parts.length + 1).toBeLessThanOrEqual(MAX_HELD_PARTS);
  expect(parts.map(part => part.text).join("")).toBe(groups.join(""));
});

test("a text reconnect omits even previously verified model parts", async () => {
  const sent: string[] = [];
  const client = new SyncClient({ send: raw => sent.push(raw), close: jest.fn() }, actor);
  try {
    client.opened(true);
    client.receiveSocket(binaryPart("{", 0, 2));
    await client["reading"];
    client.closed();
    client.opened(false);
    expect(sent[1]).toContain(PROTOCOL_FEATURES.welcomeParts);
    expect(sent[1]).not.toContain(PROTOCOL_FEATURES.welcomeGzip);
    expect(sent[1]).not.toContain(PROTOCOL_FEATURES.welcomeReuse);
    expect(sent[1]).not.toContain("heldParts");
    client.closed();
    client.opened(true);
    expect(sent[2]).toContain("heldParts");
  } finally { client.dispose(); }
});
