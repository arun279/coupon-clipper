import { at, isObject, isWhole } from "../src/shape.ts";
import { OUTCOMES, type Outcome } from "../src/state.ts";

export interface TraceStep {
  readonly action: string;
  readonly storedActive: boolean;
  readonly storedStop: boolean;
  readonly storedOutcome: string;
  readonly checkStoredOutcome: boolean;
  readonly lastOutcome: string;
  readonly sweepNonEmpty: boolean;
  readonly resweepNonEmpty: boolean;
  readonly alarmArmed: boolean;
  readonly retryLocked: boolean;
}

export interface NamedTrace {
  readonly name: string;
  readonly steps: readonly TraceStep[];
}

export interface WitnessEnv {
  readonly kroger: string;
  readonly session: string;
  readonly online: boolean;
  readonly extTabLoc: string;
}

export interface WitnessStep extends TraceStep {
  readonly env: WitnessEnv;
}

export interface TlcWitness {
  readonly name: string;
  readonly outcome: Outcome;
  readonly coupons: number;
  readonly steps: readonly WitnessStep[];
}

const isOutcome = (value: unknown): value is Outcome =>
  OUTCOMES.some((outcome) => outcome === value);

const isOutcomeOrNone = (value: unknown): value is string => value === "none" || isOutcome(value);

const tlaBool = (value: boolean): string => (value ? "TRUE" : "FALSE");

const formatStep = (step: TraceStep): string =>
  `[action |-> "${step.action}", storedActive |-> ${tlaBool(step.storedActive)}, storedStop |-> ${tlaBool(step.storedStop)}, storedOutcome |-> "${step.storedOutcome}", checkStoredOutcome |-> ${tlaBool(step.checkStoredOutcome)}, lastOutcome |-> "${step.lastOutcome}", sweepNonEmpty |-> ${tlaBool(step.sweepNonEmpty)}, resweepNonEmpty |-> ${tlaBool(step.resweepNonEmpty)}, alarmArmed |-> ${tlaBool(step.alarmArmed)}, retryLocked |-> ${tlaBool(step.retryLocked)}]`;

export const renderTraceDataModule = (traces: readonly NamedTrace[]): string => {
  const names = traces.map((trace) => `"${trace.name}"`).join(", ");
  const entries = traces.map((trace) => {
    const body = trace.steps.map((step) => `        ${formatStep(step)}`).join(",\n");
    return `    <<\n${body}\n    >>`;
  });
  return [
    "----------------------------- MODULE TraceData -----------------------------",
    "",
    `TraceNames == <<${names}>>`,
    "",
    "Traces == <<",
    entries.join(",\n"),
    ">>",
    "",
    "=============================================================================",
    "",
  ].join("\n");
};

export const countTracesInModule = (source: string): number => {
  const inner = /^TraceNames == <<(.*)>>$/m.exec(source)?.[1]?.trim() ?? "";
  return inner === "" ? 0 : inner.split(",").length;
};

export const buildTraceConfig = (
  traceId: number,
  coupons: number,
  maxInFlight: number,
  refuseLimit: number,
): string =>
  [
    "SPECIFICATION TraceSpec",
    "CONSTANTS",
    `  Coupons = ${String(coupons)}`,
    `  MaxInFlight = ${String(maxInFlight)}`,
    `  RefuseLimit = ${String(refuseLimit)}`,
    "  MaxKills = 2",
    "  MaxFaults = 6",
    "  MaxPresses = 2",
    "  TabSlots = 4",
    '  DisabledScenarios = {"MultiPage"}',
    `  TraceId = ${String(traceId)}`,
    "INVARIANTS",
    "  TypeOK",
    "  OneRunTab",
    "  NeverClosesUsersTab",
    "  OneSignInPerRun",
    "  RefusalIsShown",
    "  BlockedMeansRefused",
    "  BoundedInFlight",
    "  TraceNotAccepted",
    "",
  ].join("\n");

