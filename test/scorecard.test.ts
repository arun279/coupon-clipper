import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  formatScorecard,
  measureSerializedBytes,
  parseMetricFloor,
  summarizeCoverage,
  summarizeMutation,
} from "../scripts/scorecard.ts";
import { worstCaseState } from "../scripts/state-fixture.ts";
import {
  COVERAGE_MINIMUM,
  MUTATION_MINIMUM,
  WORST_CASE_STATE_LIMIT,
} from "../scripts/thresholds.ts";

describe("measureSerializedBytes", () => {
  it("returns byte length when parseState accepts the state identically and undefined when damaged", () => {
    const state = worstCaseState();
    expect(measureSerializedBytes(state)).toBe(Buffer.byteLength(JSON.stringify(state)));
    expect(measureSerializedBytes({ ...state, schema: 2 })).toBeUndefined();
  });
});

describe("summarizeCoverage", () => {
  const full = {
    statements: { pct: 100 },
    branches: { pct: 100 },
    functions: { pct: 100 },
    lines: { pct: 100 },
  };

  it("finds the lowest coverage percentage across all files and strips the root prefix", () => {
    const summary = {
      total: {
        statements: { pct: 50 },
        branches: { pct: 50 },
        functions: { pct: 50 },
        lines: { pct: 50 },
      },
      "/repo/src/a.ts": full,
      "/repo/src/b.ts": { ...full, branches: { pct: 95.5 } },
      "/other/c.ts": { ...full, lines: { pct: 98 } },
    };
    expect(summarizeCoverage(summary, "/repo/")).toEqual({
      files: 3,
      lowestPct: 95.5,
      lowestFile: "src/b.ts",
    });
    expect(
      summarizeCoverage({ "/repo/src/a.ts": { ...full, statements: { pct: 0 } } }, ""),
    ).toEqual({
      files: 1,
      lowestPct: 0,
      lowestFile: "/repo/src/a.ts",
    });
    expect(summarizeCoverage({ "/repo/src/a.ts": full, "/repo/src/b.ts": full }, "/repo/")).toEqual(
      {
        files: 2,
        lowestPct: 100,
        lowestFile: "src/a.ts",
      },
    );
    expect(
      summarizeCoverage({ "/repo/src/a.ts": { ...full, functions: { pct: 100 } } }, "/other/"),
    ).toEqual({
      files: 1,
      lowestPct: 100,
      lowestFile: "/repo/src/a.ts",
    });
  });

  it("rejects non-objects, empty summaries, and malformed or out-of-range percentages", () => {
    expect(summarizeCoverage(null, "/repo/")).toBeUndefined();
    expect(summarizeCoverage({}, "/repo/")).toBeUndefined();
    expect(summarizeCoverage({ total: full }, "/repo/")).toBeUndefined();
    expect(
      summarizeCoverage({ "src/a.ts": { ...full, statements: { pct: -1 } } }, ""),
    ).toBeUndefined();
    expect(
      summarizeCoverage({ "src/a.ts": { ...full, branches: { pct: 101 } } }, ""),
    ).toBeUndefined();
    expect(
      summarizeCoverage({ "src/a.ts": { ...full, functions: { pct: Number.NaN } } }, ""),
    ).toBeUndefined();
    expect(
      summarizeCoverage({ "src/a.ts": { ...full, lines: { pct: "100" } } }, ""),
    ).toBeUndefined();
  });
});

describe("summarizeMutation", () => {
  const mutant = (status: string) => ({
    status,
    mutatorName: "BooleanLiteral",
    location: { start: { line: 1, column: 1 } },
  });

  it("finds the lowest per-file mutation score across the Stryker report", () => {
    const report = {
      files: {
        "src/a.ts": { mutants: [mutant("Killed"), mutant("Killed")] },
        "src/b.ts": { mutants: [mutant("Killed"), mutant("Killed"), mutant("Survived")] },
        "src/c.ts": { mutants: [mutant("Killed"), mutant("Killed")] },
      },
    };
    const result = summarizeMutation(report);
    expect(result?.files).toBe(3);
    expect(result?.lowestFile).toBe("src/b.ts");
    expect(result?.lowestPct).toBeCloseTo((2 / 3) * 100, 5);
    expect(
      summarizeMutation({
        files: {
          "src/a.ts": { mutants: [mutant("Killed")] },
          "src/b.ts": { mutants: [mutant("Killed")] },
        },
      }),
    ).toEqual({ files: 2, lowestPct: 100, lowestFile: "src/a.ts" });
  });

  it("rejects missing files, empty reports, non-array mutants, or unknown mutant statuses", () => {
    expect(summarizeMutation(null)).toBeUndefined();
    expect(summarizeMutation({ files: {} })).toBeUndefined();
    expect(summarizeMutation({ files: { "src/a.ts": { mutants: "bad" } } })).toBeUndefined();
    expect(
      summarizeMutation({ files: { "src/a.ts": { mutants: [mutant("Unknown")] } } }),
    ).toBeUndefined();
  });
});

