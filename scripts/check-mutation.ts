import { readFileSync } from "node:fs";
import { at, isObject } from "../src/shape.ts";
import { scoreOf } from "./mutation-score.ts";
import { floorPct } from "./scorecard.ts";
import { MUTATION_MINIMUM } from "./thresholds.ts";

const REPORT = "reports/mutation/mutation.json";

const MUTATED_FILES = new Set([
  "src/kroger.ts",
  "src/marks.ts",
  "src/shape.ts",
  "src/state.ts",
  "src/messages.ts",
  "src/transport.ts",
  "src/verdicts.ts",
  "src/run.ts",
  "src/worker.ts",
  "src/view.ts",
  "src/popup.ts",
  "src/popup-render.ts",
  "src/background.ts",
  "src/popup-page.ts",
  "scripts/mutation-score.ts",
  "scripts/comment-counters.ts",
  "scripts/tlc-verdict.ts",
  "scripts/scorecard.ts",
  "scripts/size-budget.ts",
  "scripts/architecture.ts",
  "scripts/trace-format.ts",
  "scripts/zip.ts",
]);

const report: unknown = JSON.parse(readFileSync(REPORT, "utf8"));
const files = at(report, "files");
if (!isObject(files)) {
  throw new Error(`${REPORT} has no files`);
}

const problems = Object.entries(files).flatMap(([path, file]: [string, unknown]) => {
  const mutants = at(file, "mutants");
  const result = Array.isArray(mutants) ? scoreOf(mutants) : undefined;
  if (!MUTATED_FILES.has(path)) {
    return [`${path}: no mutation threshold; add one to scripts/check-mutation.ts`];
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
