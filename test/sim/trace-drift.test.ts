import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { countTracesInModule, renderTraceDataModule } from "../../scripts/trace-format.ts";
import { collectCodeTraces } from "./trace-scenarios.ts";

describe("Code -> Model TLA+ trace freshness gate", () => {
  it("matches committed model/TraceData.tla byte-for-byte with live worker + run execution traces", async () => {
    const traces = await collectCodeTraces();
    expect(traces).toHaveLength(8);
    const rendered = renderTraceDataModule(traces);
    const committed = readFileSync("model/TraceData.tla", "utf8");
    expect(countTracesInModule(committed)).toBe(8);
    expect(rendered).toBe(committed);
  });
});
