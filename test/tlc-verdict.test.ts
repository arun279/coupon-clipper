import { describe, expect, it } from "vitest";
import { meets, propertiesOf, verdictOf } from "../scripts/tlc-verdict.ts";

const run = (ending: string) =>
  `TLC2 Version 2.19 of 08 August 2024\nComputing initial states...\n${ending}\n1622142 states generated, 432900 distinct states found, 0 states left on queue.\n`;

describe("verdictOf", () => {
  it.each([
    ["a clean run", run("Model checking completed. No error has been found."), ["pass"]],
    ["a broken invariant", run("Error: Invariant RefusalIsShown is violated."), ["RefusalIsShown"]],
    [
      "a broken temporal property",
      run("Error: Temporal property EveryRunEnds was violated."),
      ["EveryRunEnds"],
    ],
    [
      "a broken action property",
      run("Error: Action property NoRegress is violated."),
      ["NoRegress"],
    ],
    [
      "several temporal properties at once",
      run("Error: Temporal properties GoesQuiet, PressesAnswered and EveryRunEnds were violated."),
      ["GoesQuiet", "PressesAnswered", "EveryRunEnds"],
    ],
    [
      "a run TLC refused to start",
      "Error: unrecognized option: -noGenerateSpecTE\nUsage: java tlc2.TLC",
      [],
    ],
    ["a run cut off before it finished", run("Progress(13): 18,869 states generated"), []],
    ["a parse error", '***Parse Error***\nEncountered "Beginning of definition"', []],
  ])("reads %s", (_, output, verdict) => {
    expect(verdictOf(output, ["GoesQuiet"])).toEqual(verdict);
  });

  it("blames the config's own temporal properties when TLC does not name the one that failed", () => {
    const output = run("Error: Temporal properties were violated.");
    expect(verdictOf(output, ["EveryRunEnds"])).toEqual(["EveryRunEnds"]);
    expect(verdictOf(output, [])).toEqual([]);
  });
});

describe("propertiesOf", () => {
  it.each([
    ["a config with no properties", "SPECIFICATION Spec\nINVARIANTS\n    TypeOK\n", []],
    [
      "properties last",
      "SPECIFICATION Spec\nINVARIANTS\n    TypeOK\nPROPERTIES\n    EveryRunEnds\n    GoesQuiet\n",
      ["EveryRunEnds", "GoesQuiet"],
    ],
    [
      "properties before invariants",
      "SPECIFICATION Spec\nPROPERTY\n    EveryRunEnds\n\nINVARIANTS\n    TypeOK\n",
      ["EveryRunEnds"],
    ],
    [
      "properties on the keyword's own line",
      "PROPERTY EveryRunEnds\nCHECK_DEADLOCK FALSE\n",
      ["EveryRunEnds"],
    ],
    ["a property named in the TypeOK style", "PROPERTIES\n    LiveOK\nALIAS Trace\n", ["LiveOK"]],
  ])("lists the temporal properties in %s", (_, config, properties) => {
    expect(propertiesOf(config)).toEqual(properties);
  });
});

describe("meets", () => {
  it("holds only when the expected verdict is among those TLC reported", () => {
    expect(meets("pass", ["pass"])).toBe(true);
    expect(meets("EveryRunEnds", ["GoesQuiet", "EveryRunEnds"])).toBe(true);
    expect(meets("pass", ["EveryRunEnds"])).toBe(false);
    expect(meets("EveryRunEnds", [])).toBe(false);
    expect(meets("Every", ["EveryRunEnds"])).toBe(false);
  });
});
