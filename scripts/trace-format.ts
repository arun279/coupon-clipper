import { at, isObject, isWhole } from "../src/shape.ts";
import { OUTCOMES, type Outcome } from "../src/state.ts";

export const DEFAULT_REFUSE_LIMIT = 3;

export interface TraceStep {
  readonly action: string;
  readonly storedActive: boolean;
  readonly storedStop: boolean;
  readonly storedOutcome: string;
  readonly lastOutcome: string;
  readonly sweepNonEmpty: boolean;
  readonly resweepNonEmpty: boolean;
  readonly alarmArmed: boolean;
  readonly retryLocked: boolean;
  readonly faults: number;
  readonly extTabLoc: string;
  readonly extTabCount: number;
  readonly quietTicks: number;
  readonly pendingSettle: boolean;
  readonly clipReply: string;
}

export interface NamedTrace {
  readonly name: string;
  readonly coupons: number;
  readonly maxInFlight: number;
  readonly steps: readonly TraceStep[];
}

export interface TraceMeta {
  readonly name: string;
  readonly coupons: number;
  readonly maxInFlight: number;
}

export interface WitnessEnv {
  readonly kroger: string;
  readonly session: string;
  readonly online: boolean;
}

export interface WitnessStep extends TraceStep {
  readonly env: WitnessEnv;
}

export interface TlcWitness extends NamedTrace {
  readonly outcome: Outcome;
  readonly steps: readonly WitnessStep[];
}

const isOutcome = (value: unknown): value is Outcome =>
  OUTCOMES.some((outcome) => outcome === value);

const isOutcomeOrNone = (value: unknown): value is string => value === "none" || isOutcome(value);

const tlaBool = (value: boolean): string => (value ? "TRUE" : "FALSE");

const formatStep = (step: TraceStep): string =>
  [
    `[action |-> "${step.action}"`,
    `storedActive |-> ${tlaBool(step.storedActive)}`,
    `storedStop |-> ${tlaBool(step.storedStop)}`,
    `storedOutcome |-> "${step.storedOutcome}"`,
    `lastOutcome |-> "${step.lastOutcome}"`,
    `sweepNonEmpty |-> ${tlaBool(step.sweepNonEmpty)}`,
    `resweepNonEmpty |-> ${tlaBool(step.resweepNonEmpty)}`,
    `alarmArmed |-> ${tlaBool(step.alarmArmed)}`,
    `retryLocked |-> ${tlaBool(step.retryLocked)}`,
    `faults |-> ${String(step.faults)}`,
    `extTabLoc |-> "${step.extTabLoc}"`,
    `extTabCount |-> ${String(step.extTabCount)}`,
    `quietTicks |-> ${String(step.quietTicks)}`,
    `pendingSettle |-> ${tlaBool(step.pendingSettle)}`,
    `clipReply |-> "${step.clipReply}"]`,
  ].join(", ");

export const renderTraceDataModule = (traces: readonly NamedTrace[]): string => {
  const names = traces.map((trace) => `"${trace.name}"`).join(", ");
  const coupons = traces.map((trace) => String(trace.coupons)).join(", ");
  const maxInFlight = traces.map((trace) => String(trace.maxInFlight)).join(", ");
  const entries = traces.map((trace) => {
    const body = trace.steps.map((step) => `        ${formatStep(step)}`).join(",\n");
    return `    <<\n${body}\n    >>`;
  });
  return [
    "----------------------------- MODULE TraceData -----------------------------",
    "",
    `TraceNames == <<${names}>>`,
    `TraceCoupons == <<${coupons}>>`,
    `TraceMaxInFlight == <<${maxInFlight}>>`,
    "",
    "Traces == <<",
    entries.join(",\n"),
    ">>",
    "",
    "=============================================================================",
    "",
  ].join("\n");
};

const readTuple = (source: string, label: string): readonly string[] => {
  const match = new RegExp(`^${label} == <<(.*)>>$`, "m").exec(source);
  const inner = match?.[1]?.trim() ?? "";
  return inner === "" ? [] : inner.split(",").map((item) => item.trim());
};

