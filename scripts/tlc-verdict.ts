const reported = [
  /Invariant (\w+) is violated/,
  /Action property (\w+) is violated/,
  /Temporal propert(?:y|ies) (.+?) (?:is|was|were) violated/,
];

const keyword = /^[A-Z_]+$/;
const actionCoverage =
  /^<(\w+) line \d+, col \d+ to line \d+, col \d+ of module (\w+)>: (\d+):(\d+)/;

export const propertiesOf = (config: string): readonly string[] => {
  const tokens = config.trim().split(/\s+/);
  const index = tokens.findIndex((token) => token === "PROPERTY" || token === "PROPERTIES");
  if (index === -1) {
    return [];
  }
  const rest = tokens.slice(index + 1);
  const end = rest.findIndex((token) => keyword.test(token));
  return end === -1 ? rest : rest.slice(0, end);
};

export const verdictOf = (output: string, properties: readonly string[]): readonly string[] => {
  if (output.includes("Model checking completed. No error has been found.")) {
    return ["pass"];
  }
  if (output.includes("Error: Temporal properties were violated.")) {
    return properties.length === 1 ? properties : [];
  }
  for (const pattern of reported) {
    const names = pattern.exec(output)?.[1];
    if (names !== undefined) {
      return names.split(/, and |, | and /);
    }
  }
  return [];
};

export const meets = (expected: string, verdict: readonly string[]): boolean =>
  verdict.includes(expected);

export const actionHitsOf = (output: string, moduleName: string): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const line of output.split(/\r?\n/)) {
    const match = actionCoverage.exec(line);
    const name = match?.[1];
    if (name === undefined || match?.[2] !== moduleName) {
      continue;
    }
    const total = Number(match[4]);
    counts.set(name, (counts.get(name) ?? 0) + total);
  }
  return counts;
};

export const unfiredActions = (
  expected: readonly string[],
  counts: ReadonlyMap<string, number>,
): string[] => expected.filter((name) => (counts.get(name) ?? 0) === 0);
