import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  actionHitsOf,
  meets,
  propertiesOf,
  unfiredActions,
  verdictOf,
} from "../scripts/tlc-verdict.ts";

describe("propertiesOf", () => {
  it("extracts PROPERTY and PROPERTIES entries up to the next TLC keyword", () => {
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
  it("reports pass on clean completion and extracts violated invariants or actions", () => {
    expect(verdictOf("Model checking completed. No error has been found.", [])).toEqual(["pass"]);
    expect(verdictOf("Error: Invariant NoTabOutlivesRun is violated.", [])).toEqual([
      "NoTabOutlivesRun",
    ]);
    expect(verdictOf("Error: Action property StepBound is violated.", [])).toEqual(["StepBound"]);
    expect(verdictOf("Error: Temporal property GoesQuiet is violated.", [])).toEqual(["GoesQuiet"]);
    expect(
      verdictOf("Error: Temporal properties EveryRunEnds, and GoesQuiet were violated.", []),
    ).toEqual(["EveryRunEnds", "GoesQuiet"]);
    expect(verdictOf("Error: Syntax error before line 1.", [])).toEqual([]);
  });

  it("attributes generic temporal failure only when the config declares exactly one property", () => {
    const generic = "Error: Temporal properties were violated.";
    expect(verdictOf(generic, ["EveryRunEnds"])).toEqual(["EveryRunEnds"]);
    expect(verdictOf(generic, ["EveryRunEnds", "GoesQuiet"])).toEqual([]);
    expect(verdictOf(generic, [])).toEqual([]);
  });

  it("matches expected verdict membership exactly", () => {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("pass", "TypeOK", "EveryRunEnds", "NoTabOutlivesRun")),
        fc.constantFrom("pass", "TypeOK", "EveryRunEnds", "NoTabOutlivesRun"),
        (verdict, expected) => {
          expect(meets(expected, verdict)).toBe(verdict.includes(expected));
        },
      ),
    );
  });
});

describe("actionHitsOf and unfiredActions", () => {
  it("sums action firings for the requested module and lists actions with zero hits", () => {
    const output = [
      "The coverage statistics at 2026-12-07 22:00:00",
      "<WakeWorker line 10, col 12 to line 14, col 25 of module Clipper>: 14:12",
      "<WakeWorker line 10, col 12 to line 14, col 25 of module Clipper>: 12:18",
      "<DriverClear line 50, col 11 to line 55, col 21 of module Clipper>: 0:0",
      "<Helper line 1, col 1 to line 1, col 6 of module Mutants>: 1:5",
    ].join("\n");
    const counts = actionHitsOf(output, "Clipper");
    expect(counts.get("WakeWorker")).toBe(30);
    expect(counts.get("DriverClear")).toBe(0);
    expect(counts.has("Helper")).toBe(false);
    expect(unfiredActions(["WakeWorker", "DriverClear", "MissingAction"], counts)).toEqual([
      "DriverClear",
      "MissingAction",
    ]);
  });
});
