import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  missingTraceActions,
  parseDeclaredTraceActions,
  parseWitnesses,
  readTraceActions,
  readTraceMeta,
  renderTraceDataModule,
} from "../../scripts/trace-format.ts";
import { collectCodeTraces } from "./trace-scenarios.ts";

describe("Code -> Model TLA+ trace freshness gate", () => {
  it("matches committed model/TraceData.tla byte-for-byte and exercises every ActionNamed entry", async () => {
    const traces = await collectCodeTraces();
    expect(traces).toHaveLength(22);
    const rendered = renderTraceDataModule(traces);
    const committed = readFileSync("model/TraceData.tla", "utf8");
    expect(readTraceMeta(committed)).toHaveLength(22);
    expect(rendered).toBe(committed);

    const declared = parseDeclaredTraceActions(readFileSync("model/TraceClipper.tla", "utf8"));
    expect(declared.length).toBeGreaterThan(0);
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
