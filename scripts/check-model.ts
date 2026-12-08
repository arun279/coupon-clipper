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
import { delimiter, dirname, join, resolve } from "node:path";
import { at } from "../src/shape.ts";
import {
  actionHitsOf,
  type ConfigSummary,
  controlConfig,
  definedPropertiesOf,
  hasRestrictedSection,
  livenessNamesOf,
  MODEL_GROUPS,
  meets,
  missingTargets,
  parseCli,
  parseExpectations,
  parseJavaMajor,
  parseJavapKeywords,
  propertiesOf,
  subsumes,
  summarizeConfig,
  TLC_KEYWORDS,
  unfiredFromCoverage,
  verdictOf,
} from "./tlc-verdict.ts";

const TOOLS_MANIFEST = ".github/actions/setup/tools.json";
const TLA_MODULES = ["Types.tla", "Clipper.tla", "Mutants.tla"];
const STRUCTURAL_INVARIANTS = new Set(["TypeOK", "OpenHasFreeTab"]);
const DEFINED_IN_TYPES = new Set(["TypeOK"]);
const POPUP_LIVENESS = new Set(["DesignPopupLiveness", "DesignHealthyWorker"]);
const GROUPS = new Set<string>(MODEL_GROUPS);
const MIN_JAVA_MAJOR = 21;

