import { describe, expect, it } from "vitest";
import {
  COVERAGE_MINIMUM,
  formatScorecard,
  MUTATION_MINIMUM,
  measureWorstCaseStateBytes,
  parseMetricFloor,
  summarizeCoverage,
  summarizeModel,
  summarizeMutation,
  WORST_CASE_STATE_LIMIT,
  worstCaseState,
} from "../scripts/scorecard.ts";

describe("measureWorstCaseStateBytes", () => {
  it("measures the largest valid serialized state strictly under 1000 bytes", () => {
    const state = worstCaseState();
    expect(state.sweep).toHaveLength(4);
    expect(state.resweep).toHaveLength(4);
    expect(state.run.stop).toBe(false);
    expect(state.last.seen).toBe(false);
    const bytes = measureWorstCaseStateBytes();
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(state), "utf8"));
    expect(bytes).toBeGreaterThan(800);
    expect(bytes).toBeLessThan(WORST_CASE_STATE_LIMIT);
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
    expect(summarizeCoverage({ "/repo/src/a.ts": { ...full, statements: { pct: 0 } } })).toEqual({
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
    expect(summarizeCoverage(null)).toBeUndefined();
    expect(summarizeCoverage({})).toBeUndefined();
    expect(summarizeCoverage({ total: full })).toBeUndefined();
    expect(summarizeCoverage({ "src/a.ts": { ...full, statements: { pct: -1 } } })).toBeUndefined();
    expect(summarizeCoverage({ "src/a.ts": { ...full, branches: { pct: 101 } } })).toBeUndefined();
    expect(
      summarizeCoverage({ "src/a.ts": { ...full, functions: { pct: Number.NaN } } }),
    ).toBeUndefined();
    expect(summarizeCoverage({ "src/a.ts": { ...full, lines: { pct: "100" } } })).toBeUndefined();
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
    expect(parseMetricFloor(undefined)).toBeUndefined();
    expect(parseMetricFloor("   ")).toBeUndefined();
    expect(parseMetricFloor("{broken")).toBeUndefined();
    expect(parseMetricFloor(JSON.stringify({ ...valid, files: 0 }))).toBeUndefined();
    expect(parseMetricFloor(JSON.stringify({ ...valid, files: 1.5 }))).toBeUndefined();
    expect(parseMetricFloor(JSON.stringify({ ...valid, lowestPct: 101 }))).toBeUndefined();
    expect(parseMetricFloor(JSON.stringify({ ...valid, lowestFile: "" }))).toBeUndefined();
    expect(parseMetricFloor(JSON.stringify({ ...valid, lowestFile: 42 }))).toBeUndefined();
  });
});

describe("summarizeModel", () => {
  it("counts design configs, mutant configs, and defined Clipper properties", () => {
    const expectations = {
      DesignA: "pass",
      DesignB: "pass",
      Mutant_One: "OneRunTab",
      Mutant_Two: "EveryRunEnds",
      Mutant_Three: "GoesQuiet",
    };
    const tla = [
      "---- MODULE Clipper ----",
      "Init == TRUE",
      "-----------------------------------------------------------------------------",
      "OneRunTab == TRUE",
      "EveryRunEnds == TRUE",
    ].join("\n");
    expect(summarizeModel(expectations, tla)).toEqual({
      designConfigs: 2,
      mutantConfigs: 3,
      properties: 2,
    });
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
    model: { designConfigs: 13, mutantConfigs: 47, properties: 24 },
  };

  it("renders a passing table when every gate meets its hard limit", () => {
    const out = formatScorecard(passing);
    expect(out).toBe(
      [
        "Gated scorecard for 89ae88b",
        "",
        "| Gate | Measured | Limit | Status |",
        "| --- | --- | --- | --- |",
        "| Vitest coverage | 100.00% min (src/state.ts, 10 files) | 100% per file | pass |",
        "| Stryker mutation | 90.00% min (scripts/tlc-verdict.ts, 10 files) | >= 90% per file | pass |",
        "| Stored state worst-case | 999 B | < 1000 B | pass |",
        "| TLA+ formal model | 13 design, 47 mutant, 47 control, 24 properties | 100% pass, 0 unfired | pass |",
        "| Security | success | 0 findings | pass |",
        "",
      ].join("\n"),
    );
  });

  it("marks individual rows FAIL when metrics are missing, exceed limits, or upstream jobs fail", () => {
    const failedMetrics = formatScorecard({
      ...passing,
      coverage: { files: 10, lowestPct: 99.9, lowestFile: "src/state.ts" },
      mutation: { files: 10, lowestPct: 89.99, lowestFile: "scripts/tlc-verdict.ts" },
      worstCaseStateBytes: WORST_CASE_STATE_LIMIT,
      modelResult: "failure",
      securityResult: "failure",
    });
    expect(failedMetrics).toContain(
      "| Vitest coverage | 99.90% min (src/state.ts, 10 files) | 100% per file | FAIL |",
    );
    expect(failedMetrics).toContain(
      "| Stryker mutation | 89.99% min (scripts/tlc-verdict.ts, 10 files) | >= 90% per file | FAIL |",
    );
    expect(failedMetrics).toContain("| Stored state worst-case | 1000 B | < 1000 B | FAIL |");
    expect(failedMetrics).toContain(
      "| TLA+ formal model | 13 design, 47 mutant, 47 control, 24 properties | 100% pass, 0 unfired | FAIL |",
    );
    expect(failedMetrics).toContain("| Security | failure | 0 findings | FAIL |");

    const failedJobs = formatScorecard({
      ...passing,
      gatesResult: "failure",
      mutationResult: "cancelled",
      coverage: undefined,
      mutation: undefined,
    });
    expect(failedJobs).toContain("| Vitest coverage | n/a | 100% per file | FAIL |");
    expect(failedJobs).toContain("| Stryker mutation | n/a | >= 90% per file | FAIL |");
    expect(failedJobs).toContain("| Stored state worst-case | 999 B | < 1000 B | FAIL |");
  });
});
