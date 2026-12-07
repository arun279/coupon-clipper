import { spawnSync } from "node:child_process";
import { globSync, renameSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { shards } from "./mutation-shards.ts";

const REPORTS = "reports/mutation";

const chosen = process.argv.slice(2);
const picked = shards.filter(({ name }) => chosen.length === 0 || chosen.includes(name));
if (picked.length === 0) {
  throw new Error(`no mutation shard is named ${chosen.join(", ")}`);
}

const ownTests = (file: string) => {
  const name = basename(file, ".ts");
  const tests = globSync([`test/${name}.test.ts`, `test/${name}.*.test.ts`]).sort();
  if (tests.length === 0) {
    throw new Error(`${file} has no test file of its own, such as test/${name}.test.ts`);
  }
  return tests.join(",");
};

rmSync(REPORTS, { recursive: true, force: true });
for (const { name, targets } of picked) {
  for (const target of targets) {
    const file = target.split(":")[0] ?? target;
    const label = `${name}-${basename(file, ".ts")}`;
    const run = spawnSync(
      "pnpm",
      [
        ...["exec", "stryker", "run", "--mutate", target, "--testFiles", ownTests(file)],
        ...["--incremental", "--incrementalFile", `reports/stryker-incremental/${label}.json`],
        ...(process.env.FORCE === "yes" ? ["--force"] : []),
      ],
      { stdio: "inherit" },
    );
    if (run.status !== 0) {
      throw new Error(`mutation testing of ${target} failed`);
    }
    renameSync(`${REPORTS}/mutation.json`, `${REPORTS}/${label}.json`);
  }
}
