import { spawnSync } from "node:child_process";
import { isMutationGroup, MUTATION_GROUPS } from "./mutation-groups.ts";

const group = process.env.MUTATION_GROUP;
if (!isMutationGroup(group)) {
  throw new Error(`unknown MUTATION_GROUP: ${group ?? "missing"}`);
}

const args = [
  "exec",
  "stryker",
  "run",
  "--incremental",
  "--incrementalFile",
  `reports/stryker-${group}.json`,
  "--mutate",
  MUTATION_GROUPS[group].join(","),
];

if (process.env.GITHUB_EVENT_NAME === "push") {
  args.push("--force");
}

const result = spawnSync("pnpm", args, { stdio: "inherit" });
process.exit(result.status ?? 1);
