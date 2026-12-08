const namedViolation = /Error: (?:Invariant|Action property) (\w+) is violated\./;
const keyword = /^[A-Z_]+$/;
const actionCoverage =
  /^<(\w+) line \d+, col \d+ to line \d+, col \d+ of module (\w+)>: (\d+):(\d+)/;

const sectionOf = (config: string, headings: readonly string[]): readonly string[] => {
  const tokens = config.trim().split(/\s+/);
  const index = tokens.findIndex((token) => headings.includes(token));
  if (index === -1) {
    return [];
  }
  const rest = tokens.slice(index + 1);
  const end = rest.findIndex((token) => keyword.test(token));
  return end === -1 ? rest : rest.slice(0, end);
};

export const invariantsOf = (config: string): readonly string[] =>
  sectionOf(config, ["INVARIANT", "INVARIANTS"]);

export const propertiesOf = (config: string): readonly string[] =>
  sectionOf(config, ["PROPERTY", "PROPERTIES"]);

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

export const controlConfig = (cfgText: string, expected: string): string =>
  cfgText.replace(
    /^SPECIFICATION\s+\S+/m,
    `SPECIFICATION ${expected === "HealthyWorkerAnswers" ? "HealthySpec" : "Spec"}`,
  );
