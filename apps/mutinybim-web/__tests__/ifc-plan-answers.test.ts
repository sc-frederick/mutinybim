/** @jest-environment node */
// SPDX-License-Identifier: Apache-2.0
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hostedPlans } from "../src/ifc-plan-backgrounds";
import { packagePlanWorker } from "../src/ifc-plan-package";

jest.mock("../src/ifc-plan-package", () => ({ packagePlanWorker: jest.fn() }));

const load = hostedPlans(async () => [{
  id: "a", label: "Structure", currentVersionId: "v1", disciplines: ["architecture"], contributor: null,
  adjustment: { x: 0, y: 0, z: 0, rotationDeg: 0 }, adjustedAt: null,
  versions: [{ id: "v1", number: 1, bytes: 1, fragBytes: 2, fileId: "f", originalFileName: "a.ifc", createdAt: "now", suppliedBy: { name: "x", organization: null } }],
}], {
  find: async () => ({ id: "f", model_id: "m", category: "ifc", committed: true, size_bytes: 1 }) as never,
  open: async () => ({ body: new Response("x").body }) as never,
}, () => null);
const cut = (answer: unknown) => {
  jest.mocked(packagePlanWorker).mockImplementationOnce(async folder => {
    const file = join(folder, "worker.mjs");
    await writeFile(file, `console.log(${JSON.stringify(JSON.stringify(answer))})`);
    return file;
  });
  return load("m", { kind: "plan", level: "Level 1", cutHeightMm: 1200 }, async () => true);
};
const plan = { id: "a", layers: [{ id: "l", segments: [] }], bounds: {} };
const skipped = { referenceId: "a", label: "Structure", reason: "No storey", levelChoice: { linkId: "a", level: "Level 1", options: ["Ground"] } };

test("the plan worker's drawing, skipped link and failure are each read as themselves", async () => {
  await expect(cut({ label: "Structure", plan })).resolves.toEqual({ backgrounds: [{ label: "Structure", plan }], skipped: [] });
  await expect(cut(skipped)).resolves.toEqual({ backgrounds: [], skipped: [skipped] });
  await expect(cut({ failure: "cut" })).rejects.toThrow("Could not cut the linked IFC plan.");
});

test.each([[null], [{}], [{ failure: "other" }], [{ label: "Structure", plan: {} }], [{ label: "Structure", plan: { ...plan, id: "b" } }], [{ referenceId: "a" }],
  [{ ...skipped, plan: { id: "a" } }], [{ label: "Structure", plan, failure: "other" }], [{ ...skipped, referenceId: "b" }], [{ ...skipped, levelChoice: { ...skipped.levelChoice, linkId: "b" } }]])(
  "an answer that isn't a drawing of this link is refused: %j", async answer => {
    await expect(cut(answer)).rejects.toThrow("Invalid drawing.");
  });
