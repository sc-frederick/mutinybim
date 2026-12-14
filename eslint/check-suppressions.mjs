// ESLint checks the working tree against its own counts. Also compare them
// with the PR base so regenerating the file can't hide a new violation.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const base = process.argv[2] ?? "origin/main";
const file = "eslint-suppressions.json";
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });

// The PR introducing bulk suppressions has no earlier counts to compare.
if (git("ls-tree", "--name-only", base, "--", file).trim() && existsSync(file)) {
  const previous = JSON.parse(git("show", `${base}:${file}`));
  const current = JSON.parse(readFileSync(file, "utf8"));
  for (const [path, rules] of Object.entries(current)) {
    for (const [rule, { count }] of Object.entries(rules)) {
      const allowed = previous[path]?.[rule]?.count ?? 0;
      if (count > allowed) {
        console.error(`${path}: ${rule} suppressions grew from ${allowed} to ${count}. Fix the new violations.`);
        process.exitCode = 1;
      }
    }
  }
}
