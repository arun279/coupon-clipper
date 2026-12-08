import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  actionHitsOf,
  type ConfigSummary,
  controlConfig,
  definedPropertiesOf,
  livenessNamesOf,
  meets,
  missingTargets,
  parseCli,
  parseConfig,
  parseExpectations,
  parseJavaMajor,
  subsumes,
  unfiredFromCoverage,
  verdictOf,
} from "../scripts/tlc-verdict.ts";

const makeCfg = (
  overrides: Partial<Record<string, number>> = {},
  disabled: string[] = [],
  properties: string[] = [],
  spec = "Spec",
) =>
  [
    `SPECIFICATION ${spec}`,
    "CONSTANTS",
    `    Coupons = ${String(overrides.Coupons ?? 3)}`,
    `    MaxInFlight = ${String(overrides.MaxInFlight ?? 2)}`,
    `    RefuseLimit = ${String(overrides.RefuseLimit ?? 2)}`,
    `    MaxKills = ${String(overrides.MaxKills ?? 1)}`,
    `    MaxFaults = ${String(overrides.MaxFaults ?? 2)}`,
    `    MaxPresses = ${String(overrides.MaxPresses ?? 2)}`,
    `    TabSlots = ${String(overrides.TabSlots ?? 4)}`,
    `    DisabledScenarios = {${disabled.map((s) => `"${s}"`).join(", ")}}`,
    "INVARIANTS",
    "    TypeOK",
    "    RefusalIsShown",
    "    BoundedInFlight",
    ...(properties.length > 0 ? ["PROPERTIES", ...properties.map((p) => `    ${p}`)] : []),
  ].join("\n");

const mustParse = (cfg: string): ConfigSummary => {
  const parsed = parseConfig(cfg);
  expect(parsed).toBeDefined();
  if (parsed === undefined) {
    throw new Error("expected valid config");
  }
  return parsed;
};

describe("parseCli", () => {
  it("preserves all config names when --group is absent and strips flag values when present", () => {
    expect(parseCli(["DesignCoverage"], undefined)).toEqual({
      controlsOnly: false,
      group: undefined,
      selected: ["DesignCoverage"],
    });
    expect(parseCli(["Mutant_A", "Mutant_B"], undefined)).toEqual({
      controlsOnly: false,
      group: undefined,
      selected: ["Mutant_A", "Mutant_B"],
    });
    expect(parseCli(["--controls", "Mutant_A"], undefined)).toEqual({
      controlsOnly: true,
      group: undefined,
      selected: ["Mutant_A"],
    });
    expect(parseCli(["--group", "safety"], undefined)).toEqual({
      controlsOnly: false,
      group: "safety",
      selected: [],
    });
    expect(parseCli(["--group", "safety", "Mutant_A"], undefined)).toEqual({
      controlsOnly: false,
      group: "safety",
      selected: ["Mutant_A"],
    });
    expect(parseCli(["--group"], undefined)).toEqual({
      controlsOnly: false,
      group: "",
      selected: [],
    });
    expect(parseCli([], "liveness-core")).toEqual({
      controlsOnly: false,
      group: "liveness-core",
      selected: [],
    });
    expect(parseCli([], "")).toEqual({
      controlsOnly: false,
      group: undefined,
      selected: [],
    });
  });
});

