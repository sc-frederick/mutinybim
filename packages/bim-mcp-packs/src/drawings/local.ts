import { scopedObjectStore, type ObjectStore } from "@permitzip/bim-object-store";
import { diskObjectStore } from "@permitzip/bim-object-store/disk";
import type { LinkedModelStoreys } from "@permitzip/bim-editor/contracts/building-model/linked-levels-contract";
import { localFileLink, localFirmClasses, localSheetTitle, storeSheetImages, storeSheetPdfStore, type StoredFileLink } from "../views/local";
import { memoryBlockSnapshotStore, type BlockSnapshotStore } from "./block-snapshots";
import {
  NO_LINKED_BACKGROUNDS,
  type BlockSnapshotsFor,
  type DrawingSetFiles,
  type DrawingSetFilesFor,
  type DrawingSetToolsHost,
  type IssueApprovalCheck,
  type LinkedBackgroundsFor,
  type LinkedStoreysFor,
  type QuestionNotices,
  type RenderToolsHost,
  type StoreProjectFile,
} from "./capabilities";

export { memoryDrawingSetFiles } from "./memory";

/** Where a stored set file is downloaded from, and for how long the link works. */
export type DrawingSetLink = StoredFileLink;

const NOT_FILED = "This server keeps issued sets in its output folder; there is no project Workspace to file them in. The download link still works.";

/** Printed and issued sets kept in an object store, under the tools' own project/model paths. There is no project Workspace to file an issue in. */
export function storeDrawingSetFiles(store: ObjectStore, link: DrawingSetLink): DrawingSetFiles {
  return {
    async put(key, bytes, contentType) {
      const { existed } = await store.put(key, bytes, { contentType, ifAbsent: true });
      return { existed, ...link(key) };
    },
    async list(folder, limit) {
      const { objects } = await store.list(folder.replace(/\/$/, ""));
      return [...objects]
        .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || b.name.localeCompare(a.name))
        .slice(0, limit)
        .map(({ name, modifiedAt }) => ({ name, createdAt: modifiedAt }));
    },
    read: (key) => store.getBytes(key),
    async link(key) {
      return link(key);
    },
    async fileInProject() {
      return { status: "not_filed", reason: NOT_FILED };
    },
  };
}

/** Printed and issued sets as files under `dir` (the tools' own project/model paths below it), linked as file URLs. */
export function localDrawingSetFiles(dir: string): DrawingSetFilesFor {
  const files = storeDrawingSetFiles(diskObjectStore(dir), localFileLink(dir));
  return () => files;
}

/** Write-once project files kept in an object store; `existed` when the path was already stored (a retry). */
export function storeProjectFile(store: ObjectStore, link: StoredFileLink): StoreProjectFile {
  return async (_extra, _projectId, key, bytes, contentType) => {
    const { existed } = await store.put(key, bytes, { contentType, ifAbsent: true });
    return { existed, ...link(key) };
  };
}

/** Write-once project files under `dir`, linked as file URLs. */
export function localStoreProjectFile(dir: string): StoreProjectFile {
  return storeProjectFile(diskObjectStore(dir), localFileLink(dir));
}

/** No linked-model backgrounds: drawings show only this model's work. */
export const noLinkedBackgrounds: LinkedBackgroundsFor = async () => NO_LINKED_BACKGROUNDS;

/** Issue snapshots of live blocks kept in memory for as long as the server runs (one store for every project). */
export function localBlockSnapshots(store: BlockSnapshotStore = memoryBlockSnapshotStore()): BlockSnapshotsFor {
  return async () => store;
}

/** No approvals check before an issue: nothing here records sign-offs against code rules. */
export const noIssueApprovalChecks: IssueApprovalCheck = async () => null;

/** No question notices: nobody here has a bell to tell. */
export const noQuestionNotices: QuestionNotices = async () => ({ written: 0 });

/** The linked models' storeys a local server knows (none unless given). */
export function localLinkedStoreys(models: readonly LinkedModelStoreys[] = []): LinkedStoreysFor {
  return async () => models;
}

/**
 * The drawing-set host for a server with one store: sets under `sets/` and
 * pictures under `images/`, no backgrounds, no Verify codes, no notices.
 * `link` is given each set file's key under `sets/`.
 */
export function storeDrawingSetToolsHost(store: ObjectStore, link: StoredFileLink, overrides: Partial<DrawingSetToolsHost> = {}): DrawingSetToolsHost {
  const files = storeDrawingSetFiles(scopedObjectStore(store, "sets"), link);
  return {
    setFiles: () => files,
    sheetTitle: localSheetTitle(),
    backgrounds: noLinkedBackgrounds,
    sheetImages: storeSheetImages(scopedObjectStore(store, "images")),
    blockSnapshots: localBlockSnapshots(),
    issueCheck: noIssueApprovalChecks,
    questionNotices: noQuestionNotices,
    ...overrides,
  };
}

/** The drawing-set host for a local server: sets on disk under `dir`, linked as file URLs. */
export function localDrawingSetToolsHost(dir: string, overrides: Partial<DrawingSetToolsHost> = {}): DrawingSetToolsHost {
  return storeDrawingSetToolsHost(diskObjectStore(dir), (key) => localFileLink(dir)(`sets/${key}`), overrides);
}

/** The pictures and view-PDF host for a server with one store: printed PDFs under `printed/`, kept pictures under `files/`. */
export function storeRenderToolsHost(store: ObjectStore, link: StoredFileLink, overrides: Partial<RenderToolsHost> = {}): RenderToolsHost {
  return {
    storeSheetPdf: storeSheetPdfStore(scopedObjectStore(store, "printed"), (key) => link(`printed/${key}`)),
    storeProjectFile: storeProjectFile(scopedObjectStore(store, "files"), (key) => link(`files/${key}`)),
    backgrounds: noLinkedBackgrounds,
    sheetTitle: localSheetTitle(),
    firmClasses: localFirmClasses(),
    ...overrides,
  };
}

/** The pictures and view-PDF host for a local server: PDFs and kept pictures on disk under `dir`, linked as file URLs. */
export function localRenderToolsHost(dir: string, overrides: Partial<RenderToolsHost> = {}): RenderToolsHost {
  return storeRenderToolsHost(diskObjectStore(dir), localFileLink(dir), overrides);
}
