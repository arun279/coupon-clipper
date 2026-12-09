import type { NamedTrace } from "../../scripts/trace-format.ts";
import { toWindowId } from "../brands.ts";
import { collectDstTraces } from "./dst-traces.ts";
import { type BoundaryKind, createGate, FakeChrome, POPUP_URL } from "./fake-chrome.ts";

const WIN = toWindowId(1);

const boot = async (sim: FakeChrome) => {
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
  await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
};

export const traceOf = (name: string, sim: FakeChrome): NamedTrace => {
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

const startWaitingOnSignin = async (clipDelayMs = 0): Promise<FakeChrome> => {
  const sim = await bootOpen(2, clipDelayMs);
  sim.faults.autoRedirectDelayMs = null;
  await pressClip(sim);
  await sim.flushMicrotasks();
  return sim;
};

const runWithBoundary = async (
  name: string,
  target: BoundaryKind,
  clipDelayMs: number,
  advanceMs: number,
  onBoundary: (sim: FakeChrome) => void,
): Promise<NamedTrace> => {
  const sim = await bootOpen(2, clipDelayMs);
  sim.beforeBoundary = (kind) => {
    if (kind === target) {
      onBoundary(sim);
    }
    return undefined;
  };
  await pressClip(sim);
  await sim.advance(advanceMs);
  return traceOf(name, sim);
};

const startGatedRecord = async () => {
  const sim = await bootOpen(2, 0);
  const recordGate = createGate();
  sim.faults.storageSetGate = recordGate.promise;
  sim.recordEvent("PressClip");
  const clipPromise = sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
  await sim.flushMicrotasks();
  return { sim, recordGate, clipPromise };
};

const startMidClipStop = async (): Promise<FakeChrome> => {
  const sim = await bootOpen(2, 100);
  await pressClip(sim);
  await sim.advance(120);
  await pressStop(sim);
  return sim;
};

const scenarioHappyPath = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  await pressClip(sim);
  await sim.advance(300);
  return traceOf("happy_path", sim);
};