describe("parseConfig", () => {
  it("parses strict configs with all 8 constants, invariants, and optional properties", () => {
    const parsed = mustParse(makeCfg({ Coupons: 12 }, ["UserTabs", "Popup"], ["EveryRunEnds"]));
    expect(parsed.spec).toBe("Spec");
    expect(parsed.numbers.Coupons).toBe(12);
    expect([...parsed.disabled].sort()).toEqual(["Popup", "UserTabs"]);
    expect(parsed.invariants).toEqual(["TypeOK", "RefusalIsShown", "BoundedInFlight"]);
    expect(parsed.properties).toEqual(["EveryRunEnds"]);
    expect([...parsed.checks].sort()).toEqual([
      "BoundedInFlight",
      "EveryRunEnds",
      "RefusalIsShown",
      "TypeOK",
    ]);

    const emptyDisabled = mustParse(makeCfg({}, []));
    expect(emptyDisabled.disabled.size).toBe(0);
    expect(emptyDisabled.properties).toEqual([]);
  });

  it("rejects operator overrides, glued keywords, duplicate constants/sections, missing constants, and unknown directives", () => {
    const valid = makeCfg({}, ["MultiPage"]);
    const badConfigs = [
      "",
      "INVARIANTS\nTypeOK",
      valid.replace("SPECIFICATION Spec", "SPECIFICATION Spec extra"),
      `${valid}\nVIEW WorkerIdle`,
      `${valid}\nSYMMETRY Sym`,
      `${valid}\nCONSTRAINT Foo`,
      `${valid}\nACTION_CONSTRAINT Foo`,
      `${valid}\nTYPE Foo`,
      `${valid}\nTYPE_CONSTRAINT Foo`,
      `${valid}\nINIT Init`,
      `${valid}\nNEXT Next`,
      `${valid}\nALIAS Alias`,
      `${valid}\nPOSTCONDITION Post`,
      `${valid}\nCHECK_DEADLOCK FALSE`,
      valid.replace('{"MultiPage"}', '{"MultiPage"}VIEW WorkerIdle'),
      valid.replace('{"MultiPage"}', '{"MultiPage"}SYMMETRY Sym'),
      valid.replace('{"MultiPage"}', "{}CONSTRAINT Foo"),
      valid.replace("Coupons = 3", "Coupons = 3\n    WorkerIdle = 0"),
      valid.replace("Coupons = 3", "Coupons = 3\n    WorkerIdle = FALSE"),
      valid.replace("Coupons = 3", "Coupons = 3\n    OneRunTab <- TRUE"),
      valid.replace("Coupons = 3", "[Types] Coupons = 3"),
      valid.replace("CONSTANTS", "CONSTANTS TabSlots = 5"),
      `${valid}\nCONSTANT MaxFaults = 0`,
      valid.replace("MaxFaults = 2", "MaxFaults = 2\n    MaxFaults = 0"),
      valid.replace(
        'DisabledScenarios = {"MultiPage"}',
        'DisabledScenarios = {"MultiPage"}\n    DisabledScenarios = {"Popup"}',
      ),
      valid.replace('{"MultiPage"}', '{"MultiPage", "MultiPage"}'),
      valid.replace('{"MultiPage"}', "{MultiPage}"),
      `${valid}\nINVARIANTS\n    OneRunTab`,
      valid.replace("    Coupons = 3\n", ""),
      valid.replace("    MaxInFlight = 2\n", ""),
      valid.replace("    RefuseLimit = 2\n", ""),
      valid.replace("    MaxKills = 1\n", ""),
      valid.replace("    MaxFaults = 2\n", ""),
      valid.replace("    MaxPresses = 2\n", ""),
      valid.replace("    TabSlots = 4\n", ""),
      valid.replace('    DisabledScenarios = {"MultiPage"}\n', ""),
      valid.replace("    TypeOK\n    RefusalIsShown\n    BoundedInFlight", ""),
      "SPECIFICATION Spec\nStrayLine\nCONSTANTS\n",
      valid.replace("    TypeOK", "    TypeOK = TRUE"),
      `${valid}\n    CONSTRAINT`,
      `${valid}\n    PROPERTY`,
    ];
    for (const cfg of badConfigs) {
      expect(parseConfig(cfg)).toBeUndefined();
    }
  });
});

