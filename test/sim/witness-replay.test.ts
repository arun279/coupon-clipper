import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  missingWitnessOutcomes,
  parseWitnesses,
  type TlcWitness,
  type TraceStep,
  type WitnessStep,
} from "../../scripts/trace-format.ts";
import { toWindowId } from "../brands.ts";
import { type BoundaryKind, createGate, FakeChrome, type Gate, POPUP_URL } from "./fake-chrome.ts";

const WIN = toWindowId(1);

const BOUNDARY_FOR_ACTION: Readonly<Record<string, BoundaryKind>> = {
  DriverOpen: "tabCreate",
  DriverKeep: "tabUpdate",
  DriverContext: "pref",
  DriverList: "list",
  ClipLands: "clip",
  DriverTotals: "totals",
  DriverProbe: "probe",
  DriverClose: "tabRemove",
};

const CODE_EMITTED_ACTIONS = new Set([
  "WakeWorker",
  "ReconcileGet",
  "ReconcileArm",
  "ReconcileQuery",
  "ReconcileRemove",
  "HandleHello",
  "HandleClip",
  "HandleStop",
  "DriverArm",
  "DriverRecord",
  "DriverOpen",
  "DriverKeep",
  "DriverPoll",
  "DriverProbe",
  "DriverDeadline",
  "DriverAccess",
  "DriverContext",
  "DriverList",
  "DriverLaunchClip",
  "ClipLands",
  "DriverReceiveClip",
  "DriverClipDone",
  "DriverTotals",
  "DriverDecide",
  "DriverClose",
  "DriverSettle",
  "DriverClear",
  "OnAlarm",
  "RescueQuery",
  "RescueRemove",
  "AlarmSweepQuery",
  "AlarmSweepRemove",
  "AlarmSweepAdvance",
  "AlarmClear",
]);

const AUTOMATIC_CODE_ACTIONS = new Set([
  "ReconcileGet",
  "ReconcileArm",
  "ReconcileQuery",
  "ReconcileRemove",
  "HandleClip",
  "HandleStop",
  "DriverArm",
  "DriverRecord",
  "DriverPoll",
  "DriverDeadline",
  "DriverAccess",
  "DriverLaunchClip",
  "DriverReceiveClip",
  "DriverClipDone",
  "DriverDecide",
  "DriverSettle",
  "DriverClear",
  "RescueQuery",
  "RescueRemove",
  "AlarmSweepQuery",
  "AlarmSweepRemove",
  "AlarmSweepAdvance",
  "AlarmClear",
]);

const applyKrogerState = (sim: FakeChrome, kroger: string) => {
  sim.kroger.prefMode = "ok";
  sim.kroger.clipMode = "ok";
  sim.faults.signInOutcome = "coupons";
  if (kroger === "full") {
    sim.kroger.clipMode = "cardFull";
  } else if (kroger === "refusing") {
    sim.faults.signInOutcome = "otherKroger";
    sim.kroger.clipMode = "blocked";
  } else if (kroger === "failing") {
    sim.kroger.prefMode = "failing";
    sim.kroger.clipMode = "failing";
  } else if (kroger === "changed") {
    sim.kroger.prefMode = "outdated";
    sim.kroger.clipMode = "outdated";
  } else if (kroger === "noStore") {
    sim.kroger.prefMode = "empty";
  }
};

const applySessionState = (sim: FakeChrome, session: string) => {
  if (session === "in" || session === "lapsed" || session === "out") {
    sim.session = session;
  }
};

const findExtensionTab = (sim: FakeChrome) =>
  [...sim.tabs.values()].find((tab) => tab.owner === "extension");

