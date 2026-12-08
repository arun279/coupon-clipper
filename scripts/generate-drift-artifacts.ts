import { writeFileSync } from "node:fs";
import { collectCodeTraces } from "../test/sim/trace-scenarios.ts";
import { resolveJar, resolveJava } from "./tlc-runtime.ts";
import { generateAllWitnesses } from "./tlc-witness-gen.ts";
import { renderTraceDataModule } from "./trace-format.ts";

const TRACE_DATA_PATH = "model/TraceData.tla";
const WITNESS_FIXTURE_PATH = "test/fixtures/tlc-witnesses.json";

const traces = await collectCodeTraces();
writeFileSync(TRACE_DATA_PATH, renderTraceDataModule(traces));
process.stdout.write(`wrote ${TRACE_DATA_PATH} (${String(traces.length)} traces)\n`);

const java = resolveJava();
const jar = resolveJar();
const witnesses = generateAllWitnesses(java, jar);
writeFileSync(WITNESS_FIXTURE_PATH, `${JSON.stringify(witnesses, null, 2)}\n`);
process.stdout.write(`wrote ${WITNESS_FIXTURE_PATH} (${String(witnesses.length)} witnesses)\n`);
