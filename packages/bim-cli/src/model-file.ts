import { asRevision, readModelSettings, type ModelState } from "@permitzip/bim-kernel";
import { z } from "zod";

/**
 * A model file: one model as JSON, the head a model server holds (what
 * `npm run example -- <name> --out <dir>` writes as `<name>.model.json`).
 * The name `<anything>.model.json` is the convention; any path is read.
 */

export class ModelFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelFileError";
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// The envelope only: each record stays as the file has it.
const modelEnvelope = z.looseObject({
  modelId: z.string().min(1),
  revision: z.custom<number>((v) => typeof v === "number" && Number.isInteger(v) && v >= 0),
  elements: z.custom<ModelState["elements"]>(isRecord),
  connections: z.custom<ModelState["connections"]>(Array.isArray),
  settings: z.custom<Record<string, unknown>>(isRecord),
});

/** Reads a model from a file's text; throws a ModelFileError that says what is wrong and what to do. */
export function parseModelFile(text: string, path: string): ModelState {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new ModelFileError(`${path} isn't JSON (${err instanceof Error ? err.message : String(err)}). A model file is the JSON a model server holds; make one with \`mutiny new ${path}\`.`);
  }
  if (!isRecord(raw)) throw new ModelFileError(`${path} isn't a model: it holds no JSON object. Make one with \`mutiny new ${path}\`.`);
  if (isRecord(raw.main) && isRecord(raw.main.head)) {
    throw new ModelFileError(`${path} is a saved model server (with its history and branches), not one model. Save the head as its own file first.`);
  }
  const read = modelEnvelope.safeParse(raw);
  if (!read.success) throw new ModelFileError(`${path} isn't a model: it has no ${read.error.issues.map((issue) => issue.path[0]).join(", ")}. Make one with \`mutiny new ${path}\`.`);
  let settings: ModelState["settings"];
  try {
    settings = readModelSettings(read.data.settings);
  } catch (err) {
    throw new ModelFileError(`${path}: ${err instanceof Error ? err.message : String(err)}.`);
  }
  // The file's own fields come first, so writing the model back keeps their order.
  return { ...raw, ...read.data, revision: asRevision(read.data.revision), settings };
}

/** A model as its file holds it: indented JSON and a final newline, as `npm run example` writes it. */
export function modelFileText(model: ModelState): string {
  return `${JSON.stringify(model, null, 2)}\n`;
}

/** The model id a new file gets from its name: `small-office.model.json` → `small-office`. */
export function modelIdForPath(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? "model";
  const stem = base.replace(/\.model\.json$/i, "").replace(/\.json$/i, "");
  const id = stem.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return id || "model";
}
