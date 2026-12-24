/**
 * @jest-environment node
 *
 * A script can print to the script process's stdout, so any line there can be
 * JSON that isn't a result. Such a line ends the run in words. Fails on the
 * code before: it read fields off the line unchecked, and threw in the process
 * that supervises the run.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCRIPT_RUNNER_CAPS } from "../src/protocol";
import { superviseRun } from "../src/supervisor";

const dir = mkdtempSync(join(tmpdir(), "mutinybim-child-lines-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

/** Runs a stand-in script process that says it is ready, then prints `line`. */
function printing(line: string) {
  const childFile = join(dir, `child-${Math.random().toString(36).slice(2)}.cjs`);
  writeFileSync(childFile, `console.log(JSON.stringify({ ready: true, heapLimitMb: 1 }));\nprocess.stdin.on("data", () => {}).on("end", () => console.log(${JSON.stringify(line)}));\n`);
  return superviseRun({ source: "", scriptHash: "sha256:test", values: {}, slice: {} }, { nodePath: process.execPath, childFile, limits: SCRIPT_RUNNER_CAPS });
}

it.each(["null", "7", "\"done\"", "[]", "{}", "{\"ok\":true}", "{\"ok\":false}", "{\"ok\":false,\"message\":7}", "{\"ready\":true}", "{\"ok\":\"false\",\"output\":42}", "{\"message\":\"oops\"}", "{\"ready\":false,\"heapLimitMb\":1}", "not json"])("a printed %s stops the run in words", async (line) => {
  expect(await printing(line)).toMatchObject({ ok: false, code: "runner_error", message: "the script process printed something that isn't a result" });
});

it("takes a result, a script's error and a refusal, whatever else they carry", async () => {
  expect(await printing("{\"ok\":true,\"output\":null,\"later\":1}")).toMatchObject({ ok: true, output: null, bytes: 4 });
  expect(await printing("{\"ok\":false,\"message\":\"Line 3: no level\",\"element_ids\":7}")).toMatchObject({ ok: false, code: "script_error", message: "Line 3: no level" });
  expect(await printing("{\"ok\":false,\"message\":\"no\",\"kernel_code\":\"missing\",\"element_ids\":[\"W1\"]}")).toMatchObject({ code: "step_refused", kernel_code: "missing", element_ids: ["W1"] });
});
