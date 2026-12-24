/** @jest-environment node */
import { asRevision, DEFAULT_SETTINGS, issueVariantSnapshotPin, type ModelState } from "@permitzip/bim-kernel";
import { runIssueVariantsCommand } from "../src/issue-variants";

const model: ModelState = { modelId: "office", revision: asRevision(3), settings: DEFAULT_SETTINGS, connections: [], elements: {} };
const selection = (id: string) => ({ id, name: id, projectLabel: "Sample", monochrome: false, later: 1, sheets: [{ sheetId: "s", number: "A-1", title: "Plan", views: [], noteIds: ["n"] }] });

function prepare(spec: unknown) {
  const files: Record<string, unknown> = { "office.model.json": model, "variants.json": spec };
  return runIssueVariantsCommand(["prepare", "office.model.json", "--spec", "variants.json", "--snapshot", issueVariantSnapshotPin(model), "--out", "unused"], {
    readFile: async (path) => new TextEncoder().encode(JSON.stringify(files[path])), stdout: () => {}, stderr: () => {},
  });
}

it("names the spec file and the field that is wrong", async () => {
  const [sheet] = selection("owner").sheets;
  await expect(prepare([selection("owner"), { ...selection("submission"), sheets: [{ ...sheet, noteIds: undefined }] }]))
    .rejects.toThrow(/variants\.json[\s\S]*\[1\]\.sheets\[0\]\.noteIds/);
});

it("leaves what the selections ask for to the kernel's own checks", async () => {
  await expect(prepare([selection("owner"), selection("submission")])).rejects.toThrow('Selected sheet "s" is not in this snapshot.');
});
