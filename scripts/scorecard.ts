import { LONGEST_WAIT_MS } from "../src/kroger.ts";
import { at, isAmount, isObject, isWhole } from "../src/shape.ts";
import { parseState } from "../src/state.ts";
import { scoreOf } from "./mutation-score.ts";
import { definedPropertiesOf } from "./tlc-verdict.ts";

export const WORST_CASE_STATE_LIMIT = 1000;
export const MUTATION_MINIMUM = 90;
export const COVERAGE_MINIMUM = 100;

export interface MetricFloor {
  readonly files: number;
  readonly lowestPct: number;
  readonly lowestFile: string;
}

export interface ModelSummary {
  readonly designConfigs: number;
  readonly mutantConfigs: number;
  readonly properties: number;
}

export interface ScorecardInput {
  readonly sha: string;
  readonly gatesResult: string;
  readonly mutationResult: string;
  readonly securityResult: string;
  readonly modelResult: string;
  readonly coverage: MetricFloor | undefined;
  readonly mutation: MetricFloor | undefined;
  readonly worstCaseStateBytes: number;
  readonly model: ModelSummary;
}

const COVERAGE_KEYS = ["statements", "branches", "functions", "lines"] as const;

const isPercent = (value: unknown): value is number => isAmount(value) && value <= 100;

const stripPrefix = (path: string, prefix: string): string =>
  path.startsWith(prefix) ? path.slice(prefix.length) : path;

const fileCoverageMin = (entry: unknown): number | undefined => {
  const pcts = COVERAGE_KEYS.map((key) => at(entry, key, "pct"));
  return pcts.every(isPercent) ? Math.min(...pcts) : undefined;
};

export const worstCaseState = () => {
  const most = {
    total: 9999,
    done: 9999,
    clipped: 9999,
    cardTotal: 1.2345678901234567e-6,
    boostSkipped: 9999,
  };
  const result = {
    ...most,
    outcome: "blocked",
    endedAt: Number.MAX_SAFE_INTEGER - LONGEST_WAIT_MS,
    retryAt: Number.MAX_SAFE_INTEGER,
    seen: false,
  };
  return {
    schema: 1,
    run: {
      mark: `cc-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
      startedAt: Number.MAX_SAFE_INTEGER,
      clipAt: Number.MAX_SAFE_INTEGER,
      stop: false,
      outcome: result,
      progress: most,
    },
    last: result,
    sweep: Array.from(
      { length: 4 },
      (_, index) => `cc-${String(index).repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
    ),
    resweep: Array.from(
      { length: 4 },
      (_, index) => `cc-${String(index + 4).repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
    ),
  };
};

export const measureWorstCaseStateBytes = (): number =>
  Buffer.byteLength(JSON.stringify(parseState(worstCaseState())), "utf8");

export const summarizeCoverage = (summary: unknown, rootPrefix = ""): MetricFloor | undefined => {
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

export const parseMetricFloor = (raw: string | undefined): MetricFloor | undefined => {
  if (raw === undefined) {
    return undefined;
  }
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

export const summarizeModel = (
  expectations: Readonly<Record<string, string>>,
  clipperSource: string,
): ModelSummary => {
  const names = Object.keys(expectations);
  return {
    designConfigs: names.filter((name) => name.startsWith("Design")).length,
    mutantConfigs: names.filter((name) => name.startsWith("Mutant_")).length,
    properties: definedPropertiesOf(clipperSource).size,
  };
};

const statusOf = (ok: boolean): string => (ok ? "pass" : "FAIL");

export const formatScorecard = (input: ScorecardInput): string => {
  const coverageOk =
    input.gatesResult === "success" &&
    input.coverage !== undefined &&
    input.coverage.lowestPct >= COVERAGE_MINIMUM;
  const mutationOk =
    input.mutationResult === "success" &&
    input.mutation !== undefined &&
    input.mutation.lowestPct >= MUTATION_MINIMUM;
  const stateOk =
    input.gatesResult === "success" && input.worstCaseStateBytes < WORST_CASE_STATE_LIMIT;
  const modelOk = input.modelResult === "success";
  const securityOk = input.securityResult === "success";

  const rows: ReadonlyArray<readonly [string, string, string, boolean]> = [
    [
      "Vitest coverage",
      input.coverage === undefined
        ? "n/a"
        : `${input.coverage.lowestPct.toFixed(2)}% min (${input.coverage.lowestFile}, ${String(input.coverage.files)} files)`,
      `${String(COVERAGE_MINIMUM)}% per file`,
      coverageOk,
    ],
    [
      "Stryker mutation",
      input.mutation === undefined
        ? "n/a"
        : `${input.mutation.lowestPct.toFixed(2)}% min (${input.mutation.lowestFile}, ${String(input.mutation.files)} files)`,
      `>= ${String(MUTATION_MINIMUM)}% per file`,
      mutationOk,
    ],
    [
      "Stored state worst-case",
      `${String(input.worstCaseStateBytes)} B`,
      `< ${String(WORST_CASE_STATE_LIMIT)} B`,
      stateOk,
    ],
    [
      "TLA+ formal model",
      `${String(input.model.designConfigs)} design, ${String(input.model.mutantConfigs)} mutant, ${String(input.model.mutantConfigs)} control, ${String(input.model.properties)} properties`,
      "100% pass, 0 unfired",
      modelOk,
    ],
    ["Security", input.securityResult, "0 findings", securityOk],
  ];

  return [
    `Gated scorecard for ${input.sha.slice(0, 7)}`,
    "",
    "| Gate | Measured | Limit | Status |",
    "| --- | --- | --- | --- |",
    ...rows.map(
      ([gate, measured, limit, ok]) => `| ${gate} | ${measured} | ${limit} | ${statusOf(ok)} |`,
    ),
    "",
  ].join("\n");
};
