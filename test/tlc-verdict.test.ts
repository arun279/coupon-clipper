import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  actionHitsOf,
  controlConfig,
  definedPropertiesOf,
  hasRestrictedSection,
  invariantsOf,
  livenessNamesOf,
  meets,
  missingTargets,
  parseCli,
  parseExpectations,
  parseJavaMajor,
  parseJavapKeywords,
  propertiesOf,
  specOf,
  subsumes,
  summarizeConfig,
  unfiredFromCoverage,
  verdictOf,
} from "../scripts/tlc-verdict.ts";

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

describe("invariantsOf, propertiesOf, specOf, and hasRestrictedSection", () => {
  it("extracts all INVARIANT(S) and PROPERTY/PROPERTIES sections, including repeated blocks and uppercase names", () => {
    const cfg = [
      "  leadingToken",
      "SPECIFICATION   Spec",
      "INVARIANT  TypeOK",
      "INVARIANTS",
      "  SAFE",
      "PROPERTIES",
      "  EveryRunEnds",
      "INVARIANTS",
      "  OneRunTab",
      "PROPERTY",
      "  TabsGetClosed",
    ].join("\n");
    expect(specOf(cfg)).toBe("Spec");
    expect(specOf("CONSTANTS\nCoupons = 1\n")).toBe("");
    expect(invariantsOf(cfg)).toEqual(["TypeOK", "SAFE", "OneRunTab"]);
    expect(propertiesOf(cfg)).toEqual(["EveryRunEnds", "TabsGetClosed"]);
    expect(propertiesOf("SPECIFICATION Spec\nINVARIANTS\nTypeOK\n")).toEqual([]);
  });

  it("ends a section at every TLC keyword and flags restricted Design sections", () => {
    const keywords = [
      "SPECIFICATION",
      "CONSTANT",
      "CONSTANTS",
      "INIT",
      "NEXT",
      "SYMMETRY",
      "VIEW",
      "CONSTRAINT",
      "CONSTRAINTS",
      "ACTION_CONSTRAINT",
      "ACTION_CONSTRAINTS",
      "CHECK_DEADLOCK",
      "TYPE",
      "TYPE_CONSTRAINT",
    ];
    for (const kw of keywords) {
      const cfg = `INVARIANTS\nTypeOK\n${kw}\nAfterKeyword\n`;
      expect(invariantsOf(cfg)).toEqual(["TypeOK"]);
    }
    expect(invariantsOf('CONSTANTS\nDisabledScenarios = {"a"}INVARIANTS\nTypeOK\n')).toEqual([
      "TypeOK",
    ]);
    expect(invariantsOf("")).toEqual([]);
    expect(hasRestrictedSection("SPECIFICATION Spec\nINVARIANTS\nTypeOK\n")).toBe(false);
    expect(hasRestrictedSection("")).toBe(false);
    expect(
      hasRestrictedSection('CONSTANTS\nDisabledScenarios = {"VIEW", "<-"}\nINVARIANTS\nTypeOK\n'),
    ).toBe(false);
    expect(hasRestrictedSection("CONSTANTS\nOneRunTab <- TRUE\n")).toBe(true);
    expect(
      hasRestrictedSection('CONSTANTS\nDisabledScenarios = {"MultiPage"}VIEW WorkerIdle\n'),
    ).toBe(true);
    expect(hasRestrictedSection('CONSTANTS\nDisabledScenarios = {"a"}SYMMETRY Sym\n')).toBe(true);
    expect(hasRestrictedSection("CONSTANTS\nDisabledScenarios = {}CONSTRAINT Foo\n")).toBe(true);
    for (const restricted of [
      "CONSTRAINT",
      "CONSTRAINTS",
      "ACTION_CONSTRAINT",
      "ACTION_CONSTRAINTS",
      "VIEW",
      "SYMMETRY",
      "TYPE",
      "TYPE_CONSTRAINT",
      "INIT",
      "NEXT",
    ]) {
      expect(hasRestrictedSection(`SPECIFICATION Spec\n${restricted}\nFoo\n`)).toBe(true);
    }
  });

  it("extracts ModelConfig.ALL_KEYWORDS from javap bytecode output", () => {
    const sample = [
      "public void parse();",
      "  1: anewarray #44 // class java/lang/String",
      "  4: ldc #10 // String TRUE",
      "static {};",
      "  2: anewarray #44 // class java/lang/String",
      "  7: ldc #14 // String CONSTANT",
      " 12: ldc #16 // String VIEW",
      " 17: ldc #17 // String TYPE_CONSTRAINT",
      " 20: putstatic #117 // Field ALL_KEYWORDS:[Ljava/lang/String;",
    ].join("\n");
    expect([...parseJavapKeywords(sample)].sort()).toEqual(["CONSTANT", "TYPE_CONSTRAINT", "VIEW"]);
    expect(parseJavapKeywords("unrelated output")).toEqual(new Set());
  });
});