const parseWitnessEnv = (raw: unknown): WitnessEnv | undefined => {
  const kroger = at(raw, "kroger");
  const session = at(raw, "session");
  const online = at(raw, "online");
  const extTabLoc = at(raw, "extTabLoc");
  if (
    typeof kroger !== "string" ||
    typeof session !== "string" ||
    typeof online !== "boolean" ||
    typeof extTabLoc !== "string"
  ) {
    return undefined;
  }
  return { kroger, session, online, extTabLoc };
};

const parseWitnessStep = (raw: unknown): WitnessStep | undefined => {
  const action = at(raw, "action");
  const storedActive = at(raw, "storedActive");
  const storedStop = at(raw, "storedStop");
  const storedOutcome = at(raw, "storedOutcome");
  const checkStoredOutcome = at(raw, "checkStoredOutcome");
  const lastOutcome = at(raw, "lastOutcome");
  const sweepNonEmpty = at(raw, "sweepNonEmpty");
  const resweepNonEmpty = at(raw, "resweepNonEmpty");
  const alarmArmed = at(raw, "alarmArmed");
  const retryLocked = at(raw, "retryLocked");
  const env = parseWitnessEnv(at(raw, "env"));
  if (
    typeof action !== "string" ||
    action === "" ||
    typeof storedActive !== "boolean" ||
    typeof storedStop !== "boolean" ||
    !isOutcomeOrNone(storedOutcome) ||
    typeof checkStoredOutcome !== "boolean" ||
    !isOutcomeOrNone(lastOutcome) ||
    typeof sweepNonEmpty !== "boolean" ||
    typeof resweepNonEmpty !== "boolean" ||
    typeof alarmArmed !== "boolean" ||
    typeof retryLocked !== "boolean" ||
    env === undefined
  ) {
    return undefined;
  }
  return {
    action,
    storedActive,
    storedStop,
    storedOutcome,
    checkStoredOutcome,
    lastOutcome,
    sweepNonEmpty,
    resweepNonEmpty,
    alarmArmed,
    retryLocked,
    env,
  };
};

const parseOneWitness = (raw: unknown): TlcWitness | undefined => {
  if (!isObject(raw)) {
    return undefined;
  }
  const name = raw.name;
  const outcome = raw.outcome;
  const coupons = raw.coupons;
  const rawSteps = raw.steps;
  if (
    typeof name !== "string" ||
    name === "" ||
    !isOutcome(outcome) ||
    !isWhole(coupons) ||
    coupons < 1 ||
    coupons > 3 ||
    !Array.isArray(rawSteps) ||
    rawSteps.length === 0
  ) {
    return undefined;
  }
  const steps: WitnessStep[] = [];
  for (const item of rawSteps) {
    const parsed = parseWitnessStep(item);
    if (parsed === undefined) {
      return undefined;
    }
    steps.push(parsed);
  }
  return { name, outcome, coupons, steps };
};

export const parseWitnesses = (raw: unknown): readonly TlcWitness[] | undefined => {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const parsed: TlcWitness[] = [];
  for (const item of raw) {
    const one = parseOneWitness(item);
    if (one === undefined) {
      return undefined;
    }
    parsed.push(one);
  }
  return parsed;
};

export const missingWitnessOutcomes = (witnesses: readonly TlcWitness[]): readonly Outcome[] => {
  const seen = new Set(witnesses.map((witness) => witness.outcome));
  return OUTCOMES.filter((outcome) => !seen.has(outcome));
};

export const corruptTraceHideBlocked = (trace: NamedTrace): NamedTrace => ({
  name: `${trace.name}_corrupt_hide_blocked`,
  steps: trace.steps.map((step) =>
    step.lastOutcome === "blocked" ? { ...step, lastOutcome: "interrupted" } : step,
  ),
});

export const corruptTraceDropRecord = (trace: NamedTrace): NamedTrace => ({
  name: `${trace.name}_corrupt_drop_record`,
  steps: trace.steps.filter((step) => step.action !== "DriverRecord"),
});
