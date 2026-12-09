import { defineConfig } from "vitest/config";
import { COVERAGE_MINIMUM } from "./scripts/thresholds.ts";

const timeLimit =
  process.env.STRYKER_MUTATOR_WORKER === undefined
    ? process.env.FUZZ === "release"
      ? 120_000
      : 5000
    : 0;

const fullCoverage = {
  statements: COVERAGE_MINIMUM,
  branches: COVERAGE_MINIMUM,
  functions: COVERAGE_MINIMUM,
  lines: COVERAGE_MINIMUM,
};

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    testTimeout: timeLimit,
    hookTimeout: timeLimit,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary"],
      include: [
        "src/**/*.ts",
        "site/version.ts",
        "scripts/mutation-score.ts",
        "scripts/comment-counters.ts",
        "scripts/tlc-verdict.ts",
        "scripts/scorecard.ts",
        "scripts/size-budget.ts",
        "scripts/architecture.ts",
        "scripts/trace-format.ts",
        "scripts/zip.ts",
      ],
      thresholds: { perFile: true, ...fullCoverage },
    },
  },
});
