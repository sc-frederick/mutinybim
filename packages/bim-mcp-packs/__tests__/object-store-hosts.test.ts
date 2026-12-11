/**
 * @jest-environment node
 */
// The local tool hosts' file stores run on any ObjectStore (#824): the same
// code keeps printed PDFs, project files, pictures, cut sheets and drawing sets
// on disk for a local server or in memory or a bucket for a host.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { memoryObjectStore } from "@permitzip/bim-object-store";
import { localRenderToolsHost, storeDrawingSetToolsHost, storeProjectFile } from "../src/drawings/local";
import { storeCutSheets } from "../src/library/local";
import { storeSheetImages, storeSheetPdfStore } from "../src/views/local";

const bytes = (text: string) => new TextEncoder().encode(text);
const extra = {} as never;
const link = (key: string) => ({ downloadUrl: `https://files.test/${key}`, expiresInSeconds: 300 });

let dir = "";
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "packs-object-store-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("a printed PDF is stored once, and a second print to the same path says so", async () => {
  const store = memoryObjectStore();
  const save = storeSheetPdfStore(store, link);
  expect(await save(extra, "p", "views/plan.pdf", bytes("%PDF one"))).toEqual(link("views/plan.pdf"));
  await expect(save(extra, "p", "views/plan.pdf", bytes("%PDF two"))).rejects.toThrow('"views/plan.pdf" is already stored');
  await expect(save(extra, "p", "../escape.pdf", bytes("%PDF"))).rejects.toThrow("is outside the output folder");
  expect(new TextDecoder().decode((await store.getBytes("views/plan.pdf")) ?? new Uint8Array())).toBe("%PDF one");
});

test("a project file is written once and a retry reports it was there", async () => {
  const save = storeProjectFile(memoryObjectStore(), link);
  expect(await save(extra, "p", "kept/a.png", bytes("png"), "image/png")).toEqual({ existed: false, ...link("kept/a.png") });
  expect(await save(extra, "p", "kept/a.png", bytes("other"), "image/png")).toEqual({ existed: true, ...link("kept/a.png") });
});

test("sheet pictures load by file id, and a missing or outside one says which", async () => {
  const store = memoryObjectStore();
  await store.put("logo.png", bytes("png"));
  const images = storeSheetImages(store)(extra, "p");
  expect(await images.load("logo.png")).toEqual(bytes("png"));
  await expect(images.load("nothing.png")).rejects.toThrow('No picture "nothing.png" is stored here.');
  await expect(images.load("../secret.png")).rejects.toThrow("isn't a picture in this folder");
});

test("cut sheets are read from the project's folder first, then the top, and only as PDFs", async () => {
  const store = memoryObjectStore();
  await store.put("p/rtu.pdf", bytes("project copy"));
  await store.put("rtu.pdf", bytes("shared copy"));
  await store.put("fan.pdf", bytes("fan"));
  const read = storeCutSheets(store);
  expect(new TextDecoder().decode((await read(extra, "p", { fileId: "rtu.pdf" })).bytes)).toBe("project copy");
  expect(await read(extra, "p", { fileId: "fan.pdf" })).toEqual({ fileName: "fan.pdf", fileId: "fan.pdf", bytes: bytes("fan") });
  await expect(read(extra, "p", { fileId: "fan.txt" })).rejects.toThrow("fan.txt isn't a PDF");
  await expect(read(extra, "p", { fileId: "missing.pdf" })).rejects.toThrow('No cut sheet "missing.pdf"');
  await expect(read(extra, "p", { fileId: "../../etc/x.pdf" })).rejects.toThrow("isn't a file in the cut sheets folder");
  await expect(read(extra, "p", { fileUrl: "https://example.test/x.pdf" })).rejects.toThrow("not from links");
});

test("a drawing-set host on one store keeps sets under sets/ and pictures under images/", async () => {
  const store = memoryObjectStore();
  await store.put("images/stamp.png", bytes("stamp"));
  const host = storeDrawingSetToolsHost(store, link);
  const files = host.setFiles(extra, "p");
  expect(await files.put("projects/p/x.pdf", bytes("%PDF"), "application/pdf")).toEqual({ existed: false, ...link("projects/p/x.pdf") });
  expect(await store.head("sets/projects/p/x.pdf")).not.toBeNull();
  expect(await host.sheetImages(extra, "p").load("stamp.png")).toEqual(bytes("stamp"));
});

test("a local render host still writes under its folder and links file URLs there", async () => {
  const host = localRenderToolsHost(dir);
  const printed = await host.storeSheetPdf(extra, "p", "a/plan.pdf", bytes("%PDF plan"));
  expect(printed.downloadUrl).toBe(pathToFileURL(path.join(dir, "printed", "a", "plan.pdf")).href);
  expect(await readFile(path.join(dir, "printed", "a", "plan.pdf"), "utf8")).toBe("%PDF plan");
  const kept = await host.storeProjectFile(extra, "p", "b/pic.png", bytes("png"), "image/png");
  expect(kept).toEqual({ existed: false, downloadUrl: pathToFileURL(path.join(dir, "files", "b", "pic.png")).href, expiresInSeconds: 86_400 });
});
