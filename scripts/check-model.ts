import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveJar, resolveJava } from "./tlc-runtime.ts";
import {
  actionHitsOf,
  type ConfigSummary,
  controlConfig,
  definedPropertiesOf,
  livenessNamesOf,
  MODEL_GROUPS,
  meets,
  missingTargets,
  parseCli,
  parseConfig,
  parseExpectations,
  subsumes,
  unfiredFromCoverage,
  verdictOf,
} from "./tlc-verdict.ts";
import { generateAllWitnesses } from "./tlc-witness-gen.ts";
import {
  buildNegativeControls,
  buildTraceConfig,
  DEFAULT_REFUSE_LIMIT,
  EXTERNAL_NEXT_ACTIONS,
  missingTraceActions,
  missingWitnessOutcomes,
  parseDeclaredTraceActions,
  parseNextActions,
  parseWitnesses,
  readTraceActions,
  readTraceMeta,
  renderTraceDataModule,
  unaccountedNextActions,
} from "./trace-format.ts";

const TLA_MODULES = [
  "Types.tla",
  "Clipper.tla",
  "Mutants.tla",
  "TraceData.tla",
  "TraceClipper.tla",
];
const WITNESS_FIXTURE = "test/fixtures/tlc-witnesses.json";
const STRUCTURAL_INVARIANTS = new Set(["TypeOK", "OpenHasFreeTab"]);
const DEFINED_IN_TYPES = new Set(["TypeOK"]);
const POPUP_LIVENESS = new Set(["DesignPopupLiveness", "DesignHealthyWorker"]);
const GROUPS = new Set<string>(MODEL_GROUPS);

const java = resolveJava();
const jar = resolveJar();
const clipperSource = readFileSync("model/Clipper.tla", "utf8");
const livenessProperties = livenessNamesOf(clipperSource);
const definedProperties = definedPropertiesOf(clipperSource);

const runSany = (): boolean => {
  const scratch = mkdtempSync(join(tmpdir(), "sany-"));
  const { status, stdout, stderr } = spawnSync(
    java,
    [`-Djava.io.tmpdir=${scratch}`, "-cp", jar, "tla2sany.SANY", ...TLA_MODULES],
    {
      cwd: "model",
      encoding: "utf8",
    },
  );
  rmSync(scratch, { recursive: true, force: true });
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
): { summaries: Map<string, ConfigSummary>; invalid: string[] } => {
  const summaries = new Map<string, ConfigSummary>();
  const invalid: string[] = [];
  for (const name of cfgNames) {
    const text = readFileSync(join("model", `${name}.cfg`), "utf8");
    const parsed = parseConfig(text);
    if (parsed === undefined) {
      invalid.push(`model/${name}.cfg does not match the allowed strict TLC config grammar`);
    } else {
      summaries.set(name, parsed);
    }
  }
  return { summaries, invalid };
};

const singleDesignProblems = (name: string, expected: string, summary: ConfigSummary): string[] => [
  ...(expected === "pass" ? [] : [`${name} must expect "pass", got "${expected}"`]),
  ...[...STRUCTURAL_INVARIANTS]
    .filter((required) => !summary.invariants.includes(required))
    .map((required) => `${name} is missing structural invariant ${required} in INVARIANTS`),
];

