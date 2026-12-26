import { z } from "zod";

/** Asking your own assistant for a change from inside a meeting, and hearing how it goes. */
export const ASKS_FEATURE = "presence:asks";
export const ASK_CHARS = 500;
/** The longest one listening call is held. Assistants give up on a call after a minute. */
export const ASK_WAIT_MAX_MS = 50_000;

const mm = z.number().finite().min(-1e9).max(1e9);
const spot = z.object({ x: mm, y: mm, z: mm });

/** Where the person was when they asked. For their assistant only: nobody else in the meeting is sent it. */
export const askPlaceSchema = z.object({
  /** Where they stand, and what they look at, in the model's own millimetres. */
  at: spot,
  toward: spot.optional(),
  level: z.string().max(200).optional(),
  /** The elements they look at, nearest first. */
  facing: z.array(z.string().min(1).max(200)).max(8),
});
export type AskPlace = z.infer<typeof askPlaceSchema>;

export const askActSchemas = [
  /** One open request each: asking again replaces it. */
  z.object({ kind: z.literal("ask"), text: z.string().trim().min(1).max(ASK_CHARS), place: askPlaceSchema.optional() }),
  z.object({ kind: z.literal("withdraw") }),
] as const;

/** One person's request, as the others in the meeting see it. */
const askSchema = z.object({
  id: z.string(),
  /** Who asked, by the connection the meeting knows them by. */
  from: z.string(),
  /** What they asked, and what the change is called. A guest is sent neither, since both can name what a guest may not see. */
  text: z.string().optional(),
  change: z.string().optional(),
  /**
   * waiting: no assistant has it yet. working: theirs does. ready: it has a change to approve.
   * stopped: it was given the request twice and came back without a change. An open list.
   */
  state: z.string(),
});
export type MeetingAsk = z.infer<typeof askSchema>;

/** Every open request of the people in the meeting, each time one changes. */
export const askEventSchema = z.object({ kind: z.literal("asks"), asks: z.array(askSchema) });

const requestId = z.string().min(1).max(200);

/** From an assistant, about the person it acts for. */
export const askClientMessageSchemas = [
  /** Hear what they asked. Answered at once when there is something, else when they ask or the wait is over. */
  z.object({ type: z.literal("asks_listen"), requestId, waitMs: z.int().min(0).max(ASK_WAIT_MAX_MS) }),
  z.object({ type: z.literal("ask_report"), requestId, id: z.string().min(1).max(100), state: z.enum(["working", "ready"]), change: z.string().max(200).optional() }),
] as const;
export type AskClientMessage = z.infer<(typeof askClientMessageSchemas)[number]>;

/** A request as the person's own assistant gets it. */
export interface HeardAsk {
  readonly id: string;
  readonly text: string;
  readonly place?: AskPlace;
  readonly askedAt: number;
  /** It was handed out before, so an answer may have been lost on the way. */
  readonly again?: true;
}

/** What a listening call came back with. `replaced`: a newer call is listening for them now, so this one is over. */
export interface HeardAsks {
  readonly asks: readonly HeardAsk[];
  readonly replaced: boolean;
}

export type AskServerMessage =
  | { readonly type: "asks_heard"; readonly requestId: string; readonly asks: readonly HeardAsk[]; readonly replaced?: true }
  /** `open` false: the person took the request back or asked for something else. */
  | { readonly type: "ask_reported"; readonly requestId: string; readonly open: boolean };

export const ASK_SERVER_TYPES: readonly AskServerMessage["type"][] = ["asks_heard", "ask_reported"];
