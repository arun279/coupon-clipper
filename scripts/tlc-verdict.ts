import { isObject } from "../src/shape.ts";

const namedViolation = /Error: (?:Invariant|Action property) (\w+) is violated\./;
const actionCoverage =
  /^<(\w+) line \d+, col \d+ to line \d+, col \d+ of module (\w+)>: (\d+):(\d+)/;
const specPattern = /^SPECIFICATION\s+(\S+)/m;
const numericConstant = /^\s*([A-Za-z]\w*)\s*=\s*(\d+)\s*$/;
const disabledConstant = /DisabledScenarios\s*=\s*\{([^}]*)\}/;
const quotedName = /^"([^"]+)"$/;
const javaVersion = /version "(\d+)(?:\.|")/;
const livenessOperator = /~>|(?<!<)<>(?!>)/;
const topLevelDef = /^([A-Za-z]\w*)\s*==/;
const sectionDivider = "\n----------";
const quotedLiteral = /"(?:\\.|[^"\\])*"/g;
const javapAllKeywords =
  /static \{\};[\s\S]*?anewarray[^\n]*java\/lang\/String([\s\S]*?)putstatic[^\n]*Field ALL_KEYWORDS:/;
const javapStringEntry = /\/\/ String ([A-Z0-9_]+)/g;

export const MODEL_GROUPS = [
  "liveness-core",
  "liveness-popup",
  "safety",
  "mutants-controls",
] as const;

export const TLC_KEYWORDS: ReadonlySet<string> = new Set([
  "SPECIFICATION",
  "CONSTANT",
  "CONSTANTS",
  "INVARIANT",
  "INVARIANTS",
  "PROPERTY",
  "PROPERTIES",
  "INIT",
  "NEXT",
  "SYMMETRY",
  "VIEW",
  "CONSTRAINT",
  "CONSTRAINTS",
  "ACTION_CONSTRAINT",
  "ACTION_CONSTRAINTS",
  "CHECK_DEADLOCK",
  "TYPE",
  "TYPE_CONSTRAINT",
]);

const RESTRICTED_DESIGN_KEYWORDS = new Set([
  "CONSTRAINT",
  "CONSTRAINTS",
  "ACTION_CONSTRAINT",
  "ACTION_CONSTRAINTS",
  "VIEW",
  "SYMMETRY",
  "TYPE",
  "TYPE_CONSTRAINT",
  "INIT",
  "NEXT",
]);

const UPPER_BOUNDS = [
  "Coupons",
  "MaxInFlight",
  "MaxKills",
  "MaxFaults",
  "MaxPresses",
  "TabSlots",
] as const;

export type ConfigSummary = {
  spec: string;
  checks: ReadonlySet<string>;
  numbers: Readonly<Record<string, number>>;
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

const stripQuoted = (config: string): string => config.replace(quotedLiteral, " ");

const tokenizeConfig = (config: string): readonly string[] =>
  stripQuoted(config).match(/\w+/g) ?? [];

const sectionOf = (config: string, headings: readonly string[]): readonly string[] => {
  const items: string[] = [];
  let active = false;
  for (const token of tokenizeConfig(config)) {
    if (TLC_KEYWORDS.has(token)) {
      active = headings.includes(token);
      continue;
    }
    if (active) {
      items.push(token);
    }
  }
  return items;
};

export const invariantsOf = (config: string): readonly string[] =>
  sectionOf(config, ["INVARIANT", "INVARIANTS"]);

export const propertiesOf = (config: string): readonly string[] =>
  sectionOf(config, ["PROPERTY", "PROPERTIES"]);

export const hasRestrictedSection = (config: string): boolean => {
  const cleaned = stripQuoted(config);
  return (
    cleaned.includes("<-") ||
    (cleaned.match(/\w+/g) ?? []).some((token) => RESTRICTED_DESIGN_KEYWORDS.has(token))
  );
};

export const parseJavapKeywords = (javapOutput: string): Set<string> => {
  const body = javapAllKeywords.exec(javapOutput)?.[1] ?? "";
  const keywords = new Set<string>();
  for (const match of body.matchAll(javapStringEntry)) {
    keywords.add(String(match[1]));
  }
  return keywords;
};

export const specOf = (config: string): string => specPattern.exec(config)?.[1] ?? "";

export const summarizeConfig = (config: string): ConfigSummary => {
  const numbers: Record<string, number> = {};
  for (const line of config.split(/\r?\n/)) {
    const match = numericConstant.exec(line);
    if (match !== null) {
      numbers[String(match[1])] = Number(match[2]);
    }
  }
  const disabledBlock = disabledConstant.exec(config)?.[1] ?? "";
  const disabled = new Set<string>();
  for (const entry of disabledBlock.split(",")) {
    const scenario = quotedName.exec(entry.trim())?.[1];
    if (scenario !== undefined) {
      disabled.add(scenario);
    }
  }
  return {
    spec: specOf(config),
    checks: new Set([...invariantsOf(config), ...propertiesOf(config)]),
    numbers,
    disabled,
  };
};

const bindsInFlightCap = (summary: ConfigSummary): boolean =>
  (summary.numbers.Coupons ?? 0) > (summary.numbers.MaxInFlight ?? 0);

export const subsumes = (design: ConfigSummary, mutant: ConfigSummary, target: string): boolean => {
  if (!design.checks.has(target)) {
    return false;
  }
  if (target === "HealthyWorkerAnswers" && design.spec !== "HealthySpec") {
    return false;
  }
  const upperOk = UPPER_BOUNDS.every(
    (key) => (design.numbers[key] ?? -1) >= (mutant.numbers[key] ?? 0),
  );
  const refuseOk =
    (design.numbers.RefuseLimit ?? Number.POSITIVE_INFINITY) <=
    (mutant.numbers.RefuseLimit ?? Number.POSITIVE_INFINITY);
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

export const verdictOf = (output: string, properties: readonly string[]): readonly string[] => {
  if (output.includes("Model checking completed. No error has been found.")) {
    return ["pass"];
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
