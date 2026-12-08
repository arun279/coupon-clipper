import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { at, isObject } from "../src/shape.ts";
import { actionHitsOf, meets, propertiesOf, unfiredActions, verdictOf } from "./tlc-verdict.ts";

const TOOLS_MANIFEST = ".github/actions/setup/tools.json";
const TLA_MODULES = ["Types.tla", "Clipper.tla", "Mutants.tla"];

const REQUIRED_ACTIONS = [
  "WakeWorker",
  "ReconcileGet",
  "ReconcileArm",
  "DeadWriteOff",
  "DeadQuery",
  "DeadRemove",
  "IdleStop",
  "OnAlarm",
  "AlarmSweepQuery",
  "AlarmSweepRemove",
  "AlarmSweepAdvance",
  "AlarmClear",
  "HandleHello",
  "HandleClip",
  "HandleStop",
  "DriverArm",
  "DriverRecord",
  "DriverOpen",
  "DriverKeep",
  "DriverPoll",
  "DriverProbe",
  "DriverDeadline",
  "DriverAccess",
  "DriverContext",
  "DriverList",
  "DriverLaunchClip",
  "DriverReceiveClip",
  "DriverClipDone",
  "DriverTotals",
  "DriverDecide",
  "DriverClose",
  "DriverSettle",
  "DriverClear",
  "DriverCrash",
  "AlarmFire",
  "PopupOpen",
  "PopupClose",
  "PressClip",
  "PressOther",
  "RetryPress",
  "PressStop",
  "PopupTimeout",
  "FreezeTab",
  "ThawTab",
  "UserClosesTab",
  "TabNavigatesAway",
  "GoOffline",
  "GoOnline",
  "KrogerChanges",
  "KrogerRecovers",
  "SessionLapses",
  "UserSignsIn",
  "RetryLockExpires",
  "SignInLands",
  "SignInLoadFails",
  "ErrorPageReloads",
  "ConnectAuthLands",
  "ClipLands",
  "ResidualUserSignIn",
  "UserOpensTab",
  "UserLeavesTab",
  "KillWorker",
  "ReloadExtension",
  "DisableExtension",
  "EnableExtension",
  "BrowserClose",
  "BrowserOpen",
];

const resolveJava = (): string => {
  const fromHome = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "";
  if (fromHome !== "" && existsSync(fromHome)) {
    return fromHome;
  }
  const homebrew = "/opt/homebrew/opt/openjdk@21/bin/java";
  if (existsSync(homebrew)) {
    return homebrew;
  }
  return "java";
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

const expectations: unknown = JSON.parse(readFileSync("model/expectations.json", "utf8"));
if (!isObject(expectations)) {
  throw new Error("model/expectations.json is not an object");
}

const selected = new Set(process.argv.slice(2));
const totalHits = new Map<string, number>();

const mergeHits = (output: string) => {
  for (const [action, count] of actionHitsOf(output, "Clipper")) {
    totalHits.set(action, (totalHits.get(action) ?? 0) + count);
  }
};

const checkConfig = (config: string, expected: unknown): boolean => {
  const scratch = mkdtempSync(join(tmpdir(), "tlc-"));
  for (const file of TLA_MODULES) {
    copyFileSync(join("model", file), join(scratch, file));
  }
  const cfgText = readFileSync(join("model", `${config}.cfg`), "utf8");
  copyFileSync(join("model", `${config}.cfg`), join(scratch, `${config}.cfg`));
  const isMutant = config.startsWith("Mutant_");
  const moduleFile = isMutant ? "Mutants.tla" : "Clipper.tla";
  const properties = propertiesOf(cfgText);
  const measureCoverage = !isMutant && properties.length === 0;
  const args = [
    "-Xmx2g",
    "-XX:+UseParallelGC",
    "-cp",
    jar,
    "tlc2.TLC",
    "-deadlock",
    ...(isMutant ? [] : ["-lncheck", "final"]),
    "-workers",
    "2",
    ...(measureCoverage ? ["-coverage", "60"] : []),
    "-metadir",
    join(scratch, "states"),
    "-config",
    `${config}.cfg`,
    moduleFile,
  ];
  const started = Date.now();
  const { stdout, stderr } = spawnSync(java, args, {
    cwd: scratch,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  rmSync(scratch, { recursive: true, force: true });
  if (measureCoverage) {
    mergeHits(stdout);
  }
  const verdict = verdictOf(stdout, propertiesOf(cfgText));
  const ok = typeof expected === "string" && meets(expected, verdict);
  const seconds = Math.round((Date.now() - started) / 1000);
  process.stdout.write(
    `${ok ? "ok  " : "FAIL"} ${config}: expected ${String(expected)}, got ${verdict.join(" + ") || "no verdict"} (${String(seconds)} s)\n`,
  );
  if (!ok) {
    process.stdout.write(`${stdout.slice(-4000)}${stderr}\n`);
  }
  return ok;
};

const sanyOk = runSany();
if (!sanyOk) {
  process.exitCode = 1;
} else {
  const entries = Object.entries(expectations).filter(
    ([config]) => selected.size === 0 || selected.has(config),
  );
  const configsOk = entries
    .map(([config, expected]) => checkConfig(config, expected))
    .every(Boolean);

  let coverageOk = true;
  if (selected.size === 0) {
    const missing = unfiredActions(REQUIRED_ACTIONS, totalHits);
    if (missing.length > 0) {
      coverageOk = false;
      process.stderr.write(`FAIL action coverage: unfired actions: ${missing.join(", ")}\n`);
    } else {
      process.stdout.write(
        `ok   action coverage: all ${String(REQUIRED_ACTIONS.length)} actions fired\n`,
      );
    }
  }

  process.exitCode = configsOk && coverageOk ? 0 : 1;
}
