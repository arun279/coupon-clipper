import type { NamedTrace } from "../../scripts/trace-format.ts";
import { toWindowId } from "../brands.ts";
import { createGate, FakeChrome, POPUP_URL } from "./fake-chrome.ts";

const WIN = toWindowId(1);

const boot = async (sim: FakeChrome) => {
  sim.recordEvent("WakeWorker");
  await sim.worker.startup();
};

const openPopup = async (sim: FakeChrome) => {
  sim.recordEvent("PopupOpen");
  await sim.sendMessage({ type: "hello" }, POPUP_URL);
};

const pressClip = async (sim: FakeChrome) => {
  sim.recordEvent("PressClip");
  return await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL);
};

const pressStop = async (sim: FakeChrome) => {
  sim.recordEvent("PressStop");
  return await sim.sendMessage({ type: "stop" }, POPUP_URL);
};

const bootOpen = async (maxInFlight = 2, clipDelayMs = 20): Promise<FakeChrome> => {
  const sim = new FakeChrome(maxInFlight);
  sim.kroger.clipDelayMs = clipDelayMs;
  await boot(sim);
  await openPopup(sim);
  return sim;
};

const killAndReopen = async (sim: FakeChrome) => {
  sim.killWorker();
  sim.recordEvent("PopupClose");
  sim.recordEvent("PopupOpen");
  sim.recordEvent("WakeWorker");
  await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
};

const traceOf = (name: string, sim: FakeChrome): NamedTrace => {
  sim.assertInvariants();
  const stored = sim.readStored();
  if (
    stored.run !== null ||
    stored.sweep.length > 0 ||
    stored.resweep.length > 0 ||
    sim.alarms.size > 0
  ) {
    throw new Error(`Scenario ${name} did not settle idle with alarm cleared (QuietWhenIdle)`);
  }
  return {
    name,
    coupons: sim.kroger.coupons.length,
    maxInFlight: sim.maxInFlight,
    steps: sim.recordedSteps,
  };
};

const scenarioHappyPath = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  await pressClip(sim);
  await sim.advance(300);
  return traceOf("happy_path", sim);
};

const scenarioStopMidClip = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 100);
  await pressClip(sim);
  await sim.advance(120);
  await pressStop(sim);
  await sim.advance(200);
  return traceOf("stop_mid_clip", sim);
};

const scenarioBlockedKillAndLock = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.kroger.clipDelays = [40, 500];
  sim.kroger.clipMode = "blocked";
  sim.kroger.retryAfter = "120";
  await pressClip(sim);
  await sim.advance(110);
  sim.recordEvent("KrogerChanges");
  await sim.advance(50);
  if (sim.readStored().run?.outcome?.outcome !== "blocked") {
    throw new Error("expected mid-drain blocked write-ahead before worker kill");
  }
  await killAndReopen(sim);
  await pressClip(sim);
  await sim.advance(60_000);
  sim.advanceClock(65_000);
  sim.recordEvent("RetryLockExpires");
  sim.recordEvent("KrogerRecovers");
  sim.kroger.clipMode = "ok";
  sim.kroger.clipDelayMs = 20;
  await pressClip(sim);
  await sim.advance(300);
  return traceOf("blocked_kill_and_lock", sim);
};

const scenarioKillMidConnectSweep = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.faults.autoRedirectDelayMs = 50;
  await pressClip(sim);
  await sim.advance(60);
  const [strayId] = [...sim.tabs.keys()];
  const mark = sim.readStored().run?.mark;
  await killAndReopen(sim);
  await sim.advance(30_000);
  if (strayId !== undefined && mark !== undefined) {
    sim.updateTab(strayId, {
      url: `https://www.kroger.com/savings/cl/coupons/#${mark}`,
      status: "complete",
    });
    sim.recordEvent("ConnectAuthLands");
  }
  await sim.advance(30_000);
  return traceOf("kill_mid_connect_sweep", sim);
};

const scenarioWatchdogRescue = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 300_000);
  await pressClip(sim);
  await sim.advance(200);
  sim.recordEvent("DriverCrash");
  await sim.advance(150_000);
  return traceOf("watchdog_rescue", sim);
};

