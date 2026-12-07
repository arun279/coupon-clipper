import { at } from "../src/shape.ts";

type Verdict = "detected" | "missed" | "ignored";

const verdicts = new Map<unknown, Verdict>([
  ["Killed", "detected"],
  ["Survived", "missed"],
  ["NoCoverage", "missed"],
  ["RuntimeError", "missed"],
  ["Ignored", "ignored"],
  ["CompileError", "ignored"],
]);

const verdictOf = (mutant: unknown) => {
  const reason = at(mutant, "statusReason");
  if (at(mutant, "status") === "Timeout") {
    return typeof reason === "string" && reason.startsWith("Hit limit reached")
      ? "detected"
      : "missed";
  }
  return verdicts.get(at(mutant, "status"));
};

const alsoMissed = (mutant: unknown) =>
  verdictOf(mutant) === "missed" &&
  !["Survived", "NoCoverage"].includes(String(at(mutant, "status")));

const named = (mutant: unknown) =>
  [
    `${String(at(mutant, "location", "start", "line"))}:${String(at(mutant, "location", "start", "column"))}`,
    String(at(mutant, "mutatorName")),
    String(at(mutant, "status")),
  ].join(" ");

export const scoreOf = (mutants: readonly unknown[]) => {
  const found = mutants.map(verdictOf);
  if (found.includes(undefined)) {
    return undefined;
  }
  const detected = found.filter((verdict) => verdict === "detected").length;
  const counted = detected + found.filter((verdict) => verdict === "missed").length;
  return {
    score: counted === 0 ? 100 : (100 * detected) / counted,
    alsoMissed: mutants.filter(alsoMissed).map(named),
  };
};
