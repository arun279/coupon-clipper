import { describe, expect, it } from "vitest";
import {
  buildTraceConfig,
  corruptTraceDropRecord,
  corruptTraceHideBlocked,
  countTracesInModule,
  missingWitnessOutcomes,
  type NamedTrace,
  parseWitnesses,
  renderTraceDataModule,
  type TlcWitness,
  type TraceStep,
} from "../scripts/trace-format.ts";
import { OUTCOMES } from "../src/state.ts";

const sampleStep = (overrides: Partial<TraceStep> = {}): TraceStep => ({
  action: "DriverRecord",
  storedActive: true,
  storedStop: false,
  storedOutcome: "none",
  checkStoredOutcome: true,
  lastOutcome: "none",
  sweepNonEmpty: false,
  resweepNonEmpty: false,
  alarmArmed: true,
  retryLocked: false,
  ...overrides,
});

const sampleWitnessRaw = (overrides: Record<string, unknown> = {}) => ({
  name: "w1",
  outcome: "done",
  coupons: 1,
  steps: [
    {
      ...sampleStep(),
      env: { kroger: "ok", session: "in", online: true, extTabLoc: "coupons" },
    },
  ],
  ...overrides,
});

describe("trace-format", () => {
  it("renders TraceData.tla cleanly, counts traces, and builds strict TLC trace configs", () => {
    const traces: readonly NamedTrace[] = [
      {
        name: "first",
        steps: [
          sampleStep({ action: "WakeWorker", storedActive: false, alarmArmed: false }),
          sampleStep({ action: "DriverRecord", storedActive: true, alarmArmed: true }),
        ],
      },
      {
        name: "second",
        steps: [
          sampleStep({
            action: "DriverSettle",
            storedActive: false,
            storedStop: true,
            storedOutcome: "blocked",
            checkStoredOutcome: false,
            lastOutcome: "blocked",
            sweepNonEmpty: true,
            resweepNonEmpty: true,
            retryLocked: true,
          }),
        ],
      },
    ];
    const rendered = renderTraceDataModule(traces);
    expect(rendered).toContain('TraceNames == <<"first", "second">>');
    expect(rendered).toContain(
      '[action |-> "DriverSettle", storedActive |-> FALSE, storedStop |-> TRUE, storedOutcome |-> "blocked", checkStoredOutcome |-> FALSE, lastOutcome |-> "blocked", sweepNonEmpty |-> TRUE, resweepNonEmpty |-> TRUE, alarmArmed |-> TRUE, retryLocked |-> TRUE]',
    );
    expect(countTracesInModule(rendered)).toBe(2);
    expect(countTracesInModule("TraceNames == <<>>")).toBe(0);
    expect(countTracesInModule("no header here")).toBe(0);

    const cfg = buildTraceConfig(3, 2, 1, 3);
    expect(cfg).toContain("SPECIFICATION TraceSpec");
    expect(cfg).toContain("Coupons = 2");
    expect(cfg).toContain("MaxInFlight = 1");
    expect(cfg).toContain("RefuseLimit = 3");
    expect(cfg).toContain("TraceId = 3");
    expect(cfg).toContain("TraceNotAccepted");
  });

  it("corrupts traces for negative-control validation without mutating the original", () => {
    const trace: NamedTrace = {
      name: "blocked_run",
      steps: [
        sampleStep({ action: "DriverRecord", lastOutcome: "none" }),
        sampleStep({ action: "DriverSettle", lastOutcome: "blocked" }),
      ],
    };
    const hidden = corruptTraceHideBlocked(trace);
    expect(hidden.name).toBe("blocked_run_corrupt_hide_blocked");
    expect(hidden.steps.map((s) => s.lastOutcome)).toEqual(["none", "interrupted"]);
    expect(trace.steps[1]?.lastOutcome).toBe("blocked");

    const dropped = corruptTraceDropRecord(trace);
    expect(dropped.name).toBe("blocked_run_corrupt_drop_record");
    expect(dropped.steps.map((s) => s.action)).toEqual(["DriverSettle"]);
  });

  it("validates TLC witness JSON strictly and reports missing outcomes", () => {
    const valid = parseWitnesses([sampleWitnessRaw()]);
    expect(valid).toHaveLength(1);
    expect(valid?.[0]?.outcome).toBe("done");
    expect(valid?.[0]?.steps[0]?.env).toEqual({
      kroger: "ok",
      session: "in",
      online: true,
      extTabLoc: "coupons",
    });

    const allOutcomes: TlcWitness[] = OUTCOMES.map((outcome) => ({
      name: `w_${outcome}`,
      outcome,
      coupons: 1,
      steps: [
        {
          ...sampleStep({ lastOutcome: outcome }),
          env: { kroger: "ok", session: "in", online: true, extTabLoc: "none" },
        },
      ],
    }));
    expect(missingWitnessOutcomes(allOutcomes)).toEqual([]);
    expect(missingWitnessOutcomes(allOutcomes.slice(1))).toEqual([OUTCOMES[0]]);

    const okEnv = { kroger: "ok", session: "in", online: true, extTabLoc: "none" };
    const badStep = (patch: Record<string, unknown>) => [
      sampleWitnessRaw({ steps: [{ ...sampleStep(), env: okEnv, ...patch }] }),
    ];
    const badEnv = (patch: Record<string, unknown>) => badStep({ env: { ...okEnv, ...patch } });

    const invalidInputs: unknown[] = [
      null,
      [],
      ["not-an-object"],
      [sampleWitnessRaw({ name: "" })],
      [sampleWitnessRaw({ name: 5 })],
      [sampleWitnessRaw({ outcome: "bogus" })],
      [sampleWitnessRaw({ coupons: 0 })],
      [sampleWitnessRaw({ coupons: 4 })],
      [sampleWitnessRaw({ coupons: 1.5 })],
      [sampleWitnessRaw({ steps: [] })],
      [sampleWitnessRaw({ steps: "bad" })],
      badStep({ action: "" }),
      badStep({ storedOutcome: "bad" }),
      badStep({ lastOutcome: "bad" }),
      badStep({ storedActive: "yes" }),
      badStep({ storedStop: "no" }),
      badStep({ checkStoredOutcome: 1 }),
      badStep({ sweepNonEmpty: 0 }),
      badStep({ resweepNonEmpty: 0 }),
      badStep({ alarmArmed: 0 }),
      badStep({ retryLocked: 0 }),
      badStep({ env: null }),
      badEnv({ kroger: 1 }),
      badEnv({ session: 1 }),
      badEnv({ online: "true" }),
      badEnv({ extTabLoc: 9 }),
    ];
    for (const bad of invalidInputs) {
      expect(parseWitnesses(bad)).toBeUndefined();
    }
  });
});
