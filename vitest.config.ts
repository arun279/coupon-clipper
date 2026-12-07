import { defineConfig } from "vitest/config";

const fullCoverage = { statements: 100, branches: 100, functions: 100, lines: 100 };

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    testTimeout: process.env.FUZZ === "release" ? 120_000 : 5000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      thresholds: {
        "src/kroger.ts": fullCoverage,
        "src/transport.ts": fullCoverage,
        "src/shape.ts": fullCoverage,
        "src/state.ts": fullCoverage,
        "src/messages.ts": fullCoverage,
        "src/marks.ts": fullCoverage,
        "src/run.ts": fullCoverage,
        "src/view.ts": fullCoverage,
        "src/popup.ts": fullCoverage,
      },
    },
  },
});
