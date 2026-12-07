import { readFileSync } from "node:fs";
import { at, isObject } from "../src/shape.ts";

const REPORT = "reports/mutation/mutation.json";

const minimumScore = new Map([
  ["src/kroger.ts", 90],
  ["src/requests.ts", 90],
  ["src/select.ts", 90],
  ["src/marks.ts", 90],
  ["src/shape.ts", 90],
  ["src/transport.ts", 80],
]);

type Verdict = "detected" | "missed" | "ignored";

const verdictOf = (mutant: unknown): Verdict | undefined => {
  const status = at(mutant, "status");
  const reason = at(mutant, "statusReason");
  const said = (prefix: string) => typeof reason === "string" && reason.startsWith(prefix);
  if (status === "Killed") {
    return said("Test timed out") ? "missed" : "detected";
  }
  if (status === "Timeout") {
    return said("Hit limit reached") ? "detected" : "missed";
  }
  if (status === "Survived" || status === "NoCoverage") {
    return "missed";
  }
  return typeof status === "string" ? "ignored" : undefined;
};

const verdictsOf = (file: unknown): Verdict[] | undefined => {
  const mutants = at(file, "mutants");
  if (!Array.isArray(mutants)) {
    return undefined;
  }
  const verdicts = mutants.map(verdictOf);
  return verdicts.every((verdict) => verdict !== undefined) ? verdicts : undefined;
};

const report: unknown = JSON.parse(readFileSync(REPORT, "utf8"));
const files = at(report, "files");
if (!isObject(files)) {
  throw new Error(`${REPORT} has no files`);
}

const problems = Object.entries(files).flatMap(([path, file]: [string, unknown]) => {
  const minimum = minimumScore.get(path);
  const verdicts = verdictsOf(file);
  if (minimum === undefined) {
    return [`${path}: no mutation threshold; add one to scripts/check-mutation.ts`];
  }
  if (verdicts === undefined) {
    return [`${path}: the report lists no mutant statuses`];
  }
  const detected = verdicts.filter((verdict) => verdict === "detected").length;
  const counted = detected + verdicts.filter((verdict) => verdict === "missed").length;
  const score = counted === 0 ? 100 : (100 * detected) / counted;
  process.stdout.write(`${path}: ${score.toFixed(2)}% (minimum ${String(minimum)}%)\n`);
  return score < minimum
    ? [`${path}: mutation score ${score.toFixed(2)}% is below ${String(minimum)}%`]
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