const scenarioStopMidClip = async (): Promise<NamedTrace> => {
  const sim = await startMidClipStop();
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
  const sim = await startWaitingOnSignin(0);
  const [strayId] = [...sim.tabs.keys()];
  const mark = sim.readStored().run?.mark;
  if (strayId !== undefined) {
    sim.updateTab(strayId, {
      url: "https://www.kroger.com/connect-auth",
      status: "complete",
      simLoc: "connect",
    });
    sim.recordEvent("SignInLands");
    await sim.flushMicrotasks();
  }
  await killAndReopen(sim);
  await sim.advance(30_000);
  if (strayId !== undefined && mark !== undefined) {
    sim.updateTab(strayId, {
      url: `https://www.kroger.com/savings/cl/coupons/#${mark}`,
      status: "complete",
      simLoc: "coupons",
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

const startPendingSettle = async (failStorageSets: number): Promise<FakeChrome> => {
  const { sim, release } = await runToRemoveGate();
  sim.faults.failStorageSets = failStorageSets;
  release();
  await sim.flushMicrotasks();
  return sim;
};

const scenarioPendingSettleRecovery = async (): Promise<NamedTrace> => {
  const sim = await startPendingSettle(2);
  await sim.advance(30_000);
  sim.faults.failStorageSets = 0;
  sim.recordEvent("PopupClose");
  await openPopup(sim);
  await sim.advance(60_000);
  return traceOf("pending_settle_recovery", sim);
};

const scenarioPendingSettleAlarmRescue = async (): Promise<NamedTrace> => {
  const sim = await startPendingSettle(1);
  await sim.advance(95_000);
  return traceOf("pending_settle_alarm_rescue", sim);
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
  const sim = await startWaitingOnSignin(0);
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
  const sim = await startWaitingOnSignin(20);
  sim.goOffline();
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
  await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
  return traceOf("join_and_idle_stop", sim);
};

const scenarioDecideWriteFailSettlesDone = (): Promise<NamedTrace> =>
  runWithBoundary("decide_write_fail_settles_done", "totals", 20, 300, (sim) => {
    sim.faults.failStorageSets = 1;
  });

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

const scenarioBlockedOnContext = (failWriteAhead = false): Promise<NamedTrace> =>
  runWithBoundary(
    failWriteAhead ? "blocked_context_write_fail" : "blocked_on_context",
    "pref",
    0,
    200,
    (sim) => {
      sim.kroger.prefMode = "blocked";
      if (failWriteAhead) {
        sim.faults.failStorageSets = 1;
      }
      sim.recordEvent("KrogerChanges");
    },
  );

const scenarioBlockedOnList = (): Promise<NamedTrace> =>
  runWithBoundary("blocked_on_list", "list", 0, 200, (sim) => {
    sim.kroger.listMode = "blocked";
    sim.recordEvent("KrogerChanges");
  });

const scenarioBlockedOnTotals = (): Promise<NamedTrace> =>
  runWithBoundary("blocked_on_totals", "totals", 20, 300, (sim) => {
    sim.kroger.totalsBlocked = true;
    sim.recordEvent("KrogerChanges");
  });

const scenarioBlockedOnPollOtherKroger = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.faults.signInOutcome = "otherKroger";
  await pressClip(sim);
  sim.recordEvent("KrogerChanges");
  await sim.advance(200);
  return traceOf("blocked_on_poll_other_kroger", sim);
};

const scenarioBlockedProbeWriteFail = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.faults.signInOutcome = "refused";
  sim.beforeBoundary = (kind) => {
    if (kind === "probe") {
      sim.faults.failStorageSets = 1;
    }
    return undefined;
  };
  await pressClip(sim);
  sim.recordEvent("KrogerChanges");
  await sim.advance(200);
  return traceOf("blocked_probe_write_fail", sim);
};

const scenarioStopDuringSigninWait = async (): Promise<NamedTrace> => {
  const sim = await startWaitingOnSignin(0);
  await pressStop(sim);
  await sim.advance(200);
  return traceOf("stop_during_signin_wait", sim);
};

const scenarioStopThenKill = async (): Promise<NamedTrace> => {
  const sim = await startMidClipStop();
  await killAndReopen(sim);
  await sim.advance(65_000);
  return traceOf("stop_then_kill", sim);
};

const scenarioRecordWriteFail = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.faults.failStorageSets = 1;
  await pressClip(sim);
  await sim.advance(100);
  return traceOf("record_write_fail", sim);
};

const scenarioAlarmCreateFail = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.faults.failAlarmCreates = 1;
  await pressClip(sim);
  await sim.advance(100);
  return traceOf("alarm_create_fail", sim);
};

const scenarioKillBeforeRecordAlarmWake = async (): Promise<NamedTrace> => {
  const { sim } = await startGatedRecord();
  sim.killWorker();
  await sim.advance(35_000);
  return traceOf("kill_before_record_alarm_wake", sim);
};

const scenarioTabCreateFail = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.faults.failTabCreates = 2;
  await pressClip(sim);
  await sim.advance(100);
  return traceOf("tab_create_fail", sim);
};

const scenarioTabClosedDuringKeep = (): Promise<NamedTrace> =>
  runWithBoundary("tab_closed_during_keep", "tabUpdate", 0, 100, (sim) => {
    const [tabId] = [...sim.tabs.keys()];
    if (tabId !== undefined) {
      sim.userCloseTab(tabId);
    }
  });

const scenarioClipStartWriteFail = (): Promise<NamedTrace> =>
  runWithBoundary("clip_start_write_fail", "list", 0, 200, (sim) => {
    sim.faults.failStorageSets = 1;
  });

