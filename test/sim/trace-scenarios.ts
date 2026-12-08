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

const scenarioHappyPath = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  await pressClip(sim);
  await sim.advance(300);
  return { name: "happy_path", steps: sim.recordedSteps };
};

const scenarioStopMidClip = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 100);
  await pressClip(sim);
  await sim.advance(120);
  await pressStop(sim);
  await sim.advance(200);
  return { name: "stop_mid_clip", steps: sim.recordedSteps };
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
  sim.now += 65_000;
  sim.recordEvent("RetryLockExpires");
  sim.recordEvent("KrogerRecovers");
  sim.kroger.clipMode = "ok";
  sim.kroger.clipDelayMs = 20;
  await pressClip(sim);
  await sim.advance(300);
  return { name: "blocked_kill_and_lock", steps: sim.recordedSteps };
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
    sim.recordEvent("ConnectAuthLands");
    sim.updateTab(strayId, {
      url: `https://www.kroger.com/savings/cl/coupons/#${mark}`,
      status: "complete",
    });
  }
  await sim.advance(30_000);
  return { name: "kill_mid_connect_sweep", steps: sim.recordedSteps };
};

const scenarioWatchdogRescue = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 300_000);
  await pressClip(sim);
  await sim.advance(200);
  sim.recordEvent("DriverCrash");
  await sim.advance(150_000);
  return { name: "watchdog_rescue", steps: sim.recordedSteps };
};

const scenarioPendingSettleRecovery = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  const removeGate = createGate();
  sim.faults.tabRemoveGate = removeGate.promise;
  await pressClip(sim);
  await sim.advance(300);
  sim.faults.failStorageSets = 2;
  removeGate.release();
  await sim.flushMicrotasks();
  await sim.advance(30_000);
  sim.faults.failStorageSets = 0;
  sim.recordEvent("PopupClose");
  await openPopup(sim);
  await sim.advance(60_000);
  return { name: "pending_settle_recovery", steps: sim.recordedSteps };
};

const scenarioThreeRefusedFailing = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(1, 20);
  sim.kroger.clipMode = "refused";
  await pressClip(sim);
  await sim.advance(300);
  return { name: "three_refused_failing", steps: sim.recordedSteps };
};

const scenarioSigninProbeBlocked = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.faults.signInOutcome = "refused";
  await pressClip(sim);
  sim.recordEvent("KrogerChanges");
  await sim.advance(200);
  return { name: "signin_probe_blocked", steps: sim.recordedSteps };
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
];
