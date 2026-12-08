import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { sep } from "node:path";
import {
  formatScorecard,
  type MetricFloor,
  measureWorstCaseStateBytes,
  parseMetricFloor,
  summarizeCoverage,
  summarizeModel,
  summarizeMutation,
} from "./scorecard.ts";
import { parseExpectations } from "./tlc-verdict.ts";

const readLocalJson = (path: string): unknown =>
  existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;

const expectations = parseExpectations(readLocalJson("model/expectations.json"));
if (expectations === undefined) {
  throw new Error("model/expectations.json must be an object mapping config names to strings");
}

const resolveFloor = (envRaw: string | undefined, localFallback: () => MetricFloor | undefined) =>
  envRaw !== undefined ? parseMetricFloor(envRaw) : localFallback();

const headSha =
  process.env.HEAD_SHA || execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();

const coverage = resolveFloor(process.env.COVERAGE_JSON, () =>
  summarizeCoverage(readLocalJson("coverage/coverage-summary.json"), `${process.cwd()}${sep}`),
);
const mutation = resolveFloor(process.env.MUTATION_JSON, () =>
  summarizeMutation(readLocalJson("reports/mutation/mutation.json")),
);

const report = formatScorecard({
  sha: headSha,
  gatesResult: process.env.GATES_RESULT ?? (coverage === undefined ? "missing" : "success"),
  mutationResult: process.env.MUTATION_RESULT ?? (mutation === undefined ? "missing" : "success"),
  securityResult: process.env.SECURITY_RESULT ?? "not run",
  modelResult: process.env.MODEL_RESULT ?? "not run",
  coverage,
  mutation,
  worstCaseStateBytes: measureWorstCaseStateBytes(),
  model: summarizeModel(expectations, readFileSync("model/Clipper.tla", "utf8")),
});

if (process.env.OUTPUT_FILE) {
  writeFileSync(process.env.OUTPUT_FILE, report);
} else {
  process.stdout.write(report);
}
