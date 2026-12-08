import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { at, isObject } from "../src/shape.ts";
import {
  actionHitsOf,
  controlConfig,
  invariantsOf,
  meets,
  missingTargets,
  propertiesOf,
  unfiredFromCoverage,
  verdictOf,
} from "./tlc-verdict.ts";

const TOOLS_MANIFEST = ".github/actions/setup/tools.json";
const TLA_MODULES = ["Types.tla", "Clipper.tla", "Mutants.tla"];
const LIVENESS_PROPERTIES = new Set([
  "EveryRunEnds",
  "TabsGetClosed",
  "EventuallyClipped",
  "PopupAlwaysSettles",
  "HealthyWorkerAnswers",
  "GoesQuiet",
]);

const javaWorks = (command: string): boolean =>
  spawnSync(command, ["-version"], { encoding: "utf8" }).status === 0;

const resolveDarwinJava = (): string | undefined => {
  const probe = spawnSync("/usr/libexec/java_home", ["-v", "21"], { encoding: "utf8" });
  const darwinHome = probe.status === 0 ? probe.stdout.trim() : "";
  const darwinJava = darwinHome === "" ? "" : join(darwinHome, "bin", "java");
  if (darwinJava !== "" && existsSync(darwinJava)) {
    return darwinJava;
  }
  return [
    "/opt/homebrew/opt/openjdk@21/bin/java",
    "/usr/local/opt/openjdk@21/bin/java",
    "/opt/homebrew/opt/openjdk/bin/java",
    "/usr/local/opt/openjdk/bin/java",
  ].find((candidate) => existsSync(candidate));
};

const resolveJava = (): string => {
  const fromHome = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "";
  if (fromHome !== "" && existsSync(fromHome)) {
    return fromHome;
  }
  if (javaWorks("java")) {
    return "java";
  }
  const darwin = process.platform === "darwin" ? resolveDarwinJava() : undefined;
  if (darwin !== undefined) {
    return darwin;
  }
  throw new Error("Java 21+ is required; set JAVA_HOME or put java on PATH");
};

const resolveJar = (): string => {
  const found = (process.env.PATH ?? "")
    .split(delimiter)
    .map((directory) => resolve(directory, "tla2tools"))
    .find((path) => existsSync(path));
  if (found === undefined) {
    throw new Error(`tla2tools is not on PATH; install it from ${TOOLS_MANIFEST}`);
  }
  const manifest: unknown = JSON.parse(readFileSync(TOOLS_MANIFEST, "utf8"));
  const expectedSha = at(manifest, "tla2tools", "sha256");
  if (typeof expectedSha !== "string") {
    throw new Error(`${TOOLS_MANIFEST} is missing tla2tools.sha256`);
  }
  const actualSha = createHash("sha256").update(readFileSync(found)).digest("hex");
  if (actualSha !== expectedSha) {
    throw new Error(`tla2tools SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}`);
  }
  return found;
};

const java = resolveJava();
const jar = resolveJar();

const runSany = (): boolean => {
  const { status, stdout, stderr } = spawnSync(
    java,
    ["-cp", jar, "tla2sany.SANY", ...TLA_MODULES],
    {
      cwd: "model",
      encoding: "utf8",
    },
  );
  const bad = status !== 0 || /Error|Aborting|Warning/i.test(`${stdout}${stderr}`);
  process.stdout.write(`${bad ? "FAIL" : "ok  "} SANY ${TLA_MODULES.join(" ")}\n`);
  if (bad) {
    process.stderr.write(`${stdout}${stderr}\n`);
  }
  return !bad;
};

const readExpectations = (): Record<string, string> => {
  const raw: unknown = JSON.parse(readFileSync("model/expectations.json", "utf8"));
  if (!isObject(raw)) {
    throw new Error("model/expectations.json is not an object");
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw new Error(`model/expectations.json entry ${key} is not a string`);
    }
    result[key] = value;
  }
  return result;
};

