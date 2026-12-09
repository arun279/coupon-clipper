import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Outcome } from "../src/state.ts";
import { DEFAULT_REFUSE_LIMIT, parseTlcCounterexample, type TlcWitness } from "./trace-format.ts";

interface WitnessRecipe {
  readonly outcome: Outcome;
  readonly maxKills: number;
  readonly maxFaults: number;
  readonly disabled: readonly string[];
}

const BASE_DISABLED = [
  "UserTabs",
  "Freeze",
  "TabAway",
  "MultiPage",
  "PopupTimeout",
  "SpuriousTimeout",
  "StorageFail",
  "LoadFail",
];

const RECIPES: readonly WitnessRecipe[] = [
  {
    outcome: "done",
    maxKills: 0,
    maxFaults: 0,
    disabled: [...BASE_DISABLED, "Popup", "Stop", "Kroger", "Session", "Lifecycle"],
  },
  {
    outcome: "nothingToClip",
    maxKills: 0,
    maxFaults: 0,
    disabled: [...BASE_DISABLED, "Stop", "Kroger", "Session", "Lifecycle"],
  },
  {
    outcome: "cardFull",
    maxKills: 0,
    maxFaults: 1,
    disabled: [...BASE_DISABLED, "Popup", "Stop", "Session", "Lifecycle"],
  },
  {
    outcome: "stopped",
    maxKills: 0,
    maxFaults: 0,
    disabled: [...BASE_DISABLED, "Kroger", "Session", "Lifecycle"],
  },
  {
    outcome: "needsSignIn",
    maxKills: 0,
    maxFaults: 1,
    disabled: [...BASE_DISABLED, "Popup", "Stop", "Kroger", "Lifecycle"],
  },
  {
    outcome: "blocked",
    maxKills: 0,
    maxFaults: 1,
    disabled: [...BASE_DISABLED, "Popup", "Stop", "Session", "Lifecycle"],
  },
  {
    outcome: "failing",
    maxKills: 0,
    maxFaults: 1,
    disabled: [...BASE_DISABLED, "Popup", "Stop", "Session", "Lifecycle"],
  },
  {
    outcome: "outdated",
    maxKills: 0,
    maxFaults: 1,
    disabled: [...BASE_DISABLED, "Popup", "Stop", "Session", "Lifecycle"],
  },
  {
    outcome: "noContext",
    maxKills: 0,
    maxFaults: 1,
    disabled: [...BASE_DISABLED, "Popup", "Stop", "Session", "Lifecycle"],
  },
  {
    outcome: "tabClosed",
    maxKills: 0,
    maxFaults: 1,
    disabled: [...BASE_DISABLED, "Popup", "Stop", "Kroger", "Session", "Lifecycle"],
  },
  {
    outcome: "interrupted",
    maxKills: 1,
    maxFaults: 0,
    disabled: [...BASE_DISABLED, "Popup", "Stop", "Kroger", "Session"],
  },
];

const buildWitnessModule = (outcome: Outcome): string =>
  [
    "---- MODULE WitnessGen ----",
    "EXTENDS Clipper",
    `WitnessTarget == ~(lastOutcome = "${outcome}" /\\ ~storedRun.active /\\ ~DriverLive /\\ ~HasAnySweep /\\ ~alarmArmed /\\ worker.alarmPhase = "none")`,
    "====",
    "",
  ].join("\n");

const buildWitnessConfig = (recipe: WitnessRecipe): string =>
  [
    "SPECIFICATION Spec",
    "CONSTANTS",
    "  Coupons = 1",
    "  MaxInFlight = 1",
    `  RefuseLimit = ${String(DEFAULT_REFUSE_LIMIT)}`,
    `  MaxKills = ${String(recipe.maxKills)}`,
    `  MaxFaults = ${String(recipe.maxFaults)}`,
    "  MaxPresses = 1",
    "  TabSlots = 3",
    `  DisabledScenarios = {${recipe.disabled.map((s) => `"${s}"`).join(", ")}}`,
    "INVARIANTS",
    "  WitnessTarget",
    "",
  ].join("\n");

const generateOneWitness = (java: string, jar: string, recipe: WitnessRecipe): TlcWitness => {
  const scratch = mkdtempSync(join(tmpdir(), "tlc-witness-"));
  try {
    copyFileSync("model/Types.tla", join(scratch, "Types.tla"));
    copyFileSync("model/Clipper.tla", join(scratch, "Clipper.tla"));
    writeFileSync(join(scratch, "WitnessGen.tla"), buildWitnessModule(recipe.outcome));
    writeFileSync(join(scratch, "WitnessGen.cfg"), buildWitnessConfig(recipe));
    const { stdout, stderr } = spawnSync(
      java,
      [
        `-Djava.io.tmpdir=${scratch}`,
        "-Xmx512m",
        "-XX:+UseParallelGC",
        "-cp",
        jar,
        "tlc2.TLC",
        "-deadlock",
        "-workers",
        "1",
        "-seed",
        "1",
        "-metadir",
        join(scratch, "states"),
        "-config",
        "WitnessGen.cfg",
        "WitnessGen.tla",
      ],
      { cwd: scratch, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    const steps = parseTlcCounterexample(stdout);
    if (steps === undefined) {
      throw new Error(`Failed to generate TLC witness for ${recipe.outcome}:\n${stdout}${stderr}`);
    }
    return {
      name: `witness_${recipe.outcome}`,
      outcome: recipe.outcome,
      coupons: 1,
      maxInFlight: 1,
      steps,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

export const generateAllWitnesses = (java: string, jar: string): readonly TlcWitness[] =>
  RECIPES.map((recipe) => generateOneWitness(java, jar, recipe));
