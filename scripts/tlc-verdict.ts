import { isObject } from "../src/shape.ts";

const namedViolation = /Error: (?:Invariant|Action property) (\w+) is violated\./;
const actionCoverage =
  /^<(\w+) line \d+, col \d+ to line \d+, col \d+ of module (\w+)>: (\d+):(\d+)/;
const specLine = /^SPECIFICATION ([A-Za-z]\w*)$/;
const numericLine = /^([A-Za-z]\w*) = (\d+)$/;
const disabledLine = /^DisabledScenarios = \{([^}]*)\}$/;
const quotedScenario = /^"([A-Za-z]\w*)"$/;
const checkNameLine = /^[A-Z](?=.*[a-z])[A-Za-z0-9_]*$/;
const javaVersion = /version "(\d+)(?:\.|")/;
const livenessOperator = /~>|(?<!<)<>(?!>)/;
const topLevelDef = /^([A-Za-z]\w*)\s*==/;
const sectionDivider = "\n----------";

export const MODEL_GROUPS = [
  "liveness-core",
  "liveness-popup",
  "safety",
  "mutants-controls",
] as const;

const UPPER_BOUNDS = [
  "Coupons",
  "MaxInFlight",
  "MaxKills",
  "MaxFaults",
  "MaxPresses",
  "TabSlots",
] as const;

type NumericConstant = (typeof UPPER_BOUNDS)[number] | "RefuseLimit";

export type ConfigNumbers = Readonly<Record<NumericConstant, number>>;

const NUMERIC_CONSTANTS: ReadonlySet<string> = new Set([...UPPER_BOUNDS, "RefuseLimit"]);

const SECTION_HEADINGS = new Set(["CONSTANTS", "INVARIANTS", "PROPERTIES"]);

export type ConfigSummary = {
  spec: string;
  invariants: readonly string[];
  properties: readonly string[];
  checks: ReadonlySet<string>;
  numbers: ConfigNumbers;
  disabled: ReadonlySet<string>;
};

export type ParsedCli = {
  controlsOnly: boolean;
  group: string | undefined;
  selected: string[];
};

export const parseCli = (args: readonly string[], envGroup: string | undefined): ParsedCli => {
  const groupFlag = args.indexOf("--group");
  const cliGroup = groupFlag === -1 ? undefined : (args[groupFlag + 1] ?? "");
  const group = cliGroup ?? (envGroup || undefined);
  const selected = args.filter(
    (arg, index) =>
      arg !== "--controls" &&
      (groupFlag === -1 || (index !== groupFlag && index !== groupFlag + 1)),
  );
  return { controlsOnly: args.includes("--controls"), group, selected };
};

const parseDisabledSet = (inner: string): Set<string> | undefined => {
  const disabled = new Set<string>();
  const trimmed = inner.trim();
  if (trimmed === "") {
    return disabled;
  }
  for (const part of trimmed.split(",")) {
    const scenario = quotedScenario.exec(part.trim())?.[1];
    if (scenario === undefined || disabled.has(scenario)) {
      return undefined;
    }
    disabled.add(scenario);
  }
  return disabled;
};

const readConstantLine = (
  line: string,
  numbers: Record<string, number>,
  disabled: Set<string> | undefined,
): Set<string> | false | undefined => {
  const numeric = numericLine.exec(line);
  if (numeric !== null) {
    const name = String(numeric[1]);
    if (!NUMERIC_CONSTANTS.has(name) || name in numbers) {
      return false;
    }
    numbers[name] = Number(numeric[2]);
    return disabled;
  }
  const disabledMatch = disabledLine.exec(line);
  if (disabledMatch === null || disabled !== undefined) {
    return false;
  }
  return parseDisabledSet(String(disabledMatch[1])) ?? false;
};

const toConfigNumbers = (raw: Readonly<Record<string, number>>): ConfigNumbers | undefined => {
  const { Coupons, MaxInFlight, RefuseLimit, MaxKills, MaxFaults, MaxPresses, TabSlots } = raw;
  if (
    Coupons === undefined ||
    MaxInFlight === undefined ||
    RefuseLimit === undefined ||
    MaxKills === undefined ||
    MaxFaults === undefined ||
    MaxPresses === undefined ||
    TabSlots === undefined
  ) {
    return undefined;
  }
  return { Coupons, MaxInFlight, RefuseLimit, MaxKills, MaxFaults, MaxPresses, TabSlots };
};

interface ConfigBuilder {
  readonly seenSections: Set<string>;
  section: string;
  readonly rawNumbers: Record<string, number>;
  disabled: Set<string> | undefined;
  readonly invariants: string[];
  readonly properties: string[];
}

const applyConfigLine = (state: ConfigBuilder, line: string): boolean => {
  if (SECTION_HEADINGS.has(line)) {
    if (state.seenSections.has(line)) {
      return false;
    }
    state.seenSections.add(line);
    state.section = line;
    return true;
  }
  if (state.section === "CONSTANTS") {
    const nextDisabled = readConstantLine(line, state.rawNumbers, state.disabled);
    if (nextDisabled === false) {
      return false;
    }
    state.disabled = nextDisabled;
    return true;
  }
  if (
    (state.section === "INVARIANTS" || state.section === "PROPERTIES") &&
    checkNameLine.test(line)
  ) {
    (state.section === "INVARIANTS" ? state.invariants : state.properties).push(line);
    return true;
  }
  return false;
};

