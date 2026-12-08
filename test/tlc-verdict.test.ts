import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  actionHitsOf,
  controlConfig,
  invariantsOf,
  livenessNamesOf,
  meets,
  missingTargets,
  parseJavaMajor,
  propertiesOf,
  specOf,
  subsumes,
  summarizeConfig,
  unfiredFromCoverage,
  verdictOf,
} from "../scripts/tlc-verdict.ts";

describe("invariantsOf, propertiesOf, and specOf", () => {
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

  it("ends a section at every TLC keyword", () => {
    const keywords = [
      "SPECIFICATION",
      "CONSTANT",
      "CONSTANTS",
      "INIT",
      "NEXT",
      "SYMMETRY",
      "VIEW",
      "CONSTRAINT",
      "ACTION_CONSTRAINT",
      "CHECK_DEADLOCK",
    ];
    for (const kw of keywords) {
      const cfg = `INVARIANTS\nTypeOK\n${kw}\nAfterKeyword\n`;
      expect(invariantsOf(cfg)).toEqual(["TypeOK"]);
    }
  });
});

describe("summarizeConfig and subsumes", () => {
  const makeCfg = (overrides: Partial<Record<string, number>> = {}, disabled: string[] = []) =>
    [
      "SPECIFICATION Spec",
      "CONSTANTS",
      `    Coupons = ${String(overrides.Coupons ?? 2)}`,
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
    ].join("\n");

  it("checks every upper bound, RefuseLimit, scenario containment, and HealthySpec", () => {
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

    const bare = summarizeConfig("SPECIFICATION Spec\nINVARIANTS\nRefusalIsShown\n");
    expect(bare.disabled.size).toBe(0);
    expect(subsumes(bare, bare, "RefusalIsShown")).toBe(false);
  });
});

describe("livenessNamesOf and parseJavaMajor", () => {
  it("detects ~> and <> liveness operators while ignoring <<>> empty sequences and headers", () => {
    const source = [
      "---- MODULE Clipper ----",
      "EXTENDS Types",
      "Init == clipReplies = <<>>",
      "Helper(t, u)  == t ~> u",
      "NoAutomaticRun == [][x => y]_vars",
      "EveryRunEnds == a ~> b",
      "EventuallyClipped == <>[](done)",
    ].join("\n\n");
    expect([...livenessNamesOf(source)].sort()).toEqual(["EventuallyClipped", "EveryRunEnds"]);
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
});
