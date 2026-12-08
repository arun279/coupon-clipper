import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  actionHitsOf,
  controlConfig,
  invariantsOf,
  meets,
  missingTargets,
  propertiesOf,
  unfiredFromCoverage,
  verdictOf,
} from "../scripts/tlc-verdict.ts";

describe("invariantsOf and propertiesOf", () => {
  it("extracts INVARIANT(S) and PROPERTY/PROPERTIES sections up to the next TLC keyword", () => {
    const cfg =
      "SPECIFICATION Spec\nINVARIANTS\nTypeOK\nOneRunTab\nPROPERTIES\nEveryRunEnds\nTabsGetClosed\n";
    expect(invariantsOf(cfg)).toEqual(["TypeOK", "OneRunTab"]);
    expect(propertiesOf(cfg)).toEqual(["EveryRunEnds", "TabsGetClosed"]);
    expect(invariantsOf("SPECIFICATION Spec\nINVARIANT\nTypeOK\nCONSTANTS\nCoupons = 1\n")).toEqual(
      ["TypeOK"],
    );
    expect(propertiesOf("SPECIFICATION Spec\nINVARIANTS\nTypeOK\n")).toEqual([]);
    expect(propertiesOf("SPECIFICATION Spec\nPROPERTY\nEveryRunEnds\n")).toEqual(["EveryRunEnds"]);
    expect(
      propertiesOf(
        "SPECIFICATION Spec\nPROPERTIES\nEveryRunEnds\nTabsGetClosed\nINVARIANTS\nTypeOK\n",
      ),
    ).toEqual(["EveryRunEnds", "TabsGetClosed"]);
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
    const cfg = "SPECIFICATION Spec_DropMessage\nCONSTANTS\n    Coupons = 1\n";
    expect(controlConfig(cfg, "HealthyWorkerAnswers")).toBe(
      "SPECIFICATION HealthySpec\nCONSTANTS\n    Coupons = 1\n",
    );
    expect(controlConfig(cfg, "EveryRunEnds")).toBe(
      "SPECIFICATION Spec\nCONSTANTS\n    Coupons = 1\n",
    );
  });
});
