const reported = [
  /Invariant (\w+) is violated/,
  /Action property (\w+) is violated/,
  /Temporal propert(?:y|ies) (.+?) (?:is|was|were) violated/,
];

const keyword = /^[A-Z_]+$/;

export const propertiesOf = (config: string): readonly string[] => {
  const tokens = config.trim().split(/\s+/);
  const rest = tokens.slice(
    tokens.findIndex((token) => token === "PROPERTY" || token === "PROPERTIES") + 1,
  );
  const end = rest.findIndex((token) => keyword.test(token));
  return end === -1 ? rest : rest.slice(0, end);
};

export const verdictOf = (output: string, properties: readonly string[]): readonly string[] => {
  if (output.includes("Model checking completed. No error has been found.")) {
    return ["pass"];
  }
  if (output.includes("Error: Temporal properties were violated.")) {
    return properties;
  }
  for (const pattern of reported) {
    const names = pattern.exec(output)?.[1];
    if (names !== undefined) {
      return names.split(/, and |, | and /);
    }
  }
  return [];
};

export const meets = (expected: string, verdict: readonly string[]) => verdict.includes(expected);