export const parseConfig = (config: string): ConfigSummary | undefined => {
  const lines = config
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const spec = specLine.exec(lines[0] ?? "")?.[1];
  if (spec === undefined) {
    return undefined;
  }
  const state: ConfigBuilder = {
    seenSections: new Set(),
    section: "",
    rawNumbers: {},
    disabled: undefined,
    invariants: [],
    properties: [],
  };
  if (!lines.slice(1).every((line) => applyConfigLine(state, line))) {
    return undefined;
  }
  const numbers = toConfigNumbers(state.rawNumbers);
  if (state.disabled === undefined || state.invariants.length === 0 || numbers === undefined) {
    return undefined;
  }
  return {
    spec,
    invariants: state.invariants,
    properties: state.properties,
    checks: new Set([...state.invariants, ...state.properties]),
    numbers,
    disabled: state.disabled,
  };
};

const bindsInFlightCap = (summary: ConfigSummary): boolean =>
  summary.numbers.Coupons > summary.numbers.MaxInFlight;

export const subsumes = (design: ConfigSummary, mutant: ConfigSummary, target: string): boolean => {
  const sameSection = mutant.invariants.includes(target)
    ? design.invariants.includes(target)
    : mutant.properties.includes(target) && design.properties.includes(target);
  if (!sameSection) {
    return false;
  }
  if (target === "HealthyWorkerAnswers" && design.spec !== "HealthySpec") {
    return false;
  }
  const upperOk = UPPER_BOUNDS.every((key) => design.numbers[key] >= mutant.numbers[key]);
  const refuseOk = design.numbers.RefuseLimit <= mutant.numbers.RefuseLimit;
  const capOk = target !== "BoundedInFlight" || bindsInFlightCap(design);
  const scenariosOk = [...design.disabled].every((scenario) => mutant.disabled.has(scenario));
  return upperOk && refuseOk && capOk && scenariosOk;
};

export const livenessNamesOf = (tlaSource: string): Set<string> => {
  const names = new Set<string>();
  const blocks = tlaSource.split(/\r?\n(?=[A-Za-z]\w*(?:\([^)]*\))?\s*==)/);
  for (const block of blocks) {
    const name = topLevelDef.exec(block)?.[1];
    if (name !== undefined && livenessOperator.test(block)) {
      names.add(name);
    }
  }
  return names;
};

export const definedPropertiesOf = (tlaSource: string): Set<string> => {
  const splitAt = tlaSource.lastIndexOf(sectionDivider);
  const tail = splitAt === -1 ? tlaSource : tlaSource.slice(splitAt);
  const names = new Set<string>();
  for (const line of tail.split(/\r?\n/)) {
    const name = topLevelDef.exec(line)?.[1];
    if (name !== undefined) {
      names.add(name);
    }
  }
  return names;
};

export const parseJavaMajor = (versionOutput: string): number | undefined => {
  const match = javaVersion.exec(versionOutput);
  return match === null ? undefined : Number(match[1]);
};

export const verdictOf = (
  output: string,
  properties: readonly string[],
  exitCode: number | null,
): readonly string[] => {
  if (exitCode === 0) {
    return output.includes("Model checking completed. No error has been found.") ? ["pass"] : [];
  }
  if (output.includes("Error: Temporal properties were violated.")) {
    return properties.length === 1 ? [...properties] : [];
  }
  const name = namedViolation.exec(output)?.[1];
  return name === undefined ? [] : [name];
};

export const meets = (expected: string, verdict: readonly string[]): boolean =>
  verdict.includes(expected);

export const actionHitsOf = (output: string, moduleName: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const line of output.split(/\r?\n/)) {
    const match = actionCoverage.exec(line);
    const name = match?.[1];
    if (name === undefined || name === "Init" || match?.[2] !== moduleName) {
      continue;
    }
    const total = Number(match[4]);
    counts.set(name, (counts.get(name) ?? 0) + total);
  }
  return counts;
};

export const unfiredFromCoverage = (counts: ReadonlyMap<string, number>): string[] =>
  [...counts.entries()].filter(([, total]) => total === 0).map(([name]) => name);

export const missingTargets = (
  declared: ReadonlySet<string>,
  targeted: ReadonlySet<string>,
): string[] => [...declared].filter((name) => !targeted.has(name));

export const parseExpectations = (raw: unknown): Record<string, string> | undefined => {
  if (!isObject(raw) || Array.isArray(raw)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      return undefined;
    }
    result[key] = value;
  }
  return result;
};

export const controlConfig = (cfgText: string, expected: string): string =>
  cfgText.replace(
    /^SPECIFICATION\s+\S+/m,
    `SPECIFICATION ${expected === "HealthyWorkerAnswers" ? "HealthySpec" : "Spec"}`,
  );
