/** @jest-environment node */
import { findImpactedSheets, readModelSnapshot } from "../src";

// Snapshots keep records as stored, so an add-on's or an older record can hold a number where we expect text.
const snapshot = (endX: number) => {
  const line = { kind: "drawing_item", shape: "line", ownerId: "s", version: 1, authoredRev: {}, partition: { building: "main", level: "project", discipline: "general", zone: "documents" } };
  const elements = {
    s: { id: "s", kind: "sheet", version: 1, authoredRev: {}, number: "A1", title: "", name: 42, viewIds: [] },
    a: { ...line, id: "a", mark: 17, points: [{ x: 10, y: 10 }, { x: 40, y: 10 }] },
    b: { ...line, id: "b", targetId: "a", points: [{ x: 10, y: 30 }, { x: endX, y: 30 }] },
  };
  return readModelSnapshot(JSON.stringify({ modelId: "m", revision: 1, elements, connections: [], settings: {} }), "test");
};

it("keeps a stored number as a sheet's name and a linked item's label", () => {
  const [sheet] = findImpactedSheets(snapshot(40), snapshot(60));
  expect(sheet?.name).toBe(42);
  expect(sheet?.reasons).toContain('Sheet item "17" modified');
  expect(sheet?.highlights.find((h) => h.elementId === "a")?.label).toBe(17);
});
