/** @jest-environment node */
import type { Actor } from "@permitzip/bim-kernel";
import { agentActor, AskBook, SyncClient, type AskPerson, type ConnectionPrincipal, type HeardAsk, type HeardAsks, type MeetingAct, type MeetingAsk, type MeetingEvent, type SyncHub } from "../src";
import { avery, jordan, settle, startHost } from "./support/b8-branch-host";

function connect(hub: SyncHub, actor: Actor, id: string, principal: Partial<ConnectionPrincipal> = {}) {
  const events: MeetingEvent[] = [];
  const conn = { id, send: (data: string) => client.receive(data) };
  const client: SyncClient = new SyncClient(
    { send: (data) => void hub.handle(conn, data), close: () => hub.leave(conn) },
    actor, { onMeeting: (m) => { if (m.type === "meeting") events.push(m.event); } }, 60_000, { modelId: "site-1", meter: null },
  );
  hub.join(conn, { actorId: actor.id, displayName: actor.name, canWrite: true, ...principal });
  client.opened();
  const asks = () => events.flatMap((e) => (e.kind === "asks" ? [e.asks] : []));
  return {
    client,
    say: async (act: MeetingAct) => { client.meet(act); await settle(); },
    sees: (): readonly MeetingAsk[] => asks().at(-1) ?? [],
    told: () => asks().length,
    refused: () => events.flatMap((e) => (e.kind === "refused" ? [e.message] : [])),
    drop: () => { hub.leave(conn); client.closed(); },
  };
}
const assistantOf = (person: Actor, run = "run-1") => agentActor(person.id, run, `${person.name}'s assistant`);
const place = { at: { x: 1000, y: 2000, z: 1600 }, facing: ["wall-1"] };

async function meeting() {
  const { main: { hub, store } } = await startHost();
  const a = connect(hub, avery, "a");
  const b = connect(hub, jordan, "b");
  await settle();
  for (const p of [a, b]) await p.say({ kind: "join", start: true });
  return { hub, store, a, b };
}

it("wakes only that person's own assistant, and shows the others that it is at work", async () => {
  const { hub, store, a, b } = await meeting();
  const before = (await store.head()).revision;
  const mine = connect(hub, assistantOf(avery), "agent-a");
  const theirs = connect(hub, assistantOf(jordan), "agent-b");
  await settle();
  const heard = mine.client.listenForAsks(50_000);
  let other: HeardAsks | null = null;
  void theirs.client.listenForAsks(50_000).then((heard) => { other = heard; }, () => undefined);
  await settle();
  await a.say({ kind: "ask", text: "  put a door here ", place });
  const { asks: [ask] } = await heard;
  expect(ask).toMatchObject({ text: "put a door here", place });
  expect(other).toBeNull();
  expect(b.sees()).toEqual([{ id: ask?.id, from: "a", state: "working", text: "put a door here" }]);
  // Where they stand is for their assistant alone.
  expect(JSON.stringify(b.sees())).not.toContain("wall-1");
  expect(await mine.client.reportAsk(ask?.id ?? "", "ready", "Add a door")).toBe(true);
  expect(b.sees()).toMatchObject([{ state: "ready", change: "Add a door" }]);
  expect(await theirs.client.reportAsk(ask?.id ?? "", "ready", "Not mine")).toBe(false);
  expect(b.sees()).toMatchObject([{ change: "Add a door" }]);
  // Asking and reporting save nothing.
  expect((await store.head()).revision).toBe(before);
  theirs.drop();
});

it("keeps a request until the assistant comes, and forgets it when it is taken back", async () => {
  const { hub, a, b } = await meeting();
  await a.say({ kind: "ask", text: "one" });
  expect(a.sees()).toMatchObject([{ state: "waiting" }]);
  await a.say({ kind: "ask", text: "two" });
  const mine = connect(hub, assistantOf(avery), "agent-a");
  await settle();
  const { asks } = await mine.client.listenForAsks(0);
  expect(asks.map((ask) => ask.text)).toEqual(["two"]);
  await a.say({ kind: "withdraw" });
  expect(b.sees()).toEqual([]);
  expect(await mine.client.reportAsk(asks[0]?.id ?? "", "ready")).toBe(false);
  expect((await mine.client.listenForAsks(0)).asks).toEqual([]);
});