const landSignInTab = (sim: FakeChrome, targetLoc: string) => {
  const tab = findExtensionTab(sim);
  if (tab === undefined) {
    throw new Error(`SignInLands(${targetLoc}) expected an open extension tab`);
  }
  if (targetLoc === "connect") {
    sim.session = "in";
    sim.updateTab(tab.id, {
      url: "https://www.kroger.com/connect-auth",
      status: "complete",
      simLoc: "connect",
    });
  } else if (targetLoc === "login") {
    sim.updateTab(tab.id, { url: undefined, status: "complete", simLoc: "login" });
  } else if (targetLoc === "otherKroger") {
    sim.updateTab(tab.id, {
      url: "https://www.kroger.com/savings",
      status: "complete",
      simLoc: "otherKroger",
    });
  } else if (targetLoc === "refused") {
    sim.updateTab(tab.id, { status: "complete", simLoc: "refused" });
  } else {
    throw new Error(`Unsupported SignInLands target location: ${targetLoc}`);
  }
};

const landConnectAuthTab = (sim: FakeChrome) => {
  const tab = findExtensionTab(sim);
  const mark = sim.readStored().run?.mark;
  if (tab === undefined || mark === undefined) {
    throw new Error("ConnectAuthLands expected an open extension tab and active run mark");
  }
  sim.updateTab(tab.id, {
    url: `https://www.kroger.com/savings/cl/coupons/#${mark}`,
    status: "complete",
    simLoc: "coupons",
  });
};

const projectStep = (step: TraceStep) => ({
  action: step.action,
  storedActive: step.storedActive,
  storedStop: step.storedStop,
  storedOutcome: step.storedOutcome,
  lastOutcome: step.lastOutcome,
  sweepNonEmpty: step.sweepNonEmpty,
  resweepNonEmpty: step.resweepNonEmpty,
  alarmArmed: step.alarmArmed,
  retryLocked: step.retryLocked,
  faults: step.faults,
  extTabLoc: step.extTabLoc,
  extTabCount: step.extTabCount,
  quietTicks: step.quietTicks,
  pendingSettle: step.pendingSettle,
  clipReply: step.clipReply,
});