const diffConfigFiles = (
  cfgNames: ReadonlySet<string>,
  expectedNames: ReadonlySet<string>,
): string[] => [
  ...[...cfgNames]
    .filter((name) => !expectedNames.has(name))
    .map((name) => `model/${name}.cfg is missing from model/expectations.json`),
  ...[...expectedNames]
    .filter((name) => !cfgNames.has(name))
    .map((name) => `model/expectations.json lists ${name} without model/${name}.cfg`),
];

const declaredDesignProperties = (cfgNames: ReadonlySet<string>): Set<string> => {
  const declared = new Set<string>();
  for (const name of cfgNames) {
    if (!name.startsWith("Design")) {
      continue;
    }
    const cfgText = readFileSync(join("model", `${name}.cfg`), "utf8");
    for (const inv of invariantsOf(cfgText)) {
      if (inv !== "TypeOK") {
        declared.add(inv);
      }
    }
    for (const prop of propertiesOf(cfgText)) {
      declared.add(prop);
    }
  }
  return declared;
};

const mutantManifestProblems = (
  entries: Record<string, string>,
  cfgNames: ReadonlySet<string>,
  declared: ReadonlySet<string>,
): string[] => {
  const targeted = new Set<string>();
  const problems: string[] = [];
  for (const [name, expected] of Object.entries(entries)) {
    if (!name.startsWith("Mutant_") || !cfgNames.has(name)) {
      continue;
    }
    targeted.add(expected);
    const liveness = propertiesOf(readFileSync(join("model", `${name}.cfg`), "utf8")).filter(
      (prop) => LIVENESS_PROPERTIES.has(prop),
    );
    if (liveness.length > 1) {
      problems.push(`${name} declares multiple liveness properties: ${liveness.join(", ")}`);
    }
  }
  const uncovered = missingTargets(declared, targeted);
  if (uncovered.length > 0) {
    problems.push(`properties without a targeting mutant: ${uncovered.join(", ")}`);
  }
  return problems;
};

const validateManifest = (entries: Record<string, string>): boolean => {
  const cfgNames = new Set(
    readdirSync("model")
      .filter((name) => name.endsWith(".cfg"))
      .map((name) => name.slice(0, -4)),
  );
  const declared = declaredDesignProperties(cfgNames);
  const problems = [
    ...diffConfigFiles(cfgNames, new Set(Object.keys(entries))),
    ...mutantManifestProblems(entries, cfgNames, declared),
  ];
  if (problems.length > 0) {
    process.stderr.write(problems.map((line) => `FAIL manifest: ${line}\n`).join(""));
    return false;
  }
  process.stdout.write(
    `ok   manifest: ${String(cfgNames.size)} configs, ${String(declared.size)} properties targeted\n`,
  );
  return true;
};

const totalHits = new Map<string, number>();

const mergeHits = (output: string) => {
  for (const [action, count] of actionHitsOf(output, "Clipper")) {
    totalHits.set(action, (totalHits.get(action) ?? 0) + count);
  }
};

type TlcRun = {
  label: string;
  moduleFile: string;
  cfgName: string;
  cfgText: string;
  expected: string;
  finalLivenessOnly: boolean;
  measureCoverage: boolean;
};

