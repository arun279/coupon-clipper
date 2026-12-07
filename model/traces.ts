import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { at, isObject } from "../src/shape.ts";
import { parseValue } from "./tla-values.ts";
import { MODEL, tlc } from "./tlc.ts";

type State = Record<string, unknown>;
interface Step {
  action: string;
  changes: State;
}

const OUT = join(MODEL, "../test/traces");
const RANDOM_TRACES = 200;

const popupActions = ["PopupOpen", "PopupClose", "HandleHello", "PressClip", "PressOther", "Join"];
const actions = [
  ...["Wake", "Get", "RArm", "DeadAwait", "DeadQuery", "DeadRemove", "OnAlarm", "Rescue"],
  ...["BQuery", "BRemove", "AForget", "AClear", "IdleStop", "HandleClip", "HandleStop"],
  ...["DArm", "DRecord", "DOpen", "DKeep", "DPoll", "DDeadline", "DAccess", "DContext"],
  ...["DList", "DProgress", "DClip", "DTotals", "DDecide", "DClose", "CloseFails", "DSettle"],
  ...["ChromeFails", "DriverCrash", "Fire", "RetryPress", "PressStop", "NoAnswer", "Freeze"],
  ...["Thaw", "UserClosesTab", "TabAway", "LandGood", "ConnectLands", "ResidualSignIn"],
  ...["UserOpens", "UserLeaves", "GoOffline", "GoOnline", "KrogerTurns", "Relent", "Lapse"],
  ...["UserSignsIn", "Land", "Kill", "ReloadExt", "DisableExt", "EnableExt", "BrowserClose"],
  ...["BrowserOpen", "IdReused", ...popupActions],
];
const outcomes = [
  ...["done", "nothingToClip", "cardFull", "stopped", "needsSignIn", "blocked", "failing"],
  ...["outdated", "noContext", "tabClosed", "interrupted"],
];

interface Witness {
  file: string;
  target: string;
  check: string;
  coupons: number;
}

const witnessConfig = ({ target, check, coupons }: Witness) => {
  const popup = popupActions.includes(target);
  const off = popup
    ? ["UserTabs", "Freeze", "TabAway", "Kroger", "Session", "Lifecycle"]
    : ["Popup"];
  return [
    "SPECIFICATION Spec",
    "CONSTANTS",
    `    Coupons = ${String(coupons)}`,
    "    MaxKills = 1",
    "    MaxFaults = 1",
    `    MaxPresses = ${popup ? "2" : "1"}`,
    "    NTabs = 3",
    '    Bug = "none"',
    `    Target = "${target}"`,
    `    Off = {${off.map((name) => `"${name}"`).join(", ")}}`,
    check,
    "",
  ].join("\n");
};

const compact = (states: readonly { action: string; state: State }[]): Step[] =>
  states.map(({ action, state }, index) => {
    const before = states[index - 1]?.state ?? {};
    return {
      action,
      changes: Object.fromEntries(
        Object.entries(state).filter(([name, value]) => !isDeepStrictEqual(before[name], value)),
      ),
    };
  });

const asState = (value: unknown): State => {
  if (!isObject(value)) {
    throw new Error("a trace state is not a record");
  }
  return value;
};

const fromDump = (path: string) => {
  const dump: unknown = JSON.parse(readFileSync(path, "utf8"));
  const steps = at(dump, "counterexample", "action");
  if (!Array.isArray(steps)) {
    throw new Error(`${path} has no counterexample`);
  }
  return compact([
    { action: "Initial", state: asState(at(steps, "0", "0", "1")) },
    ...steps.map((step: unknown) => ({
      action: String(at(step, "1", "name")),
      state: asState(at(step, "2", "1")),
    })),
  ]);
};

