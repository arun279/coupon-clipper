import { appendFileSync, readFileSync } from "node:fs";
import { sep } from "node:path";
import { summarizeCoverage, summarizeMutation } from "./scorecard.ts";

const kind = process.argv[2];

const summary =
  kind === "coverage"
    ? summarizeCoverage(
        JSON.parse(readFileSync("coverage/coverage-summary.json", "utf8")),
        `${process.cwd()}${sep}`,
      )
    : kind === "mutation"
      ? summarizeMutation(JSON.parse(readFileSync("reports/mutation/mutation.json", "utf8")))
      : undefined;

if (summary === undefined) {
  throw new Error(`unable to summarize ${kind ?? "missing metric kind"}`);
}

const payload = JSON.stringify(summary);
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `summary=${payload}\n`);
} else {
  process.stdout.write(`${payload}\n`);
}
