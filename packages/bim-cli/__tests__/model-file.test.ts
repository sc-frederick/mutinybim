import { DEFAULT_SETTINGS } from "@permitzip/bim-kernel";
import { modelFileText, parseModelFile } from "../src/model-file";

const raw = { note: "kept", settings: DEFAULT_SETTINGS, revision: 4, connections: [], elements: { a: { kind: "later_kind", id: "a", odd: true } }, modelId: "office" };

it("keeps a file's own fields, their order and every record as stored", () => {
  const model = parseModelFile(JSON.stringify(raw), "office.model.json");
  expect(Object.keys(JSON.parse(modelFileText(model)) as object)).toEqual(Object.keys(raw));
  expect(model).toMatchObject({ note: "kept", revision: 4, elements: raw.elements });
});

it("names each part of the envelope that is missing or wrong, once", () => {
  const damaged = JSON.stringify({ ...raw, modelId: "", revision: -1.5, connections: {} });
  expect(() => parseModelFile(damaged, "office.model.json")).toThrow("isn't a model: it has no modelId, revision, connections. Make one");
});