const scenarioProgressWriteFail = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(1, 0);
  sim.kroger.clipDelays = [300, 300, 300];
  let firstClip = true;
  sim.beforeBoundary = (kind) => {
    if (kind === "clip" && firstClip) {
      firstClip = false;
      sim.faults.failStorageSets = 1;
    }
    return undefined;
  };
  await pressClip(sim);
  await sim.advance(1_000);
  return traceOf("progress_write_fail", sim);
};

const scenarioSweepQueryFail = async (): Promise<NamedTrace> => {
  const { sim, release } = await runToRemoveGate();
  sim.faults.failTabRemoves = 1;
  sim.faults.failTabQueries = 1;
  release();
  await sim.flushMicrotasks();
  await sim.advance(100_000);
  return traceOf("sweep_query_fail", sim);
};

const scenarioStorageGetFailOnBoot = async (): Promise<NamedTrace> => {
  const sim = new FakeChrome(2);
  sim.faults.failStorageGets = 1;
  await boot(sim);
  await sim.advance(35_000);
  return traceOf("storage_get_fail_on_boot", sim);
};

const scenarioTabNavigatesAway = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.beforeBoundary = (kind) => {
    if (kind === "pref") {
      const [tabId] = [...sim.tabs.keys()];
      if (tabId !== undefined) {
        sim.tabNavigatesAway(tabId);
      }
    }
    return undefined;
  };
  await pressClip(sim);
  await sim.advance(200);
  return traceOf("tab_navigates_away", sim);
};

const scenarioErrorPageReloads = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  sim.faults.autoRedirectDelayMs = null;
  const keepGate = createGate();
  sim.beforeBoundary = (kind) => (kind === "tabUpdate" ? keepGate.promise : undefined);
  await pressClip(sim);
  await sim.flushMicrotasks();
  const [tabId] = [...sim.tabs.keys()];
  const mark = sim.readStored().run?.mark;
  if (tabId === undefined || mark === undefined) {
    throw new Error("expected extension tab and mark before SignInLoadFails");
  }
  sim.updateTab(tabId, { status: "complete", simLoc: "errorPage" });
  sim.recordEvent("SignInLoadFails");
  sim.errorPageReloads(tabId);
  keepGate.release();
  await sim.flushMicrotasks();
  sim.updateTab(tabId, {
    url: "https://www.kroger.com/connect-auth",
    status: "complete",
    simLoc: "connect",
  });
  sim.recordEvent("SignInLands");
  await sim.flushMicrotasks();
  sim.updateTab(tabId, {
    url: `https://www.kroger.com/savings/cl/coupons/#${mark}`,
    status: "complete",
    simLoc: "coupons",
  });
  sim.recordEvent("ConnectAuthLands");
  await sim.advance(300);
  return traceOf("error_page_reloads", sim);
};

const scenarioThawTabLands = async (): Promise<NamedTrace> => {
  const sim = await startWaitingOnSignin(20);
  const [tab] = [...sim.tabs.values()];
  const mark = sim.readStored().run?.mark;
  if (tab === undefined || mark === undefined) {
    throw new Error("expected extension tab and mark before FreezeTab");
  }
  tab.frozen = true;
  sim.recordEvent("FreezeTab");
  sim.thawTab(tab.id);
  sim.updateTab(tab.id, {
    url: "https://www.kroger.com/connect-auth",
    status: "complete",
    simLoc: "connect",
  });
  sim.recordEvent("SignInLands");
  await sim.flushMicrotasks();
  sim.updateTab(tab.id, {
    url: `https://www.kroger.com/savings/cl/coupons/#${mark}`,
    status: "complete",
    simLoc: "coupons",
  });
  sim.recordEvent("ConnectAuthLands");
  await sim.advance(300);
  return traceOf("thaw_tab_lands", sim);
};

