import { globSync, readFileSync } from "node:fs";

const minimumScore = new Map([
  ["src/kroger.ts", 90],
  ["src/marks.ts", 90],
  ["src/popup.ts", 80],
  ["src/messages.ts", 90],
  ["src/run.ts", 90],
  ["src/shape.ts", 90],
  ["src/state.ts", 90],
  ["src/transport.ts", 80],
  ["src/view.ts", 90],
  ["src/worker.ts", 80],
]);

const DETECTED = new Set(["Killed", "Timeout"]);
const MISSED = new Set(["Survived", "NoCoverage"]);

const statusesOf = (file: unknown): string[] | undefined => {
  const mutants =
    typeof file === "object" && file !== null && "mutants" in file ? file.mutants : undefined;
  if (!Array.isArray(mutants)) {
    return undefined;
  }
  const statuses = mutants.map((mutant: unknown) =>
    typeof mutant === "object" && mutant !== null && "status" in mutant ? mutant.status : undefined,
  );
  return statuses.every((status) => typeof status === "string") ? statuses : undefined;
};

const filesOf = (path: string): [string, unknown][] => {
  const report: unknown = JSON.parse(readFileSync(path, "utf8"));
  const files =
    typeof report === "object" && report !== null && "files" in report ? report.files : undefined;
  if (typeof files !== "object" || files === null) {
    throw new Error(`${path} has no files`);
  }
  return Object.entries(files);
};

const reports =
  process.argv.length > 2 ? process.argv.slice(2) : globSync("reports/mutation/*.json");
const files: Record<string, { mutants: unknown[] }> = {};
for (const [path, file] of reports.flatMap(filesOf)) {
  const mutants: unknown[] =
    typeof file === "object" && file !== null && "mutants" in file && Array.isArray(file.mutants)
      ? file.mutants
      : [];
  files[path] = { mutants: [...(files[path]?.mutants ?? []), ...mutants] };
}

const problems = Object.entries(files).flatMap(([path, file]: [string, unknown]) => {
  const minimum = minimumScore.get(path);
  const statuses = statusesOf(file);
  if (minimum === undefined) {
    return [`${path}: no mutation threshold; add one to scripts/check-mutation.ts`];
  }
  if (statuses === undefined) {
    return [`${path}: the report lists no mutant statuses`];
  }
  const detected = statuses.filter((status) => DETECTED.has(status)).length;
  const counted = detected + statuses.filter((status) => MISSED.has(status)).length;
  const score = counted === 0 ? 100 : (100 * detected) / counted;
  const timedOut = statuses.filter((status) => status === "Timeout").length;
  process.stdout.write(
    `${path}: ${score.toFixed(2)}% (minimum ${String(minimum)}%), ${String(timedOut)} timed out\n`,
  );
  return score < minimum
    ? [`${path}: mutation score ${score.toFixed(2)}% is below ${String(minimum)}%`]
    : [];
});

const missing = [...minimumScore.keys()].filter((path) => !(path in files));

if (problems.length > 0 || missing.length > 0) {
  process.stderr.write(
    [...problems, ...missing.map((path) => `${path}: missing from the mutation report`)]
      .map((line) => `${line}\n`)
      .join(""),
  );
  process.exitCode = 1;
}
