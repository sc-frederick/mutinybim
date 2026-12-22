/** @jest-environment node */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sharedRunner } from "../shared-runner.js";

it("publishes one complete runner for simultaneous suites and retries a failed build", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "shared-runner-"));
  try {
    await expect(sharedRunner(folder, async () => { throw new Error("build failed"); })).rejects.toThrow("build failed");
    const build = jest.fn(async dir => {
      await Promise.resolve();
      fs.writeFileSync(path.join(dir, "script-child.cjs"), "complete");
    });
    const [first, second] = await Promise.all([sharedRunner(folder, build), sharedRunner(folder, build)]);
    expect(first).toEqual(second);
    expect(fs.readFileSync(first.child, "utf8")).toBe("complete");
    expect(build).toHaveBeenCalledTimes(1);
    expect(fs.readdirSync(folder)).toEqual(["script-runner"]);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});