it("hands a request out twice, in case the first answer was lost, then says it stopped", async () => {
  const { hub, a } = await meeting();
  await a.say({ kind: "ask", text: "a slide" });
  const mine = connect(hub, assistantOf(avery), "agent-a");
  await settle();
  expect((await mine.client.listenForAsks(0)).asks[0]?.again).toBeUndefined();
  expect((await mine.client.listenForAsks(0)).asks[0]?.again).toBe(true);
  expect((await mine.client.listenForAsks(0)).asks).toEqual([]);
  expect(a.sees()).toMatchObject([{ state: "stopped" }]);
});

describe("a change that was brought", () => {
  async function brought() {
    const { hub, store, a, b } = await meeting();
    await a.say({ kind: "ask", text: "a level" });
    const mine = connect(hub, assistantOf(avery), "agent-a");
    await settle();
    const { asks: [ask] } = await mine.client.listenForAsks(0);
    await mine.client.reportAsk(ask?.id ?? "", "ready", "Add a level");
    expect(b.sees()).toMatchObject([{ state: "ready" }]);
    const save = async (who: ReturnType<typeof connect>, label: string) => {
      const from = (await store.head()).revision;
      who.client.submit({ type: "batch_edits", label, commands: [{ type: "create_level", levelId: `level-${from}`, name: `Level ${from}`, elevationMm: 9000 + from * 1000 }] });
      await settle();
      expect((await store.head()).revision).toBe(from + 1);
    };
    return { hub, a, b, mine, save };
  }

  it("is over when that change is saved, for everyone, and not when something else is", async () => {
    const { hub, a, b, mine, save } = await brought();
    await save(mine, "Something else");
    await save(b, "Add a level");
    const theirs = connect(hub, assistantOf(jordan), "agent-b");
    await settle();
    await save(theirs, "Add a level");
    expect(b.sees()).toMatchObject([{ state: "ready" }]);
    const second = connect(hub, assistantOf(avery, "run-2"), "agent-2");
    await settle();
    await save(second, "Add a level");
    expect(b.sees()).toMatchObject([{ state: "ready" }]);
    await save(mine, "Add a level");
    expect([a.sees(), b.sees()]).toEqual([[], []]);
  });

  it("is over when the assistant that brought it listens again, saved or not", async () => {
    const { hub, a, b, mine } = await brought();
    const another = connect(hub, assistantOf(avery, "run-2"), "agent-2");
    await settle();
    expect((await another.client.listenForAsks(0)).asks).toEqual([]);
    expect(b.sees()).toMatchObject([{ state: "ready" }]);
    expect((await mine.client.listenForAsks(0)).asks).toEqual([]);
    expect([a.sees(), b.sees()]).toEqual([[], []]);
  });
});

it("leaves a request with the assistant that took it, when the person has two", async () => {
  const { hub, a } = await meeting();
  const [first, second] = [connect(hub, assistantOf(avery, "run-1"), "agent-1"), connect(hub, assistantOf(avery, "run-2"), "agent-2")];
  await settle();
  await a.say({ kind: "ask", text: "a slide" });
  expect((await first.client.listenForAsks(0)).asks).toHaveLength(1);
  for (let i = 0; i < 3; i++) expect((await second.client.listenForAsks(0)).asks).toEqual([]);
  expect(a.sees()).toMatchObject([{ state: "working" }]);
});

it("holds one call for each person, and lets go of it when the assistant leaves", async () => {
  const { hub, a } = await meeting();
  const first = connect(hub, assistantOf(avery, "run-1"), "agent-1");
  const second = connect(hub, assistantOf(avery, "run-2"), "agent-2");
  await settle();
  const older = first.client.listenForAsks(50_000);
  await settle();
  const newer = second.client.listenForAsks(50_000);
  // Told so, or two assistants that both listened again would go on ending each other's calls.
  expect(await older).toEqual({ asks: [], replaced: true });
  second.drop();
  await expect(newer).rejects.toThrow("Lost the connection");
  await a.say({ kind: "ask", text: "still here?" });
  expect(a.sees()).toMatchObject([{ state: "waiting" }]);
});