describe("subsumes", () => {
  it("checks upper bounds, RefuseLimit, in-flight cap binding, scenario containment, and HealthySpec", () => {
    const design = mustParse(makeCfg({}, ["UserTabs"]));
    const mutant = mustParse(
      makeCfg(
        {
          Coupons: 1,
          MaxInFlight: 1,
          RefuseLimit: 2,
          MaxKills: 1,
          MaxFaults: 1,
          MaxPresses: 1,
          TabSlots: 3,
        },
        ["UserTabs", "Popup"],
      ),
    );
    expect(subsumes(design, mutant, "RefusalIsShown")).toBe(true);
    expect(subsumes(design, mutant, "OneRunTab")).toBe(false);

    const movedToProperties = mustParse(
      makeCfg({}, ["UserTabs"], ["RefusalIsShown"]).replace("    RefusalIsShown\n", ""),
    );
    expect(subsumes(movedToProperties, mutant, "RefusalIsShown")).toBe(false);
    const propMutant = mustParse(makeCfg({}, ["UserTabs"], ["NoAutomaticRun"]));
    const propAsInvariant = mustParse(
      makeCfg({}, ["UserTabs"]).replace(
        "    BoundedInFlight",
        "    BoundedInFlight\n    NoAutomaticRun",
      ),
    );
    expect(subsumes(propAsInvariant, propMutant, "NoAutomaticRun")).toBe(false);
    expect(subsumes(propMutant, propMutant, "NoAutomaticRun")).toBe(true);

    for (const bound of [
      "Coupons",
      "MaxInFlight",
      "MaxKills",
      "MaxFaults",
      "MaxPresses",
      "TabSlots",
    ]) {
      const weaker = mustParse(makeCfg({ [bound]: 0 }, ["UserTabs"]));
      expect(subsumes(weaker, mutant, "RefusalIsShown")).toBe(false);
    }

    const capMutant = mustParse(makeCfg({ Coupons: 2, MaxInFlight: 1 }, ["UserTabs"]));
    const nonBindingDesign = mustParse(makeCfg({ Coupons: 2, MaxInFlight: 2 }, ["UserTabs"]));
    expect(subsumes(nonBindingDesign, capMutant, "BoundedInFlight")).toBe(false);
    expect(subsumes(nonBindingDesign, mutant, "RefusalIsShown")).toBe(true);
    expect(subsumes(design, capMutant, "BoundedInFlight")).toBe(true);

    const higherRefuse = mustParse(makeCfg({ RefuseLimit: 3 }, ["UserTabs"]));
    expect(subsumes(higherRefuse, mutant, "RefusalIsShown")).toBe(false);

    const extraDisabled = mustParse(makeCfg({}, ["UserTabs", "Kroger"]));
    expect(subsumes(extraDisabled, mutant, "RefusalIsShown")).toBe(false);

    const nonHealthy = mustParse(makeCfg({}, [], ["HealthyWorkerAnswers"], "Spec"));
    const healthy = mustParse(makeCfg({}, [], ["HealthyWorkerAnswers"], "HealthySpec"));
    expect(subsumes(nonHealthy, nonHealthy, "HealthyWorkerAnswers")).toBe(false);
    expect(subsumes(healthy, nonHealthy, "HealthyWorkerAnswers")).toBe(true);
  });
});

describe("livenessNamesOf, definedPropertiesOf, and parseJavaMajor", () => {
  it("detects ~> and <> liveness operators and extracts zero-arg property definitions in the tail section", () => {
    const source = [
      "---- MODULE Clipper ----",
      "EXTENDS Types",
      "Init == clipReplies = <<>>",
      "Helper(t, u)  == t ~> u",
      "-----------------------------------------------------------------------------",
      "LeftoverTab(t) == t > 0",
      "NoAutomaticRun == [][x => y]_vars",
      "EveryRunEnds == a ~> b",
      "EventuallyClipped == <>[](done)",
    ].join("\n\n");
    expect([...livenessNamesOf(source)].sort()).toEqual(["EventuallyClipped", "EveryRunEnds"]);
    expect([...definedPropertiesOf(source)].sort()).toEqual([
      "EventuallyClipped",
      "EveryRunEnds",
      "NoAutomaticRun",
    ]);
    expect(definedPropertiesOf("PropA == TRUE\nPropB == FALSE\n")).toEqual(
      new Set(["PropA", "PropB"]),
    );
    expect(definedPropertiesOf("")).toEqual(new Set());
  });

  it("parses Java major version from standard version output", () => {
    expect(parseJavaMajor('openjdk version "21.0.12" 2026-07-21')).toBe(21);
    expect(parseJavaMajor('openjdk version "25" 2025-09-16')).toBe(25);
    expect(parseJavaMajor('java version "1.8.0_401"')).toBe(1);
    expect(parseJavaMajor("Unable to locate a Java Runtime.")).toBeUndefined();
  });
});

