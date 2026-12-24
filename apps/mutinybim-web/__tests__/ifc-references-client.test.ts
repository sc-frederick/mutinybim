/** @jest-environment node */
// SPDX-License-Identifier: Apache-2.0
import { toast } from "sonner";
import { hostedReferences } from "../client/ifc-references";

jest.mock("sonner", () => ({ toast: { warning: jest.fn() } }));

const base = "/api/models/demo/uploads/ifc";
const link = {
  id: "a", label: "Structure", discipline: "architecture", bytes: 1, ifcPlacement: null,
  url: base + "/48821acc-23ca-4db4-980f-336972cc63ab", addedLater: true,
};
const read = (answer: unknown) => {
  jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(answer));
  return hostedReferences("demo", true).sessionReferences("demo");
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

test("linked models load without the ones that point outside this model", async () => {
  await expect(read([link, { ...link, id: "b", url: "https://elsewhere.example.test/x" }])).resolves.toEqual([link]);
  expect(toast.warning).not.toHaveBeenCalled();
});

test("one link that can't be read doesn't take the others with it", async () => {
  const newer = { ...link, id: "n", discipline: "structural", source: "shared" };
  await expect(read([{ ...link, id: "bad", bytes: "1" }, link, null, newer])).resolves.toEqual([link, newer]);
  expect(jest.mocked(toast.warning).mock.calls).toEqual([["Some linked models could not be read and are missing here. Reload before coordinating against them."]]);
});

test.each([[{ error: "no" }], ["no"], [[null]]])("a list that can't be read says so: %j", async answer => {
  await expect(read(answer)).resolves.toEqual([]);
  expect(toast.warning).toHaveBeenCalledWith("Linked models are unavailable. Reload before coordinating against them.");
});
