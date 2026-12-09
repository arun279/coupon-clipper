import { at, isAmount, isObject, isWhole } from "../src/shape.ts";
import { parseState } from "../src/state.ts";
import { scoreOf } from "./mutation-score.ts";
import type { SizeReport } from "./size-budget.ts";
import {
  BROWSER_HEAP_GROWTH_LIMIT,
  BROWSER_MIN_TESTS,
  COVERAGE_MINIMUM,
  MUTATION_MINIMUM,
  WORST_CASE_STATE_LIMIT,
} from "./thresholds.ts";

export interface MetricFloor {
  readonly files: number;
  readonly lowestPct: number;
  readonly lowestFile: string;
}

export interface BundleSummary {
  readonly files: number;
  readonly zipBytes: number;
  readonly zipLimitBytes: number;
  readonly ok: boolean;
}

export interface BrowserSummary {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly flaky: number;
  readonly maxStorageBytes: number;
  readonly workerGrowthBytes: number;
  readonly popupGrowthBytes: number;
}

export interface ScorecardInput {
  readonly sha: string;
  readonly gatesResult: string;
  readonly mutationResult: string;
  readonly securityResult: string;
  readonly modelResult: string;
  readonly browserResult: string;
  readonly coverage: MetricFloor | undefined;
  readonly mutation: MetricFloor | undefined;
  readonly bundle: BundleSummary | undefined;
  readonly browser: BrowserSummary | undefined;
  readonly worstCaseStateBytes: number | undefined;
}

export interface ScorecardReport {
  readonly body: string;
  readonly ok: boolean;
}

interface PlaywrightCounts {
  passed: number;
  failed: number;
  skipped: number;
  flaky: number;
}

const COVERAGE_KEYS = ["statements", "branches", "functions", "lines"] as const;

const isPercent = (value: unknown): value is number => isAmount(value) && value <= 100;

const isSignedInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

const stripPrefix = (path: string, prefix: string): string =>
  path.startsWith(prefix) ? path.slice(prefix.length) : path;

const fileCoverageMin = (entry: unknown): number | undefined => {
  const pcts = COVERAGE_KEYS.map((key) => at(entry, key, "pct"));
  return pcts.every(isPercent) ? Math.min(...pcts) : undefined;
};

export const floorPct = (pct: number): string =>
  (Math.floor(Number((pct * 100).toPrecision(12))) / 100).toFixed(2);

const escapeCell = (text: string): string => text.replaceAll("|", "\\|");

const formatSignedKiB = (bytes: number): string => {
  const kib = Math.round(bytes / 1024);
  return `${kib >= 0 ? "+" : ""}${String(kib)} KiB`;
};

const parseJsonObject = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

export const measureSerializedBytes = (state: unknown): number | undefined => {
  const input = JSON.stringify(state);
  const parsed = JSON.stringify(parseState(state));
  return input === parsed ? Buffer.byteLength(parsed) : undefined;
};

export const summarizeCoverage = (
  summary: unknown,
  rootPrefix: string,
): MetricFloor | undefined => {
  if (!isObject(summary)) {
    return undefined;
  }
  let files = 0;
  let lowestPct = 101;
  let lowestFile = "";
  for (const [path, entry] of Object.entries(summary)) {
    if (path === "total") {
      continue;
    }
    const pct = fileCoverageMin(entry);
    if (pct === undefined) {
      return undefined;
    }
    files += 1;
    if (pct < lowestPct) {
      lowestPct = pct;
      lowestFile = stripPrefix(path, rootPrefix);
    }
  }
  return files > 0 ? { files, lowestPct, lowestFile } : undefined;
};

export const summarizeMutation = (report: unknown): MetricFloor | undefined => {
  const rawFiles = at(report, "files");
  if (!isObject(rawFiles)) {
    return undefined;
  }
  let files = 0;
  let lowestPct = 101;
  let lowestFile = "";
  for (const [path, file] of Object.entries(rawFiles)) {
    const mutants = at(file, "mutants");
    const result = Array.isArray(mutants) ? scoreOf(mutants) : undefined;
    if (result === undefined) {
      return undefined;
    }
    files += 1;
    if (result.score < lowestPct) {
      lowestPct = result.score;
      lowestFile = path;
    }
  }
  return files > 0 ? { files, lowestPct, lowestFile } : undefined;
};

export const parseMetricFloor = (raw: string): MetricFloor | undefined => {
  const parsed = parseJsonObject(raw);
  const files = at(parsed, "files");
  const lowestPct = at(parsed, "lowestPct");
  const lowestFile = at(parsed, "lowestFile");
  if (
    !isWhole(files) ||
    files === 0 ||
    !isPercent(lowestPct) ||
    typeof lowestFile !== "string" ||
    lowestFile === ""
  ) {
    return undefined;
  }
  return { files, lowestPct, lowestFile };
};

