import { Budget } from "../budget";
import type { AskClientMessage, AskPlace, AskServerMessage, HeardAsk, MeetingAsk } from "./ask-protocol";
import type { MeetingAct, MeetingEvent } from "./protocol";

/** An approval on the hosted app lasts this long, so a request does too. */
const KEPT_MS = 30 * 60_000;
/** Given out this often without a change coming back, a request is over. */
const TRIES = 2;

interface Open {
  readonly id: string;
  /** Whose assistant hears it: that account, or null for someone the server can't name. */
  readonly hearer: string | null;
  readonly text: string;
  readonly place?: AskPlace;
  readonly askedAt: number;
  state: "waiting" | "working" | "ready" | "stopped";
  change?: string;
  given: number;
  /** The run of the assistant that has it. Another assistant of theirs is not told of it. */
  taker?: string;
}

interface Listener {
  readonly connectionId: string;
  readonly run: string;
  answer(asks: readonly HeardAsk[], replaced?: true): void;
}

/** Someone in the meeting now: the connection it knows them by, and their account. */
export interface AskPerson {
  readonly id: string;
  readonly actorId: string;
  /** The server knows this account. False on a local server without sign-in. */
  readonly verified: boolean;
  readonly guest?: boolean;
}

export interface AskPort {
  people(): Iterable<AskPerson>;
  send(connectionId: string, event: MeetingEvent): void;
  now(): number;
}

/**
 * What people in a meeting asked their own assistants for. It is held in memory, never in the model, and
 * is no permission for anything: the change goes through the same preview and approval as any other.
 *
 * An assistant is told of its own person's requests only. `hearer` is that account, or null on a local
 * server without sign-in, where nobody has one.
 */
export class AskBook {
  private readonly open = new Map<string, Open>();
  private readonly listeners = new Map<string | null, Listener & { readonly timer: ReturnType<typeof setTimeout> }>();
  private readonly spent = new Map<string, Budget>();
  private shown = false;

  constructor(private readonly port: AskPort) {}

  /** What a person in the meeting said. The hub has checked that they are in it and may edit. */
  act(person: AskPerson, act: Extract<MeetingAct, { kind: "ask" | "withdraw" }>): string | null {
    const now = this.port.now();
    if (act.kind === "withdraw") {
      if (this.open.delete(person.actorId)) this.show();
      return null;
    }
    let spent = this.spent.get(person.actorId);
    if (!spent) this.spent.set(person.actorId, spent = new Budget(5, 0.2, now));
    if (!spent.take(now)) return "That's a lot of requests. Wait a moment, then ask again.";
    const hearer = person.verified ? person.actorId : null;
    this.open.set(person.actorId, { id: crypto.randomUUID(), hearer, text: act.text, ...(act.place ? { place: act.place } : {}), askedAt: now, state: "waiting", given: 0 });
    const listener = this.listeners.get(hearer);
    if (listener) {
      this.listeners.delete(hearer);
      clearTimeout(listener.timer);
      listener.answer(this.give(hearer, listener.run));
    }
    this.show();
    return null;
  }

  /** An assistant asks what its person wants, or says how it is going. `run` stays the same over its connections. */
  handle(connectionId: string, run: string, hearer: string | null, msg: AskClientMessage, send: (message: AskServerMessage) => void): void {
    this.forgetOld();
    const { requestId } = msg;
    if (msg.type === "ask_report") {
      const ask = this.asksOf(hearer).find((a) => a.id === msg.id);
      if (ask) {
        ask.state = msg.state;
        ask.taker = run;
        if (msg.change === undefined) delete ask.change;
        else ask.change = msg.change;
        this.show();
      }
      return send({ type: "ask_reported", requestId, open: ask !== undefined });
    }
    // It listens again, so it is done with the change it brought: that was kept or dropped where they approve it.
    const done = this.end((ask) => ask.hearer === hearer && ask.state === "ready" && ask.taker === run);
    const answer = (asks: readonly HeardAsk[], replaced?: true) => send({ type: "asks_heard", requestId, asks, ...(replaced ? { replaced } : {}) });
    const asks = this.give(hearer, run);
    if (done || asks.length > 0) this.show();
    if (asks.length > 0 || msg.waitMs === 0) return answer(asks);
    // One call waits for each person. A newer one takes over, and the older is told so: two assistants that both
    // listened again at once would go on ending each other's calls.
    const before = this.listeners.get(hearer);
    if (before) {
      clearTimeout(before.timer);
      before.answer([], true);
    }
    const timer = setTimeout(() => {
      this.listeners.delete(hearer);
      answer([]);
    }, msg.waitMs);
    this.listeners.set(hearer, { connectionId, run, answer, timer });
  }

  /** An assistant's change was saved here. Only its own matching requests are over. */
  landed(run: string, hearer: string | null, change: string): void {
    if (this.end((ask) => ask.hearer === hearer && ask.state === "ready" && ask.taker === run && ask.change === change)) this.show();
  }

  /** The connection closed. A request stays open: its person may be back in a second. */
  gone(connectionId: string): void {
    for (const [hearer, listener] of this.listeners) {
      if (listener.connectionId !== connectionId) continue;
      clearTimeout(listener.timer);
      this.listeners.delete(hearer);
    }
  }

  /** Tell everyone signed in to the meeting what is open. Also for when somebody joins or leaves. A request can name what a guest may not see, so they hear nothing of it. */
  show(): void {
    this.forgetOld();
    const people = [...this.port.people()].filter((p) => !p.guest);
    const asks = people.flatMap((p) => {
      const ask = this.open.get(p.actorId);
      return ask ? [{ ask, from: p.id }] : [];
    });
    if (asks.length === 0 && !this.shown) return;
    this.shown = asks.length > 0;
    const event = { kind: "asks", asks: asks.map(({ ask, from }) => seen(ask, from)) } as const;
    for (const { id } of people) this.port.send(id, event);
  }

  /** What an assistant hasn't brought a change for yet, handed out once more. */
  private give(hearer: string | null, run: string): readonly HeardAsk[] {
    const out: HeardAsk[] = [];
    for (const ask of this.asksOf(hearer)) {
      if (ask.state !== "waiting" && !(ask.state === "working" && ask.taker === run)) continue;
      if (ask.given >= TRIES) {
        ask.state = "stopped";
        this.show();
        continue;
      }
      ask.given += 1;
      ask.taker = run;
      ask.state = "working";
      out.push({ id: ask.id, text: ask.text, ...(ask.place ? { place: ask.place } : {}), askedAt: ask.askedAt, ...(ask.given > 1 ? { again: true as const } : {}) });
    }
    return out;
  }

  private end(over: (ask: Open) => boolean): boolean {
    let any = false;
    for (const [person, ask] of this.open) if (over(ask)) any = this.open.delete(person);
    return any;
  }

  private asksOf(hearer: string | null): readonly Open[] {
    return [...this.open.values()].filter((ask) => ask.hearer === hearer);
  }

  private forgetOld(): void {
    const old = this.port.now() - KEPT_MS;
    for (const [person, ask] of this.open) if (ask.askedAt < old) this.open.delete(person);
    // A person's budget is full again long before this, so only people with something open need keeping.
    if (this.spent.size > 256) for (const person of this.spent.keys()) if (!this.open.has(person)) this.spent.delete(person);
  }
}

function seen({ id, state, text, change }: Open, from: string): MeetingAsk {
  return { id, from, state, text, ...(change ? { change } : {}) };
}
