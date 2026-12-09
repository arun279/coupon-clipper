import { describe, expect, expectTypeOf, it } from "vitest";
import type { Stored } from "../src/state.ts";
import {
  ALARM_NAME,
  MIN_ALARM_SPACING_MS,
  STORAGE_KEY,
  type WorkerBrowser,
} from "../src/worker.ts";
import { toMark, toTabId, toWindowId } from "./brands.ts";
import {
  createGate,
  FakeChrome,
  POPUP_URL,
  settledWithin,
  signinUrlFor,
} from "./sim/fake-chrome.ts";

const WIN = toWindowId(1);

const startRun = async (sim: FakeChrome) => {
  expect(await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
    started: true,
  });
  await sim.flushMicrotasks();
};

const stepAlarm = async (sim: FakeChrome, deltaMs: number) => {
  sim.advanceClock(deltaMs);
  await sim.fireAlarmNow();
};

const seedUnseenLast = async (sim: FakeChrome) => {
  const initial: Stored = {
    schema: 1,
    run: null,
    last: {
      outcome: "done",
      endedAt: 100,
      seen: false,
      retryAt: null,
      total: 0,
      done: 0,
      clipped: 0,
      boostSkipped: 0,
      cardTotal: null,
    },
    sweep: [],
    resweep: [],
  };
  sim.storage.set(STORAGE_KEY, initial);
  await sim.worker.startup();
};

describe("worker startup, reconcile, and message security", () => {
  it("matches Chrome's MV3 runtime API types and sets TRUSTED_CONTEXTS on startup", async () => {
    expectTypeOf<typeof chrome>().toExtend<WorkerBrowser>();
    expect(ALARM_NAME).toBe("coupon-clipper");
    expect(STORAGE_KEY).toBe("state");
    expect(MIN_ALARM_SPACING_MS).toBe(25_000);
    const sim = new FakeChrome();
    await sim.worker.startup();
    expect(sim.accessLevel).toBe("TRUSTED_CONTEXTS");
    expect(sim.alarms.size).toBe(0);
    expect(sim.trace).toEqual(["WakeWorker", "ReconcileGet", "ReconcileArm"]);
    expect(await sim.worker.onMessage({ type: "hello" }, "https://evil.example/")).toBeUndefined();
    expect(await sim.worker.onMessage({ type: "clip", windowId: -1 }, POPUP_URL)).toBeUndefined();
    expect(await sim.worker.onMessage({ type: "unknown" }, POPUP_URL)).toBeUndefined();
    await sim.worker.onAlarm("other-alarm");
    expect(sim.trace).not.toContain("OnAlarm");
    const writesBefore = sim.storageSetCalls;
    expect(await sim.worker.onMessage({ type: "hello" }, POPUP_URL)).toMatchObject({
      state: { run: null, last: null },
    });
    expect(sim.storageSetCalls).toBe(writesBefore);
    expect(sim.trace).toContain("HandleHello");
  });

  it("retries reconcile after storage write failure and sweeps dead run tabs across two stages without closing user tabs", async () => {
    const sim = new FakeChrome();
    const deadMark = toMark("cc-aaaaaaaa-0000-4000-8000-000000000000");
    sim.storage.set(STORAGE_KEY, {
      schema: 1,
      run: {
        mark: deadMark,
        startedAt: sim.now - 10_000,
        clipAt: null,
        stop: false,
        outcome: null,
        progress: null,
      },
      last: null,
      sweep: [],
      resweep: [],
    });
    const userTab = sim.addUserTab("https://www.kroger.com/savings/cl/coupons/", true);
    const activeMarked = sim.addUserTab(
      `https://www.kroger.com/savings/cl/coupons/#${deadMark}`,
      true,
    );
    const strayTab = toTabId(99);
    sim.tabs.set(strayTab, {
      id: strayTab,
      url: "https://www.kroger.com/connect-auth",
      status: "complete",
      active: false,
      frozen: false,
      discarded: false,
      autoDiscardable: false,
      owner: "extension",
    });

    const strayOnSignin = toTabId(98);
    sim.plantExtensionTab(strayOnSignin, signinUrlFor(deadMark));
    sim.faults.includeMissingIdTabInQuery = true;

    sim.faults.failStorageSets = 1;
    await sim.worker.startup();
    expect(sim.alarms.has(ALARM_NAME)).toBe(true);
    expect(sim.readStored().run).not.toBeNull();

    sim.faults.failStorageGets = 1;
    expect(await sim.worker.onMessage({ type: "hello" }, POPUP_URL)).toEqual({ error: "storage" });

    const reply = await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
    expect(reply).toMatchObject({
      state: { run: null, last: { outcome: "interrupted", seen: false } },
    });
    expect(sim.tabs.has(strayOnSignin)).toBe(false);
    expect(sim.readStored().last?.seen).toBe(true);
    expect(sim.readStored().sweep).toEqual([deadMark]);

    await sim.advance(30_000);
    expect(sim.readStored().sweep).toEqual([]);
    expect(sim.readStored().resweep).toEqual([deadMark]);
    expect(sim.tabs.has(strayTab)).toBe(true);

    sim.updateTab(strayTab, { url: `https://www.kroger.com/savings/cl/coupons/#${deadMark}` });
    await sim.advance(30_000);
    expect(sim.tabs.has(strayTab)).toBe(false);
    expect(sim.tabs.has(userTab)).toBe(true);
    expect(sim.tabs.has(activeMarked)).toBe(true);
    expect(sim.readStored()).toMatchObject({ sweep: [], resweep: [] });
    expect(sim.alarms.size).toBe(0);
    expect(sim.trace).toEqual(
      expect.arrayContaining([
        "ReconcileGet",
        "ReconcileArm",
        "ReconcileQuery",
        "ReconcileRemove",
        "HandleHello",
        "OnAlarm",
        "AlarmSweepQuery",
        "AlarmSweepRemove",
        "AlarmSweepAdvance",
      ]),
    );
    sim.assertInvariants();
  });
});

