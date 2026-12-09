import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { sep } from "node:path";
import { collectBundleSizes } from "./check-size.ts";
import { expectedMutatedFiles } from "./mutation-groups.ts";
import {
  mergeMetricFloors,
  parseMetricFloor,
  summarizeBundle,
  summarizeCoverage,
  summarizeMutation,
} from "./scorecard.ts";
import { evaluateSizeBudgets, parseSizeBudgets } from "./size-budget.ts";

const writeOutput = (payload: string) => {
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `summary=${payload}\n`);
  } else {
    process.stdout.write(`${payload}\n`);
  }
};

const kind = process.argv[2];

if (kind === "bundle") {
  if (existsSync(".size-limit.json") && existsSync("coupon-clipper.zip")) {
    const budgets = parseSizeBudgets(JSON.parse(readFileSync(".size-limit.json", "utf8")));
    if (budgets !== undefined) {
      const summary = summarizeBundle(evaluateSizeBudgets(budgets, collectBundleSizes()));
      if (summary !== undefined) {
        writeOutput(JSON.stringify(summary));
      }
    }
  }
} else if (kind === "mutation-merge") {
  const results = [process.env.ENGINE_RESULT, process.env.UI_RESULT, process.env.SCRIPTS_RESULT];
  const merged = mergeMetricFloors(
    [
      parseMetricFloor(process.env.ENGINE_JSON ?? ""),
      parseMetricFloor(process.env.UI_JSON ?? ""),
      parseMetricFloor(process.env.SCRIPTS_JSON ?? ""),
    ],
    expectedMutatedFiles().size,
  );
  if (merged !== undefined) {
    writeOutput(JSON.stringify(merged));
  }
  if (!results.every((value) => value === "success") || merged === undefined) {
    process.exitCode = 1;
  }
} else {
  const reportPath =
    kind === "coverage"
      ? "coverage/coverage-summary.json"
      : kind === "mutation"
        ? "reports/mutation/mutation.json"
        : undefined;
  if (reportPath === undefined) {
    throw new Error(`unknown metric kind: ${kind ?? "missing"}`);
  }
  if (existsSync(reportPath)) {
    const raw: unknown = JSON.parse(readFileSync(reportPath, "utf8"));
    const summary =
      kind === "coverage"
        ? summarizeCoverage(raw, `${process.cwd()}${sep}`)
        : summarizeMutation(raw);
    if (summary !== undefined) {
      writeOutput(JSON.stringify(summary));
    }
  }
}
