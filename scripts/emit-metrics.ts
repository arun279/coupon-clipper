import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { sep } from "node:path";
import { summarizeCoverage, summarizeMutation } from "./scorecard.ts";

const kind = process.argv[2];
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
    kind === "coverage" ? summarizeCoverage(raw, `${process.cwd()}${sep}`) : summarizeMutation(raw);
  if (summary !== undefined) {
    const payload = JSON.stringify(summary);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `summary=${payload}\n`);
    } else {
      process.stdout.write(`${payload}\n`);
    }
  }
}
