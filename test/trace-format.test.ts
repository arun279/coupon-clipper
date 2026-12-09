import { describe, expect, it } from "vitest";
import {
  buildNegativeControls,
  buildTraceConfig,
  DEFAULT_REFUSE_LIMIT,
  EXTERNAL_NEXT_ACTIONS,
  missingTraceActions,
  missingWitnessOutcomes,
  type NamedTrace,
  parseDeclaredTraceActions,
  parseNextActions,
  parseTlcCounterexample,
  parseWitnesses,
  readTraceActions,
  readTraceMeta,
  renderTraceDataModule,
  type TlcWitness,
  type TraceStep,
  unaccountedNextActions,
} from "../scripts/trace-format.ts";
import { OUTCOMES } from "../src/state.ts";

const sampleStep = (overrides: Partial<TraceStep> = {}): TraceStep => ({
  action: "DriverRecord",
  storedActive: true,
  storedStop: false,
  storedOutcome: "none",
  lastOutcome: "none",
  sweepNonEmpty: false,
  resweepNonEmpty: false,
  alarmArmed: true,
  retryLocked: false,
  faults: 0,
  extTabLoc: "none",
  extTabCount: 0,
  quietTicks: 0,
  pendingSettle: false,
  clipReply: "none",
  ...overrides,
});

const sampleWitnessRaw = (overrides: Record<string, unknown> = {}) => ({
  name: "w1",
  outcome: "done",
  coupons: 1,
  maxInFlight: 1,
  steps: [
    {
      ...sampleStep(),
      env: { kroger: "ok", session: "in", online: true },
    },
  ],
  ...overrides,
});

