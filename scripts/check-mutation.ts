import { readFileSync } from "node:fs";
import { at, isObject } from "../src/shape.ts";
import { scoreOf } from "./mutation-score.ts";
import { MUTATION_MINIMUM } from "./thresholds.ts";

const REPORT = "reports/mutation/mutation.json";

const minimumScore = new Map([
  ["src/kroger.ts", MUTATION_MINIMUM],
  ["src/marks.ts", MUTATION_MINIMUM],
  ["src/shape.ts", MUTATION_MINIMUM],
  ["src/state.ts", MUTATION_MINIMUM],
  ["src/messages.ts", MUTATION_MINIMUM],
  ["src/transport.ts", MUTATION_MINIMUM],
  ["scripts/mutation-score.ts", MUTATION_MINIMUM],
  ["scripts/comment-counters.ts", MUTATION_MINIMUM],
  ["scripts/tlc-verdict.ts", MUTATION_MINIMUM],
  ["scripts/scorecard.ts", MUTATION_MINIMUM],
]);

const report: unknown = JSON.parse(readFileSync(REPORT, "utf8"));
const files = at(report, "files");
if (!isObject(files)) {
  throw new Error(`${REPORT} has no files`);
}

const problems = Object.entries(files).flatMap(([path, file]: [string, unknown]) => {
  const minimum = minimumScore.get(path);
  const mutants = at(file, "mutants");
  const result = Array.isArray(mutants) ? scoreOf(mutants) : undefined;
  if (minimum === undefined) {
    return [`${path}: no mutation threshold; add one to scripts/check-mutation.ts`];
  }
  if (result === undefined) {
    return [`${path}: the report has a mutant with no known status`];
  }
  const { score, alsoMissed } = result;
  process.stdout.write(`${path}: ${score.toFixed(2)}% (minimum ${String(minimum)}%)\n`);
  return score < minimum
    ? [
        `${path}: mutation score ${score.toFixed(2)}% is below ${String(minimum)}%`,
        ...alsoMissed.map((mutant) => `${path}:${mutant}, missed`),
      ]
    : [];
});

const missing = [...minimumScore.keys()].filter((path) => !(path in files));

if (problems.length > 0 || missing.length > 0) {
  process.stderr.write(
    [...problems, ...missing.map((path) => `${path}: missing from the mutation report`)]
      .map((line) => `${line}\n`)
      .join(""),
  );
  process.exitCode = 1;
}