export const readTraceMeta = (source: string): readonly TraceMeta[] => {
  const names = readTuple(source, "TraceNames");
  const coupons = readTuple(source, "TraceCoupons");
  const flights = readTuple(source, "TraceMaxInFlight");
  if (names.length === 0 || names.length !== coupons.length || names.length !== flights.length) {
    return [];
  }
  const meta: TraceMeta[] = [];
  for (const [i, rawName] of names.entries()) {
    const name = /^"([^"]+)"$/.exec(rawName)?.[1];
    const couponCount = Number(coupons[i]);
    const maxInFlight = Number(flights[i]);
    if (name === undefined || !isWhole(couponCount) || !isWhole(maxInFlight)) {
      return [];
    }
    meta.push({ name, coupons: couponCount, maxInFlight });
  }
  return meta;
};

export const buildTraceConfig = (
  traceId: number,
  coupons: number,
  maxInFlight: number,
  refuseLimit = DEFAULT_REFUSE_LIMIT,
): string =>
  [
    "SPECIFICATION TraceSpec",
    "CONSTANTS",
    `  Coupons = ${String(coupons)}`,
    `  MaxInFlight = ${String(maxInFlight)}`,
    `  RefuseLimit = ${String(refuseLimit)}`,
    "  MaxKills = 2",
    "  MaxFaults = 8",
    "  MaxPresses = 2",
    "  TabSlots = 4",
    '  DisabledScenarios = {"MultiPage"}',
    `  TraceId = ${String(traceId)}`,
    "INVARIANTS",
    "  TypeOK",
    "  OpenHasFreeTab",
    "  OneRunTab",
    "  NoTabOutlivesRun",
    "  NeverClosesUsersTab",
    "  OneSignInPerRun",
    "  RefusalIsShown",
    "  BlockedMeansRefused",
    "  RecordMeansRun",
    "  QuietWhenIdle",
    "  WatchdogOnlyForCrashes",
    "  BoundedInFlight",
    "  TraceNotAccepted",
    "",
  ].join("\n");

const parseWitnessEnv = (raw: unknown): WitnessEnv | undefined => {
  const kroger = at(raw, "kroger");
  const session = at(raw, "session");
  const online = at(raw, "online");
  if (typeof kroger !== "string" || typeof session !== "string" || typeof online !== "boolean") {
    return undefined;
  }
  return { kroger, session, online };
};

const parseTraceObs = (raw: unknown): Omit<TraceStep, "action"> | undefined => {
  const storedActive = at(raw, "storedActive");
  const storedStop = at(raw, "storedStop");
  const storedOutcome = at(raw, "storedOutcome");
  const lastOutcome = at(raw, "lastOutcome");
  const sweepNonEmpty = at(raw, "sweepNonEmpty");
  const resweepNonEmpty = at(raw, "resweepNonEmpty");
  const alarmArmed = at(raw, "alarmArmed");
  const retryLocked = at(raw, "retryLocked");
  const faults = at(raw, "faults");
  const extTabLoc = at(raw, "extTabLoc");
  const extTabCount = at(raw, "extTabCount");
  const quietTicks = at(raw, "quietTicks");
  const pendingSettle = at(raw, "pendingSettle");
  const clipReply = at(raw, "clipReply");
  const booleansOk =
    typeof storedActive === "boolean" &&
    typeof storedStop === "boolean" &&
    typeof sweepNonEmpty === "boolean" &&
    typeof resweepNonEmpty === "boolean" &&
    typeof alarmArmed === "boolean" &&
    typeof retryLocked === "boolean" &&
    typeof pendingSettle === "boolean";
  const valuesOk =
    isOutcomeOrNone(storedOutcome) &&
    isOutcomeOrNone(lastOutcome) &&
    isWhole(faults) &&
    typeof extTabLoc === "string" &&
    extTabLoc !== "" &&
    isWhole(extTabCount) &&
    isWhole(quietTicks) &&
    typeof clipReply === "string" &&
    clipReply !== "";
  if (!booleansOk || !valuesOk) {
    return undefined;
  }
  return {
    storedActive,
    storedStop,
    storedOutcome,
    lastOutcome,
    sweepNonEmpty,
    resweepNonEmpty,
    alarmArmed,
    retryLocked,
    faults,
    extTabLoc,
    extTabCount,
    quietTicks,
    pendingSettle,
    clipReply,
  };
};

const parseWitnessStep = (raw: unknown): WitnessStep | undefined => {
  const action = at(raw, "action");
  const obs = parseTraceObs(raw);
  const env = parseWitnessEnv(at(raw, "env"));
  if (typeof action !== "string" || action === "" || obs === undefined || env === undefined) {
    return undefined;
  }
  return { action, ...obs, env };
};

