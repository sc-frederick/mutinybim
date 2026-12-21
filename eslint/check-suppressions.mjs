// Lint checks the working tree against its own counts. Also compare them
// with the PR base so regenerating a file can't hide a new violation.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const baselines = [
  { file: "eslint-suppressions.json" },
  { file: "typed-lint-suppressions.json", config: ".oxlintrc.json" },
];
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });

function branchBase() {
  try {
    return git("merge-base", "origin/main", "HEAD").trim();
  } catch {
    console.error("Fetch origin/main and its history, or pass a base ref to node eslint/check-suppressions.mjs.");
    process.exit(1);
  }
}

const base = process.argv[2] ?? branchBase();
const atBase = (file) => git("ls-tree", "--name-only", base, "--", file).trim() ? JSON.parse(git("show", `${base}:${file}`)) : undefined;

for (const { file, config } of baselines) {
  const previous = atBase(file);
  // The PR introducing bulk suppressions has no earlier counts to compare.
  if (!previous || !existsSync(file)) continue;
  const enforced = config && atBase(config)?.rules;
  const current = JSON.parse(readFileSync(file, "utf8"));
  for (const [path, rules] of Object.entries(current)) {
    for (const [rule, { count }] of Object.entries(rules)) {
      // Nor does a rule that this PR turns on.
      if (enforced && !(rule in enforced)) continue;
      const allowed = previous[path]?.[rule]?.count ?? 0;
      if (count > allowed) {
        console.error(`${path}: ${rule} suppressions grew from ${allowed} to ${count}. Fix the new violations.`);
        process.exitCode = 1;
      }
    }
  }
}
