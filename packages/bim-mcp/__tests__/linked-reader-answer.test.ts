/**
 * @jest-environment node
 *
 * What the process that reads a linked IFC file prints, as the host takes it in.
 */
import { probesSchema } from "../src/linked-ifc/elevations";
import { indexFrom } from "../src/linked-ifc/surfaces";

const slab = { globalId: "g1", ifcClass: "IFCSLAB", box: [0, 0, 0, 1, 1, 1], trianglesMm: [0, 0, 0, 1, 0, 0, 0, 1, 0] };
const column = { partial: false, hits: [{ globalId: "g1", ifcClass: "IFCSLAB", zMm: [50] }] };
const read = (answer: unknown) => indexFrom(JSON.stringify(answer));

it("keeps everything an occurrence states, and names an unnamed one by its class", () => {
  const room = { globalId: "g2", ifcClass: "IFCSPACE", box: slab.box, name: "Office", number: "101", storey: null, occupants: 0, later: { x: 1 } };
  expect(read({ elements: [slab, room, { ...slab, name: "" }], skipped: 2, columns: [column] })).toEqual({
    skipped: 2,
    columns: [column],
    elements: [{ ...slab, name: "IFCSLAB", kind: expect.any(String) }, { ...room, kind: expect.any(String) }, { ...slab, name: "IFCSLAB", kind: expect.any(String) }],
  });
  expect(read({ elements: [], skipped: 0 })).toEqual({ skipped: 0, elements: [] });
});

it("counts an unreadable occurrence as skipped and marks an unreadable column partial, and keeps the rest", () => {
  const answer = read({ elements: [slab, { ...slab, box: [0, 0] }, null], skipped: 1, columns: [column, { hits: 3 }] });
  expect(answer.elements.map((el) => el.globalId)).toEqual(["g1"]);
  expect(answer.skipped).toBe(3);
  expect(answer.columns).toEqual([column, { hits: [], partial: true }]);
});

it("refuses an answer that isn't an index", () => {
  expect(() => read({ elements: "none", skipped: 0 })).toThrow("The reference reader's answer isn't readable.");
  expect(() => read(null)).toThrow("The reference reader's answer isn't readable.");
});

it("reads sample points, and refuses one without coordinates", () => {
  expect(probesSchema.parse([{ xMm: 1, yMm: -2.5 }])).toEqual([{ xMm: 1, yMm: -2.5 }]);
  expect(probesSchema.safeParse([{ xMm: 1, yMm: null }]).success).toBe(false);
});