describe("summarizeConfig and subsumes", () => {
  const makeCfg = (overrides: Partial<Record<string, number>> = {}, disabled: string[] = []) =>
    [
      "SPECIFICATION Spec",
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
    ].join("\n");

  it("checks upper bounds, RefuseLimit, in-flight cap binding, scenario containment, and HealthySpec", () => {
    const design = summarizeConfig(makeCfg({}, ["UserTabs"]));
    const mutant = summarizeConfig(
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

    for (const bound of [
      "Coupons",
      "MaxInFlight",
      "MaxKills",
      "MaxFaults",
      "MaxPresses",
      "TabSlots",
    ]) {
      const weaker = summarizeConfig(makeCfg({ [bound]: 0 }, ["UserTabs"]));
      expect(subsumes(weaker, mutant, "RefusalIsShown")).toBe(false);
    }

    const capMutant = summarizeConfig(makeCfg({ Coupons: 2, MaxInFlight: 1 }, ["UserTabs"]));
    const nonBindingDesign = summarizeConfig(makeCfg({ Coupons: 2, MaxInFlight: 2 }, ["UserTabs"]));
    expect(subsumes(nonBindingDesign, capMutant, "BoundedInFlight")).toBe(false);
    expect(subsumes(nonBindingDesign, mutant, "RefusalIsShown")).toBe(true);
    expect(subsumes(design, capMutant, "BoundedInFlight")).toBe(true);

    const higherRefuse = summarizeConfig(makeCfg({ RefuseLimit: 3 }, ["UserTabs"]));
    expect(subsumes(higherRefuse, mutant, "RefusalIsShown")).toBe(false);

    const extraDisabled = summarizeConfig(makeCfg({}, ["UserTabs", "Kroger"]));
    expect(subsumes(extraDisabled, mutant, "RefusalIsShown")).toBe(false);

    const emptyDisabled = summarizeConfig(makeCfg({ Coupons: 12 }, []));
    expect(emptyDisabled.numbers.Coupons).toBe(12);
    expect(emptyDisabled.disabled.size).toBe(0);

    const nonHealthy = summarizeConfig(`${makeCfg()}\nPROPERTIES\n    HealthyWorkerAnswers\n`);
    const healthy = summarizeConfig(
      `${makeCfg().replace("SPECIFICATION Spec", "SPECIFICATION HealthySpec")}\nPROPERTIES\n    HealthyWorkerAnswers\n`,
    );
    expect(subsumes(nonHealthy, nonHealthy, "HealthyWorkerAnswers")).toBe(false);
    expect(subsumes(healthy, nonHealthy, "HealthyWorkerAnswers")).toBe(true);

    const minimal = summarizeConfig(
      'SPECIFICATION Spec\nCONSTANTS\nDisabledScenarios = {"UserTabs"}\nINVARIANTS\nRefusalIsShown\n',
    );
    expect(subsumes(minimal, mutant, "RefusalIsShown")).toBe(false);
    expect(subsumes(design, minimal, "RefusalIsShown")).toBe(true);

    const bare = summarizeConfig(
      "SPECIFICATION Spec\nINVARIANTS\nRefusalIsShown\nBoundedInFlight\n",
    );
    expect(bare.disabled.size).toBe(0);
    expect(subsumes(bare, bare, "RefusalIsShown")).toBe(false);
    expect(subsumes(bare, capMutant, "BoundedInFlight")).toBe(false);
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
  it("reports pass on clean completion and extracts violated invariants or action properties", () => {
    expect(verdictOf("Model checking completed. No error has been found.", [])).toEqual(["pass"]);
    expect(verdictOf("Error: Invariant NoTabOutlivesRun is violated.", [])).toEqual([
      "NoTabOutlivesRun",
    ]);
    expect(verdictOf("Error: Action property NoAutomaticRun is violated.", [])).toEqual([
      "NoAutomaticRun",
    ]);
    expect(verdictOf("Error: Syntax error before line 1.", [])).toEqual([]);
  });

  it("attributes generic temporal failure only when the config declares exactly one property", () => {
    const generic = "Error: Temporal properties were violated.";
    expect(verdictOf(generic, ["EveryRunEnds"])).toEqual(["EveryRunEnds"]);
    expect(verdictOf(generic, ["EveryRunEnds", "GoesQuiet"])).toEqual([]);
    expect(verdictOf(generic, [])).toEqual([]);
  });

  it("matches violated invariant and action property names unambiguously", () => {
    const identifier = fc.stringMatching(/^[A-Za-z][A-Za-z0-9_]{0,20}$/);
    fc.assert(
      fc.property(
        fc.constantFrom("Invariant", "Action property"),
        identifier,
        identifier,
        (kind, violated, other) => {
          const verdict = verdictOf(`Error: ${kind} ${violated} is violated.`, []);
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

describe("missingTargets and controlConfig", () => {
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
