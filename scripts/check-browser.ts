import { existsSync, readFileSync, rmSync } from "node:fs";
import { isBrowserSummaryPassing, summarizeBrowser } from "./scorecard.ts";

if (process.argv[2] === "--clean") {
  rmSync("reports/browser", { recursive: true, force: true });
  process.exit(0);
}

const pwPath = "reports/browser/playwright.json";
const fpPath = "reports/browser/footprint.json";

if (!existsSync(pwPath) || !existsSync(fpPath)) {
  process.stderr.write("Missing browser report files in reports/browser/\n");
  process.exit(1);
}

const summary = summarizeBrowser(
  JSON.parse(readFileSync(pwPath, "utf8")),
  JSON.parse(readFileSync(fpPath, "utf8")),
);

if (!isBrowserSummaryPassing(summary)) {
  process.stderr.write(`Browser gate failed: ${JSON.stringify(summary ?? "invalid")}\n`);
  process.exit(1);
}

process.stdout.write(`Browser gate passed: ${JSON.stringify(summary)}\n`);
