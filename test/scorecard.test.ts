import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  floorPct,
  formatScorecard,
  measureSerializedBytes,
  mergeMetricFloors,
  parseBrowserSummary,
  parseBundleSummary,
  parseMetricFloor,
  summarizeBrowser,
  summarizeBundle,
  summarizeCoverage,
  summarizeMutation,
} from "../scripts/scorecard.ts";
import { worstCaseState } from "../scripts/state-fixture.ts";
import {
  BROWSER_HEAP_GROWTH_LIMIT,
  BROWSER_MIN_TESTS,
  COVERAGE_MINIMUM,
  MUTATION_MINIMUM,
  WORST_CASE_STATE_LIMIT,
} from "../scripts/thresholds.ts";

describe("measureSerializedBytes and floorPct", () => {
  it("returns byte length when parseState accepts the state identically and undefined when damaged", () => {
    const state = worstCaseState();
    expect(measureSerializedBytes(state)).toBe(Buffer.byteLength(JSON.stringify(state)));
    expect(measureSerializedBytes({ ...state, schema: 2 })).toBeUndefined();
  });

  it("truncates percentages downward without binary float drift", () => {
    expect(floorPct(100)).toBe("100.00");
    expect(floorPct(89.996)).toBe("89.99");
    expect(floorPct(1.14)).toBe("1.14");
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

describe("summarizeBundle and parseBundleSummary", () => {
  it("summarizes valid SizeReport results and rejects missing zip or malformed JSON", () => {
    expect(
      summarizeBundle({
        measurements: [
          { path: "dist/background.js", bytes: 20_000, limitBytes: 32_000, ok: true },
          { path: "coupon-clipper.zip", bytes: 29_000, limitBytes: 35_000, ok: true },
        ],
        problems: [],
        ok: true,
      }),
    ).toEqual({ files: 2, zipBytes: 29_000, zipLimitBytes: 35_000, ok: true });
    expect(summarizeBundle({ measurements: [], problems: [], ok: true })).toBeUndefined();
    expect(
      summarizeBundle({
        measurements: [{ path: "dist/background.js", bytes: 20_000, limitBytes: 32_000, ok: true }],
        problems: [],
        ok: true,
      }),
    ).toBeUndefined();

    const valid = { files: 10, zipBytes: 29_000, zipLimitBytes: 35_000, ok: true };
    expect(parseBundleSummary(JSON.stringify(valid))).toEqual(valid);
    expect(parseBundleSummary("")).toBeUndefined();
    expect(parseBundleSummary("{bad")).toBeUndefined();
    expect(parseBundleSummary(JSON.stringify({ ...valid, files: 0 }))).toBeUndefined();
    expect(parseBundleSummary(JSON.stringify({ ...valid, zipBytes: -1 }))).toBeUndefined();
    expect(parseBundleSummary(JSON.stringify({ ...valid, zipLimitBytes: 0 }))).toBeUndefined();
    expect(parseBundleSummary(JSON.stringify({ ...valid, ok: "yes" }))).toBeUndefined();
  });
});

describe("summarizeBrowser and parseBrowserSummary", () => {
  const mkTest = (
    expectedStatus: string,
    status: string,
    resultStatuses: readonly string[] = ["passed"],
  ) => ({
    expectedStatus,
    status,
    results: resultStatuses.map((s) => ({ status: s })),
  });
  const validPw = {
    errors: [],
    suites: [
      {
        title: "file.spec.ts",
        suites: [
          {
            title: "group",
            specs: Array.from({ length: 11 }, (_, i) => ({
              title: `test-${String(i)}`,
              tests: [mkTest("passed", "expected")],
            })),
          },
        ],
      },
    ],
  };
  const validFp = {
    maxStorageBytes: 198,
    workerGrowth: 132_096,
    popupGrowth: -4096,
  };

  it("summarizes valid Playwright suites and rejects test.fail(), flaky, skipped, and malformed structures", () => {
    expect(summarizeBrowser(validPw, validFp)).toEqual({
      passed: 11,
      failed: 0,
      skipped: 0,
      flaky: 0,
      maxStorageBytes: 198,
      workerGrowthBytes: 132_096,
      popupGrowthBytes: -4096,
    });
    expect(summarizeBrowser({ ...validPw, errors: [{ message: "boom" }] }, validFp)?.failed).toBe(
      1,
    );
    expect(
      summarizeBrowser(
        {
          errors: [],
          suites: [
            {
              specs: [
                { tests: [mkTest("failed", "expected", ["failed"])] },
                { tests: [mkTest("passed", "flaky", ["failed", "passed"])] },
                { tests: [mkTest("skipped", "skipped", ["skipped"])] },
                { tests: [mkTest("passed", "expected", [])] },
              ],
            },
          ],
        },
        validFp,
      ),
    ).toEqual({
      passed: 0,
      failed: 2,
      skipped: 1,
      flaky: 1,
      maxStorageBytes: 198,
      workerGrowthBytes: 132_096,
      popupGrowthBytes: -4096,
    });
    expect(summarizeBrowser({ ...validPw, errors: "bad" }, validFp)).toBeUndefined();
    expect(summarizeBrowser({ errors: [], suites: "bad" }, validFp)).toBeUndefined();
    expect(summarizeBrowser({ errors: [], suites: [null] }, validFp)).toBeUndefined();
    expect(summarizeBrowser({ errors: [], suites: [{ specs: "bad" }] }, validFp)).toBeUndefined();
    expect(
      summarizeBrowser({ errors: [], suites: [{ specs: [{ tests: "bad" }] }] }, validFp),
    ).toBeUndefined();
    expect(
      summarizeBrowser(
        { errors: [], suites: [{ specs: [{ tests: [{ expectedStatus: 1 }] }] }] },
        validFp,
      ),
    ).toBeUndefined();
    expect(summarizeBrowser({ errors: [], suites: [{ suites: "bad" }] }, validFp)).toBeUndefined();
    expect(summarizeBrowser(validPw, { ...validFp, maxStorageBytes: -1 })).toBeUndefined();
    expect(summarizeBrowser(validPw, { ...validFp, workerGrowth: 1.5 })).toBeUndefined();
    expect(summarizeBrowser(validPw, { ...validFp, popupGrowth: "0" })).toBeUndefined();
  });

  it("parses valid browser summary JSON and rejects malformed or invalid fields", () => {
    const valid = {
      passed: 9,
      failed: 0,
      skipped: 0,
      flaky: 0,
      maxStorageBytes: 198,
      workerGrowthBytes: 132_096,
      popupGrowthBytes: -2048,
    };
    expect(parseBrowserSummary(JSON.stringify(valid))).toEqual(valid);
    expect(parseBrowserSummary("")).toBeUndefined();
    expect(parseBrowserSummary("{bad")).toBeUndefined();
    expect(parseBrowserSummary(JSON.stringify({ ...valid, passed: -1 }))).toBeUndefined();
    expect(parseBrowserSummary(JSON.stringify({ ...valid, failed: -1 }))).toBeUndefined();
    expect(parseBrowserSummary(JSON.stringify({ ...valid, skipped: -1 }))).toBeUndefined();
    expect(parseBrowserSummary(JSON.stringify({ ...valid, flaky: -1 }))).toBeUndefined();
    expect(parseBrowserSummary(JSON.stringify({ ...valid, maxStorageBytes: -1 }))).toBeUndefined();
    expect(
      parseBrowserSummary(JSON.stringify({ ...valid, workerGrowthBytes: 1.5 })),
    ).toBeUndefined();
    expect(
      parseBrowserSummary(JSON.stringify({ ...valid, popupGrowthBytes: Number.NaN })),
    ).toBeUndefined();
  });
});

describe("formatScorecard", () => {
  const passing = {
    sha: "89ae88b1234567890",
    gatesResult: "success",
    mutationResult: "success",
    securityResult: "success",
    modelResult: "success",
    browserResult: "success",
    coverage: { files: 10, lowestPct: COVERAGE_MINIMUM, lowestFile: "src/state.ts" },
    mutation: { files: 10, lowestPct: MUTATION_MINIMUM, lowestFile: "scripts/tlc-verdict.ts" },
    bundle: { files: 10, zipBytes: 29_633, zipLimitBytes: 35_000, ok: true },
    browser: {
      passed: BROWSER_MIN_TESTS,
      failed: 0,
      skipped: 0,
      flaky: 0,
      maxStorageBytes: 198,
      workerGrowthBytes: 132_096,
      popupGrowthBytes: -4096,
    },
    worstCaseStateBytes: WORST_CASE_STATE_LIMIT - 1,
  };

  it("renders a passing table and ok=true when every gate meets its hard limit", () => {
    const report = formatScorecard(passing);
    expect(report.ok).toBe(true);
    expect(report.body).toBe(
      [
        "Gated scorecard for head 89ae88b (tested on PR merge commit)",
        "",
        "| Gate | Measured | Limit | Status |",
        "| --- | --- | --- | --- |",
        "| Vitest coverage | 100.00% min (src/state.ts, 10 files) | 100% per file | pass |",
        "| Stryker mutation | 90.00% min (scripts/tlc-verdict.ts, 10 files) | >= 90% per file | pass |",
        "| Bundle & zip size | 29633 B zip (10 artifacts) | <= 35000 B zip, all <= budget | pass |",
        "| Stored state worst-case | 999 B | < 1000 B | pass |",
        "| Browser E2E & a11y | 11/11 passed (0 flaky), 198 B storage, +129 KiB worker / -4 KiB popup heap | >= 11 passed, 0 fail/skip/flaky, < 1000 B storage, < 256 KiB heap delta | pass |",
        "| TLA+ formal model | passed (all configs, properties, actions) | 100% pass, 0 unfired | pass |",
        "| Security | passed (0 findings) | 0 findings | pass |",
        "",
      ].join("\n"),
    );
  });

  it("fails the browser row on any job, test count, storage, or heap growth violation", () => {
    expect(formatScorecard({ ...passing, browserResult: "failure" }).ok).toBe(false);
    expect(formatScorecard({ ...passing, browser: undefined }).body).toContain(
      "| Browser E2E & a11y | n/a |",
    );
    expect(
      formatScorecard({
        ...passing,
        browser: { ...passing.browser, passed: BROWSER_MIN_TESTS - 1 },
      }).ok,
    ).toBe(false);
    expect(formatScorecard({ ...passing, browser: { ...passing.browser, failed: 1 } }).ok).toBe(
      false,
    );
    expect(formatScorecard({ ...passing, browser: { ...passing.browser, skipped: 1 } }).ok).toBe(
      false,
    );
    expect(formatScorecard({ ...passing, browser: { ...passing.browser, flaky: 1 } }).ok).toBe(
      false,
    );
    expect(
      formatScorecard({
        ...passing,
        browser: { ...passing.browser, maxStorageBytes: WORST_CASE_STATE_LIMIT },
      }).ok,
    ).toBe(false);
    expect(
      formatScorecard({
        ...passing,
        browser: { ...passing.browser, workerGrowthBytes: BROWSER_HEAP_GROWTH_LIMIT },
      }).ok,
    ).toBe(false);
    expect(
      formatScorecard({
        ...passing,
        browser: { ...passing.browser, popupGrowthBytes: BROWSER_HEAP_GROWTH_LIMIT },
      }).ok,
    ).toBe(false);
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

    const missingBundle = formatScorecard({ ...passing, bundle: undefined });
    expect(missingBundle.ok).toBe(false);
    expect(missingBundle.body).toContain("| Bundle & zip size | n/a | all <= budget | FAIL |");

    const overBundle = formatScorecard({
      ...passing,
      bundle: { files: 10, zipBytes: 35_001, zipLimitBytes: 35_000, ok: true },
    });
    expect(overBundle.ok).toBe(false);
    expect(overBundle.body).toContain(
      "| Bundle & zip size | 35001 B zip (10 artifacts) | <= 35000 B zip, all <= budget | FAIL |",
    );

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

describe("scorecard CLI scripts", () => {
  const runResults = (args: readonly string[]) =>
    spawnSync(resolve("scripts", "check-job-results.sh"), args, { encoding: "utf8" }).status;

  it("check-job-results.sh exits 0 only when given one or more arguments that are all success", () => {
    expect(runResults(["success", "success", "success", "success"])).toBe(0);
    expect(runResults([])).toBe(1);
    expect(runResults(["success", "failure", "success"])).toBe(1);
    expect(runResults(["success", "skipped"])).toBe(1);
    expect(runResults(["cancelled"])).toBe(1);
    expect(runResults(["success", ""])).toBe(1);
  });

  it("render-scorecard.ts writes report body and status=success or status=failure to GITHUB_OUTPUT", () => {
    const scratch = mkdtempSync(join(tmpdir(), "scorecard-test-"));
    try {
      const outFile = join(scratch, "scorecard.md");
      const ghOut = join(scratch, "gh-out.txt");
      const baseEnv = {
        ...process.env,
        HEAD_SHA: "abc1234567890",
        GATES_RESULT: "success",
        MUTATION_RESULT: "success",
        SECURITY_RESULT: "success",
        MODEL_RESULT: "success",
        BROWSER_RESULT: "success",
        COVERAGE_JSON: JSON.stringify({ files: 10, lowestPct: 100, lowestFile: "src/a.ts" }),
        BUNDLE_JSON: JSON.stringify({
          files: 10,
          zipBytes: 29_633,
          zipLimitBytes: 35_000,
          ok: true,
        }),
        MUTATION_JSON: JSON.stringify({ files: 10, lowestPct: 95, lowestFile: "src/a.ts" }),
        BROWSER_JSON: JSON.stringify({
          passed: 11,
          failed: 0,
          skipped: 0,
          flaky: 0,
          maxStorageBytes: 198,
          workerGrowthBytes: 33_792,
          popupGrowthBytes: 47_104,
        }),
        OUTPUT_FILE: outFile,
        GITHUB_OUTPUT: ghOut,
      };
      const passRun = spawnSync(process.execPath, [resolve("scripts", "render-scorecard.ts")], {
        env: baseEnv,
        encoding: "utf8",
      });
      expect(passRun.status).toBe(0);
      expect(readFileSync(ghOut, "utf8")).toBe("status=success\n");
      expect(readFileSync(outFile, "utf8")).toContain("Gated scorecard for head abc1234");

      writeFileSync(ghOut, "");
      const failRun = spawnSync(process.execPath, [resolve("scripts", "render-scorecard.ts")], {
        env: {
          ...baseEnv,
          MUTATION_JSON: JSON.stringify({ files: 10, lowestPct: 89.99, lowestFile: "src/a.ts" }),
        },
        encoding: "utf8",
      });
      expect(failRun.status).toBe(0);
      expect(readFileSync(ghOut, "utf8")).toBe("status=failure\n");
      expect(readFileSync(outFile, "utf8")).toContain("| FAIL |");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("merges shard metric floors and rejects missing or mismatched file counts", () => {
    expect(mergeMetricFloors([], 0)).toBeUndefined();
    expect(
      mergeMetricFloors([{ files: 9, lowestPct: 93, lowestFile: "src/run.ts" }, undefined], 9),
    ).toBeUndefined();
    expect(
      mergeMetricFloors(
        [
          { files: 9, lowestPct: 95, lowestFile: "src/run.ts" },
          { files: 5, lowestPct: 91.5, lowestFile: "src/popup.ts" },
          { files: 8, lowestPct: 92, lowestFile: "scripts/zip.ts" },
        ],
        22,
      ),
    ).toEqual({ files: 22, lowestPct: 91.5, lowestFile: "src/popup.ts" });
    expect(
      mergeMetricFloors([{ files: 9, lowestPct: 95, lowestFile: "src/run.ts" }], 22),
    ).toBeUndefined();
  });

  it("emit-metrics.ts writes summary JSON when present and exits cleanly when report is absent", () => {
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), "emit-metrics-test-")));
    try {
      const ghOut = join(scratch, "gh-out.txt");
      const script = resolve("scripts", "emit-metrics.ts");
      const runEmit = (kind: string) =>
        spawnSync(process.execPath, [script, kind], {
          cwd: scratch,
          env: { ...process.env, GITHUB_OUTPUT: ghOut },
          encoding: "utf8",
        }).status;
      expect(runEmit("coverage")).toBe(0);

      mkdirSync(join(scratch, "coverage"), { recursive: true });
      writeFileSync(
        join(scratch, "coverage", "coverage-summary.json"),
        JSON.stringify({
          [`${scratch}/src/a.ts`]: {
            statements: { pct: 98 },
            branches: { pct: 100 },
            functions: { pct: 100 },
            lines: { pct: 100 },
          },
        }),
      );
      expect(runEmit("coverage")).toBe(0);
      expect(readFileSync(ghOut, "utf8")).toBe(
        'summary={"files":1,"lowestPct":98,"lowestFile":"src/a.ts"}\n',
      );
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