describe("worker run lifecycle, join, stop, and retry lock", () => {
  it("runs to completion, lets concurrent clip join before and after record, and marks last seen on hello", async () => {
    const sim = new FakeChrome(2);
    sim.kroger.clipDelayMs = 40;
    const first = sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    const second = sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    expect(await settledWithin(first)).toEqual({ started: true });
    expect(await settledWithin(second)).toEqual({ joined: true });
    const clipCountBeforeJoin = sim.trace.filter((a) => a === "HandleClip").length;
    expect(await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
      joined: true,
    });
    expect(sim.trace.filter((a) => a === "HandleClip").length).toBe(clipCountBeforeJoin + 1);

    await sim.advance(500);
    expect(sim.readStored().run).toBeNull();
    expect(sim.readStored().last).toMatchObject({ outcome: "done", clipped: 3, seen: false });
    expect(sim.badgeText).toBe("✓");
    expect(sim.badgeColor).toBe("#0A6B3B");
    expect(sim.alarms.size).toBe(0);
    expect(sim.listenerCount).toBe(0);
    expect(sim.pendingTimerCount).toBe(0);
    expect(sim.tabCreateCalls).toEqual([{ active: false, windowId: WIN }]);
    expect(sim.trace).toContain("HandleClip");

    const hello = await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
    expect(hello).toMatchObject({ state: { last: { outcome: "done", seen: false } } });
    expect(sim.readStored().last?.seen).toBe(true);
    expect(sim.badgeText).toBe("");
    const writesAfterSeen = sim.storageSetCalls;
    await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
    expect(sim.storageSetCalls).toBe(writesAfterSeen);
    sim.assertInvariants();

    const untraced = new FakeChrome(2, false);
    untraced.storage.set(STORAGE_KEY, {
      schema: 1,
      run: null,
      last: null,
      sweep: [toMark("cc-ffffffff-0000-4000-8000-000000000000")],
      resweep: [],
    });
    await untraced.worker.startup();
    await untraced.advance(30_000);
    await startRun(untraced);
    await untraced.worker.onMessage({ type: "stop" }, POPUP_URL);
    await untraced.advance(200);
    await untraced.worker.onMessage({ type: "hello" }, POPUP_URL);
    expect(untraced.readStored().last?.outcome).toBe("stopped");
  });

  it("enforces blocked retryAt lock until expiry and persists stop cleanly", async () => {
    const sim = new FakeChrome(2);
    sim.kroger.clipMode = "blocked";
    sim.kroger.retryAfter = "60";
    expect(await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
      started: true,
    });
    await sim.advance(200);
    expect(sim.readStored().last?.outcome).toBe("blocked");

    const locked = await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    expect(locked).toMatchObject({ locked: true });
    expect(sim.tabs.size).toBe(0);

    const retryAt = sim.readStored().last?.retryAt ?? 0;
    sim.now = retryAt;
    sim.kroger.clipMode = "ok";
    sim.kroger.clipDelayMs = 100;
    expect(await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
      started: true,
    });
    await sim.advance(120);
    const writesBeforeStop = sim.storageSetCalls;
    expect(await sim.sendMessage({ type: "stop" }, POPUP_URL)).toEqual({ ok: true });
    expect(sim.storageSetCalls).toBe(writesBeforeStop + 1);
    expect(sim.readStored().run?.stop).toBe(true);
    expect(await sim.sendMessage({ type: "stop" }, POPUP_URL)).toEqual({ ok: true });
    expect(sim.storageSetCalls).toBe(writesBeforeStop + 1);
    expect(sim.trace).toContain("HandleStop");
    await sim.advance(300);
    expect(sim.readStored().last?.outcome).toBe("stopped");
    expect(sim.listenerCount).toBe(0);
    sim.assertInvariants();

    const simNullRetry = new FakeChrome(2);
    simNullRetry.storage.set(STORAGE_KEY, {
      schema: 1,
      run: null,
      last: {
        outcome: "blocked",
        endedAt: 100,
        seen: true,
        retryAt: null,
        total: 0,
        done: 0,
        clipped: 0,
        boostSkipped: 0,
        cardTotal: null,
      },
      sweep: [],
      resweep: [],
    });
    await simNullRetry.worker.startup();
    expect(await simNullRetry.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual(
      { started: true },
    );

    const simClipProgress = new FakeChrome(1);
    simClipProgress.kroger.clipDelayMs = 300;
    await startRun(simClipProgress);
    await simClipProgress.advance(450);
    expect(simClipProgress.readStored().run?.clipAt).not.toBeNull();
    expect(simClipProgress.readStored().run?.progress?.done).toBe(1);
    await simClipProgress.advance(1_000);
    expect(simClipProgress.readStored().last?.outcome).toBe("done");
  });

  it("wakes sign-in wait immediately on stop or tab removal and handles window-gone tab creation retry", async () => {
    const sim = new FakeChrome(2);
    sim.faults.failTabCreates = 1;
    sim.faults.autoRedirectDelayMs = null;
    await startRun(sim);
    expect(sim.tabs.size).toBe(1);
    expect(sim.tabCreateCalls).toEqual([
      { active: false, windowId: WIN },
      { active: false, windowId: undefined },
    ]);
    expect([...sim.tabs.values()][0]?.autoDiscardable).toBe(false);
    expect(sim.listenerCount).toBe(2);

    expect(await sim.worker.onMessage({ type: "stop" }, POPUP_URL)).toEqual({ ok: true });
    await sim.flushMicrotasks();
    expect(sim.readStored().last?.outcome).toBe("stopped");
    expect(sim.tabs.size).toBe(0);
    expect(sim.listenerCount).toBe(0);
    expect(sim.pendingTimerCount).toBe(0);

    const simClose = new FakeChrome(2);
    simClose.faults.autoRedirectDelayMs = null;
    expect(await simClose.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
      started: true,
    });
    await simClose.flushMicrotasks();
    const [tabId] = [...simClose.tabs.keys()];
    if (tabId !== undefined) {
      simClose.userCloseTab(tabId);
    }
    await simClose.flushMicrotasks();
    expect(simClose.readStored().last?.outcome).toBe("tabClosed");
    expect(simClose.listenerCount).toBe(0);
  });
});