const runTlc = (run: TlcRun): boolean => {
  const scratch = mkdtempSync(join(tmpdir(), "tlc-"));
  for (const file of TLA_MODULES) {
    copyFileSync(join("model", file), join(scratch, file));
  }
  writeFileSync(join(scratch, `${run.cfgName}.cfg`), run.cfgText);
  const args = [
    "-Xmx2g",
    "-XX:+UseParallelGC",
    "-cp",
    jar,
    "tlc2.TLC",
    "-deadlock",
    ...(run.finalLivenessOnly ? ["-lncheck", "final"] : []),
    "-workers",
    "2",
    ...(run.measureCoverage ? ["-coverage", "60"] : []),
    "-metadir",
    join(scratch, "states"),
    "-config",
    `${run.cfgName}.cfg`,
    run.moduleFile,
  ];
  const started = Date.now();
  const { stdout, stderr } = spawnSync(java, args, {
    cwd: scratch,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  rmSync(scratch, { recursive: true, force: true });
  if (run.measureCoverage) {
    mergeHits(stdout);
  }
  const verdict = verdictOf(stdout, propertiesOf(run.cfgText));
  const ok = meets(run.expected, verdict);
  const seconds = Math.round((Date.now() - started) / 1000);
  process.stdout.write(
    `${ok ? "ok  " : "FAIL"} ${run.label}: expected ${run.expected}, got ${verdict.join(" + ") || "no verdict"} (${String(seconds)} s)\n`,
  );
  if (!ok) {
    process.stdout.write(`${stdout.slice(-4000)}${stderr}\n`);
  }
  return ok;
};

const runControls = (entries: Record<string, string>, selected: readonly string[]): boolean => {
  const targets = Object.entries(entries).filter(
    ([config]) =>
      config.startsWith("Mutant_") && (selected.length === 0 || selected.includes(config)),
  );
  if (targets.length === 0) {
    process.stderr.write("FAIL --controls matched zero mutant configs\n");
    return false;
  }
  return targets
    .map(([config, expected]) =>
      runTlc({
        label: `control(${config})`,
        moduleFile: "Clipper.tla",
        cfgName: config,
        cfgText: controlConfig(readFileSync(join("model", `${config}.cfg`), "utf8"), expected),
        expected: "pass",
        finalLivenessOnly: true,
        measureCoverage: false,
      }),
    )
    .every(Boolean);
};

const runSuite = (entries: Record<string, string>, selected: readonly string[]): boolean => {
  const chosen = Object.entries(entries).filter(
    ([config]) => selected.length === 0 || selected.includes(config),
  );
  const configsOk = chosen
    .map(([config, expected]) => {
      const cfgText = readFileSync(join("model", `${config}.cfg`), "utf8");
      const isMutant = config.startsWith("Mutant_");
      const hasLiveness = propertiesOf(cfgText).some((prop) => LIVENESS_PROPERTIES.has(prop));
      return runTlc({
        label: config,
        moduleFile: isMutant ? "Mutants.tla" : "Clipper.tla",
        cfgName: config,
        cfgText,
        expected,
        finalLivenessOnly: !isMutant,
        measureCoverage: !isMutant && !hasLiveness,
      });
    })
    .every(Boolean);

  if (selected.length > 0) {
    return configsOk;
  }
  const missing = unfiredFromCoverage(totalHits);
  if (totalHits.size === 0 || missing.length > 0) {
    process.stderr.write(
      totalHits.size === 0
        ? "FAIL action coverage: no actions reported\n"
        : `FAIL action coverage: unfired actions: ${missing.join(", ")}\n`,
    );
    return false;
  }
  process.stdout.write(`ok   action coverage: all ${String(totalHits.size)} actions fired\n`);
  return configsOk;
};

const cliArgs = process.argv.slice(2);
const controlsOnly = cliArgs.includes("--controls");
const selectedConfigs = cliArgs.filter((arg) => arg !== "--controls");

const expectations = readExpectations();
const unknownConfigs = selectedConfigs.filter((name) => !(name in expectations));
if (unknownConfigs.length > 0) {
  process.stderr.write(`FAIL unknown config(s): ${unknownConfigs.join(", ")}\n`);
  process.exitCode = 1;
} else if (!validateManifest(expectations) || !runSany()) {
  process.exitCode = 1;
} else {
  const ok = controlsOnly
    ? runControls(expectations, selectedConfigs)
    : runSuite(expectations, selectedConfigs);
  process.exitCode = ok ? 0 : 1;
}
