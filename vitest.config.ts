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
      include: ["src/**/*.ts", "scripts/mutation-score.ts", "scripts/tla-comments.ts"],
      thresholds: {
        "src/kroger.ts": fullCoverage,
        "src/requests.ts": fullCoverage,
        "src/transport.ts": fullCoverage,
        "src/select.ts": fullCoverage,
        "src/shape.ts": fullCoverage,
        "src/marks.ts": fullCoverage,
        "src/state.ts": fullCoverage,
        "scripts/mutation-score.ts": fullCoverage,
        "scripts/tla-comments.ts": fullCoverage,
      },
    },
  },
});