const designManifestProblems = (
  entries: Record<string, string>,
  summaries: ReadonlyMap<string, ConfigSummary>,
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
    problems.push(...singleDesignProblems(name, expected, summary));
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
  const { summaries, invalid } = readConfigs(cfgNames);
  const {
    problems: designProblems,
    declared,
    designs,
  } = designManifestProblems(entries, summaries);
  const problems = [
    ...diffConfigFiles(cfgNames, new Set(Object.keys(entries))),
    ...invalid,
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
  lightweight?: boolean;
  traceDataOverride?: string;
};

const runTlc = (run: TlcRun): boolean => {
  const scratch = mkdtempSync(join(tmpdir(), "tlc-"));
  for (const file of TLA_MODULES) {
    copyFileSync(join("model", file), join(scratch, file));
  }
  if (run.traceDataOverride !== undefined) {
    writeFileSync(join(scratch, "TraceData.tla"), run.traceDataOverride);
  }
  writeFileSync(join(scratch, `${run.cfgName}.cfg`), run.cfgText);
  const args = [
    `-Djava.io.tmpdir=${scratch}`,
    run.lightweight === true ? "-Xmx512m" : "-Xmx2g",
    "-XX:+UseParallelGC",
    "-cp",
    jar,
    "tlc2.TLC",
    "-deadlock",
    ...(run.finalLivenessOnly ? ["-lncheck", "final"] : []),
    "-workers",
    run.lightweight === true ? "1" : "2",
    ...(run.measureCoverage ? ["-coverage", "60"] : []),
    "-metadir",
    join(scratch, "states"),
    "-config",
    `${run.cfgName}.cfg`,
    run.moduleFile,
  ];
  const started = Date.now();
  const { status, stdout, stderr } = spawnSync(java, args, {
    cwd: scratch,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  rmSync(scratch, { recursive: true, force: true });
  if (run.measureCoverage) {
    mergeHits(stdout);
  }
  const verdict = verdictOf(stdout, parseConfig(run.cfgText)?.properties ?? [], status);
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
  (parseConfig(cfgText)?.properties ?? []).some((prop) => livenessProperties.has(prop));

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

const checkTraceActionCoverage = (
  traceDataRaw: string,
  witnesses: readonly { readonly steps: readonly { readonly action: string }[] }[],
): boolean => {
  const nextActions = parseNextActions(clipperSource);
  const declaredTraceActions = parseDeclaredTraceActions(
    readFileSync("model/TraceClipper.tla", "utf8"),
  );
  if (nextActions === undefined) {
    process.stderr.write(
      "FAIL trace action coverage: failed to parse Next actions from model/Clipper.tla\n",
    );
    return false;
  }
  const tlcActions = [...totalHits.keys()];
  const parsedSet = new Set(nextActions);
  const parserMissed = tlcActions.filter((action) => !parsedSet.has(action));
  const tlcMissed = nextActions.filter((action) => !totalHits.has(action));
  if (tlcActions.length === 0 || parserMissed.length > 0 || tlcMissed.length > 0) {
    process.stderr.write(
      `FAIL trace action coverage: Next parser and TLC coverage diverged (parserMissed=[${parserMissed.join(", ")}], tlcMissed=[${tlcMissed.join(", ")}])\n`,
    );
    return false;
  }
  const unaccounted = unaccountedNextActions(
    tlcActions,
    declaredTraceActions,
    EXTERNAL_NEXT_ACTIONS,
  );
  if (unaccounted.length > 0) {
    process.stderr.write(
      `FAIL trace action coverage: Clipper.tla Next actions missing from ActionNamed and EXTERNAL_NEXT_ACTIONS: ${unaccounted.join(", ")}\n`,
    );
    return false;
  }
  const observedTraceActions = new Set<string>(readTraceActions(traceDataRaw));
  for (const witness of witnesses) {
    for (const step of witness.steps) {
      observedTraceActions.add(step.action);
    }
  }
  const uncoveredTraceActions = missingTraceActions(declaredTraceActions, observedTraceActions);
  if (declaredTraceActions.length === 0 || uncoveredTraceActions.length > 0) {
    process.stderr.write(
      declaredTraceActions.length === 0
        ? "FAIL trace action coverage: no ActionNamed entries found in model/TraceClipper.tla\n"
        : `FAIL trace action coverage: unexercised ActionNamed entries: ${uncoveredTraceActions.join(", ")}\n`,
    );
    return false;
  }
  process.stdout.write(
    `ok   trace action coverage: ${String(declaredTraceActions.length)}/${String(tlcActions.length)} Next actions exercised (${String(EXTERNAL_NEXT_ACTIONS.length)} external excluded)\n`,
  );
  return true;
};

const runTraceDriftGate = (): boolean => {
  const traceDataRaw = readFileSync("model/TraceData.tla", "utf8");
  const traceMeta = readTraceMeta(traceDataRaw);
  if (traceMeta.length === 0) {
    process.stderr.write("FAIL trace drift: model/TraceData.tla has zero traces\n");
    return false;
  }
  const codeTracesOk = traceMeta
    .map((meta, index) =>
      runTlc({
        label: `TraceData[${String(index + 1)}](${meta.name})`,
        moduleFile: "TraceClipper.tla",
        cfgName: `TraceData_${String(index + 1)}`,
        cfgText: buildTraceConfig(index + 1, meta.coupons, meta.maxInFlight, DEFAULT_REFUSE_LIMIT),
        expected: "TraceNotAccepted",
        finalLivenessOnly: true,
        measureCoverage: false,
        lightweight: true,
      }),
    )
    .every(Boolean);

  const committedRaw = readFileSync(WITNESS_FIXTURE, "utf8");
  const witnesses = parseWitnesses(JSON.parse(committedRaw));
  if (witnesses === undefined) {
    process.stderr.write(`FAIL witness drift: ${WITNESS_FIXTURE} failed schema validation\n`);
    return false;
  }
  const missing = missingWitnessOutcomes(witnesses);
  if (missing.length > 0) {
    process.stderr.write(`FAIL witness drift: missing outcomes ${missing.join(", ")}\n`);
    return false;
  }
  if (!checkTraceActionCoverage(traceDataRaw, witnesses)) {
    return false;
  }

  const freshWitnesses = generateAllWitnesses(java, jar);
  const freshRaw = `${JSON.stringify(freshWitnesses, null, 2)}\n`;
  if (freshRaw !== committedRaw) {
    process.stderr.write(
      `FAIL witness drift: ${WITNESS_FIXTURE} is stale; run pnpm generate:drift\n`,
    );
    return false;
  }
  process.stdout.write(
    `ok   witness freshness: ${String(witnesses.length)} deterministic TLC witnesses match ${WITNESS_FIXTURE}\n`,
  );

  const witnessModule = renderTraceDataModule(witnesses);
  const witnessesOk = witnesses
    .map((witness, index) =>
      runTlc({
        label: `Witness(${witness.name})`,
        moduleFile: "TraceClipper.tla",
        cfgName: `Witness_${String(index + 1)}`,
        cfgText: buildTraceConfig(
          index + 1,
          witness.coupons,
          witness.maxInFlight,
          DEFAULT_REFUSE_LIMIT,
        ),
        expected: "TraceNotAccepted",
        finalLivenessOnly: true,
        measureCoverage: false,
        lightweight: true,
        traceDataOverride: witnessModule,
      }),
    )
    .every(Boolean);

  const doneWitness = witnesses.find((w) => w.outcome === "done");
  const blockedWitness = witnesses.find((w) => w.outcome === "blocked");
  const stoppedWitness = witnesses.find((w) => w.outcome === "stopped");
  if (doneWitness === undefined || blockedWitness === undefined || stoppedWitness === undefined) {
    return false;
  }
  const corrupt = buildNegativeControls({
    done: doneWitness,
    blocked: blockedWitness,
    stopped: stoppedWitness,
  });
  const corruptModule = renderTraceDataModule(corrupt);
  const controlsOk = corrupt
    .map((trace, index) =>
      runTlc({
        label: `TraceControl(${trace.name})`,
        moduleFile: "TraceClipper.tla",
        cfgName: `TraceControl_${String(index + 1)}`,
        cfgText: buildTraceConfig(
          index + 1,
          trace.coupons,
          trace.maxInFlight,
          DEFAULT_REFUSE_LIMIT,
        ),
        expected: "pass",
        finalLivenessOnly: true,
        measureCoverage: false,
        lightweight: true,
        traceDataOverride: corruptModule,
      }),
    )
    .every(Boolean);

  return codeTracesOk && witnessesOk && controlsOk;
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
    return checkActionCoverage() && configsOk && runTraceDriftGate();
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
} else if (!validateManifest(expectations) || !runSany()) {
  process.exitCode = 1;
} else {
  const ok = controlsOnly
    ? runControls(expectations, selectedConfigs)
    : runSuite(expectations, selectedConfigs, selectedGroup);
  process.exitCode = ok ? 0 : 1;
}
