import path from "node:path";
import { pathToFileURL } from "node:url";
import { isObjectKey, type ObjectStore } from "@permitzip/bim-object-store";
import { diskObjectStore, diskPathOf } from "@permitzip/bim-object-store/disk";
import { builtinRegistry, type Registry } from "@permitzip/bim-kernel";
import type { LinkedModelIndex } from "@permitzip/bim-lint";
import type { SheetTitle } from "@permitzip/bim-editor/contracts/building-model/sheet-title";
import type { FirmClassesSource, LinkedModelsForFit, SheetImagesFor, StoreSheetPdf, ViewToolsHost } from "./capabilities";
import type { ResolveSheetTitle } from "./sheet-title";

/** A local file link does not expire; the tool still says how long it lasts, so a day is what it reports. */
const LOCAL_LINK_SECONDS = 24 * 60 * 60;

/** Where a stored file is downloaded from, and for how long the link works. */
export type StoredFileLink = (key: string) => { readonly downloadUrl: string; readonly expiresInSeconds: number };

/** A local server's link to a file under `dir`: its file URL. */
export function localFileLink(dir: string): StoredFileLink {
  return (key) => ({ downloadUrl: pathToFileURL(diskPathOf(dir, key)).href, expiresInSeconds: LOCAL_LINK_SECONDS });
}

/** Printed PDFs kept in an object store, under the tool's own project/model path. Each path is written once; a second print to it fails. */
export function storeSheetPdfStore(store: ObjectStore, link: StoredFileLink): StoreSheetPdf {
  return async (_extra, _projectId, key, bytes) => {
    if (!isObjectKey(key)) throw new Error(`The PDF was drawn but couldn't be stored: "${key}" is outside the output folder.`);
    const { existed } = await store.put(key, bytes, { contentType: "application/pdf", ifAbsent: true });
    if (existed) throw new Error(`The PDF was drawn but couldn't be stored: "${key}" is already stored.`);
    return link(key);
  };
}

/** Printed PDFs written under `dir` (the tool's own project/model path below it), linked as file URLs. */
export function localSheetPdfStore(dir: string): StoreSheetPdf {
  return storeSheetPdfStore(diskObjectStore(dir), localFileLink(dir));
}

/** The same title-block fallback for every project (blank unless given). */
export function localSheetTitle(title: Partial<SheetTitle> = {}): ResolveSheetTitle {
  return async () => ({ projectName: title.projectName ?? "", projectNumber: title.projectNumber ?? "", firmName: title.firmName ?? "" });
}

/** The given class registry as the firm's classes (default: the built-in classes, so firm-class graphics print as their parent category). */
export function localFirmClasses(registry: Registry = builtinRegistry()): FirmClassesSource {
  return async () => ({ registry });
}

/** Sheet pictures kept in an object store, named by their file id. */
export function storeSheetImages(store: ObjectStore): SheetImagesFor {
  const source = {
    load: async (fileId: string) => {
      if (!isObjectKey(fileId)) throw new Error(`"${fileId}" isn't a picture in this folder`);
      const bytes = await store.getBytes(fileId);
      if (!bytes) throw new Error(`No picture "${fileId}" is stored here.`);
      return bytes;
    },
  };
  return () => source;
}

/** Sheet pictures read from files named by their file id under `dir`. */
export function localSheetImages(dir: string): SheetImagesFor {
  return storeSheetImages(diskObjectStore(dir));
}

/** The linked models a local server knows (none unless given), for a plan's fit. */
export function localLinkedModels(models: readonly LinkedModelIndex[] = []): LinkedModelsForFit {
  return async () => models;
}

/** The views and sheets host for a local server: PDFs and pictures on disk under `dir`. */
export function localViewToolsHost(dir: string, overrides: Partial<ViewToolsHost> = {}): ViewToolsHost {
  return {
    storeSheetPdf: localSheetPdfStore(path.join(dir, "printed")),
    sheetTitle: localSheetTitle(),
    firmClasses: localFirmClasses(),
    sheetImages: localSheetImages(path.join(dir, "images")),
    linkedModels: localLinkedModels(),
    ...overrides,
  };
}
