/** @jest-environment node */
import { gzipSync, gunzipSync } from "node:zlib";
import { asElementId, asRevision, DEFAULT_SETTINGS, type ModelState } from "@permitzip/bim-kernel";
import { clientProtocol, InMemoryCommitStore, PROTOCOL_FEATURES, Sequencer, SyncClient, SyncHub, welcomeSender } from "../src";
import { readWelcomeChunk, welcomeChunks } from "../src/welcome-gzip";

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

test.each(["another member", "padding", "junk", "wrong checksum", "empty"])("reject a gzip part with %s", async kind => {
  const bytes = gzipSync(kind === "empty" ? "" : "abc");
  if (kind === "wrong checksum") bytes.writeUInt32LE(0, bytes.length - 8);
  const extra = kind === "another member" ? gzipSync("def") : kind === "padding" ? Buffer.alloc(8) : kind === "junk" ? Buffer.from("JUNK") : Buffer.alloc(0);
  const frame = Uint8Array.from(Buffer.concat([Buffer.alloc(8), bytes, extra]));
  frame[7] = 2;
  await expect(readWelcomeChunk(frame.buffer)).rejects.toThrow();
});