describe("parseMetricFloor", () => {
  it("parses valid JSON summaries and rejects invalid inputs", () => {
    const valid = { files: 10, lowestPct: 92.86, lowestFile: "scripts/tlc-verdict.ts" };
    expect(parseMetricFloor(JSON.stringify(valid))).toEqual(valid);
    expect(parseMetricFloor("")).toBeUndefined();
    expect(parseMetricFloor("   ")).toBeUndefined();
    expect(parseMetricFloor("{broken")).toBeUndefined();
    expect(parseMetricFloor(JSON.stringify({ ...valid, files: 0 }))).toBeUndefined();
    expect(parseMetricFloor(JSON.stringify({ ...valid, files: 1.5 }))).toBeUndefined();
    expect(parseMetricFloor(JSON.stringify({ ...valid, lowestPct: 101 }))).toBeUndefined();
    expect(parseMetricFloor(JSON.stringify({ ...valid, lowestFile: "" }))).toBeUndefined();
    expect(parseMetricFloor(JSON.stringify({ ...valid, lowestFile: 42 }))).toBeUndefined();
  });
});

describe("formatScorecard", () => {
  const passing = {
    sha: "89ae88b1234567890",
    gatesResult: "success",
    mutationResult: "success",
    securityResult: "success",
    modelResult: "success",
    coverage: { files: 10, lowestPct: COVERAGE_MINIMUM, lowestFile: "src/state.ts" },
    mutation: { files: 10, lowestPct: MUTATION_MINIMUM, lowestFile: "scripts/tlc-verdict.ts" },
    worstCaseStateBytes: WORST_CASE_STATE_LIMIT - 1,
  };

  it("renders a passing table and ok=true when every gate meets its hard limit", () => {
    const report = formatScorecard(passing);
    expect(report.ok).toBe(true);
    expect(report.body).toBe(
      [
        "Gated scorecard for 89ae88b (PR merge commit)",
        "",
        "| Gate | Measured | Limit | Status |",
        "| --- | --- | --- | --- |",
        "| Vitest coverage | 100.00% min (src/state.ts, 10 files) | 100% per file | pass |",
        "| Stryker mutation | 90.00% min (scripts/tlc-verdict.ts, 10 files) | >= 90% per file | pass |",
        "| Stored state worst-case | 999 B | < 1000 B | pass |",
        "| TLA+ formal model | all configs, properties, actions | 100% pass, 0 unfired | pass |",
        "| Security | 0 findings | 0 findings | pass |",
        "",
      ].join("\n"),
    );
  });

  it("returns ok=false and FAIL when a job fails even if its metric meets the limit", () => {
    const failedGates = formatScorecard({ ...passing, gatesResult: "failure" });
    expect(failedGates.ok).toBe(false);
    expect(failedGates.body).toContain(
      "| Vitest coverage | 100.00% min (src/state.ts, 10 files) | 100% per file | FAIL |",
    );
    expect(failedGates.body).toContain("| Stored state worst-case | 999 B | < 1000 B | pass |");

    const failedMutation = formatScorecard({ ...passing, mutationResult: "failure" });
    expect(failedMutation.ok).toBe(false);
    expect(failedMutation.body).toContain(
      "| Stryker mutation | 90.00% min (scripts/tlc-verdict.ts, 10 files) | >= 90% per file | FAIL |",
    );
  });

  it("returns ok=false when metrics are missing even if upstream jobs succeeded", () => {
    const missingCoverage = formatScorecard({ ...passing, coverage: undefined });
    expect(missingCoverage.ok).toBe(false);
    expect(missingCoverage.body).toContain("| Vitest coverage | n/a | 100% per file | FAIL |");

    const missingMutation = formatScorecard({ ...passing, mutation: undefined });
    expect(missingMutation.ok).toBe(false);
    expect(missingMutation.body).toContain("| Stryker mutation | n/a | >= 90% per file | FAIL |");

    const invalidState = formatScorecard({ ...passing, worstCaseStateBytes: undefined });
    expect(invalidState.ok).toBe(false);
    expect(invalidState.body).toContain("| Stored state worst-case | invalid | < 1000 B | FAIL |");
  });

  it("floors percentages below the threshold, escapes pipes, and marks failing gates FAIL", () => {
    const report = formatScorecard({
      ...passing,
      coverage: { files: 10, lowestPct: 99.996, lowestFile: "src/a|b.ts" },
      mutation: { files: 10, lowestPct: 89.996, lowestFile: "scripts/x|y.ts" },
      worstCaseStateBytes: WORST_CASE_STATE_LIMIT,
      modelResult: "failure",
      securityResult: "failure",
    });
    expect(report.ok).toBe(false);
    expect(report.body).toContain(
      "| Vitest coverage | 99.99% min (src/a\\|b.ts, 10 files) | 100% per file | FAIL |",
    );
    expect(report.body).toContain(
      "| Stryker mutation | 89.99% min (scripts/x\\|y.ts, 10 files) | >= 90% per file | FAIL |",
    );
    expect(report.body).toContain("| Stored state worst-case | 1000 B | < 1000 B | FAIL |");
    expect(report.body).toContain("| TLA+ formal model | failure | 100% pass, 0 unfired | FAIL |");
    expect(report.body).toContain("| Security | failure | 0 findings | FAIL |");
  });
});

describe("check-job-results.sh", () => {
  const runResults = (args: readonly string[]) =>
    spawnSync(resolve("scripts", "check-job-results.sh"), args, { encoding: "utf8" }).status;

  it("exits 0 only when given one or more arguments that are all success", () => {
    expect(runResults(["success", "success", "success", "success"])).toBe(0);
    expect(runResults([])).toBe(1);
    expect(runResults(["success", "failure", "success"])).toBe(1);
    expect(runResults(["success", "skipped"])).toBe(1);
    expect(runResults(["cancelled"])).toBe(1);
    expect(runResults(["success", ""])).toBe(1);
  });
});