describe("verdictOf and meets", () => {
  it("reports pass only on exit code 0 with clean completion and extracts violations on non-zero exit", () => {
    expect(verdictOf("Model checking completed. No error has been found.", [], 0)).toEqual([
      "pass",
    ]);
    expect(verdictOf("Model checking completed. No error has been found.", [], 12)).toEqual([]);
    expect(verdictOf("Error: Invariant NoTabOutlivesRun is violated.", [], 0)).toEqual([]);
    expect(verdictOf("Error: Invariant NoTabOutlivesRun is violated.", [], 12)).toEqual([
      "NoTabOutlivesRun",
    ]);
    expect(verdictOf("Error: Action property NoAutomaticRun is violated.", [], 12)).toEqual([
      "NoAutomaticRun",
    ]);
    expect(verdictOf("Error: Syntax error before line 1.", [], 1)).toEqual([]);
    expect(verdictOf("Model checking completed. No error has been found.", [], null)).toEqual([]);
  });

  it("attributes generic temporal failure only when exit is non-zero and the config declares one property", () => {
    const generic = "Error: Temporal properties were violated.";
    expect(verdictOf(generic, ["EveryRunEnds"], 12)).toEqual(["EveryRunEnds"]);
    expect(verdictOf(generic, ["EveryRunEnds"], 0)).toEqual([]);
    expect(verdictOf(generic, ["EveryRunEnds", "GoesQuiet"], 12)).toEqual([]);
    expect(verdictOf(generic, [], 12)).toEqual([]);
  });

  it("matches violated invariant and action property names unambiguously", () => {
    const identifier = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,20}$/);
    fc.assert(
      fc.property(
        fc.constantFrom("Invariant", "Action property"),
        identifier,
        identifier,
        (kind, violated, other) => {
          const verdict = verdictOf(`Error: ${kind} ${violated} is violated.`, [], 12);
          expect(meets(violated, verdict)).toBe(true);
          expect(meets(other, verdict)).toBe(other === violated);
          expect(meets("pass", verdict)).toBe(false);
        },
      ),
    );
  });
});

describe("actionHitsOf and unfiredFromCoverage", () => {
  it("sums action firings for the requested module, ignores Init, and lists zero-hit actions", () => {
    const output = [
      "The coverage statistics at 2026-12-08 01:24:12",
      "<Init line 4, col 1 to line 4, col 4 of module Clipper>: 2:2",
      "<WakeWorker line 10, col 12 to line 14, col 25 of module Clipper>: 14:12",
      "<WakeWorker line 10, col 12 to line 14, col 25 of module Clipper>: 12:18",
      "<DriverClear line 50, col 11 to line 55, col 21 of module Clipper>: 0:0",
      "<ReconcileRemove line 158, col 1 to line 158, col 15 of module Clipper>: 0:5744",
      "<Helper line 1, col 1 to line 1, col 6 of module Mutants>: 1:5",
    ].join("\n");
    const counts = actionHitsOf(output, "Clipper");
    expect(counts.has("Init")).toBe(false);
    expect(counts.get("WakeWorker")).toBe(30);
    expect(counts.get("DriverClear")).toBe(0);
    expect(counts.get("ReconcileRemove")).toBe(5744);
    expect(counts.has("Helper")).toBe(false);
    expect(unfiredFromCoverage(counts)).toEqual(["DriverClear"]);
  });
});

describe("missingTargets, controlConfig, and parseExpectations", () => {
  it("reports declared properties not targeted by any mutant", () => {
    const declared = new Set(["OneRunTab", "NoAutomaticRun", "EveryRunEnds"]);
    const targeted = new Set(["OneRunTab", "EveryRunEnds"]);
    expect(missingTargets(declared, targeted)).toEqual(["NoAutomaticRun"]);
  });

  it("rewrites mutant SPECIFICATION lines to Spec or HealthySpec for control runs", () => {
    const cfg = "CONSTANTS\n    Coupons = 1\nSPECIFICATION   Spec_DropMessage\n";
    expect(controlConfig(cfg, "HealthyWorkerAnswers")).toBe(
      "CONSTANTS\n    Coupons = 1\nSPECIFICATION HealthySpec\n",
    );
    expect(controlConfig(cfg, "EveryRunEnds")).toBe(
      "CONSTANTS\n    Coupons = 1\nSPECIFICATION Spec\n",
    );
  });

  it("parses expectations objects and rejects non-objects, arrays, and non-string values", () => {
    expect(parseExpectations({ DesignA: "pass", Mutant_B: "OneRunTab" })).toEqual({
      DesignA: "pass",
      Mutant_B: "OneRunTab",
    });
    expect(parseExpectations(null)).toBeUndefined();
    expect(parseExpectations(["pass"])).toBeUndefined();
    expect(parseExpectations({ DesignA: 123 })).toBeUndefined();
  });
});