const runToRemoveGate = async (): Promise<{
  readonly sim: FakeChrome;
  readonly release: () => void;
}> => {
  const sim = await bootOpen(2, 20);
  const removeGate = createGate();
  sim.faults.tabRemoveGate = removeGate.promise;
  await pressClip(sim);
  await sim.advance(300);
  return { sim, release: removeGate.release };
};

const scenarioPendingSettleRecovery = async (): Promise<NamedTrace> => {
  const { sim, release } = await runToRemoveGate();
  sim.faults.failStorageSets = 2;
  release();
  await sim.flushMicrotasks();
  await sim.advance(30_000);
  sim.faults.failStorageSets = 0;
  sim.recordEvent("PopupClose");
  await openPopup(sim);
  await sim.advance(60_000);
  return traceOf("pending_settle_recovery", sim);
};

const scenarioThreeRefusedFailing = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(1, 20);
  sim.kroger.clipMode = "refused";
  await pressClip(sim);
  await sim.advance(300);
  return traceOf("three_refused_failing", sim);
};

const scenarioSigninProbeBlocked = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.faults.signInOutcome = "refused";
  await pressClip(sim);
  sim.recordEvent("KrogerChanges");
  await sim.advance(200);
  return traceOf("signin_probe_blocked", sim);
};

const scenarioProgressResetsQuiet = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(1, 0);
  sim.addUserTab("https://www.kroger.com/savings/cl/coupons/", true);
  sim.recordEvent("UserOpensTab");
  sim.kroger.clipDelays = [40_000, 40_000, 40_000];
  await pressClip(sim);
  await sim.advance(130_000);
  return traceOf("progress_resets_quiet_and_skips_active", sim);
};

const scenarioCloseFailAndSweepRetry = async (): Promise<NamedTrace> => {
  const { sim, release } = await runToRemoveGate();
  sim.faults.failTabRemoves = 2;
  release();
  await sim.flushMicrotasks();
  await sim.advance(95_000);
  return traceOf("close_fail_and_sweep_retry", sim);
};

const scenarioUnavailableResetsRefused = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(1, 20);
  sim.kroger.coupons = Array.from({ length: 4 }, (_, i) => ({
    id: `c${String(i + 1)}`,
    addedToCard: false,
    canBeAddedToCard: true,
    specialSavings: [],
  }));
  sim.kroger.clipModes = ["refused", "refused", "unavailable", "refused"];
  await pressClip(sim);
  await sim.advance(400);
  return traceOf("unavailable_resets_refused", sim);
};

const scenarioDrainHaltOrder = async (
  name: string,
  modes: Array<FakeChrome["kroger"]["clipMode"]>,
): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.kroger.clipDelays = [20, 80];
  sim.kroger.clipModes = [...modes];
  await pressClip(sim);
  await sim.advance(110);
  sim.recordEvent("KrogerChanges");
  await sim.advance(30);
  sim.recordEvent("KrogerRecovers");
  sim.recordEvent("KrogerChanges");
  await sim.advance(200);
  return traceOf(name, sim);
};

const scenarioSigninDeadline = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.faults.autoRedirectDelayMs = null;
  await pressClip(sim);
  await sim.flushMicrotasks();
  const [tab] = [...sim.tabs.values()];
  if (tab === undefined) {
    throw new Error("expected open extension tab before FreezeTab");
  }
  tab.frozen = true;
  sim.recordEvent("FreezeTab");
  await sim.advance(31_000);
  return traceOf("signin_deadline_interrupted", sim);
};

const scenarioSigninLoadFails = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.faults.signInOutcome = "errorPage";
  await pressClip(sim);
  await sim.advance(200);
  return traceOf("signin_load_fails", sim);
};

const scenarioGoOfflineAndRecover = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  sim.faults.autoRedirectDelayMs = null;
  await pressClip(sim);
  await sim.flushMicrotasks();
  sim.online = false;
  sim.recordEvent("GoOffline");
  await sim.advance(1_200);
  sim.online = true;
  sim.recordEvent("GoOnline");
  sim.faults.autoRedirectDelayMs = 20;
  await pressClip(sim);
  await sim.advance(300);
  return traceOf("go_offline_and_recover", sim);
};