const javaAtLeast21 = (command: string): boolean => {
  const probe = spawnSync(command, ["-version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    return false;
  }
  const major = parseJavaMajor(`${probe.stdout}${probe.stderr}`);
  return major !== undefined && major >= MIN_JAVA_MAJOR;
};

const resolveDarwinJava = (): string | undefined => {
  const probe = spawnSync("/usr/libexec/java_home", ["-v", "21"], { encoding: "utf8" });
  const darwinHome = probe.status === 0 ? probe.stdout.trim() : "";
  const darwinJava = darwinHome === "" ? "" : join(darwinHome, "bin", "java");
  if (darwinJava !== "" && existsSync(darwinJava) && javaAtLeast21(darwinJava)) {
    return darwinJava;
  }
  return [
    "/opt/homebrew/opt/openjdk@21/bin/java",
    "/usr/local/opt/openjdk@21/bin/java",
    "/opt/homebrew/opt/openjdk/bin/java",
    "/usr/local/opt/openjdk/bin/java",
  ].find((candidate) => existsSync(candidate) && javaAtLeast21(candidate));
};

const resolveJava = (): string => {
  const fromHome = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "";
  if (fromHome !== "" && existsSync(fromHome) && javaAtLeast21(fromHome)) {
    return fromHome;
  }
  if (javaAtLeast21("java")) {
    return "java";
  }
  const darwin = process.platform === "darwin" ? resolveDarwinJava() : undefined;
  if (darwin !== undefined) {
    return darwin;
  }
  throw new Error("Java 21+ is required; set JAVA_HOME or put java 21+ on PATH");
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
const clipperSource = readFileSync("model/Clipper.tla", "utf8");
const livenessProperties = livenessNamesOf(clipperSource);
const definedProperties = definedPropertiesOf(clipperSource);

const verifyTlcKeywords = (): boolean => {
  const javap = java === "java" ? "javap" : join(dirname(java), "javap");
  const probe = spawnSync(javap, ["-cp", jar, "-c", "tlc2.tool.impl.ModelConfig"], {
    encoding: "utf8",
  });
  if (probe.status !== 0) {
    process.stderr.write(`FAIL javap could not inspect ModelConfig: ${probe.stderr}\n`);
    return false;
  }
  const actual = parseJavapKeywords(probe.stdout);
  const missing = [...actual].filter((kw) => !TLC_KEYWORDS.has(kw));
  const extra = [...TLC_KEYWORDS].filter((kw) => !actual.has(kw));
  if (actual.size === 0 || missing.length > 0 || extra.length > 0) {
    process.stderr.write(
      `FAIL TLC_KEYWORDS drift against jar: missing=[${missing.join(", ")}] extra=[${extra.join(", ")}]\n`,
    );
    return false;
  }
  return true;
};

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
  const parsed = parseExpectations(JSON.parse(readFileSync("model/expectations.json", "utf8")));
  if (parsed === undefined) {
    throw new Error("model/expectations.json must be an object mapping config names to strings");
  }
  return parsed;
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
  ...[...expectedNames]
    .filter((name) => !name.startsWith("Design") && !name.startsWith("Mutant_"))
    .map((name) => `${name} must start with "Design" or "Mutant_"`),
];

const readConfigs = (
  cfgNames: ReadonlySet<string>,
): { summaries: Map<string, ConfigSummary>; raw: Map<string, string> } => {
  const summaries = new Map<string, ConfigSummary>();
  const raw = new Map<string, string>();
  for (const name of cfgNames) {
    const text = readFileSync(join("model", `${name}.cfg`), "utf8");
    raw.set(name, text);
    summaries.set(name, summarizeConfig(text));
  }
  return { summaries, raw };
};

const singleDesignProblems = (
  name: string,
  expected: string,
  summary: ConfigSummary,
  rawText: string,
): string[] => [
  ...(expected === "pass" ? [] : [`${name} must expect "pass", got "${expected}"`]),
  ...(hasRestrictedSection(rawText)
    ? [
        `${name} must not declare operator overrides (<-) or VIEW, SYMMETRY, TYPE, TYPE_CONSTRAINT, CONSTRAINT, ACTION_CONSTRAINT, INIT, or NEXT`,
      ]
    : []),
  ...[...STRUCTURAL_INVARIANTS]
    .filter((required) => !summary.checks.has(required))
    .map((required) => `${name} is missing structural invariant ${required}`),
];

const designManifestProblems = (
  entries: Record<string, string>,
  summaries: ReadonlyMap<string, ConfigSummary>,
  raw: ReadonlyMap<string, string>,
): {
  problems: string[];
  declared: Set<string>;
  designs: ConfigSummary[];
} => {
  const problems: string[] = [];
  const declared = new Set<string>();
  const allDeclared = new Set<string>();
  const designs: ConfigSummary[] = [];
  for (const [name, expected] of Object.entries(entries)) {
    const summary = name.startsWith("Design") ? summaries.get(name) : undefined;
    if (summary === undefined) {
      continue;
    }
    designs.push(summary);
    problems.push(...singleDesignProblems(name, expected, summary, raw.get(name) ?? ""));
    for (const check of summary.checks) {
      allDeclared.add(check);
      if (!STRUCTURAL_INVARIANTS.has(check)) {
        declared.add(check);
      }
    }
  }
  const undeclared = missingTargets(definedProperties, allDeclared);
  if (undeclared.length > 0) {
    problems.push(
      `Clipper.tla properties not declared in any Design config: ${undeclared.join(", ")}`,
    );
  }
  const missingDefinitions = [...allDeclared].filter(
    (name) => !DEFINED_IN_TYPES.has(name) && !definedProperties.has(name),
  );
  if (missingDefinitions.length > 0) {
    problems.push(
      `Design configs declare checks missing from Clipper.tla property section: ${missingDefinitions.join(", ")}`,
    );
  }
  return { problems, declared, designs };
};

const singleMutantProblems = (
  name: string,
  expected: string,
  summary: ConfigSummary,
  declared: ReadonlySet<string>,
  designs: readonly ConfigSummary[],
): string[] => {
  const problems: string[] = [];
  if (expected === "pass") {
    problems.push(`${name} must not expect "pass"`);
  }
  const nonStructural = [...summary.checks].filter((check) => !STRUCTURAL_INVARIANTS.has(check));
  if (nonStructural.length !== 1 || nonStructural[0] !== expected) {
    problems.push(
      `${name} must declare only its expected target ${expected} besides TypeOK, found [${nonStructural.join(", ")}]`,
    );
  }
  if (!declared.has(expected)) {
    problems.push(`${name} targets ${expected}, which no Design config declares`);
  }
  if (!designs.some((design) => subsumes(design, summary, expected))) {
    problems.push(`${name} is not subsumed by any Design config declaring ${expected}`);
  }
  return problems;
};

const mutantManifestProblems = (
  entries: Record<string, string>,
  summaries: ReadonlyMap<string, ConfigSummary>,
  declared: ReadonlySet<string>,
  designs: readonly ConfigSummary[],
): string[] => {
  const targeted = new Set<string>();
  const problems: string[] = [];
  for (const [name, expected] of Object.entries(entries)) {
    if (!name.startsWith("Mutant_")) {
      continue;
    }
    targeted.add(expected);
    const summary = summaries.get(name);
    if (summary !== undefined) {
      problems.push(...singleMutantProblems(name, expected, summary, declared, designs));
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
  const { summaries, raw } = readConfigs(cfgNames);
  const {
    problems: designProblems,
    declared,
    designs,
  } = designManifestProblems(entries, summaries, raw);
  const problems = [
    ...diffConfigFiles(cfgNames, new Set(Object.keys(entries))),
    ...designProblems,
    ...mutantManifestProblems(entries, summaries, declared, designs),
  ];
  if (problems.length > 0) {
    process.stderr.write(problems.map((line) => `FAIL manifest: ${line}\n`).join(""));
    return false;
  }
  process.stdout.write(
    `ok   manifest: ${String(cfgNames.size)} configs, ${String(declared.size)} properties targeted and subsumed\n`,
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

const isLivenessConfig = (cfgText: string): boolean =>
  propertiesOf(cfgText).some((prop) => livenessProperties.has(prop));

const runConfigEntry = (config: string, expected: string): boolean => {
  const cfgText = readFileSync(join("model", `${config}.cfg`), "utf8");
  const isMutant = config.startsWith("Mutant_");
  const hasLiveness = isLivenessConfig(cfgText);
  return runTlc({
    label: config,
    moduleFile: isMutant ? "Mutants.tla" : "Clipper.tla",
    cfgName: config,
    cfgText,
    expected,
    finalLivenessOnly: !isMutant,
    measureCoverage: !isMutant && !hasLiveness,
  });
};

const checkActionCoverage = (): boolean => {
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
  return true;
};

const matchesGroup = (group: string, config: string): boolean => {
  const isMutant = config.startsWith("Mutant_");
  if (group === "mutants-controls") {
    return isMutant;
  }
  if (isMutant) {
    return false;
  }
  const hasLiveness = isLivenessConfig(readFileSync(join("model", `${config}.cfg`), "utf8"));
  if (group === "safety") {
    return !hasLiveness;
  }
  return hasLiveness && (group === "liveness-popup") === POPUP_LIVENESS.has(config);
};

const runSuite = (
  entries: Record<string, string>,
  selected: readonly string[],
  group: string | undefined,
): boolean => {
  const chosen = Object.entries(entries).filter(([config]) => {
    if (group !== undefined) {
      return matchesGroup(group, config);
    }
    return selected.length === 0 || selected.includes(config);
  });
  if (chosen.length === 0) {
    process.stderr.write("FAIL selection matched zero configs\n");
    return false;
  }
  const configsOk = chosen
    .map(([config, expected]) => runConfigEntry(config, expected))
    .every(Boolean);
  if (group === "mutants-controls") {
    return configsOk && runControls(entries, []);
  }
  if (group === "safety" || (group === undefined && selected.length === 0)) {
    return checkActionCoverage() && configsOk;
  }
  return configsOk;
};

const {
  controlsOnly,
  group: selectedGroup,
  selected: selectedConfigs,
} = parseCli(process.argv.slice(2), process.env.MODEL_GROUP);

const expectations = readExpectations();
const unknownConfigs = selectedConfigs.filter((name) => !(name in expectations));
if (selectedGroup !== undefined && !GROUPS.has(selectedGroup)) {
  process.stderr.write(`FAIL unknown group: ${selectedGroup}\n`);
  process.exitCode = 1;
} else if (controlsOnly && selectedGroup !== undefined) {
  process.stderr.write("FAIL cannot combine --controls with --group / MODEL_GROUP\n");
  process.exitCode = 1;
} else if (selectedGroup !== undefined && selectedConfigs.length > 0) {
  process.stderr.write("FAIL cannot combine --group / MODEL_GROUP with explicit config names\n");
  process.exitCode = 1;
} else if (unknownConfigs.length > 0) {
  process.stderr.write(`FAIL unknown config(s): ${unknownConfigs.join(", ")}\n`);
  process.exitCode = 1;
} else if (!verifyTlcKeywords() || !validateManifest(expectations) || !runSany()) {
  process.exitCode = 1;
} else {
  const ok = controlsOnly
    ? runControls(expectations, selectedConfigs)
    : runSuite(expectations, selectedConfigs, selectedGroup);
  process.exitCode = ok ? 0 : 1;
}
