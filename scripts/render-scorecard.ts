import { appendFileSync, writeFileSync } from "node:fs";
import {
  formatScorecard,
  measureSerializedBytes,
  parseBrowserSummary,
  parseBundleSummary,
  parseMetricFloor,
} from "./scorecard.ts";
import { worstCaseState } from "./state-fixture.ts";

const report = formatScorecard({
  sha: process.env.HEAD_SHA ?? "unknown",
  gatesResult: process.env.GATES_RESULT ?? "missing",
  mutationResult: process.env.MUTATION_RESULT ?? "missing",
  securityResult: process.env.SECURITY_RESULT ?? "missing",
  modelResult: process.env.MODEL_RESULT ?? "missing",
  browserResult: process.env.BROWSER_RESULT ?? "missing",
  coverage: parseMetricFloor(process.env.COVERAGE_JSON ?? ""),
  mutation: parseMetricFloor(process.env.MUTATION_JSON ?? ""),
  bundle: parseBundleSummary(process.env.BUNDLE_JSON ?? ""),
  browser: parseBrowserSummary(process.env.BROWSER_JSON ?? ""),
  worstCaseStateBytes: measureSerializedBytes(worstCaseState()),
});

if (process.env.OUTPUT_FILE) {
  writeFileSync(process.env.OUTPUT_FILE, report.body);
} else {
  process.stdout.write(report.body);
}

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `status=${report.ok ? "success" : "failure"}\n`);
}
