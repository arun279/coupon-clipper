const reported = [
  /Invariant (\w+) is violated/,
  /Action property (\w+) is violated/,
  /Temporal propert(?:y|ies) (.+?) (?:is|was|were) violated/,
];

const sections =
  /^(?:SPECIFICATION|CONSTANTS?|INIT|NEXT|INVARIANTS?|PROPERTY|PROPERTIES|SYMMETRY|CONSTRAINTS?|ACTION_CONSTRAINTS?|VIEW|CHECK_DEADLOCK)\b/;

export const propertiesOf = (config: string): readonly string[] => {
  const lines = config.split("\n").map((line) => line.trim());
  const start = lines.findIndex((line) => /^PROPERT(?:Y|IES)$/.test(line));
  if (start === -1) {
    return [];
  }
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => sections.test(line));
  return rest.slice(0, end === -1 ? undefined : end).filter((line) => line !== "");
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