const scenarioSignedOutAndUserSignsIn = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  sim.session = "out";
  sim.faults.signInOutcome = "login";
  sim.recordEvent("SessionLapses");
  await pressClip(sim);
  await sim.advance(200);
  sim.session = "in";
  sim.faults.signInOutcome = "coupons";
  sim.recordEvent("UserSignsIn");
  await pressClip(sim);
  await sim.advance(300);
  return traceOf("signed_out_then_user_signs_in", sim);
};

const scenarioJoinAndIdleStop = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 60);
  await pressClip(sim);
  await sim.advance(120);
  sim.recordEvent("PressOther");
  await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL);
  await sim.advance(300);
  sim.recordEvent("PopupClose");
  sim.idleStopWorker();
  sim.recordEvent("PopupOpen");
  sim.recordEvent("WakeWorker");
  await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
  return traceOf("join_and_idle_stop", sim);
};

const scenarioDecideWriteFailSettlesDone = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  sim.beforeBoundary = (kind) => {
    if (kind === "totals") {
      sim.faults.failStorageSets = 1;
    }
    return undefined;
  };
  await pressClip(sim);
  await sim.advance(300);
  return traceOf("decide_write_fail_settles_done", sim);
};

const scenarioKillBeforeDecide = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  const decideGate = createGate();
  sim.beforeBoundary = (kind) => {
    if (kind === "totals") {
      sim.faults.storageSetGate = decideGate.promise;
    }
    return undefined;
  };
  await pressClip(sim);
  await sim.advance(300);
  if (sim.readStored().run === null || sim.readStored().run?.outcome !== null) {
    throw new Error("expected active run with null stored outcome before DriverDecide");
  }
  await killAndReopen(sim);
  await sim.advance(65_000);
  return traceOf("kill_before_decide_interrupted", sim);
};

const scenarioStopWriteFailKill = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 100);
  await pressClip(sim);
  await sim.advance(120);
  sim.faults.failStorageSets = 1;
  await pressStop(sim);
  if (sim.readStored().run?.stop !== false) {
    throw new Error("expected storedRun.stop to remain false after storage failure");
  }
  await killAndReopen(sim);
  await sim.advance(65_000);
  return traceOf("stop_write_fail_kill", sim);
};

const scenarioResidualUserSigninSkipActive = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.session = "out";
  sim.faults.signInOutcome = "login";
  sim.recordEvent("SessionLapses");
  sim.faults.failTabRemoves = 1;
  await pressClip(sim);
  await sim.advance(200);
  const [tabId] = [...sim.tabs.keys()];
  const [mark] = sim.readStored().sweep;
  if (tabId === undefined || mark === undefined) {
    throw new Error("expected leftover login tab and sweep mark after DriverClose failure");
  }
  sim.userTakesOverTab(tabId, `https://www.kroger.com/savings/cl/coupons/#${mark}`);
  await sim.advance(65_000);
  if (!sim.tabs.has(tabId)) {
    throw new Error("expected active user tab carrying dead run mark to survive sweep");
  }
  return traceOf("residual_user_signin_skip_active", sim);
};

export const collectCodeTraces = async (): Promise<readonly NamedTrace[]> => [
  await scenarioHappyPath(),
  await scenarioStopMidClip(),
  await scenarioBlockedKillAndLock(),
  await scenarioKillMidConnectSweep(),
  await scenarioWatchdogRescue(),
  await scenarioPendingSettleRecovery(),
  await scenarioThreeRefusedFailing(),
  await scenarioSigninProbeBlocked(),
  await scenarioProgressResetsQuiet(),
  await scenarioCloseFailAndSweepRetry(),
  await scenarioUnavailableResetsRefused(),
  await scenarioDrainHaltOrder("first_halt_kept_in_drain", ["cardFull", "failing"]),
  await scenarioDrainHaltOrder("blocked_beats_earlier_halt", ["failing", "blocked"]),
  await scenarioSigninDeadline(),
  await scenarioSigninLoadFails(),
  await scenarioGoOfflineAndRecover(),
  await scenarioSignedOutAndUserSignsIn(),
  await scenarioJoinAndIdleStop(),
  await scenarioDecideWriteFailSettlesDone(),
  await scenarioKillBeforeDecide(),
  await scenarioStopWriteFailKill(),
  await scenarioResidualUserSigninSkipActive(),
];