const parseOneWitness = (raw: unknown): TlcWitness | undefined => {
  if (!isObject(raw)) {
    return undefined;
  }
  const { name, outcome, coupons, maxInFlight, steps: rawSteps } = raw;
  if (
    typeof name !== "string" ||
    name === "" ||
    !isOutcome(outcome) ||
    !isWhole(coupons) ||
    coupons < 1 ||
    coupons > 4 ||
    !isWhole(maxInFlight) ||
    maxInFlight < 1 ||
    maxInFlight > 2 ||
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
  return { name, outcome, coupons, maxInFlight, steps };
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

export const EXTERNAL_NEXT_ACTIONS = [
  "PopupTimeout",
  "ReloadExtension",
  "DisableExtension",
  "EnableExtension",
  "BrowserClose",
  "BrowserOpen",
] as const;

const operatorBody = (source: string, name: string): string | undefined => {
  const header = new RegExp(`^${name}(?:\\([^)]*\\))?\\s*==`, "m").exec(source);
  if (header === null) {
    return undefined;
  }
  const rest = source.slice(header.index + header[0].length);
  const nextDef = /\n(?:[A-Za-z][A-Za-z0-9_]*(?:\([^)]*\))?\s*==|====)/.exec(rest);
  return nextDef === null ? rest : rest.slice(0, nextDef.index);
};

export const parseDeclaredTraceActions = (source: string): readonly string[] => {
  const block = operatorBody(source, "ActionNamed");
  if (block === undefined) {
    return [];
  }
  const actions: string[] = [];
  for (const match of block.matchAll(/\bname\s*=\s*"[A-Za-z0-9_]+"/g)) {
    const raw = match[0];
    const action = raw.slice(raw.indexOf('"') + 1, -1);
    if (!actions.includes(action)) {
      actions.push(action);
    }
  }
  return actions;
};

const quantifierPrefix = /^\\E\s+[A-Za-z][A-Za-z0-9_]*\s+\\in\s+[^:()/]+:\s*/;
const actionDisjunct = /^([A-Z][A-Za-z0-9_]*)(?:\(([A-Za-z][A-Za-z0-9_]*)\))?$/;

const extractDisjunctNames = (body: string): readonly string[] | undefined => {
  const names: string[] = [];
  for (const [index, part] of body.split("\\/").entries()) {
    const trimmed = part.trim();
    if (trimmed === "") {
      if (index === 0) {
        continue;
      }
      return undefined;
    }
    const name = actionDisjunct.exec(trimmed.replace(quantifierPrefix, ""))?.[1];
    if (name === undefined) {
      return undefined;
    }
    if (!names.includes(name)) {
      names.push(name);
    }
  }
  return names.length === 0 ? undefined : names;
};

export const parseNextActions = (clipperSource: string): readonly string[] | undefined => {
  const nextBody = operatorBody(clipperSource, "Next");
  const tops = nextBody === undefined ? undefined : extractDisjunctNames(nextBody);
  if (tops === undefined) {
    return undefined;
  }
  const actions: string[] = [];
  const visiting = new Set<string>();
  const visit = (name: string): boolean => {
    if (!name.endsWith("Actions")) {
      if (!actions.includes(name)) {
        actions.push(name);
      }
      return true;
    }
    if (visiting.has(name)) {
      return false;
    }
    const groupBody = operatorBody(clipperSource, name);
    const children = groupBody === undefined ? undefined : extractDisjunctNames(groupBody);
    if (children === undefined) {
      return false;
    }
    visiting.add(name);
    const ok = children.every((child) => visit(child));
    visiting.delete(name);
    return ok;
  };
  return tops.every((top) => visit(top)) ? actions : undefined;
};

export const unaccountedNextActions = (
  nextActions: readonly string[],
  declaredActions: readonly string[],
  excludedActions: readonly string[] = EXTERNAL_NEXT_ACTIONS,
): readonly string[] => {
  const accounted = new Set([...declaredActions, ...excludedActions]);
  return nextActions.filter((action) => !accounted.has(action));
};

export const readTraceActions = (traceDataSource: string): ReadonlySet<string> => {
  const actions = new Set<string>();
  const prefixLen = 'action |-> "'.length;
  for (const match of traceDataSource.matchAll(/\baction \|-> "[A-Za-z0-9_]+"/g)) {
    actions.add(match[0].slice(prefixLen, -1));
  }
  return actions;
};

export const missingTraceActions = (
  declared: readonly string[],
  observed: ReadonlySet<string>,
): readonly string[] => declared.filter((action) => !observed.has(action));

const readField = (block: string, pattern: RegExp): string | undefined => pattern.exec(block)?.[1];

const recordField = (block: string, key: string, valuePattern: string): string | undefined =>
  readField(block, new RegExp(`${key} \\|-> ${valuePattern}`));

const parseTabsProjection = (
  tabsText: string,
): { readonly extTabLoc: string; readonly extTabCount: number } => {
  const entries = [...tabsText.matchAll(/\[[^\]]+\]/g)].map((match) => match[0]);
  let currentLoc: string | undefined;
  let firstExtLoc: string | undefined;
  let extTabCount = 0;
  for (const entry of entries) {
    const owner = recordField(entry, "owner", '"([^"]+)"');
    const loc = recordField(entry, "loc", '"([^"]+)"');
    const mark = recordField(entry, "mark", '"([^"]+)"');
    if (owner === "extension" && loc !== undefined && loc !== "none") {
      extTabCount += 1;
      if (mark === "current") {
        currentLoc = loc;
      } else if (firstExtLoc === undefined) {
        firstExtLoc = loc;
      }
    }
  }
  return { extTabLoc: currentLoc ?? firstExtLoc ?? "none", extTabCount };
};