const scenarioUserLeavesTab = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  const userTab = sim.addUserTab("https://www.kroger.com/savings/cl/coupons/", true);
  sim.recordEvent("UserOpensTab");
  sim.userLeavesTab(userTab);
  await pressClip(sim);
  await sim.advance(300);
  return traceOf("user_leaves_tab", sim);
};

const runFirstClipFault = async (
  name: string,
  clipModes: FakeChrome["kroger"]["clipModes"],
  clipDelays: number[],
  failStorageSets: number,
  recordKrogerChange: boolean,
  advanceMs: number,
): Promise<NamedTrace> => {
  const sim = await bootOpen(1, 0);
  sim.kroger.clipModes = [...clipModes];
  sim.kroger.clipDelays = [...clipDelays];
  sim.kroger.retryAfter = "180";
  let first = true;
  sim.beforeBoundary = (kind) => {
    if (kind === "clip" && first) {
      first = false;
      if (recordKrogerChange) {
        sim.recordEvent("KrogerChanges");
      }
      sim.faults.failStorageSets = failStorageSets;
    }
    return undefined;
  };
  await pressClip(sim);
  await sim.advance(advanceMs);
  return traceOf(name, sim);
};

const scenarioBlockedClipWriteFailRetryClipped = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  sim.kroger.clipModes = ["blocked", "ok", "ok"];
  const secondGate = createGate();
  let clipCalls = 0;
  sim.beforeBoundary = (kind) => {
    if (kind !== "clip") {
      return undefined;
    }
    clipCalls += 1;
    if (clipCalls === 1) {
      sim.recordEvent("KrogerChanges");
      sim.faults.failStorageSets = 1;
      return undefined;
    }
    return secondGate.promise;
  };
  await pressClip(sim);
  await sim.advance(200);
  sim.recordEvent("KrogerRecovers");
  secondGate.release();
  await sim.advance(200);
  return traceOf("blocked_clip_write_fail_retry_clipped", sim);
};

const scenarioPendingSettleDoneAllFail = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 20);
  sim.beforeBoundary = (kind) => {
    if (kind === "totals") {
      sim.faults.failStorageSets = 2;
    }
    return undefined;
  };
  await pressClip(sim);
  await sim.advance(95_000);
  return traceOf("pending_settle_done_decide_and_settle_fail", sim);
};

const scenarioStopRacesSlowStorage = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 40);
  const stopGate = createGate();
  await pressClip(sim);
  await sim.advance(110);
  sim.faults.storageSetGate = stopGate.promise;
  sim.recordEvent("PressStop");
  const stopPending = sim.worker.onMessage({ type: "stop" }, POPUP_URL);
  await sim.advance(50);
  stopGate.release();
  await stopPending;
  await sim.advance(200);
  return traceOf("stop_races_slow_storage_write", sim);
};

const scenarioStartupAlarmCreateFail = async (): Promise<NamedTrace> => {
  const sim = new FakeChrome(2);
  sim.kroger.clipDelayMs = 20;
  sim.faults.failAlarmCreates = 1;
  await boot(sim);
  await openPopup(sim);
  await pressClip(sim);
  await sim.advance(300);
  return traceOf("startup_alarm_create_fail", sim);
};

const scenarioReconcileArmAlarmFail = async (): Promise<NamedTrace> => {
  const sim = await startMidClipStop();
  sim.killWorker();
  sim.faults.failAlarmCreates = 1;
  sim.recordEvent("PopupClose");
  sim.recordEvent("PopupOpen");
  await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
  await sim.advance(95_000);
  return traceOf("reconcile_arm_alarm_fail", sim);
};

const scenarioPendingSettleHelloDoubleFail = async (): Promise<NamedTrace> => {
  const sim = await startPendingSettle(2);
  sim.recordEvent("PopupClose");
  await openPopup(sim);
  await sim.advance(95_000);
  return traceOf("pending_settle_hello_double_fail", sim);
};

