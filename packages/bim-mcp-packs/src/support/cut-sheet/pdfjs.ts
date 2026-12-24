/**
 * pdf.js (legacy build) for server-side text extraction, with its worker
 * registered in-process (no worker thread to spawn). Tests
 * swap this module for one that loads pdf.js through Node's own loader
 * (Jest can't load pdf.js's ES module).
 */

export interface PdfTextItemLike {
  readonly str: string
  readonly transform: readonly number[]
  readonly width: number
}

/** A text item whose place on the page is known: x and y are the fifth and sixth numbers of its transform. */
export interface PlacedPdfText {
  readonly str: string
  readonly transform: readonly [unknown, unknown, unknown, unknown, x: number, y: number, ...unknown[]]
}

export function isPlacedPdfText(item: unknown): item is PlacedPdfText {
  if (typeof item !== "object" || item === null) return false
  const transform: unknown = Reflect.get(item, "transform")
  return typeof Reflect.get(item, "str") === "string" && Array.isArray(transform) && Number.isFinite(transform[4]) && Number.isFinite(transform[5])
}

export interface PdfPageLike {
  readonly userUnit: number
  readonly rotate: number
  getViewport: (options: { scale: number }) => {
    readonly width: number
    readonly height: number
    convertToViewportPoint: (x: number, y: number) => [number, number]
  }
  getTextContent: () => Promise<{ items: ReadonlyArray<unknown> }>
}

export interface PdfDocumentLike {
  readonly numPages: number
  getPage: (n: number) => Promise<PdfPageLike>
  destroy?: () => Promise<void>
}

export interface PdfLoadingTaskLike {
  readonly promise: Promise<PdfDocumentLike>
  destroy?: () => Promise<void>
}

export type GetPdfDocument = (opts: { data: Uint8Array; useSystemFonts?: boolean; isEvalSupported?: boolean }) => PdfLoadingTaskLike

export function pdfjsFrom(mod: unknown): { getDocument: GetPdfDocument } {
  if (typeof mod !== "object" || mod === null || typeof Reflect.get(mod, "getDocument") !== "function") throw new Error("pdf.js didn't load")
  return { getDocument: Reflect.get(mod, "getDocument") as GetPdfDocument }
}

export async function loadPdfjs(): Promise<{ getDocument: GetPdfDocument }> {
  const g = globalThis as typeof globalThis & { pdfjsWorker?: unknown }
  if (!g.pdfjsWorker) {
    // @ts-expect-error pdf.js worker module has no declaration file.
    g.pdfjsWorker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs")
  }
  return pdfjsFrom(await import("pdfjs-dist/legacy/build/pdf.mjs"))
}
