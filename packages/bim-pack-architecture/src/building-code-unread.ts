// SPDX-License-Identifier: Apache-2.0
import { clip } from "@permitzip/bim-lint";
import type { CodeCheckItem } from "./building-code";
import type { CodeScene, CodeSolid } from "./building-code-geometry";

/** Bodies that couldn't be built, with the error, by solid id. They measure as nothing there. */
export type Unread = ReadonlyMap<string, unknown>;

/** A scene that knows which bodies a measurement asked for and couldn't read, so no check passes without them. */
export interface TrackedScene extends CodeScene {
  /** Bodies so broken they have no known place: any probe for their kind may be missing them. */
  readonly unplaced: readonly CodeSolid[];
  /** What the measurement under way couldn't read. */
  readonly unread: Map<string, unknown>;
  /** The items measured without a body they needed. A pass became unverified. */
  readonly doubts: Map<CodeCheckItem, { readonly unread: Unread; readonly wasPass: boolean }>;
}

export const isTracked = (scene: CodeScene): scene is TrackedScene => "unread" in scene;

/** Take one measurement, with the bodies it couldn't read. Keep the two together where a measurement is shared. */
export function reading<T>(scene: CodeScene, measure: () => T): { readonly value: T; readonly unread: Unread } {
  if (!isTracked(scene)) return { value: measure(), unread: new Map() };
  scene.unread.clear();
  const value = measure();
  return { value, unread: new Map(scene.unread) };
}

/** The bodies a check went without, as the end of "… not checked against". */
export function unreadWords(unread: Unread): string {
  const [first, ...more] = unread.keys();
  return `${first}${more.length ? ` and ${more.length} more` : ""}, whose body couldn't be built`;
}

/** An item, given what its measurement couldn't read. A pass isn't one any more; a violation still stands on what was measured. */
export function confirmed(scene: CodeScene, item: CodeCheckItem, unread: Unread): CodeCheckItem {
  const [err] = unread.values();
  if (unread.size === 0 || !isTracked(scene)) return item;
  const wasPass = item.status === "pass";
  const against = `not checked against ${unreadWords(unread)}`;
  const doubted: CodeCheckItem = wasPass
    ? { ...item, status: "unverified", message: clip(`${item.section}: ${item.subject} of ${item.elementIds[0]} ${against}: ${err instanceof Error ? err.message : String(err)}`) }
    : { ...item, message: clip(`${item.message} It was ${against}.`) };
  scene.doubts.set(doubted, { unread, wasPass });
  return doubted;
}