describe("trace-format", () => {
  it("renders TraceData.tla cleanly, parses trace metadata, and builds strict TLC trace configs with all safety invariants", () => {
    const traces: readonly NamedTrace[] = [
      {
        name: "first",
        coupons: 3,
        maxInFlight: 2,
        steps: [
          sampleStep({ action: "WakeWorker", storedActive: false, alarmArmed: false }),
          sampleStep({ action: "DriverRecord", storedActive: true, alarmArmed: true }),
        ],
      },
      {
        name: "second",
        coupons: 4,
        maxInFlight: 1,
        steps: [
          sampleStep({
            action: "DriverSettle",
            storedActive: false,
            storedStop: true,
            storedOutcome: "blocked",
            lastOutcome: "blocked",
            sweepNonEmpty: true,
            resweepNonEmpty: true,
            retryLocked: true,
            faults: 2,
            extTabLoc: "coupons",
            extTabCount: 1,
            quietTicks: 1,
            pendingSettle: true,
            clipReply: "clipped",
          }),
        ],
      },
    ];
    const rendered = renderTraceDataModule(traces);
    expect(rendered).toContain('TraceNames == <<"first", "second">>');
    expect(rendered).toContain("TraceCoupons == <<3, 4>>");
    expect(rendered).toContain("TraceMaxInFlight == <<2, 1>>");
    expect(rendered).toContain(
      '[action |-> "DriverSettle", storedActive |-> FALSE, storedStop |-> TRUE, storedOutcome |-> "blocked", lastOutcome |-> "blocked", sweepNonEmpty |-> TRUE, resweepNonEmpty |-> TRUE, alarmArmed |-> TRUE, retryLocked |-> TRUE, faults |-> 2, extTabLoc |-> "coupons", extTabCount |-> 1, quietTicks |-> 1, pendingSettle |-> TRUE, clipReply |-> "clipped"]',
    );
    expect(readTraceMeta(rendered)).toEqual([
      { name: "first", coupons: 3, maxInFlight: 2 },
      { name: "second", coupons: 4, maxInFlight: 1 },
    ]);
    expect(readTraceMeta("TraceNames == <<>>")).toEqual([]);
    expect(readTraceMeta("no tuples")).toEqual([]);
    expect(
      readTraceMeta('TraceNames == <<"a">>\nTraceCoupons == <<1, 2>>\nTraceMaxInFlight == <<1>>'),
    ).toEqual([]);
    expect(
      readTraceMeta('TraceNames == <<"a">>\nTraceCoupons == <<1>>\nTraceMaxInFlight == <<1, 2>>'),
    ).toEqual([]);
    expect(
      readTraceMeta('TraceNames == <<x"a">>\nTraceCoupons == <<1>>\nTraceMaxInFlight == <<1>>'),
    ).toEqual([]);
    expect(
      readTraceMeta('TraceNames == <<"a"x>>\nTraceCoupons == <<1>>\nTraceMaxInFlight == <<1>>'),
    ).toEqual([]);
    expect(
      readTraceMeta('TraceNames == <<"a">>\nTraceCoupons == <<1.5>>\nTraceMaxInFlight == <<1>>'),
    ).toEqual([]);
    expect(
      readTraceMeta('TraceNames == <<"a">>\nTraceCoupons == <<1>>\nTraceMaxInFlight == <<bad>>'),
    ).toEqual([]);

    const cfg = buildTraceConfig(3, 4, 1);
    expect(DEFAULT_REFUSE_LIMIT).toBe(3);
    expect(cfg).toContain("SPECIFICATION TraceSpec");
    expect(cfg).toContain("CONSTANTS\n");
    expect(cfg).toContain("Coupons = 4");
    expect(cfg).toContain("MaxInFlight = 1");
    expect(cfg).toContain("RefuseLimit = 3");
    expect(cfg).toContain("MaxKills = 2");
    expect(cfg).toContain("MaxFaults = 8");
    expect(cfg).toContain("MaxPresses = 2");
    expect(cfg).toContain("TabSlots = 4");
    expect(cfg).toContain('DisabledScenarios = {"MultiPage"}');
    expect(cfg).toContain("TraceId = 3");
    expect(cfg).toContain("INVARIANTS\n");
    expect(cfg.endsWith("\n")).toBe(true);
    for (const inv of [
      "TypeOK",
      "OpenHasFreeTab",
      "OneRunTab",
      "NoTabOutlivesRun",
      "NeverClosesUsersTab",
      "OneSignInPerRun",
      "RefusalIsShown",
      "BlockedMeansRefused",
      "RecordMeansRun",
      "QuietWhenIdle",
      "WatchdogOnlyForCrashes",
      "BoundedInFlight",
      "TraceNotAccepted",
    ]) {
      expect(cfg).toContain(`  ${inv}\n`);
    }
  });

  it("builds all 15 targeted negative controls without mutating source traces", () => {
    const done: NamedTrace = {
      name: "done_run",
      coupons: 1,
      maxInFlight: 1,
      steps: [
        sampleStep({ action: "DriverRecord", storedActive: true, alarmArmed: true }),
        sampleStep({ action: "DriverOpen", extTabLoc: "signin", extTabCount: 1, quietTicks: 0 }),
        sampleStep({ action: "ClipLands", clipReply: "clipped" }),
        sampleStep({ action: "DriverDecide", storedOutcome: "done" }),
        sampleStep({ action: "DriverSettle", storedActive: false, lastOutcome: "done" }),
        sampleStep({ action: "DriverSettle", storedActive: false, lastOutcome: "done" }),
        sampleStep({
          action: "DriverClear",
          storedActive: false,
          lastOutcome: "done",
          alarmArmed: false,
          faults: 0,
        }),
      ],
    };
    const blocked: NamedTrace = {
      name: "blocked_run",
      coupons: 1,
      maxInFlight: 1,
      steps: [
        sampleStep({ action: "DriverRecord", lastOutcome: "none", retryLocked: false }),
        sampleStep({ action: "DriverSettle", lastOutcome: "blocked", retryLocked: true }),
        sampleStep({ action: "DriverClear", lastOutcome: "blocked", retryLocked: true }),
      ],
    };
    const stopped: NamedTrace = {
      name: "stopped_run",
      coupons: 1,
      maxInFlight: 1,
      steps: [
        sampleStep({ action: "DriverRecord", storedStop: false }),
        sampleStep({ action: "HandleStop", storedStop: true }),
        sampleStep({ action: "DriverOpen", storedStop: true }),
      ],
    };

    const controls = buildNegativeControls({ done, blocked, stopped });
    expect(controls).toHaveLength(15);
    const bySuffix = (suffix: string) =>
      controls.find((c) => c.name.endsWith(`_corrupt_${suffix}`));
    const checks: ReadonlyArray<readonly [string, (trace: NamedTrace) => unknown, unknown]> = [
      ["storedActive", (t) => t.steps[0]?.storedActive, false],
      ["storedStop", (t) => t.steps.every((s) => !s.storedStop), true],
      ["storedOutcome", (t) => t.steps[3]?.storedOutcome, "none"],
      [
        "lastOutcome",
        (t) => [t.steps[1]?.lastOutcome, t.steps[2]?.lastOutcome],
        ["interrupted", "blocked"],
      ],
      [
        "sweepNonEmpty",
        (t) => [t.steps[4]?.sweepNonEmpty, t.steps[5]?.sweepNonEmpty],
        [true, false],
      ],
      [
        "resweepNonEmpty",
        (t) => [t.steps[4]?.resweepNonEmpty, t.steps[5]?.resweepNonEmpty],
        [true, false],
      ],
      ["alarmArmed", (t) => t.steps[0]?.alarmArmed, false],
      ["retryLocked", (t) => [t.steps[1]?.retryLocked, t.steps[2]?.retryLocked], [false, true]],
      ["faults", (t) => t.steps[6]?.faults, 1],
      ["extTabLoc", (t) => t.steps[1]?.extTabLoc, "coupons"],
      ["extTabCount", (t) => t.steps[1]?.extTabCount, 2],
      ["quietTicks", (t) => t.steps[1]?.quietTicks, 1],
      [
        "pendingSettle",
        (t) => [t.steps[4]?.pendingSettle, t.steps[5]?.pendingSettle],
        [true, false],
      ],
      ["clipReply", (t) => t.steps[2]?.clipReply, "outdated"],
      ["dropRecord", (t) => t.steps.some((s) => s.action === "DriverRecord"), false],
    ];
    for (const [suffix, pick, expected] of checks) {
      const found = bySuffix(suffix);
      expect(found, suffix).toBeDefined();
      if (found !== undefined) {
        expect(pick(found), suffix).toEqual(expected);
      }
    }
    expect(done.steps[0]?.storedActive).toBe(true);
    expect(stopped.steps[1]?.storedStop).toBe(true);
    expect(blocked.steps[1]?.lastOutcome).toBe("blocked");
  });

  it("parses TLC counterexample text into structured WitnessSteps and rejects malformed outputs", () => {
    const tlcOutput = [
      "State 1: <Initial predicate>",
      "/\\ online = TRUE",
      "State 2: <DriverOpen line 399, col 5 of module Clipper>",
      "/\\ online = TRUE",
      '/\\ kroger = "ok"',
      '/\\ session = "in"',
      '/\\ storedRun = [active |-> TRUE, outcome |-> "none", stop |-> FALSE]',
      '/\\ lastOutcome = "none"',
      "/\\ sweepMarks = {}",
      "/\\ resweepMarks = {}",
      "/\\ alarmArmed = TRUE",
      "/\\ retryLocked = FALSE",
      "/\\ faults = 0",
      "/\\ worker = [up |-> TRUE, pendingSettle |-> FALSE, quietTicks |-> 1]",
      '/\\ tabs = << [ active |-> FALSE, loc |-> "coupons", mark |-> "sweep", owner |-> "extension" ], [ active |-> FALSE, loc |-> "signin", mark |-> "current", owner |-> "extension" ], [ active |-> TRUE, loc |-> "coupons", mark |-> "none", owner |-> "user" ], [ active |-> FALSE, loc |-> "none", mark |-> "none", owner |-> "extension" ] >>',
      '/\\ clipReplies = <<"ignored">>',
      "State 10: <ClipLands line 866, col 5 of module Clipper>",
      "/\\ online = FALSE",
      '/\\ kroger = "refusing"',
      '/\\ session = "out"',
      '/\\ storedRun = [active |-> TRUE, outcome |-> "blocked", stop |-> TRUE]',
      '/\\ lastOutcome = "blocked"',
      '/\\ sweepMarks = {"sweep"}',
      '/\\ resweepMarks = {"resweep"}',
      "/\\ alarmArmed = FALSE",
      "/\\ retryLocked = TRUE",
      "/\\ faults = 2",
      "/\\ worker = [up |-> TRUE, pendingSettle |-> TRUE, quietTicks |-> 12]",
      '/\\ tabs = << [ active |-> FALSE, loc |-> "coupons", mark |-> "sweep", owner |-> "extension" ], [ active |-> FALSE, loc |-> "connect", mark |-> "resweep", owner |-> "extension" ] >>',
      '/\\ clipReplies = <<"clipped", "blocked">>',
      "State 11: <DriverClear line 663, col 5 of module Clipper>",
      "/\\ online = TRUE",
      '/\\ kroger = "ok"',
      '/\\ session = "in"',
      '/\\ storedRun = [active |-> FALSE, outcome |-> "none", stop |-> FALSE]',
      '/\\ lastOutcome = "done"',
      "/\\ sweepMarks = {}",
      "/\\ resweepMarks = {}",
      "/\\ alarmArmed = FALSE",
      "/\\ retryLocked = FALSE",
      "/\\ faults = 0",
      "/\\ worker = [up |-> TRUE, pendingSettle |-> FALSE, quietTicks |-> 0]",
      "/\\ tabs = <<>>",
      "/\\ clipReplies = <<>>",
    ].join("\n");

    const parsed = parseTlcCounterexample(tlcOutput);
    expect(parsed).toEqual([
      {
        action: "DriverOpen",
        storedActive: true,
        storedStop: false,
        storedOutcome: "none",
        lastOutcome: "none",
        sweepNonEmpty: false,
        resweepNonEmpty: false,
        alarmArmed: true,
        retryLocked: false,
        faults: 0,
        extTabLoc: "signin",
        extTabCount: 2,
        quietTicks: 1,
        pendingSettle: false,
        clipReply: "none",
        env: { kroger: "ok", session: "in", online: true },
      },
      {
        action: "ClipLands",
        storedActive: true,
        storedStop: true,
        storedOutcome: "blocked",
        lastOutcome: "blocked",
        sweepNonEmpty: true,
        resweepNonEmpty: true,
        alarmArmed: false,
        retryLocked: true,
        faults: 2,
        extTabLoc: "coupons",
        extTabCount: 2,
        quietTicks: 12,
        pendingSettle: true,
        clipReply: "blocked",
        env: { kroger: "refusing", session: "out", online: false },
      },
      {
        action: "DriverClear",
        storedActive: false,
        storedStop: false,
        storedOutcome: "none",
        lastOutcome: "done",
        sweepNonEmpty: false,
        resweepNonEmpty: false,
        alarmArmed: false,
        retryLocked: false,
        faults: 0,
        extTabLoc: "none",
        extTabCount: 0,
        quietTicks: 0,
        pendingSettle: false,
        clipReply: "none",
        env: { kroger: "ok", session: "in", online: true },
      },
    ]);

    expect(parseTlcCounterexample("no states")).toBeUndefined();
    expect(parseTlcCounterexample("State 1: <Init>\n")).toBeUndefined();
    expect(parseTlcCounterexample("State 1: <Init>\nState 2: <!!!>\n")).toBeUndefined();
    expect(
      parseTlcCounterexample("State 1: <Init>\nState 2: <WakeWorker>\n/\\ online = TRUE\n"),
    ).toBeUndefined();
    expect(
      parseTlcCounterexample(
        tlcOutput.replace('/\\ clipReplies = <<"clipped", "blocked">>', "/\\ clipReplies = <<>>"),
      )?.[1]?.clipReply,
    ).toBe("none");

    const baseState = [
      "State 1: <Initial predicate>",
      "State 2: <WakeWorker>",
      "/\\ online = TRUE",
      '/\\ kroger = "ok"',
      '/\\ session = "in"',
      '/\\ storedRun = [active |-> FALSE, outcome |-> "none", stop |-> FALSE]',
      '/\\ lastOutcome = "none"',
      "/\\ sweepMarks = {}",
      "/\\ resweepMarks = {}",
      "/\\ alarmArmed = FALSE",
      "/\\ retryLocked = FALSE",
      "/\\ faults = 0",
      "/\\ worker = [up |-> TRUE, pendingSettle |-> FALSE, quietTicks |-> 0]",
      "/\\ tabs = <<>>",
      "/\\ clipReplies = <<>>",
    ].join("\n");
    expect(parseTlcCounterexample(baseState)).toHaveLength(1);
    const badEdits: ReadonlyArray<readonly [string, string]> = [
      ["active |-> FALSE", "active |-> MAYBE"],
      ["stop |-> FALSE", "stop |-> MAYBE"],
      ['outcome |-> "none"', "outcome |-> none"],
      ['lastOutcome = "none"', 'lastOutcome = x"none"'],
      ['lastOutcome = "none"', 'lastOutcome = "none"x'],
      ['kroger = "ok"', 'kroger = x"ok"'],
      ['kroger = "ok"', 'kroger = "ok"x'],
      ['session = "in"', 'session = x"in"'],
      ['session = "in"', 'session = "in"x'],
      ["online = TRUE", "online = MAYBE"],
      ["alarmArmed = FALSE", "alarmArmed = MAYBE"],
      ["retryLocked = FALSE", "retryLocked = MAYBE"],
      ["faults = 0", "faults = -1"],
      ["quietTicks |-> 0", "quietTicks |-> -1"],
      ["pendingSettle |-> FALSE", "pendingSettle |-> MAYBE"],
      ["/\\ tabs = <<>>", ""],
      ["/\\ sweepMarks = {}", ""],
      ["/\\ resweepMarks = {}", ""],
      ["/\\ clipReplies = <<>>", ""],
    ];
    for (const [from, to] of badEdits) {
      expect(parseTlcCounterexample(baseState.replace(from, to)), from).toBeUndefined();
    }
  });

  it("validates TLC witness JSON strictly and reports missing outcomes", () => {
    const valid = parseWitnesses([sampleWitnessRaw({ coupons: 4, maxInFlight: 2 })]);
    expect(valid).toHaveLength(1);
    expect(valid?.[0]?.outcome).toBe("done");
    expect(valid?.[0]?.coupons).toBe(4);
    expect(valid?.[0]?.maxInFlight).toBe(2);
    expect(valid?.[0]?.steps[0]?.env).toEqual({
      kroger: "ok",
      session: "in",
      online: true,
    });

    const allOutcomes: TlcWitness[] = OUTCOMES.map((outcome) => ({
      name: `w_${outcome}`,
      outcome,
      coupons: 1,
      maxInFlight: 1,
      steps: [
        {
          ...sampleStep({ lastOutcome: outcome }),
          env: { kroger: "ok", session: "in", online: true },
        },
      ],
    }));
    expect(missingWitnessOutcomes(allOutcomes)).toEqual([]);
    expect(missingWitnessOutcomes(allOutcomes.slice(1))).toEqual([OUTCOMES[0]]);

    const okEnv = { kroger: "ok", session: "in", online: true };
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
      [sampleWitnessRaw({ coupons: 5 })],
      [sampleWitnessRaw({ coupons: 1.5 })],
      [sampleWitnessRaw({ maxInFlight: 0 })],
      [sampleWitnessRaw({ maxInFlight: 3 })],
      [sampleWitnessRaw({ steps: [] })],
      [sampleWitnessRaw({ steps: "bad" })],
      badStep({ action: "" }),
      badStep({ storedOutcome: "bad" }),
      badStep({ lastOutcome: "bad" }),
      badStep({ storedActive: "yes" }),
      badStep({ storedStop: "no" }),
      badStep({ sweepNonEmpty: 0 }),
      badStep({ resweepNonEmpty: 0 }),
      badStep({ alarmArmed: 0 }),
      badStep({ retryLocked: 0 }),
      badStep({ faults: -1 }),
      badStep({ extTabLoc: "" }),
      badStep({ extTabCount: -1 }),
      badStep({ quietTicks: 1.5 }),
      badStep({ pendingSettle: "no" }),
      badStep({ clipReply: "" }),
      badStep({ env: null }),
      badEnv({ kroger: 1 }),
      badEnv({ session: 1 }),
      badEnv({ online: "true" }),
    ];
    for (const bad of invalidInputs) {
      expect(parseWitnesses(bad)).toBeUndefined();
    }
  });

  it("extracts declared ActionNamed entries across blank lines, parses Next actions, and reports gaps", () => {
    const traceClipper = [
      "ActionNamed(name) ==",
      '    \\/ (name = "WakeWorker" /\\ WakeWorker)',
      "",
      '    \\/ (name = "DriverOpen" /\\ DriverOpen)',
      '    \\/ (name = "DriverOpen" /\\ DriverOpen)',
      "",
      'MatchesObs(obs) == name = "IgnoredAfterBlock"',
    ].join("\n");
    const declared = parseDeclaredTraceActions(traceClipper);
    expect(declared).toEqual(["WakeWorker", "DriverOpen"]);
    expect(parseDeclaredTraceActions('ActionNamed(name) == name = "OnlyOne"\n====')).toEqual([
      "OnlyOne",
    ]);
    expect(parseDeclaredTraceActions('ActionNamed(name) == name = "ToEof"')).toEqual(["ToEof"]);
    expect(parseDeclaredTraceActions("no action block here")).toEqual([]);

    const sampleClipper = [
      "ReconcileActions == WakeWorker \\/ ReconcileGet \\/ ReconcileArm",
      "WorldActions ==",
      "    \\/ \\E t \\in Tabs : SignInLands(t) \\/ SignInLands(t)",
      "    \\/ GoOffline",
      "Next ==",
      "    \\/ WakeWorker \\/ ReconcileActions \\/ WorldActions \\/ PopupTimeout",
      "BaseFairness == WF_vars(WakeWorker)",
    ].join("\n");
    expect(parseNextActions(sampleClipper)).toEqual([
      "WakeWorker",
      "ReconcileGet",
      "ReconcileArm",
      "SignInLands",
      "GoOffline",
      "PopupTimeout",
    ]);
    const invalidNextSpecs = [
      "NoNextHere == TRUE",
      "Next == ",
      "Next == WakeWorker \\/",
      "Next == WakeWorker \\/ \\/ GoOffline",
      "Next == MissingActions",
      "LoopActions == LoopActions\nNext == LoopActions",
      'Next == WakeWorker \\/ ("X" \\notin DisabledScenarios /\\ SneakyAction)',
      "Next == \\E t, u \\in Tabs : SneakyAction(t, u)",
      "Next == SneakyAction(Head(<<1>>))",
      "Next == (KillWorker /\\ SneakyAction)",
      "Next == (kills = 0 /\\ Sneaky)",
      "Next == /\\ WakeWorker /\\ GoOffline",
      "Next == sneakyAction",
      "Next == \\E t \\in Tabs /\\ X : Sneaky(t)",
    ];
    for (const badSpec of invalidNextSpecs) {
      expect(parseNextActions(badSpec)).toBeUndefined();
    }
    expect(EXTERNAL_NEXT_ACTIONS).toEqual([
      "PopupTimeout",
      "ReloadExtension",
      "DisableExtension",
      "EnableExtension",
      "BrowserClose",
      "BrowserOpen",
    ]);
    expect(
      unaccountedNextActions(["WakeWorker", "PopupTimeout", "GoOffline"], ["WakeWorker"]),
    ).toEqual(["GoOffline"]);
    expect(
      unaccountedNextActions(["WakeWorker", "PopupTimeout"], ["WakeWorker"], EXTERNAL_NEXT_ACTIONS),
    ).toEqual([]);

    const observed = readTraceActions(
      '[action |-> "WakeWorker", storedActive |-> FALSE]\n[action |-> "Other", storedActive |-> TRUE]',
    );
    expect([...observed]).toEqual(["WakeWorker", "Other"]);
    expect(missingTraceActions(declared, observed)).toEqual(["DriverOpen"]);
    expect(missingTraceActions(declared, new Set(["WakeWorker", "DriverOpen"]))).toEqual([]);
  });
});
