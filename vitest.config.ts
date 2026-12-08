import { defineConfig } from "vitest/config";

const timeLimit =
  process.env.STRYKER_MUTATOR_WORKER === undefined
    ? process.env.FUZZ === "release"
      ? 120_000
      : 5000
    : 0;

const fullCoverage = { statements: 100, branches: 100, functions: 100, lines: 100 };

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
        "scripts/mutation-score.ts",
        "scripts/comment-counters.ts",
        "scripts/tlc-verdict.ts",
        "scripts/scorecard.ts",
      ],
      thresholds: { perFile: true, ...fullCoverage },
    },
  },
});
