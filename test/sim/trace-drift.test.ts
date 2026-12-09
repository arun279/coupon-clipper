import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EXTERNAL_NEXT_ACTIONS,
  missingTraceActions,
  parseDeclaredTraceActions,
  parseNextActions,
  parseWitnesses,
  readTraceActions,
  readTraceMeta,
  renderTraceDataModule,
  unaccountedNextActions,
} from "../../scripts/trace-format.ts";
import { collectCodeTraces } from "./trace-scenarios.ts";

describe("Code -> Model TLA+ trace freshness gate", () => {
  it("matches committed model/TraceData.tla byte-for-byte and accounts for every Next action", async () => {
    const traces = await collectCodeTraces();
    expect(traces).toHaveLength(64);
    const rendered = renderTraceDataModule(traces);
    const committed = readFileSync("model/TraceData.tla", "utf8");
    expect(readTraceMeta(committed)).toHaveLength(64);
    expect(rendered).toBe(committed);

    const nextActions = parseNextActions(readFileSync("model/Clipper.tla", "utf8"));
    expect(nextActions).toBeDefined();
    expect(nextActions).toHaveLength(68);
    const declared = parseDeclaredTraceActions(readFileSync("model/TraceClipper.tla", "utf8"));
    expect(declared).toHaveLength(62);
    expect(unaccountedNextActions(nextActions ?? [], declared, EXTERNAL_NEXT_ACTIONS)).toEqual([]);

    const observed = new Set<string>(readTraceActions(committed));
    const witnesses = parseWitnesses(
      JSON.parse(readFileSync("test/fixtures/tlc-witnesses.json", "utf8")),
    );
    expect(witnesses).toBeDefined();
    for (const witness of witnesses ?? []) {
      for (const step of witness.steps) {
        observed.add(step.action);
      }
    }
    expect(missingTraceActions(declared, observed)).toEqual([]);
  });
});
