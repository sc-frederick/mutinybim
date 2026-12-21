/** @jest-environment node */
// @mutinybim-bare-kernel
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

it("allows the initial baseline and decreases but rejects growth per file and rule", () => {
  const cwd = mkdtempSync(join(tmpdir(), "lint-baseline-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const check = (...args: string[]) => spawnSync(process.execPath,
    [resolve("eslint/check-suppressions.mjs"), ...args], { cwd, encoding: "utf8" });
  const save = (counts: Record<string, Record<string, { count: number }>>) =>
    writeFileSync(join(cwd, "eslint-suppressions.json"), JSON.stringify(counts));
  try {
    git("init", "-q");
    git("config", "user.name", "Lint test");
    git("config", "user.email", "lint@example.invalid");
    const empty = git("write-tree");
    save({ "a.ts": { "no-restricted-syntax": { count: 2 } } });
    expect(check(empty).status).toBe(0);
    git("add", "eslint-suppressions.json");
    const base = git("write-tree");
    const start = git("commit-tree", base, "-m", "Initial allowances");
    git("update-ref", "HEAD", start);
    expect(check().stderr).toContain("Fetch origin/main");
    save({});
    git("add", "eslint-suppressions.json");
    const pruned = git("commit-tree", git("write-tree"), "-p", start, "-m", "Prune on main");
    git("update-ref", "refs/remotes/origin/main", pruned);
    save({ "a.ts": { "no-restricted-syntax": { count: 2 } } });
    expect(check(pruned).status).toBe(1);
    // Main can lower its counts after the branch was cut.
    expect(check().status).toBe(0);
    expect(check(base).status).toBe(0);
    save({ "a.ts": { "no-restricted-syntax": { count: 1 } } });
    expect(check(base).status).toBe(0);
    save({
      "a.ts": { "no-restricted-syntax": { count: 3 }, "@typescript-eslint/no-non-null-assertion": { count: 1 } },
      "b.ts": { "no-restricted-syntax": { count: 1 } },
    });
    expect(check().status).toBe(1);
    const result = check(base);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a.ts: no-restricted-syntax suppressions grew from 2 to 3");
    expect(result.stderr).toContain("a.ts: @typescript-eslint/no-non-null-assertion suppressions grew from 0 to 1");
    expect(result.stderr).toContain("b.ts: no-restricted-syntax suppressions grew from 0 to 1");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("compares type-aware allowances too, except for a rule the branch turns on", () => {
  const cwd = mkdtempSync(join(tmpdir(), "typed-baseline-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const save = (rules: string[], counts: Record<string, Record<string, { count: number }>>) => {
    writeFileSync(join(cwd, ".oxlintrc.json"), JSON.stringify({ rules: Object.fromEntries(rules.map((rule) => [rule, "error"])) }));
    writeFileSync(join(cwd, "typed-lint-suppressions.json"), JSON.stringify(counts));
  };
  const check = (base: string) => spawnSync(process.execPath, [resolve("eslint/check-suppressions.mjs"), base], { cwd, encoding: "utf8" });
  try {
    git("init", "-q");
    const empty = git("write-tree");
    save(["unsafe", "fixed"], { "a.ts": { unsafe: { count: 2 } } });
    expect(check(empty).status).toBe(0);
    git("add", ".");
    const base = git("write-tree");
    save(["unsafe", "fixed", "promise"], { "a.ts": { unsafe: { count: 1 }, promise: { count: 5 } } });
    expect(check(base).status).toBe(0);
    // A rule with no allowances left is still enforced.
    save(["unsafe", "fixed"], { "a.ts": { unsafe: { count: 3 }, fixed: { count: 1 } } });
    const result = check(base);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("a.ts: unsafe suppressions grew from 2 to 3");
    expect(result.stderr).toContain("a.ts: fixed suppressions grew from 0 to 1");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