export const mergeMetricFloors = (
  floors: ReadonlyArray<MetricFloor | undefined>,
  expectedFiles: number,
): MetricFloor | undefined => {
  if (floors.length === 0) {
    return undefined;
  }
  let files = 0;
  let lowestPct = 101;
  let lowestFile = "";
  for (const floor of floors) {
    if (floor === undefined) {
      return undefined;
    }
    files += floor.files;
    if (floor.lowestPct < lowestPct) {
      lowestPct = floor.lowestPct;
      lowestFile = floor.lowestFile;
    }
  }
  return files === expectedFiles ? { files, lowestPct, lowestFile } : undefined;
};

export const summarizeBundle = (report: SizeReport): BundleSummary | undefined => {
  const zip = report.measurements.find((entry) => entry.path === "coupon-clipper.zip");
  if (zip === undefined || report.measurements.length === 0) {
    return undefined;
  }
  return {
    files: report.measurements.length,
    zipBytes: zip.bytes,
    zipLimitBytes: zip.limitBytes,
    ok: report.ok,
  };
};

export const parseBundleSummary = (raw: string): BundleSummary | undefined => {
  const parsed = parseJsonObject(raw);
  const files = at(parsed, "files");
  const zipBytes = at(parsed, "zipBytes");
  const zipLimitBytes = at(parsed, "zipLimitBytes");
  const ok = at(parsed, "ok");
  if (
    !isWhole(files) ||
    files === 0 ||
    !isWhole(zipBytes) ||
    !isWhole(zipLimitBytes) ||
    zipLimitBytes === 0 ||
    typeof ok !== "boolean"
  ) {
    return undefined;
  }
  return { files, zipBytes, zipLimitBytes, ok };
};

const classifyPlaywrightTest = (entry: unknown, counts: PlaywrightCounts): boolean => {
  const expectedStatus = at(entry, "expectedStatus");
  const status = at(entry, "status");
  const results = at(entry, "results");
  if (typeof expectedStatus !== "string" || typeof status !== "string" || !Array.isArray(results)) {
    return false;
  }
  if (status === "flaky") {
    counts.flaky += 1;
    return true;
  }
  if (status === "skipped") {
    counts.skipped += 1;
    return true;
  }
  const allPassed = results.length > 0 && results.every((r) => at(r, "status") === "passed");
  if (expectedStatus === "passed" && status === "expected" && allPassed) {
    counts.passed += 1;
  } else {
    counts.failed += 1;
  }
  return true;
};

const walkPlaywrightSpecs = (specs: unknown, counts: PlaywrightCounts): boolean => {
  if (specs === undefined) {
    return true;
  }
  if (!Array.isArray(specs)) {
    return false;
  }
  for (const spec of specs) {
    const tests = at(spec, "tests");
    if (!Array.isArray(tests)) {
      return false;
    }
    for (const entry of tests) {
      if (!classifyPlaywrightTest(entry, counts)) {
        return false;
      }
    }
  }
  return true;
};

const walkPlaywrightSuites = (suites: unknown, counts: PlaywrightCounts): boolean => {
  if (!Array.isArray(suites)) {
    return false;
  }
  for (const suite of suites) {
    if (!isObject(suite) || !walkPlaywrightSpecs(at(suite, "specs"), counts)) {
      return false;
    }
    const nested = at(suite, "suites");
    if (nested !== undefined && !walkPlaywrightSuites(nested, counts)) {
      return false;
    }
  }
  return true;
};

export const summarizeBrowser = (
  playwrightReport: unknown,
  footprintReport: unknown,
): BrowserSummary | undefined => {
  const errors = at(playwrightReport, "errors");
  const suites = at(playwrightReport, "suites");
  const maxStorageBytes = at(footprintReport, "maxStorageBytes");
  const workerGrowth = at(footprintReport, "workerGrowth");
  const popupGrowth = at(footprintReport, "popupGrowth");
  const counts: PlaywrightCounts = { passed: 0, failed: 0, skipped: 0, flaky: 0 };
  if (
    !Array.isArray(errors) ||
    !walkPlaywrightSuites(suites, counts) ||
    !isWhole(maxStorageBytes) ||
    !isSignedInt(workerGrowth) ||
    !isSignedInt(popupGrowth)
  ) {
    return undefined;
  }
  return {
    passed: counts.passed,
    failed: counts.failed + errors.length,
    skipped: counts.skipped,
    flaky: counts.flaky,
    maxStorageBytes,
    workerGrowthBytes: workerGrowth,
    popupGrowthBytes: popupGrowth,
  };
};

export const parseBrowserSummary = (raw: string): BrowserSummary | undefined => {
  const parsed = parseJsonObject(raw);
  const passed = at(parsed, "passed");
  const failed = at(parsed, "failed");
  const skipped = at(parsed, "skipped");
  const flaky = at(parsed, "flaky");
  const maxStorageBytes = at(parsed, "maxStorageBytes");
  const workerGrowthBytes = at(parsed, "workerGrowthBytes");
  const popupGrowthBytes = at(parsed, "popupGrowthBytes");
  if (
    !isWhole(passed) ||
    !isWhole(failed) ||
    !isWhole(skipped) ||
    !isWhole(flaky) ||
    !isWhole(maxStorageBytes) ||
    !isSignedInt(workerGrowthBytes) ||
    !isSignedInt(popupGrowthBytes)
  ) {
    return undefined;
  }
  return {
    passed,
    failed,
    skipped,
    flaky,
    maxStorageBytes,
    workerGrowthBytes,
    popupGrowthBytes,
  };
};

