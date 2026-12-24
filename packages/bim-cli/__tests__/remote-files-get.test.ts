/** @jest-environment node */
import { payloadDigest } from "@permitzip/bim-kernel";
import type { MutinyIo } from "../src/cli";
import { parseFlags } from "../src/options";
import { remoteFiles } from "../src/remote-files";

const id = "00000000-0000-4000-8000-000000000001";
const item = { id, name: "House.ifc", sizeBytes: 5, category: "ifc" };

async function get(reply: { readonly length: number; readonly bytes: string }, args: readonly string[] = ["--out", "new.ifc"], free = true) {
  const written: string[] = [];
  const printed: unknown[] = [];
  const asked: string[] = [];
  const fetched = jest.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    asked.push(String(url).split("?")[1] ?? "");
    return asked.length === 1 ? Response.json(item) : new Response(reply.bytes, { headers: { "content-length": String(reply.length) } });
  });
  const io: Pick<MutinyIo, "writeNewFile"> = {
    async writeNewFile(path, bytes) {
      written.push(`${path}: ${new TextDecoder().decode(bytes)}`);
      bytes.fill(0); // A writer may reuse the buffer, so the digest must not come from it afterwards.
      return free;
    },
  };
  try {
    const answer = await remoteFiles("https://example.test", "office", "grant", parseFlags(["get", id, ...args]), io as MutinyIo, (value) => { printed.push(value); });
    return { answer, written, printed, asked };
  } finally { fetched.mockRestore(); }
}

it("saves a whole file and prints its digest", async () => {
  const r = await get({ length: 5, bytes: "whole" });
  expect(r).toMatchObject({ answer: 0, written: ["new.ifc: whole"], printed: [{ ...item, sourceFileDigest: payloadDigest(new TextEncoder().encode("whole")) }] });
});

it("writes nothing when the length is wrong, the file is cut short or no output is named", async () => {
  expect(await get({ length: 4, bytes: "whole" })).toMatchObject({ answer: { message: "Invalid file length." }, written: [] });
  expect(await get({ length: 5, bytes: "cut" })).toMatchObject({ answer: { message: "Incomplete file." }, written: [] });
  expect(await get({ length: 5, bytes: "whole" }, [])).toMatchObject({ answer: { message: "Give --out <new file>." }, written: [], asked: ["metadata"] });
});

it("asks for another path when the file is already there", async () => {
  expect(await get({ length: 5, bytes: "whole" }, undefined, false)).toMatchObject({ answer: { message: "Choose a new output path." }, printed: [] });
});
