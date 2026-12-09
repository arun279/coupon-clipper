import { readFileSync } from "node:fs";
import { at, isObject } from "../src/shape.ts";
import { expectedMutatedFiles, isMutationGroup } from "./mutation-groups.ts";
import { scoreOf } from "./mutation-score.ts";
import { floorPct } from "./scorecard.ts";
import { MUTATION_MINIMUM } from "./thresholds.ts";

const REPORT = "reports/mutation/mutation.json";
const groupEnv = process.env.MUTATION_GROUP;
if (groupEnv !== undefined && groupEnv !== "" && !isMutationGroup(groupEnv)) {
  throw new Error(`unknown MUTATION_GROUP: ${groupEnv}`);
}
const MUTATED_FILES = expectedMutatedFiles(
  groupEnv === undefined || groupEnv === "" ? undefined : groupEnv,
);

const report: unknown = JSON.parse(readFileSync(REPORT, "utf8"));
const files = at(report, "files");
if (!isObject(files)) {
  throw new Error(`${REPORT} has no files`);
}

const problems = Object.entries(files).flatMap(([path, file]: [string, unknown]) => {
  const mutants = at(file, "mutants");
  const result = Array.isArray(mutants) ? scoreOf(mutants) : undefined;
  if (!MUTATED_FILES.has(path)) {
    return [`${path}: no mutation threshold; add one to scripts/mutation-groups.ts`];
  }
  if (result === undefined) {
    return [`${path}: the report has a mutant with no known status`];
  }
  const { score, alsoMissed } = result;
  const shown = floorPct(score);
  process.stdout.write(`${path}: ${shown}% (minimum ${String(MUTATION_MINIMUM)}%)\n`);
  return score < MUTATION_MINIMUM
    ? [
        `${path}: mutation score ${shown}% is below ${String(MUTATION_MINIMUM)}%`,
        ...alsoMissed.map((mutant) => `${path}:${mutant}, missed`),
      ]
    : [];
});

const missing = [...MUTATED_FILES].filter((path) => !(path in files));

if (problems.length > 0 || missing.length > 0) {
  process.stderr.write(
    [...problems, ...missing.map((path) => `${path}: missing from the mutation report`)]
      .map((line) => `${line}\n`)
      .join(""),
  );
  process.exitCode = 1;
}