const parseLastClipReply = (repliesText: string, action: string): string => {
  if (action !== "ClipLands") {
    return "none";
  }
  const quoted = [...repliesText.matchAll(/"[^"]+"/g)].map((m) => m[0].slice(1, -1));
  return quoted[quoted.length - 1] ?? "none";
};

const parseStateVars = (block: string): Map<string, string> => {
  const vars = new Map<string, string>();
  const matches = [...block.matchAll(/^\/\\ [A-Za-z0-9_]+ = /gm)];
  for (const [i, current] of matches.entries()) {
    const name = current[0].slice(3, -3);
    const start = current.index + current[0].length;
    const end = matches[i + 1]?.index ?? block.length;
    vars.set(name, block.slice(start, end).trim());
  }
  return vars;
};

const parseTlaBool = (value: string | undefined): boolean | undefined =>
  value === "TRUE" ? true : value === "FALSE" ? false : undefined;

const parseQuoted = (value: string | undefined): string | undefined =>
  value === undefined ? undefined : readField(value, /^"([^"]+)"$/);

const parseStateScalars = (vars: ReadonlyMap<string, string>) => {
  const storedRun = vars.get("storedRun") ?? "";
  const worker = vars.get("worker") ?? "";
  const storedActive = parseTlaBool(recordField(storedRun, "active", "(TRUE|FALSE)"));
  const storedStop = parseTlaBool(recordField(storedRun, "stop", "(TRUE|FALSE)"));
  const storedOutcome = recordField(storedRun, "outcome", '"([^"]+)"');
  const lastOutcome = parseQuoted(vars.get("lastOutcome"));
  const kroger = parseQuoted(vars.get("kroger"));
  const session = parseQuoted(vars.get("session"));
  if (
    storedActive === undefined ||
    storedStop === undefined ||
    storedOutcome === undefined ||
    lastOutcome === undefined ||
    kroger === undefined ||
    session === undefined
  ) {
    return undefined;
  }
  return { storedActive, storedStop, storedOutcome, lastOutcome, kroger, session, worker };
};

const parseStateBlock = (action: string, block: string): WitnessStep | undefined => {
  const vars = parseStateVars(block);
  const scalars = parseStateScalars(vars);
  const online = parseTlaBool(vars.get("online"));
  const alarmArmed = parseTlaBool(vars.get("alarmArmed"));
  const retryLocked = parseTlaBool(vars.get("retryLocked"));
  const faults = Number(vars.get("faults"));
  const quietTicks = Number(recordField(scalars?.worker ?? "", "quietTicks", "(\\d+)"));
  const pendingSettle = parseTlaBool(
    recordField(scalars?.worker ?? "", "pendingSettle", "(TRUE|FALSE)"),
  );
  const tabsRaw = vars.get("tabs");
  const sweepRaw = vars.get("sweepMarks");
  const resweepRaw = vars.get("resweepMarks");
  const clipRaw = vars.get("clipReplies");
  if (
    scalars === undefined ||
    online === undefined ||
    alarmArmed === undefined ||
    retryLocked === undefined ||
    !isWhole(faults) ||
    !isWhole(quietTicks) ||
    pendingSettle === undefined ||
    tabsRaw === undefined ||
    sweepRaw === undefined ||
    resweepRaw === undefined ||
    clipRaw === undefined
  ) {
    return undefined;
  }
  const tabs = parseTabsProjection(tabsRaw);
  return {
    action,
    storedActive: scalars.storedActive,
    storedStop: scalars.storedStop,
    storedOutcome: scalars.storedOutcome,
    lastOutcome: scalars.lastOutcome,
    sweepNonEmpty: sweepRaw !== "{}",
    resweepNonEmpty: resweepRaw !== "{}",
    alarmArmed,
    retryLocked,
    faults,
    extTabLoc: tabs.extTabLoc,
    extTabCount: tabs.extTabCount,
    quietTicks,
    pendingSettle,
    clipReply: parseLastClipReply(clipRaw, action),
    env: { kroger: scalars.kroger, session: scalars.session, online },
  };
};