const scenarioAlarmDuringRecordResetsQuiet = async (): Promise<NamedTrace> => {
  const { sim, recordGate, clipPromise } = await startGatedRecord();
  await sim.advance(30_000);
  recordGate.release();
  await clipPromise;
  await sim.advance(300);
  return traceOf("alarm_during_record_resets_quiet", sim);
};

const scenarioAlarmDuringProgressWrite = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(1, 0);
  sim.kroger.clipDelays = [300, 20, 20];
  const writeGate = createGate();
  let gated = false;
  sim.beforeBoundary = (kind) => {
    if (kind === "clip" && !gated) {
      gated = true;
      sim.faults.storageSetGate = writeGate.promise;
    }
    return undefined;
  };
  await pressClip(sim);
  await sim.advance(500);
  await sim.fireAlarmNow();
  writeGate.release();
  await sim.advance(300);
  return traceOf("alarm_during_progress_write", sim);
};

const scenarioAlarmDuringBlockedWriteAhead = async (): Promise<NamedTrace> => {
  const sim = await bootOpen(2, 0);
  const writeGate = createGate();
  sim.beforeBoundary = (kind) => {
    if (kind === "list") {
      sim.kroger.listMode = "blocked";
      sim.recordEvent("KrogerChanges");
      sim.faults.storageSetGate = writeGate.promise;
    }
    return undefined;
  };
  await pressClip(sim);
  await sim.advance(200);
  await sim.fireAlarmNow();
  writeGate.release();
  await sim.advance(200);
  return traceOf("alarm_during_blocked_write_ahead", sim);
};

export const collectCodeTraces = async (): Promise<readonly NamedTrace[]> => [
  await scenarioHappyPath(),
  await scenarioStopMidClip(),
  await scenarioBlockedKillAndLock(),
  await scenarioKillMidConnectSweep(),
  await scenarioWatchdogRescue(),
  await scenarioPendingSettleRecovery(),
  await scenarioPendingSettleAlarmRescue(),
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
  await scenarioBlockedOnContext(false),
  await scenarioBlockedOnContext(true),
  await scenarioBlockedOnList(),
  await scenarioBlockedOnTotals(),
  await scenarioBlockedOnPollOtherKroger(),
  await scenarioBlockedProbeWriteFail(),
  await scenarioStopDuringSigninWait(),
  await scenarioStopThenKill(),
  await scenarioRecordWriteFail(),
  await scenarioAlarmCreateFail(),
  await scenarioKillBeforeRecordAlarmWake(),
  await scenarioTabCreateFail(),
  await scenarioTabClosedDuringKeep(),
  await scenarioClipStartWriteFail(),
  await scenarioProgressWriteFail(),
  await scenarioSweepQueryFail(),
  await scenarioStorageGetFailOnBoot(),
  await scenarioTabNavigatesAway(),
  await scenarioErrorPageReloads(),
  await scenarioThawTabLands(),
  await scenarioUserLeavesTab(),
  await runFirstClipFault("blocked_clip_write_fail_then_decide", ["blocked"], [0], 1, true, 200),
  await scenarioBlockedClipWriteFailRetryClipped(),
  await runFirstClipFault(
    "refused_progress_write_fail",
    ["refused"],
    [300, 300, 300],
    1,
    false,
    1_000,
  ),
  await runFirstClipFault(
    "pending_settle_blocked_all_writes_fail",
    ["blocked"],
    [0],
    3,
    true,
    95_000,
  ),
  await scenarioPendingSettleDoneAllFail(),
  await scenarioStopRacesSlowStorage(),
  await scenarioStartupAlarmCreateFail(),
  await scenarioReconcileArmAlarmFail(),
  await scenarioPendingSettleHelloDoubleFail(),
  await scenarioAlarmDuringRecordResetsQuiet(),
  await scenarioAlarmDuringProgressWrite(),
  await scenarioAlarmDuringBlockedWriteAhead(),
  ...(await collectDstTraces()),
];