it("is for people in the meeting who may edit, and a person can't listen as an assistant", async () => {
  const { hub, a, b } = await meeting();
  const looks = connect(hub, { id: "user-lee", name: "Lee", kind: "human" }, "c", { canWrite: false });
  const outside = connect(hub, { id: "user-sam", name: "Sam", kind: "human" }, "d");
  await settle();
  await looks.say({ kind: "join", start: false });
  await looks.say({ kind: "ask", text: "a pool" });
  await outside.say({ kind: "ask", text: "a pool" });
  expect(looks.refused()).toEqual(["You need to be able to edit this project to ask for a change."]);
  expect(outside.refused()).toEqual(["You aren't in the meeting."]);
  expect(a.sees()).toEqual([]);
  await expect(b.client.listenForAsks(0)).rejects.toThrow("Only a person's own assistant");
});

it("shows a late arrival what is open, and nobody a request whose person left", async () => {
  const { hub, a, b } = await meeting();
  await a.say({ kind: "ask", text: "a ramp" });
  const late = connect(hub, { id: "user-lee", name: "Lee", kind: "human" }, "c", { canWrite: false });
  await settle();
  await late.say({ kind: "join", start: false });
  expect(late.sees()).toMatchObject([{ from: "a", text: "a ramp" }]);
  await a.say({ kind: "leave" });
  expect(b.sees()).toEqual([]);
  // Back a moment later, with the request still open.
  await a.say({ kind: "join", start: false });
  expect(b.sees()).toMatchObject([{ from: "a", text: "a ramp" }]);
});

it("sends nothing about requests to a meeting where nobody asks", async () => {
  const { a, b } = await meeting();
  await b.say({ kind: "leave" });
  expect([a.told(), b.told()]).toEqual([0, 0]);
});

describe("without a hub", () => {
  const person = (id: string, more: Partial<AskPerson> = {}): AskPerson => ({ id, actorId: `account-${id}`, verified: true, ...more });
  function book(people: readonly AskPerson[]) {
    let now = 1_000_000;
    const sent = new Map<string, readonly MeetingAsk[]>();
    const asks = new AskBook({ people: () => people, now: () => now, send: (id, event) => { if (event.kind === "asks") sent.set(id, event.asks); } });
    const listen = (hearer: string | null, run = "run-1") => {
      let heard: readonly HeardAsk[] = [];
      asks.handle("agent", run, hearer, { type: "asks_listen", requestId: "r", waitMs: 0 }, (m) => { if (m.type === "asks_heard") heard = m.asks; });
      return heard;
    };
    return { asks, sent, listen, later: (ms: number) => { now += ms; } };
  }

  it("tells a guest nothing of it", () => {
    const [host, guest] = [person("a"), person("g", { guest: true })];
    const { asks, sent, listen } = book([host, guest]);
    asks.act(host, { kind: "ask", text: "move the safe behind the hidden door" });
    const [ask] = listen("account-a");
    asks.handle("agent", "run-1", "account-a", { type: "ask_report", requestId: "r", id: ask?.id ?? "", state: "ready", change: "Move the safe" }, () => undefined);
    expect(sent.get("a")).toEqual([{ id: ask?.id, from: "a", state: "ready", text: "move the safe behind the hidden door", change: "Move the safe" }]);
    expect(sent.has("g")).toBe(false);
  });

  it("keeps people the server can't name apart from those it can", () => {
    const [named, local] = [person("a"), person("l", { verified: false })];
    const { asks, listen } = book([named, local]);
    asks.act(named, { kind: "ask", text: "named" });
    asks.act(local, { kind: "ask", text: "local" });
    expect(listen(null).map((ask) => ask.text)).toEqual(["local"]);
    expect(listen("account-l")).toEqual([]);
    expect(listen("account-a").map((ask) => ask.text)).toEqual(["named"]);
  });

  it("forgets a request after half an hour, and slows down someone who asks without end", () => {
    const a = person("a");
    const { asks, listen, later } = book([a]);
    expect(Array.from({ length: 7 }, () => asks.act(a, { kind: "ask", text: "again" }) === null)).toEqual([true, true, true, true, true, false, false]);
    later(31 * 60_000);
    expect(listen("account-a")).toEqual([]);
    expect(asks.act(a, { kind: "ask", text: "and again" })).toBeNull();
  });
});
