/** @jest-environment node */
import { DEFAULT_SETTINGS, ELEMENT_KIND_POINT, type BimElement, type ModelState } from "../src";
import { contribute, definePack, PACK_CONTRACT_VERSION, PackSet, withPackSet } from "../src/packs";
import { nonpartTravelObstacles } from "../src/part-model/nonpart-travel-obstacles";
import type { TravelQuery } from "../src/part-model/travel-instances";

const POST = { kind: "travel_test.post", label: "Post", nature: "physical" } as const;
const packs = PackSet.create([definePack({ id: "travel_test", name: "Travel test", version: "1.0.0", kernel: `^${PACK_CONTRACT_VERSION}` }, [contribute(ELEMENT_KIND_POINT, [POST])])]);

/** Whether a post stored with `fields` stays a possible obstacle to a box moving between x 0 and 20, y 0 and 10. */
function inTheWay(fields: Record<string, unknown>): boolean {
  const post = { id: "post", kind: POST.kind, version: 1, authoredRev: {}, ...fields } as unknown as BimElement;
  const model: ModelState = { modelId: "travel", revision: 0 as ModelState["revision"], elements: { [post.id]: post }, connections: [], settings: DEFAULT_SETTINGS };
  const query: TravelQuery = { reach: { min: [0, 0, 0], max: [20, 10, 10] }, obstacles: [] };
  withPackSet(packs, () => nonpartTravelObstacles(model, [query]));
  return query.obstacles.length > 0;
}

it("reads a pack's own profile shape by its diameter", () => {
  const profile = { shape: "oval", diameter: 100 };
  expect(inTheWay({ position: { x: 5000, y: 0 }, profile })).toBe(false);
  expect(inTheWay({ position: { x: 100, y: 0 }, profile })).toBe(true);
});

it("rules a post out by x when it stores no y, but never by the missing y", () => {
  const size = { x: 100, y: 100 };
  expect(inTheWay({ position: { x: 5000 }, size })).toBe(false);
  expect(inTheWay({ position: { x: 0 }, size })).toBe(true);
});