describe("worker watchdog, catch-up spacing, pendingSettle, and fault handling", () => {
  it("ignores Chromium catch-up alarm bursts under 25 s and rescues a stuck driver on the 3rd quiet firing", async () => {
    const sim = new FakeChrome(2);
    sim.faults.autoRedirectDelayMs = null;
    sim.kroger.clipDelayMs = 120_000;
    await startRun(sim);
    const [tabId] = [...sim.tabs.keys()];
    const mark = sim.readStored().run?.mark;
    if (tabId !== undefined && mark !== undefined) {
      sim.updateTab(tabId, {
        url: `https://www.kroger.com/savings/cl/coupons/#${mark}`,
        status: "complete",
      });
    }
    await sim.flushMicrotasks();

    await stepAlarm(sim, 30_000);
    expect(sim.readStored().run).not.toBeNull();

    await stepAlarm(sim, 1_000);
    await stepAlarm(sim, MIN_ALARM_SPACING_MS - 2_000);
    expect(sim.readStored().run).not.toBeNull();

    await stepAlarm(sim, 1_000);
    expect(sim.readStored().run).not.toBeNull();

    await stepAlarm(sim, 30_000);
    expect(sim.readStored().run).toBeNull();
    expect(sim.readStored().last?.outcome).toBe("interrupted");
    expect(sim.tabs.size).toBe(0);
    expect(sim.trace).toContain("RescueQuery");
    expect(sim.trace).toContain("RescueRemove");
    sim.assertInvariants();

    const simReset = new FakeChrome(2);
    simReset.now = 0;
    simReset.faults.autoRedirectDelayMs = null;
    await startRun(simReset);
    await stepAlarm(simReset, 0);
    await stepAlarm(simReset, MIN_ALARM_SPACING_MS);
    expect(simReset.readStored().run).not.toBeNull();
    const [resetTab] = [...simReset.tabs.keys()];
    if (resetTab !== undefined) {
      simReset.updateTab(resetTab, {
        url: "https://www.kroger.com/connect-auth",
        status: "loading",
      });
    }
    await simReset.flushMicrotasks();
    await stepAlarm(simReset, MIN_ALARM_SPACING_MS);
    await stepAlarm(simReset, MIN_ALARM_SPACING_MS);
    expect(simReset.readStored().run).not.toBeNull();
    await stepAlarm(simReset, MIN_ALARM_SPACING_MS);
    expect(simReset.readStored().run).toBeNull();

    const simColdAlarm = new FakeChrome(2);
    simColdAlarm.storage.set(STORAGE_KEY, {
      schema: 1,
      run: null,
      last: null,
      sweep: [toMark("cc-eeeeeeee-0000-4000-8000-000000000000")],
      resweep: [],
    });
    simColdAlarm.faults.failStorageGets = 1;
    await simColdAlarm.fireAlarmNow();
    expect(simColdAlarm.trace).not.toContain("OnAlarm");
    await simColdAlarm.fireAlarmNow();
    expect(simColdAlarm.readStored().resweep).toHaveLength(1);
    expect(simColdAlarm.trace).toContain("OnAlarm");
  });

  it("handles pendingSettle retries from hello, clip, and onAlarm without showing stale dead runs", async () => {
    const sim = new FakeChrome(2);
    sim.faults.autoRedirectDelayMs = 10;
    sim.kroger.coupons = [];
    const started = await sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    expect(started).toEqual({ started: true });
    sim.faults.failStorageSets = 4;
    await sim.advance(100);
    expect(sim.readStored().run).not.toBeNull();

    expect(await sim.worker.onMessage({ type: "hello" }, POPUP_URL)).toEqual({ error: "storage" });
    expect(await sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
      error: "storage",
    });

    sim.faults.failStorageSets = 0;
    const strayPending = toTabId(88);
    const deadPendingMark = sim.readStored().run?.mark;
    if (deadPendingMark !== undefined) {
      sim.plantExtensionTab(strayPending, signinUrlFor(deadPendingMark));
    }
    const hello = await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
    expect(hello).toMatchObject({ state: { run: null, last: { outcome: "nothingToClip" } } });
    expect(sim.tabs.has(strayPending)).toBe(false);
    expect(sim.trace).toContain("RescueQuery");
    expect(sim.alarms.has(ALARM_NAME)).toBe(true);

    const simAlarm = new FakeChrome(2);
    simAlarm.faults.autoRedirectDelayMs = 10;
    simAlarm.kroger.coupons = [];
    await simAlarm.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    simAlarm.faults.failStorageSets = 2;
    await simAlarm.advance(100);
    expect(simAlarm.readStored().run).not.toBeNull();
    simAlarm.faults.failStorageSets = 1;
    await simAlarm.advance(30_000);
    expect(simAlarm.readStored().run).not.toBeNull();
    simAlarm.faults.failStorageSets = 0;
    await simAlarm.advance(30_000);
    expect(simAlarm.readStored().run).toBeNull();
    await simAlarm.advance(60_000);
    expect(simAlarm.alarms.size).toBe(0);
  });

  it("handles alarm creation failure, record failure, tab update/remove/query failures, and idle alarm clear", async () => {
    const simAlarmFail = new FakeChrome(2);
    simAlarmFail.faults.failAlarmCreates = 1;
    expect(await simAlarmFail.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
      error: "interrupted",
    });

    const simRecordFail = new FakeChrome(2);
    simRecordFail.faults.failStorageSets = 1;
    expect(await simRecordFail.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
      error: "interrupted",
    });
    expect(simRecordFail.alarms.size).toBe(0);

    const simMissingId = new FakeChrome(2);
    simMissingId.faults.missingTabIdOnCreate = true;
    await simMissingId.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await simMissingId.flushMicrotasks();
    expect(simMissingId.readStored().last?.outcome).toBe("interrupted");

    const simUpdateFail = new FakeChrome(2);
    simUpdateFail.faults.failTabUpdates = 1;
    await simUpdateFail.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await simUpdateFail.flushMicrotasks();
    expect(simUpdateFail.readStored().last?.outcome).toBe("interrupted");

    const simSweepFail = new FakeChrome(2);
    const mark = toMark("cc-bbbbbbbb-0000-4000-8000-000000000000");
    simSweepFail.storage.set(STORAGE_KEY, {
      schema: 1,
      run: null,
      last: null,
      sweep: [mark],
      resweep: [],
    });
    const stray = toTabId(77);
    simSweepFail.plantExtensionTab(stray, signinUrlFor(mark));
    await simSweepFail.worker.startup();
    simSweepFail.plantExtensionTab(stray, signinUrlFor(mark));
    simSweepFail.faults.failTabRemoves = 1;
    await simSweepFail.advance(30_000);
    expect(simSweepFail.readStored().sweep).toEqual([mark]);
    expect(simSweepFail.trace).toContain("AlarmSweepRemove");

    simSweepFail.faults.failTabQueries = 1;
    await simSweepFail.advance(30_000);
    expect(simSweepFail.readStored().sweep).toEqual([mark]);

    await simSweepFail.advance(60_000);
    expect(simSweepFail.readStored().sweep).toEqual([]);
    expect(simSweepFail.readStored().resweep).toEqual([]);
    expect(simSweepFail.alarms.size).toBe(0);

    simSweepFail.alarms.set(ALARM_NAME, {
      periodInMinutes: 0.5,
      nextDueAt: simSweepFail.now + 30_000,
    });
    const queriesBeforeIdle = simSweepFail.tabQueryCalls;
    simSweepFail.trace = [];
    await simSweepFail.advance(30_000);
    expect(simSweepFail.alarms.size).toBe(0);
    expect(simSweepFail.tabQueryCalls).toBe(queriesBeforeIdle);
    expect(simSweepFail.trace).toEqual(["OnAlarm", "AlarmClear"]);
  });

  it("closes late-resolving tabs of abandoned drivers and rescues pre-record crashes cleanly", async () => {
    const sim = new FakeChrome(2);
    sim.faults.failStorageGets = 1;
    await sim.worker.onAlarm(ALARM_NAME);

    sim.faults.autoRedirectDelayMs = null;
    sim.kroger.clipDelayMs = 120_000;
    const mark = toMark("cc-cccccccc-0000-4000-8000-000000000000");
    sim.storage.set(STORAGE_KEY, {
      schema: 1,
      run: null,
      last: null,
      sweep: [mark],
      resweep: [],
    });
    await sim.worker.startup();

    await sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await sim.flushMicrotasks();
    await stepAlarm(sim, 30_000);
    expect(sim.readStored().resweep).toEqual([mark]);

    await stepAlarm(sim, 30_000);
    sim.faults.failStorageSets = 1;
    sim.trace = [];
    await stepAlarm(sim, 30_000);
    expect(sim.readStored().run).not.toBeNull();
    expect(sim.trace).toContain("OnAlarm");
    sim.faults.failStorageSets = 0;
    sim.trace = [];
    await stepAlarm(sim, 30_000);
    expect(sim.readStored().run).toBeNull();
    expect(sim.trace).toContain("OnAlarm");
    sim.assertInvariants();
  });

  it("ignores unrelated tab events, handles sign-in timeout, noAccess, probe errorPage, and racing tab closes", async () => {
    const sim = new FakeChrome(2);
    sim.faults.autoRedirectDelayMs = null;
    const otherTab = sim.addUserTab("https://www.kroger.com/cart", true);
    await startRun(sim);
    sim.updateTab(otherTab, { status: "complete" });
    sim.userCloseTab(otherTab);
    await sim.advance(31_000);
    expect(sim.readStored().last?.outcome).toBe("interrupted");

    const simNoAccess = new FakeChrome(2);
    simNoAccess.hostAccess = false;
    simNoAccess.faults.signInOutcome = "login";
    await startRun(simNoAccess);
    await simNoAccess.advance(100);
    expect(simNoAccess.readStored().last?.outcome).toBe("interrupted");

    const simSignIn = new FakeChrome(2);
    simSignIn.hostAccess = true;
    simSignIn.faults.signInOutcome = "login";
    await startRun(simSignIn);
    await simSignIn.advance(100);
    expect(simSignIn.readStored().last?.outcome).toBe("needsSignIn");

    const simErrorPage = new FakeChrome(2);
    simErrorPage.faults.signInOutcome = "errorPage";
    await startRun(simErrorPage);
    await simErrorPage.advance(100);
    expect(simErrorPage.readStored().last?.outcome).toBe("interrupted");
    expect(simErrorPage.trace).toContain("DriverProbe");

    const simDropUpdate = new FakeChrome(2);
    simDropUpdate.faults.dropTabOnNextUpdate = true;
    await startRun(simDropUpdate);
    expect(simDropUpdate.readStored().last?.outcome).toBe("tabClosed");

    const simDropGet = new FakeChrome(2);
    simDropGet.faults.dropTabOnNextGet = true;
    await startRun(simDropGet);
    expect(simDropGet.readStored().last?.outcome).toBe("tabClosed");

    const simDropRemove = new FakeChrome(2);
    simDropRemove.faults.dropTabOnNextRemove = true;
    await startRun(simDropRemove);
    await simDropRemove.advance(200);
    expect(simDropRemove.readStored().last?.outcome).toBe("done");
    expect(simDropRemove.readStored().sweep).toEqual([]);

    const simCloseFail = new FakeChrome(2);
    simCloseFail.faults.failTabRemoves = 1;
    await startRun(simCloseFail);
    await simCloseFail.advance(200);
    expect(simCloseFail.readStored().last?.outcome).toBe("done");
    expect(simCloseFail.readStored().sweep.length).toBe(1);
    expect(simCloseFail.alarms.has(ALARM_NAME)).toBe(true);
    simCloseFail.assertInvariants();
  });

  it("handles overlapping alarm sweeps, concurrent hello/pendingSettle, and pre-record or idle stop", async () => {
    const simSweep = new FakeChrome(2);
    const mark = toMark("cc-dddddddd-0000-4000-8000-000000000000");
    simSweep.storage.set(STORAGE_KEY, {
      schema: 1,
      run: null,
      last: null,
      sweep: [mark],
      resweep: [],
    });
    await simSweep.worker.startup();
    const queryGate = createGate();
    simSweep.faults.tabQueryGate = queryGate.promise;
    const queriesBefore = simSweep.tabQueryCalls;
    simSweep.advanceClock(30_000);
    const firstAlarm = simSweep.worker.onAlarm(ALARM_NAME);
    await simSweep.flushMicrotasks();
    simSweep.advanceClock(30_000);
    await simSweep.worker.onAlarm(ALARM_NAME);
    expect(simSweep.tabQueryCalls).toBe(queriesBefore + 1);
    queryGate.release();
    await firstAlarm;
    expect(simSweep.readStored().resweep).toEqual([mark]);
    await stepAlarm(simSweep, 30_000);
    expect(simSweep.tabQueryCalls).toBe(queriesBefore + 2);
    expect(simSweep.readStored().resweep).toEqual([]);

    const simHello = new FakeChrome(2);
    expect(await simHello.worker.onMessage({ type: "stop" }, POPUP_URL)).toEqual({ ok: true });
    await startRun(simHello);
    await simHello.advance(200);
    const [h1, h2] = await Promise.all([
      simHello.worker.onMessage({ type: "hello" }, POPUP_URL),
      simHello.worker.onMessage({ type: "hello" }, POPUP_URL),
    ]);
    expect(h1).toMatchObject({ state: { last: { seen: false } } });
    expect(h2).toMatchObject({ state: { last: { seen: false } } });
    expect(simHello.readStored().last?.seen).toBe(true);

    const simPending = new FakeChrome(2);
    simPending.kroger.coupons = [];
    await startRun(simPending);
    simPending.faults.failStorageSets = 2;
    await simPending.advance(200);
    const [p1, p2] = await Promise.all([
      simPending.worker.onMessage({ type: "hello" }, POPUP_URL),
      simPending.worker.onMessage({ type: "hello" }, POPUP_URL),
    ]);
    expect(p1).toMatchObject({ state: { run: null } });
    expect(p2).toMatchObject({ state: { run: null } });
  });

  it("rescues pre-record drivers cleanly and drops late writes, tabs, and settles of abandoned drivers", async () => {
    const rescueAfterThreeTicks = async (sim: FakeChrome) => {
      await stepAlarm(sim, 30_000);
      await stepAlarm(sim, 30_000);
      await stepAlarm(sim, 30_000);
    };

    const simAlarmGate = new FakeChrome(2);
    const alarmGate = createGate();
    simAlarmGate.faults.alarmCreateGate = alarmGate.promise;
    const starter1 = simAlarmGate.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    const joiner1 = simAlarmGate.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await simAlarmGate.flushMicrotasks();
    const writesPreRecord = simAlarmGate.storageSetCalls;
    expect(await simAlarmGate.worker.onMessage({ type: "stop" }, POPUP_URL)).toEqual({ ok: true });
    expect(simAlarmGate.storageSetCalls).toBe(writesPreRecord);
    await rescueAfterThreeTicks(simAlarmGate);
    expect(await settledWithin(starter1)).toEqual({ error: "interrupted" });
    expect(await settledWithin(joiner1)).toEqual({ error: "interrupted" });
    expect(simAlarmGate.alarms.size).toBe(0);
    expect(simAlarmGate.trace).toContain("AlarmClear");
    const writesBeforeRelease = simAlarmGate.storageSetCalls;
    alarmGate.release();
    await simAlarmGate.flushMicrotasks();
    expect(simAlarmGate.storageSetCalls).toBe(writesBeforeRelease);
    expect(simAlarmGate.readStored().run).toBeNull();

    const simRecordGate = new FakeChrome(2);
    const recordGate = createGate();
    simRecordGate.faults.storageSetGate = recordGate.promise;
    const starter2 = simRecordGate.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await simRecordGate.flushMicrotasks();
    await settledWithin(stepAlarm(simRecordGate, 30_000));
    await settledWithin(stepAlarm(simRecordGate, 30_000));
    const rescueRecord = stepAlarm(simRecordGate, 30_000);
    expect(await settledWithin(starter2)).toEqual({ error: "interrupted" });
    recordGate.release();
    await rescueRecord;
    expect(simRecordGate.readStored().run).toBeNull();
    expect(simRecordGate.readStored().last?.outcome).toBe("interrupted");

    const simQueuedRecord = new FakeChrome(2);
    await seedUnseenLast(simQueuedRecord);
    const helloGate = createGate();
    simQueuedRecord.faults.storageSetGate = helloGate.promise;
    const pendingHello = simQueuedRecord.worker.onMessage({ type: "hello" }, POPUP_URL);
    await simQueuedRecord.flushMicrotasks();
    const starter3 = simQueuedRecord.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await simQueuedRecord.flushMicrotasks();
    await settledWithin(stepAlarm(simQueuedRecord, 30_000));
    await settledWithin(stepAlarm(simQueuedRecord, 30_000));
    const rescueQueued = stepAlarm(simQueuedRecord, 30_000);
    expect(await settledWithin(starter3)).toEqual({ error: "interrupted" });
    helloGate.release();
    await Promise.all([pendingHello, rescueQueued]);
    expect(simQueuedRecord.readStored().run).toBeNull();

    const simTabGate = new FakeChrome(2);
    const tabGate = createGate();
    simTabGate.faults.tabCreateGate = tabGate.promise;
    await startRun(simTabGate);
    await rescueAfterThreeTicks(simTabGate);
    expect(simTabGate.readStored().run).toBeNull();
    simTabGate.faults.autoRedirectDelayMs = null;
    await startRun(simTabGate);
    await stepAlarm(simTabGate, 30_000);
    await stepAlarm(simTabGate, 30_000);
    tabGate.release();
    await simTabGate.flushMicrotasks();
    expect(simTabGate.tabs.size).toBe(1);
    await stepAlarm(simTabGate, 30_000);
    expect(simTabGate.readStored().run).toBeNull();

    const simPatchGate = new FakeChrome(2);
    simPatchGate.faults.autoRedirectDelayMs = null;
    await startRun(simPatchGate);
    const patchGate = createGate();
    simPatchGate.faults.storageSetGate = patchGate.promise;
    const pendingStop = simPatchGate.worker.onMessage({ type: "stop" }, POPUP_URL);
    await simPatchGate.flushMicrotasks();
    await settledWithin(stepAlarm(simPatchGate, 30_000));
    await settledWithin(stepAlarm(simPatchGate, 30_000));
    const rescuePatch = stepAlarm(simPatchGate, 30_000);
    await simPatchGate.flushMicrotasks();
    patchGate.release();
    await Promise.all([pendingStop, rescuePatch]);
    expect(simPatchGate.readStored().run).toBeNull();
    expect(simPatchGate.readStored().last?.outcome).toBe("stopped");

    const simSettleGate = new FakeChrome(2);
    await seedUnseenLast(simSettleGate);
    simSettleGate.kroger.coupons = [];
    const removeGate = createGate();
    simSettleGate.faults.tabRemoveGate = removeGate.promise;
    await startRun(simSettleGate);
    await simSettleGate.advance(150);
    const settleHelloGate = createGate();
    simSettleGate.faults.storageSetGate = settleHelloGate.promise;
    const pendingSettleHello = simSettleGate.worker.onMessage({ type: "hello" }, POPUP_URL);
    await simSettleGate.flushMicrotasks();
    removeGate.release();
    await simSettleGate.flushMicrotasks();
    await settledWithin(stepAlarm(simSettleGate, 30_000));
    await settledWithin(stepAlarm(simSettleGate, 30_000));
    const rescueSettle = stepAlarm(simSettleGate, 30_000);
    await simSettleGate.flushMicrotasks();
    settleHelloGate.release();
    await Promise.all([pendingSettleHello, rescueSettle]);
    expect(simSettleGate.readStored().run).toBeNull();
    expect(simSettleGate.readStored().last?.outcome).toBe("nothingToClip");

    const simActiveSweep = new FakeChrome(2);
    simActiveSweep.storage.set(STORAGE_KEY, {
      schema: 1,
      run: null,
      last: null,
      sweep: [],
      resweep: [toMark("cc-12121212-0000-4000-8000-000000000000")],
    });
    await simActiveSweep.worker.startup();
    simActiveSweep.faults.autoRedirectDelayMs = null;
    await startRun(simActiveSweep);
    await stepAlarm(simActiveSweep, 30_000);
    expect(simActiveSweep.readStored().resweep).toEqual([]);
    expect(simActiveSweep.alarms.has(ALARM_NAME)).toBe(true);
  });

  it("preserves blocked outcome and retry lock even when blocked write-ahead and settle storage writes fail", async () => {
    const sim = new FakeChrome(2);
    sim.kroger.clipMode = "blocked";
    sim.kroger.clipDelayMs = 100;
    sim.kroger.retryAfter = "120";
    await startRun(sim);
    await sim.advance(150);
    sim.faults.failStorageSets = 2;
    await sim.advance(200);
    const hello = await sim.sendMessage({ type: "hello" }, POPUP_URL);
    expect(hello).toMatchObject({ state: { run: null, last: { outcome: "blocked" } } });
    expect(sim.readStored().last?.retryAt).not.toBeNull();
    expect(await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toMatchObject({
      locked: true,
    });
    sim.assertInvariants();

    const simTripleFail = new FakeChrome(1);
    simTripleFail.kroger.clipMode = "blocked";
    simTripleFail.kroger.clipDelayMs = 100;
    simTripleFail.kroger.retryAfter = "120";
    await startRun(simTripleFail);
    await simTripleFail.advance(150);
    simTripleFail.faults.failStorageSets = 3;
    await simTripleFail.advance(200);
    expect(simTripleFail.readStored().run).not.toBeNull();
    const recovered = await simTripleFail.sendMessage({ type: "hello" }, POPUP_URL);
    expect(recovered).toMatchObject({ state: { run: null, last: { outcome: "blocked" } } });
    expect(simTripleFail.readStored().last?.retryAt).not.toBeNull();
    simTripleFail.assertInvariants();
  });

  it("settles clip waiters and handles alarm.clear rejection cleanly when alarm create and clear both fail", async () => {
    const sim = new FakeChrome(2);
    sim.faults.failAlarmCreates = 1;
    sim.faults.failAlarmClears = 1;
    expect(await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
      error: "interrupted",
    });

    const simIdleClear = new FakeChrome(2);
    await simIdleClear.worker.startup();
    simIdleClear.alarms.set(ALARM_NAME, {
      periodInMinutes: 0.5,
      nextDueAt: simIdleClear.now + 30_000,
    });
    simIdleClear.faults.failAlarmClears = 1;
    simIdleClear.trace = [];
    await simIdleClear.advance(30_000);
    expect(simIdleClear.trace).toEqual(["OnAlarm"]);
    expect(simIdleClear.alarms.has(ALARM_NAME)).toBe(true);
  });

  it("persists stop behind an in-flight recordRun write so a kill still settles as stopped", async () => {
    const sim = new FakeChrome(2);
    const recordGate = createGate();
    sim.faults.storageSetGate = recordGate.promise;
    const clipPromise = sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await sim.flushMicrotasks();
    const stopPromise = sim.worker.onMessage({ type: "stop" }, POPUP_URL);
    await sim.flushMicrotasks();
    recordGate.release();
    expect(await settledWithin(clipPromise)).toEqual({ started: true });
    expect(await settledWithin(stopPromise)).toEqual({ ok: true });
    expect(sim.readStored().run?.stop).toBe(true);
    sim.killWorker();
    const hello = await sim.sendMessage({ type: "hello" }, POPUP_URL);
    expect(hello).toMatchObject({ state: { run: null, last: { outcome: "stopped" } } });
  });

  it("keeps the watchdog working across backward wall-clock jumps and negative monotonic deltas", async () => {
    const sim = new FakeChrome(2);
    sim.faults.autoRedirectDelayMs = null;
    await startRun(sim);
    await stepAlarm(sim, 30_000);
    sim.now -= 3_600_000;
    await stepAlarm(sim, 30_000);
    await stepAlarm(sim, 30_000);
    expect(sim.readStored()).toMatchObject({ run: null, last: { outcome: "interrupted" } });

    const simNeg = new FakeChrome(2);
    simNeg.faults.autoRedirectDelayMs = null;
    await startRun(simNeg);
    await stepAlarm(simNeg, 30_000);
    simNeg.uptimeMs -= 5_000;
    await simNeg.fireAlarmNow();
    simNeg.uptimeMs += 30_000;
    await simNeg.fireAlarmNow();
    expect(simNeg.readStored()).toMatchObject({ run: null, last: { outcome: "interrupted" } });
  });

  it("tolerates startup alarm creation failure and completes reconcile cleanly", async () => {
    const sim = new FakeChrome(2);
    sim.faults.failAlarmCreates = 1;
    await sim.worker.startup();
    expect(sim.recordedSteps[0]).toMatchObject({
      action: "WakeWorker",
      alarmArmed: false,
      faults: 1,
    });
    expect(sim.recordedSteps.map((s) => s.action)).toEqual([
      "WakeWorker",
      "ReconcileGet",
      "ReconcileArm",
    ]);
  });

  it("retries setAccessLevel TRUSTED_CONTEXTS on reconcile when an earlier attempt failed and skips it when absent", async () => {
    const sim = new FakeChrome(2);
    sim.faults.failAccessLevel = 1;
    await sim.worker.startup();
    expect(sim.accessLevel).toBeNull();
    const hello = await sim.sendMessage({ type: "hello" }, POPUP_URL);
    expect(hello).toMatchObject({ state: { run: null, last: null } });
    expect(sim.accessLevel).toBe("TRUSTED_CONTEXTS");

    const legacy = new FakeChrome(2);
    legacy.faults.omitSetAccessLevel = true;
    legacy.worker = legacy.killWorker();
    await legacy.worker.startup();
    expect(legacy.accessLevel).toBeNull();
    expect(await legacy.sendMessage({ type: "hello" }, POPUP_URL)).toMatchObject({
      state: { run: null, last: null },
    });
  });

  it("prefers the newer final Result in pendingSettle over an earlier mid-drain write-ahead outcome", async () => {
    const sim = new FakeChrome(2);
    sim.kroger.coupons = [
      { id: "c1", addedToCard: false, canBeAddedToCard: true, specialSavings: [] },
      { id: "c2", addedToCard: false, canBeAddedToCard: true, specialSavings: [] },
    ];
    sim.kroger.clipModes = ["blocked", "ok"];
    sim.kroger.clipDelays = [20, 80];
    sim.kroger.retryAfter = "120";
    const removeGate = createGate();
    sim.faults.tabRemoveGate = removeGate.promise;
    await startRun(sim);
    await sim.advance(300);
    expect(sim.readStored().run?.outcome?.done).toBe(0);
    expect(sim.readStored().run?.outcome?.clipped).toBe(0);
    sim.faults.failStorageSets = 1;
    removeGate.release();
    await sim.flushMicrotasks();
    expect(sim.readStored().run).not.toBeNull();
    const recovered = await sim.sendMessage({ type: "hello" }, POPUP_URL);
    expect(recovered).toMatchObject({
      state: { run: null, last: { outcome: "blocked", done: 1, clipped: 1 } },
    });
    sim.assertInvariants();
  });

  it("resets quietTicks when recordRun succeeds or fails after an alarm tick", async () => {
    const simFail = new FakeChrome(2);
    simFail.faults.autoRedirectDelayMs = null;
    const failGate = createGate();
    simFail.faults.storageSetGate = failGate.promise;
    simFail.faults.failStorageSets = 1;
    const failed = simFail.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await simFail.flushMicrotasks();
    await stepAlarm(simFail, 30_000);
    expect(simFail.recordedSteps.at(-1)?.quietTicks).toBe(1);
    failGate.release();
    expect(await settledWithin(failed)).toEqual({ error: "interrupted" });
    await simFail.flushMicrotasks();
    expect(simFail.recordedSteps.find((s) => s.action === "DriverRecord")?.quietTicks).toBe(0);

    const simOk = new FakeChrome(2);
    simOk.faults.autoRedirectDelayMs = null;
    const okGate = createGate();
    simOk.faults.storageSetGate = okGate.promise;
    const ok = simOk.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await simOk.flushMicrotasks();
    await stepAlarm(simOk, 30_000);
    expect(simOk.recordedSteps.at(-1)?.quietTicks).toBe(1);
    okGate.release();
    expect(await settledWithin(ok)).toEqual({ started: true });
    expect(simOk.recordedSteps.find((s) => s.action === "DriverRecord")?.quietTicks).toBe(0);
    await stepAlarm(simOk, 30_000);
    await stepAlarm(simOk, 30_000);
    expect(simOk.readStored().run).not.toBeNull();
  });

  it("resets quietTicks on DriverClose and settleForDriver so subsequent runs get full watchdog budget", async () => {
    const sim = new FakeChrome(2);
    const removeGate = createGate();
    sim.faults.tabRemoveGate = removeGate.promise;
    await startRun(sim);
    await sim.advance(300);
    await stepAlarm(sim, 30_000);
    expect(sim.recordedSteps.at(-1)?.quietTicks).toBe(1);
    const settleGate = createGate();
    sim.faults.storageSetGate = settleGate.promise;
    removeGate.release();
    await sim.flushMicrotasks();
    expect(sim.recordedSteps.find((s) => s.action === "DriverClose")?.quietTicks).toBe(0);
    await stepAlarm(sim, 30_000);
    expect(sim.recordedSteps.at(-1)?.quietTicks).toBe(1);
    settleGate.release();
    await sim.flushMicrotasks();
    expect(sim.recordedSteps.find((s) => s.action === "DriverSettle")?.quietTicks).toBe(0);

    const secondRecordGate = createGate();
    sim.faults.storageSetGate = secondRecordGate.promise;
    const second = sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await sim.flushMicrotasks();
    await stepAlarm(sim, 30_000);
    await stepAlarm(sim, 30_000);
    secondRecordGate.release();
    expect(await settledWithin(second)).toEqual({ started: true });
    await sim.advance(300);
    expect(sim.readStored().last?.outcome).toBe("done");
  });

  it("emits ReconcileQuery and ReconcileRemove when reconcile tabs.query rejects", async () => {
    const sim = new FakeChrome(2);
    sim.storage.set(STORAGE_KEY, {
      schema: 1,
      run: null,
      last: null,
      sweep: [toMark("cc-bbbbbbbb-0000-4000-8000-000000000000")],
      resweep: [],
    });
    sim.faults.failTabQueries = 1;
    await sim.worker.startup();
    expect(sim.trace).toContain("ReconcileQuery");
    expect(sim.trace).toContain("ReconcileRemove");
  });

  it("ignores late patchRunForDriver writes after watchdog abandons the driver", async () => {
    const sim = new FakeChrome(2);
    const writeGate = createGate();
    const listGate = createGate();
    sim.beforeBoundary = (kind) => (kind === "list" ? listGate.promise : undefined);
    await startRun(sim);
    await sim.advance(200);
    sim.faults.storageSetGate = writeGate.promise;
    const stopPending = sim.worker.onMessage({ type: "stop" }, POPUP_URL);
    await sim.flushMicrotasks();
    listGate.release();
    await sim.flushMicrotasks();
    await stepAlarm(sim, 30_000);
    await stepAlarm(sim, 30_000);
    const rescuePending = stepAlarm(sim, 30_000);
    await sim.flushMicrotasks();
    writeGate.release();
    await stopPending;
    await rescuePending;
    expect(sim.readStored().run).toBeNull();
  });

  it("settles dead-run pendingSettle cleanly before starting a new clip run", async () => {
    const simDead = new FakeChrome(2);
    simDead.faults.autoRedirectDelayMs = null;
    await startRun(simDead);
    await stepAlarm(simDead, 30_000);
    await stepAlarm(simDead, 30_000);
    simDead.faults.failStorageSets = 1;
    await stepAlarm(simDead, 30_000);
    expect(simDead.readStored().run).not.toBeNull();
    simDead.faults.autoRedirectDelayMs = 20;
    expect(await simDead.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
      started: true,
    });
    await simDead.advance(300);
    expect(simDead.readStored().last?.outcome).toBe("done");
  });
});