export const isBrowserSummaryPassing = (browser: BrowserSummary | undefined): boolean =>
  browser !== undefined &&
  browser.passed >= BROWSER_MIN_TESTS &&
  browser.failed === 0 &&
  browser.skipped === 0 &&
  browser.flaky === 0 &&
  browser.maxStorageBytes < WORST_CASE_STATE_LIMIT &&
  browser.workerGrowthBytes < BROWSER_HEAP_GROWTH_LIMIT &&
  browser.popupGrowthBytes < BROWSER_HEAP_GROWTH_LIMIT;

const formatBrowserCell = (browser: BrowserSummary | undefined): string => {
  if (browser === undefined) {
    return "n/a";
  }
  const total = browser.passed + browser.failed + browser.skipped;
  return `${String(browser.passed)}/${String(total)} passed (${String(browser.flaky)} flaky), ${String(browser.maxStorageBytes)} B storage, ${formatSignedKiB(browser.workerGrowthBytes)} worker / ${formatSignedKiB(browser.popupGrowthBytes)} popup heap`;
};

const statusOf = (ok: boolean): string => (ok ? "pass" : "FAIL");

export const formatScorecard = (input: ScorecardInput): ScorecardReport => {
  const coverageOk =
    input.gatesResult === "success" &&
    input.coverage !== undefined &&
    input.coverage.lowestPct >= COVERAGE_MINIMUM;
  const mutationOk =
    input.mutationResult === "success" &&
    input.mutation !== undefined &&
    input.mutation.lowestPct >= MUTATION_MINIMUM;
  const bundleOk =
    input.gatesResult === "success" &&
    input.bundle !== undefined &&
    input.bundle.ok &&
    input.bundle.zipBytes <= input.bundle.zipLimitBytes;
  const stateOk =
    input.worstCaseStateBytes !== undefined && input.worstCaseStateBytes < WORST_CASE_STATE_LIMIT;
  const modelOk = input.modelResult === "success";
  const securityOk = input.securityResult === "success";
  const browserOk = input.browserResult === "success" && isBrowserSummaryPassing(input.browser);
  const heapLimitKiB = Math.floor(BROWSER_HEAP_GROWTH_LIMIT / 1024);

  const rows: ReadonlyArray<readonly [string, string, string, boolean]> = [
    [
      "Vitest coverage",
      input.coverage === undefined
        ? "n/a"
        : `${floorPct(input.coverage.lowestPct)}% min (${escapeCell(input.coverage.lowestFile)}, ${String(input.coverage.files)} files)`,
      `${String(COVERAGE_MINIMUM)}% per file`,
      coverageOk,
    ],
    [
      "Stryker mutation",
      input.mutation === undefined
        ? "n/a"
        : `${floorPct(input.mutation.lowestPct)}% min (${escapeCell(input.mutation.lowestFile)}, ${String(input.mutation.files)} files)`,
      `>= ${String(MUTATION_MINIMUM)}% per file`,
      mutationOk,
    ],
    [
      "Bundle & zip size",
      input.bundle === undefined
        ? "n/a"
        : `${String(input.bundle.zipBytes)} B zip (${String(input.bundle.files)} artifacts)`,
      input.bundle === undefined
        ? "all <= budget"
        : `<= ${String(input.bundle.zipLimitBytes)} B zip, all <= budget`,
      bundleOk,
    ],
    [
      "Stored state worst-case",
      input.worstCaseStateBytes === undefined
        ? "invalid"
        : `${String(input.worstCaseStateBytes)} B`,
      `< ${String(WORST_CASE_STATE_LIMIT)} B`,
      stateOk,
    ],
    [
      "Browser E2E & a11y",
      formatBrowserCell(input.browser),
      `>= ${String(BROWSER_MIN_TESTS)} passed, 0 fail/skip/flaky, < ${String(WORST_CASE_STATE_LIMIT)} B storage, < ${String(heapLimitKiB)} KiB heap delta`,
      browserOk,
    ],
    [
      "TLA+ formal model",
      modelOk ? "passed (all configs, properties, actions)" : input.modelResult,
      "100% pass, 0 unfired",
      modelOk,
    ],
    [
      "Security",
      securityOk ? "passed (0 findings)" : input.securityResult,
      "0 findings",
      securityOk,
    ],
  ];

  const body = [
    `Gated scorecard for head ${input.sha.slice(0, 7)} (tested on PR merge commit)`,
    "",
    "| Gate | Measured | Limit | Status |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      ([gate, measured, limit, ok]) => `| ${gate} | ${measured} | ${limit} | ${statusOf(ok)} |`,
    ),
    "",
  ].join("\n");

  return { body, ok: rows.every(([, , , ok]) => ok) };
};
