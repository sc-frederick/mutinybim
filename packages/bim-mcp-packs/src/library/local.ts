import { isObjectKey, type ObjectStore } from "@permitzip/bim-object-store";
import { diskObjectStore } from "@permitzip/bim-object-store/disk";
import { noAdoptedElectricalCode } from "../calc/local";
import type { CutSheetToolsHost, FirmLibraryAccess, FirmPartLibrary, FirmScheduleTemplatesSource, ReadCutSheetFile, ScheduleToolsHost, SignedInPerson } from "./capabilities";
import { CutSheetNotFound } from "./cut-sheet";
import { memoryFirmPartLibrary } from "./firm-parts";
import { memoryFirmScheduleTemplatesStore } from "./firm-schedule-templates";
import { builtinScheduleLibrary } from "./schedules";

/**
 * A local server's library: the built-in AEC + MEP libraries, firm schedule
 * templates and parts held in memory, cut sheets read from a folder. The
 * person running it is the firm, so they may read and write its library.
 */

/** Firm schedule templates in memory, one store for the server's life. */
export function localScheduleTemplates(): FirmScheduleTemplatesSource {
  const store = memoryFirmScheduleTemplatesStore();
  return async () => store;
}

/** The person running a local server may read and write their own firm library. */
export const localFirmLibraryAccess: FirmLibraryAccess = async () => ({ read: true, write: true });

/** The schedule tools' host for a local server. */
export function localScheduleToolsHost(overrides: Partial<ScheduleToolsHost> = {}): ScheduleToolsHost {
  return {
    projectAdoption: noAdoptedElectricalCode,
    scheduleTemplates: localScheduleTemplates(),
    firmLibraryAccess: localFirmLibraryAccess,
    library: () => builtinScheduleLibrary(),
    ...overrides,
  };
}

/**
 * Cut sheet PDFs kept in an object store, named by their file id (a key in
 * the store; under the project's own folder when it has one). URLs are
 * refused: the file has to be in the store.
 */
export function storeCutSheets(store: ObjectStore): ReadCutSheetFile {
  return async (_extra, projectId, ref) => {
    if (!ref.fileId) throw new CutSheetNotFound("A local server reads cut sheets from its folder, not from links. Put the PDF in the cut sheets folder and pass its file name as file_id.");
    const candidates = [`${projectId}/${ref.fileId}`, ref.fileId].filter(isObjectKey);
    if (!isObjectKey(ref.fileId)) throw new CutSheetNotFound(`"${ref.fileId}" isn't a file in the cut sheets folder.`);
    const fileName = ref.fileId.split("/").pop() ?? ref.fileId;
    if (!/\.pdf$/i.test(ref.fileId)) throw new CutSheetNotFound(`${fileName} isn't a PDF. Cut sheets are read from PDFs.`);
    for (const key of candidates) {
      const bytes = await store.getBytes(key);
      if (bytes) return { fileName, fileId: ref.fileId, bytes };
    }
    throw new CutSheetNotFound(`No cut sheet "${ref.fileId}" in the cut sheets folder.`);
  };
}

/** Cut sheet PDFs read from the folder `dir`. */
export function localCutSheets(dir: string): ReadCutSheetFile {
  return storeCutSheets(diskObjectStore(dir));
}

/** The person a local server records firm library saves against. */
export function localSignedInPerson(person = "local"): SignedInPerson {
  return async () => person;
}

/** The cut-sheet tools' host for a local server: PDFs from `dir`, firm parts in memory. */
export function localCutSheetToolsHost(dir: string, overrides: Partial<CutSheetToolsHost> & { readonly firmLibrary?: FirmPartLibrary } = {}): CutSheetToolsHost {
  const { firmLibrary, ...rest } = overrides;
  const library = firmLibrary ?? memoryFirmPartLibrary();
  return {
    readCutSheet: localCutSheets(dir),
    firmParts: async () => library,
    signedInPerson: localSignedInPerson(),
    ...rest,
  };
}
