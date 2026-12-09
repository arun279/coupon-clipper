import { at, isAmount, isObject, isWhole } from "../src/shape.ts";
import { parseState } from "../src/state.ts";
import { scoreOf } from "./mutation-score.ts";
import type { SizeReport } from "./size-budget.ts";
import { COVERAGE_MINIMUM, MUTATION_MINIMUM, WORST_CASE_STATE_LIMIT } from "./thresholds.ts";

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

export interface ScorecardInput {
  readonly sha: string;
  readonly gatesResult: string;
  readonly mutationResult: string;
  readonly securityResult: string;
  readonly modelResult: string;
  readonly coverage: MetricFloor | undefined;
  readonly mutation: MetricFloor | undefined;
  readonly bundle: BundleSummary | undefined;
  readonly worstCaseStateBytes: number | undefined;
}

export interface ScorecardReport {
  readonly body: string;
  readonly ok: boolean;
}

const COVERAGE_KEYS = ["statements", "branches", "functions", "lines"] as const;

const isPercent = (value: unknown): value is number => isAmount(value) && value <= 100;

const stripPrefix = (path: string, prefix: string): string =>
  path.startsWith(prefix) ? path.slice(prefix.length) : path;

const fileCoverageMin = (entry: unknown): number | undefined => {
  const pcts = COVERAGE_KEYS.map((key) => at(entry, key, "pct"));
  return pcts.every(isPercent) ? Math.min(...pcts) : undefined;
};

export const floorPct = (pct: number): string =>
  (Math.floor(Number((pct * 100).toPrecision(12))) / 100).toFixed(2);

const escapeCell = (text: string): string => text.replaceAll("|", "\\|");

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
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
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