const replayWitnessStepByStep = async (witness: TlcWitness): Promise<FakeChrome> => {
  const sim = new FakeChrome(witness.maxInFlight);
  sim.faults.autoRedirectDelayMs = null;
  sim.kroger.coupons = Array.from({ length: witness.coupons }, (_, i) => ({
    id: `w${String(i + 1)}`,
    addedToCard: false,
    canBeAddedToCard: true,
    specialSavings: [],
  }));
  sim.kroger.mutateCouponsOnClip = true;

  const waiting = new Map<BoundaryKind, Gate[]>();
  sim.beforeBoundary = (kind) => {
    if (kind === "tabRemove" && sim.readStored().run === null) {
      return undefined;
    }
    const gate = createGate();
    const queue = waiting.get(kind) ?? [];
    queue.push(gate);
    waiting.set(kind, queue);
    return gate.promise;
  };

  const releaseBoundary = async (kind: BoundaryKind, action: string) => {
    await sim.flushMicrotasks();
    const queue = waiting.get(kind);
    const gate = queue?.shift();
    if (gate === undefined) {
      throw new Error(
        `Witness ${witness.name}: expected code to be waiting at ${kind} boundary for ${action}`,
      );
    }
    gate.release();
    await sim.flushMicrotasks();
  };

  let booted = false;
  let workerUp = false;
  let pendingAlarm = false;

  const handlers: Readonly<Record<string, (step: WitnessStep) => Promise<void> | void>> = {
    WakeWorker: async () => {
      if (!booted) {
        booted = true;
        await sim.worker.startup();
      } else if (pendingAlarm) {
        pendingAlarm = false;
        await sim.worker.onAlarm("coupon-clipper");
        await sim.flushMicrotasks();
      }
      workerUp = true;
    },
    PopupOpen: () => {},
    PopupClose: () => {},
    HandleHello: async () => {
      await sim.sendMessage({ type: "hello" }, POPUP_URL);
    },
    RetryPress: async () => {
      void sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
      await sim.flushMicrotasks();
    },
    PressClip: async () => {
      void sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
      await sim.flushMicrotasks();
    },
    PressOther: async () => {
      void sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
      await sim.flushMicrotasks();
    },
    PressStop: async () => {
      await sim.sendMessage({ type: "stop" }, POPUP_URL);
      await sim.flushMicrotasks();
    },
    KrogerChanges: (step) => {
      sim.faultCount += 1;
      applyKrogerState(sim, step.env.kroger);
    },
    KrogerRecovers: () => applyKrogerState(sim, "ok"),
    SessionLapses: (step) => {
      sim.faultCount += 1;
      applySessionState(sim, step.env.session);
    },
    UserSignsIn: () => applySessionState(sim, "in"),
    GoOffline: (step) => {
      sim.faultCount += 1;
      sim.online = step.env.online;
    },
    GoOnline: (step) => {
      sim.online = step.env.online;
    },
    SignInLands: async (step) => {
      landSignInTab(sim, step.extTabLoc);
      await sim.flushMicrotasks();
    },
    ConnectAuthLands: async () => {
      landConnectAuthTab(sim);
      await sim.flushMicrotasks();
    },
    UserClosesTab: async () => {
      const tab = findExtensionTab(sim);
      if (tab === undefined) {
        throw new Error(`Witness ${witness.name}: UserClosesTab with no open extension tab`);
      }
      sim.userCloseTab(tab.id);
      await sim.flushMicrotasks();
    },
    KillWorker: () => {
      waiting.clear();
      sim.killWorker();
      workerUp = false;
    },
    AlarmFire: async () => {
      sim.advanceClock(30_000);
      if (workerUp) {
        await sim.worker.onAlarm("coupon-clipper");
        await sim.flushMicrotasks();
      } else {
        pendingAlarm = true;
      }
    },
    OnAlarm: async () => {
      if (pendingAlarm) {
        pendingAlarm = false;
        await sim.worker.onAlarm("coupon-clipper");
        await sim.flushMicrotasks();
      }
    },
    RetryLockExpires: () => {
      sim.advanceClock(120_000);
    },
  };

  for (const step of witness.steps) {
    const handler = handlers[step.action];
    if (handler !== undefined) {
      await handler(step);
    } else {
      const boundary = BOUNDARY_FOR_ACTION[step.action];
      if (boundary !== undefined) {
        await releaseBoundary(boundary, step.action);
      } else if (!AUTOMATIC_CODE_ACTIONS.has(step.action)) {
        throw new Error(`Witness ${witness.name}: unhandled action "${step.action}"`);
      }
    }
  }
  await sim.flushMicrotasks();
  return sim;
};

describe("Model -> Code step-by-step TLC witness replay", () => {
  const raw: unknown = JSON.parse(readFileSync("test/fixtures/tlc-witnesses.json", "utf8"));
  const witnesses = parseWitnesses(raw);

  it("covers all 11 Clipper.tla outcomes with valid TLC witness fixtures", () => {
    expect(witnesses).toBeDefined();
    expect(missingWitnessOutcomes(witnesses ?? [])).toEqual([]);
  });

  for (const witness of witnesses ?? []) {
    it(`replays TLC witness ${witness.name} (${witness.outcome}) step-by-step with exact action and observation match`, async () => {
      const sim = await replayWitnessStepByStep(witness);
      sim.assertInvariants();
      const settled = sim.readStored();
      expect(settled.run).toBeNull();
      expect(settled.sweep).toEqual([]);
      expect(settled.resweep).toEqual([]);
      expect(sim.alarms.size).toBe(0);

      const expectedStream = witness.steps.filter((step) => CODE_EMITTED_ACTIONS.has(step.action));
      const actualStream = sim.recordedSteps.filter((step) =>
        CODE_EMITTED_ACTIONS.has(step.action),
      );

      expect(actualStream.map((s) => s.action)).toEqual(expectedStream.map((step) => step.action));

      for (let i = 0; i < expectedStream.length; i += 1) {
        const expected = expectedStream[i];
        const actual = actualStream[i];
        if (expected === undefined || actual === undefined) {
          throw new Error(`Missing step ${String(i)} in ${witness.name}`);
        }
        expect(
          projectStep(actual),
          `${witness.name} step ${String(i)} (${expected.action})`,
        ).toEqual(projectStep(expected));
      }
    });
  }
});
