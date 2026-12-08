import { readFileSync } from "node:fs";
import { at, isObject } from "../src/shape.ts";
import { scoreOf } from "./mutation-score.ts";

const REPORT = "reports/mutation/mutation.json";

const minimumScore = new Map([
  ["src/kroger.ts", 90],
  ["src/requests.ts", 90],
  ["src/select.ts", 90],
  ["src/marks.ts", 90],
  ["src/shape.ts", 90],
  ["src/state.ts", 90],
  ["src/messages.ts", 90],
  ["src/run.ts", 90],
  ["src/step.ts", 90],
  ["src/verdicts.ts", 90],
  ["src/transport.ts", 90],
  ["scripts/mutation-score.ts", 90],
  ["scripts/tla-comments.ts", 90],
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