const stateOf = (body: string): State =>
  Object.fromEntries(
    body
      .split(/\n(?=\/\\ \w+ = )/)
      .map((part) => /^\/\\ (\w+) = ([\s\S]*)$/.exec(part.trim()))
      .flatMap((match) =>
        match?.[1] === undefined || match[2] === undefined
          ? []
          : [[match[1], parseValue(match[2].trim())]],
      ),
  );

const fromModule = (path: string) => {
  const text = readFileSync(path, "utf8");
  const pattern = /\\\* <(\w+)[^\n]*\nSTATE_\d+ == ?\n([\s\S]*?)(?=\n\n)/g;
  return compact(
    [...text.matchAll(pattern)].map(([, action, body]) => ({
      action: action === "Init" ? "Initial" : String(action),
      state: stateOf(String(body)),
    })),
  );
};

const witnessList: Witness[] = [
  ...actions.map((target) => ({
    file: `A_${target}`,
    target,
    check: "PROPERTIES\n    NeverFires",
    coupons: 1,
  })),
  ...outcomes.map((target) => ({
    file: `O_${target}`,
    target,
    check: "INVARIANTS\n    NotYetSeen",
    coupons: 1,
  })),
  { file: "W_PartialWave", target: "none", check: "INVARIANTS\n    NoPartialWave", coupons: 2 },
];

const witnesses = (dir: string) =>
  witnessList.map((witness) => {
    const config = join(dir, `${witness.file}.cfg`);
    const dump = join(dir, `${witness.file}.json`);
    writeFileSync(config, witnessConfig(witness));
    const out = tlc(config, ["-dumpTrace", "json", dump], "1");
    if (!out.includes("is violated")) {
      throw new Error(`no trace reaches ${witness.file}`);
    }
    return [witness.file, fromDump(dump)] as const;
  });

const randoms = (dir: string) => {
  tlc(
    join(MODEL, "Simulate.cfg"),
    [
      "-simulate",
      `file=${join(dir, "sim")},num=${String(RANDOM_TRACES)}`,
      "-depth",
      "100",
      "-seed",
      "20261206",
    ],
    "1",
  );
  return readdirSync(dir)
    .filter((name) => /^sim_\d+_\d+$/.test(name))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((name) => [name, fromModule(join(dir, name))] as const);
};

const coverage = (traces: readonly (readonly Step[])[]) => {
  const seen = new Set<string>();
  const ended = new Set<string>();
  for (const steps of traces) {
    for (const { action, changes } of steps) {
      seen.add(action);
      ended.add(String(changes.last));
    }
  }
  return {
    actions: [...seen].sort(),
    missingOutcomes: outcomes.filter((outcome) => !ended.has(outcome)),
  };
};

const workDir = mkdtempSync(join(tmpdir(), "traces-"));
const generated = {
  "witness.json": `${JSON.stringify(Object.fromEntries(witnesses(workDir)))}\n`,
  "random.json": `${JSON.stringify(Object.fromEntries(randoms(workDir)))}\n`,
};
rmSync(workDir, { recursive: true, force: true });

const all = Object.values(generated).flatMap((text) => {
  const parsed: unknown = JSON.parse(text);
  return isObject(parsed) ? Object.values(parsed) : [];
});
const { actions: covered, missingOutcomes } = coverage(
  all.flatMap((steps) => (Array.isArray(steps) ? [steps] : [])),
);
process.stdout.write(`${String(all.length)} traces, actions seen: ${covered.join(" ")}\n`);

const stale = Object.entries(generated).filter(([file, text]) => {
  if (process.argv.includes("--write")) {
    writeFileSync(join(OUT, file), text);
    return false;
  }
  return readFileSync(join(OUT, file), "utf8") !== text;
});

if (missingOutcomes.length > 0 || stale.length > 0) {
  process.stderr.write(
    [
      ...missingOutcomes.map((outcome) => `no trace ends a run with ${outcome}`),
      ...stale.map(([file]) => `test/traces/${file} differs from a fresh run; rerun with --write`),
    ].join("\n"),
  );
  process.exitCode = 1;
}