export const parseTlcCounterexample = (output: string): readonly WitnessStep[] | undefined => {
  const headers = [...output.matchAll(/^State \d+: <[^>\n]+>/gm)];
  if (headers.length < 2) {
    return undefined;
  }
  const steps: WitnessStep[] = [];
  for (const [offset, header] of headers.slice(1).entries()) {
    const action = /^State \d+: <([A-Za-z0-9_]+)/.exec(header[0])?.[1];
    if (action === undefined) {
      return undefined;
    }
    const start = header.index + header[0].length;
    const end = headers[offset + 2]?.index ?? output.length;
    const parsed = parseStateBlock(action, output.slice(start, end));
    if (parsed === undefined) {
      return undefined;
    }
    steps.push(parsed);
  }
  return steps;
};

const mapFirst = (
  trace: NamedTrace,
  suffix: string,
  predicate: (step: TraceStep) => boolean,
  patch: Partial<TraceStep>,
): NamedTrace => {
  let done = false;
  return {
    ...trace,
    name: `${trace.name}_corrupt_${suffix}`,
    steps: trace.steps.map((step) => {
      if (!done && predicate(step)) {
        done = true;
        return { ...step, ...patch };
      }
      return step;
    }),
  };
};

export interface NegativeControlBases {
  readonly done: NamedTrace;
  readonly blocked: NamedTrace;
  readonly stopped: NamedTrace;
}

export const buildNegativeControls = ({
  done,
  blocked,
  stopped,
}: NegativeControlBases): readonly NamedTrace[] => [
  mapFirst(done, "storedActive", (s) => s.action === "DriverRecord", { storedActive: false }),
  {
    ...stopped,
    name: `${stopped.name}_corrupt_storedStop`,
    steps: stopped.steps.map((s) => (s.storedStop ? { ...s, storedStop: false } : s)),
  },
  mapFirst(done, "storedOutcome", (s) => s.action === "DriverDecide", { storedOutcome: "none" }),
  mapFirst(blocked, "lastOutcome", (s) => s.lastOutcome === "blocked", {
    lastOutcome: "interrupted",
  }),
  mapFirst(done, "sweepNonEmpty", (s) => s.action === "DriverSettle", { sweepNonEmpty: true }),
  mapFirst(done, "resweepNonEmpty", (s) => s.action === "DriverSettle", { resweepNonEmpty: true }),
  mapFirst(done, "alarmArmed", (s) => s.action === "DriverRecord", { alarmArmed: false }),
  mapFirst(blocked, "retryLocked", (s) => s.retryLocked, { retryLocked: false }),
  mapFirst(done, "faults", (s) => s.action === "DriverClear", { faults: 1 }),
  mapFirst(done, "extTabLoc", (s) => s.action === "DriverOpen", { extTabLoc: "coupons" }),
  mapFirst(done, "extTabCount", (s) => s.action === "DriverOpen", { extTabCount: 2 }),
  mapFirst(done, "quietTicks", (s) => s.action === "DriverOpen", { quietTicks: 1 }),
  mapFirst(done, "pendingSettle", (s) => s.action === "DriverSettle", { pendingSettle: true }),
  mapFirst(done, "clipReply", (s) => s.action === "ClipLands", { clipReply: "outdated" }),
  {
    ...done,
    name: `${done.name}_corrupt_dropRecord`,
    steps: done.steps.filter((step) => step.action !== "DriverRecord"),
  },
];
