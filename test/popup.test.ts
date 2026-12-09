import { describe, expect, it } from "vitest";
import type { Message, WindowId } from "../src/messages.ts";
import { createPopupController, MESSAGE_TIMEOUT_MS, type PopupEnv } from "../src/popup.ts";
import { STORAGE_KEY, type Stored } from "../src/state.ts";
import type { PopupView } from "../src/view.ts";
import { toMark, toWindowId } from "./brands.ts";
import { FakeChrome, POPUP_URL } from "./sim/fake-chrome.ts";

const MARK = toMark("cc-22222222-2222-4222-8222-222222222222");
const WIN = toWindowId(7);
const NOW = Date.parse("2026-12-08T15:00:00Z");

const createGate = <T = void>() => {
  let resolveGate: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolveGate = resolve;
  });
  return {
    promise,
    resolve: (value: T) => resolveGate?.(value),
  };
};

interface TimerEntry {
  readonly ms: number;
  readonly fn: () => void;
  cancelled: boolean;
}

const makeHarness = (overrides: Partial<PopupEnv> = {}) => {
  let now = NOW;
  let online = true;
  let access = true;
  let storedRaw: unknown;
  let windowId: WindowId | undefined = WIN;
  let storageListener: ((raw: unknown) => void) | null = null;
  let unsubscribed = false;
  const sent: Message[] = [];
  const rendered: PopupView[] = [];
  const timers: TimerEntry[] = [];
  let focusCalls = 0;

  const env: PopupEnv = {
    now: () => now,
    version: "1.0.0",
    isOnline: () => online,
    hasHostAccess: async () => access,
    requestHostAccess: async () => true,
    readStored: async () => storedRaw,
    getWindowId: async () => windowId,
    sendMessage: async (message) => {
      sent.push(message);
      return { state: storedRaw };
    },
    onStorageChanged: (listener) => {
      storageListener = listener;
      return () => {
        unsubscribed = true;
        storageListener = null;
      };
    },
    scheduleTimeout: (fn, ms) => {
      const entry: TimerEntry = { ms, fn, cancelled: false };
      timers.push(entry);
      return () => {
        entry.cancelled = true;
      };
    },
    render: (shown) => {
      rendered.push(shown);
    },
    focusStart: () => {
      focusCalls += 1;
    },
    ...overrides,
  };

  return {
    env,
    sent,
    rendered,
    timers,
    get focusCalls() {
      return focusCalls;
    },
    get unsubscribed() {
      return unsubscribed;
    },
    setOnline: (value: boolean) => {
      online = value;
    },
    setAccess: (value: boolean) => {
      access = value;
    },
    setWindowId: (value: WindowId | undefined) => {
      windowId = value;
    },
    setStored: (value: unknown) => {
      storedRaw = value;
    },
    setNow: (value: number) => {
      now = value;
    },
    emitStorage: (raw: unknown) => {
      storageListener?.(raw);
    },
    fireLatestTimer: () => {
      const last = timers.at(-1);
      if (last !== undefined && !last.cancelled) {
        last.fn();
      }
    },
  };
};

const activeStored = (stop = false): Stored => ({
  schema: 1,
  run: {
    mark: MARK,
    startedAt: NOW - 2_000,
    clipAt: NOW - 1_000,
    stop,
    outcome: null,
    progress: { total: 10, done: 3, clipped: 3, cardTotal: null, boostSkipped: 0 },
  },
  last: null,
  sweep: [],
  resweep: [],
});

const startInit = async (env: PopupEnv) => {
  const controller = createPopupController(env);
  const initPromise = controller.init();
  await Promise.resolve();
  await Promise.resolve();
  return { controller, initPromise };
};

const doneStored = (): Stored => ({
  schema: 1,
  run: null,
  last: {
    outcome: "done",
    endedAt: NOW - 1_000,
    total: 5,
    done: 5,
    clipped: 5,
    cardTotal: null,
    boostSkipped: 0,
    retryAt: null,
    seen: true,
  },
  sweep: [],
  resweep: [],
});

describe("createPopupController", () => {
  it("paints immediately from storage before hello replies and re-renders on storage changes", async () => {
    const helloGate = createGate<unknown>();
    const h = makeHarness({
      readStored: async () => doneStored(),
      sendMessage: async (message) => {
        h.sent.push(message);
        return await helloGate.promise;
      },
    });
    const { initPromise } = await startInit(h.env);

    expect(h.rendered).toHaveLength(1);
    expect(h.rendered[0]?.state).toBe("done");
    expect(h.focusCalls).toBe(1);
    expect(h.sent).toEqual([{ type: "hello" }]);
    expect(h.timers[0]?.ms).toBe(MESSAGE_TIMEOUT_MS);

    helloGate.resolve({ state: activeStored(false) });
    await initPromise;
    expect(h.timers[0]?.cancelled).toBe(true);
    expect(h.rendered.at(-1)?.state).toBe("running");

    h.emitStorage(activeStored(true));
    expect(h.rendered.at(-1)?.state).toBe("stopping");
    expect(h.focusCalls).toBe(1);

    h.emitStorage({ schema: 1, run: null, last: null, sweep: [], resweep: [] });
    expect(h.rendered.at(-1)?.state).toBe("ready");
  });

  it("handles readStored/hasHostAccess rejections and 3s hello timeout or error replies", async () => {
    const h = makeHarness({
      readStored: async () => {
        throw new Error("storage offline");
      },
      hasHostAccess: async () => {
        throw new Error("permissions error");
      },
      sendMessage: () => new Promise(() => undefined),
    });
    const { initPromise } = await startInit(h.env);
    expect(h.rendered.at(-1)?.state).toBe("needs-access");

    h.fireLatestTimer();
    await initPromise;
    expect(h.rendered.at(-1)?.state).toBe("error");
    expect(h.rendered.at(-1)?.slots.cause).toBe("Coupon Clipper didn't respond");

    const hErr = makeHarness({
      sendMessage: async () => ({ error: "storage" }),
    });
    const cErr = createPopupController(hErr.env);
    await cErr.init();
    expect(hErr.rendered.at(-1)?.state).toBe("error");

    const hRej = makeHarness({
      sendMessage: async () => {
        throw new Error("port closed");
      },
    });
    const cRej = createPopupController(hRej.env);
    await cRej.init();
    expect(hRej.rendered.at(-1)?.state).toBe("error");
  });

  it("handles start() live checks, optimistic checking, joined, locked, missing window, and errors", async () => {
    const hGuard = makeHarness();
    const cGuard = createPopupController(hGuard.env);
    await cGuard.init();
    expect(hGuard.sent).toHaveLength(1);

    hGuard.setOnline(false);
    await cGuard.start();
    expect(hGuard.rendered.at(-1)?.state).toBe("offline");
    expect(hGuard.sent).toHaveLength(1);

    hGuard.setOnline(true);
    hGuard.setAccess(false);
    await cGuard.start();
    expect(hGuard.rendered.at(-1)?.state).toBe("needs-access");
    expect(hGuard.sent).toHaveLength(1);

    hGuard.setAccess(true);
    hGuard.setWindowId(undefined);
    await cGuard.start();
    expect(hGuard.rendered.at(-1)?.state).toBe("error");
    expect(hGuard.sent).toHaveLength(1);

    const clipGate = createGate<unknown>();
    const h = makeHarness({
      sendMessage: async (message) => {
        h.sent.push(message);
        if (message.type === "hello") {
          return { state: undefined };
        }
        return await clipGate.promise;
      },
    });
    const controller = createPopupController(h.env);
    await controller.init();

    const hWinReject = makeHarness({
      getWindowId: async () => {
        throw new Error("no current window");
      },
    });
    const cWinReject = createPopupController(hWinReject.env);
    await cWinReject.init();
    await cWinReject.start();
    expect(hWinReject.rendered.at(-1)?.state).toBe("error");
    expect(hWinReject.sent).toHaveLength(1);

    h.setWindowId(WIN);
    const startPromise = controller.start();
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
    expect(h.rendered.at(-1)?.state).toBe("checking");
    h.emitStorage({ schema: 1, run: null, last: null, sweep: [], resweep: [] });
    expect(h.rendered.at(-1)?.state).toBe("checking");

    clipGate.resolve({ started: true });
    await startPromise;
    h.emitStorage(activeStored(false));
    expect(h.rendered.at(-1)?.state).toBe("running");
    h.emitStorage({ schema: 1, run: null, last: null, sweep: [], resweep: [] });
    expect(h.rendered.at(-1)?.state).toBe("ready");

    const hJoin = makeHarness({
      sendMessage: async (message) =>
        message.type === "hello" ? { state: activeStored(false) } : { joined: true },
    });
    const cJoin = createPopupController(hJoin.env);
    await cJoin.init();
    const joinBefore = hJoin.rendered.length;
    await cJoin.start();
    expect(hJoin.rendered.slice(joinBefore).map((r) => r.state)).toEqual(["already"]);
    hJoin.emitStorage({ schema: 1, run: null, last: null, sweep: [], resweep: [] });
    expect(hJoin.rendered.at(-1)?.state).toBe("ready");

    const lockedLast = {
      outcome: "blocked" as const,
      endedAt: NOW - 1_000,
      total: 10,
      done: 0,
      clipped: 0,
      cardTotal: null,
      boostSkipped: 0,
      retryAt: NOW + 600_000,
      seen: true,
    };
    const lockedState: Stored = {
      schema: 1,
      run: null,
      last: lockedLast,
      sweep: [],
      resweep: [],
    };
    const hLocked = makeHarness({
      sendMessage: async (message) =>
        message.type === "hello" ? { state: lockedState } : { locked: true, state: lockedState },
    });
    const cLocked = createPopupController(hLocked.env);
    await cLocked.init();
    const beforeCount = hLocked.rendered.length;
    await cLocked.start();
    expect(hLocked.rendered.slice(beforeCount).map((r) => r.state)).toEqual(["refused"]);

    const expiredLock: Stored = {
      ...lockedState,
      last: { ...lockedLast, retryAt: NOW },
    };
    const hExpired = makeHarness({
      sendMessage: async (message) =>
        message.type === "hello" ? { state: expiredLock } : { started: true },
    });
    const cExpired = createPopupController(hExpired.env);
    await cExpired.init();
    const expBefore = hExpired.rendered.length;
    await cExpired.start();
    expect(hExpired.rendered.slice(expBefore).map((r) => r.state)).toEqual(["checking"]);

    const hFail = makeHarness({
      sendMessage: async (message) => (message.type === "hello" ? { state: undefined } : "bad"),
    });
    const cFail = createPopupController(hFail.env);
    await cFail.init();
    await cFail.start();
    expect(hFail.rendered.at(-1)?.state).toBe("error");
    await cFail.allow();
    expect(hFail.rendered.at(-1)?.state).toBe("ready");

    const hReject = makeHarness({
      sendMessage: async (message) => {
        if (message.type === "hello") {
          return { state: undefined };
        }
        throw new Error("worker crashed");
      },
    });
    const cReject = createPopupController(hReject.env);
    await cReject.init();
    await cReject.start();
    expect(hReject.rendered.at(-1)?.state).toBe("error");
  });

  it("handles stop(), allow(), and ignores late callbacks after dispose()", async () => {
    const stopGate = createGate<unknown>();
    const h = makeHarness({
      sendMessage: async (message) => {
        if (message.type === "hello") {
          return { state: activeStored(false) };
        }
        return await stopGate.promise;
      },
    });
    const controller = createPopupController(h.env);
    await controller.init();

    const stopPromise = controller.stop();
    await Promise.resolve();
    expect(h.rendered.at(-1)?.state).toBe("stopping");
    stopGate.resolve({ ok: true });
    await stopPromise;
    expect(h.rendered.at(-1)?.state).toBe("stopping");

    const hStopIdle = makeHarness({
      sendMessage: async (message) =>
        message.type === "hello" ? { state: undefined } : { error: "storage" },
    });
    const cStopIdle = createPopupController(hStopIdle.env);
    await cStopIdle.init();
    const stopIdleBefore = hStopIdle.rendered.length;
    await cStopIdle.stop();
    expect(hStopIdle.rendered.slice(stopIdleBefore).map((r) => r.state)).toEqual(["error"]);

    const hStopFail = makeHarness({
      sendMessage: async (message) =>
        message.type === "hello" ? { state: activeStored(false) } : { error: "storage" },
    });
    const cStopFail = createPopupController(hStopFail.env);
    await cStopFail.init();
    await cStopFail.stop();
    expect(hStopFail.rendered.at(-1)?.state).toBe("error");
    await cStopFail.allow();
    expect(hStopFail.rendered.at(-1)?.state).toBe("running");

    const hAllow = makeHarness({
      hasHostAccess: async () => false,
      requestHostAccess: async () => true,
    });
    const cAllow = createPopupController(hAllow.env);
    await cAllow.init();
    expect(hAllow.rendered.at(-1)?.state).toBe("needs-access");
    await cAllow.allow();
    expect(hAllow.rendered.at(-1)?.state).toBe("ready");

    const hAllowReject = makeHarness({
      hasHostAccess: async () => true,
      requestHostAccess: async () => {
        throw new Error("denied");
      },
    });
    const cAllowReject = createPopupController(hAllowReject.env);
    await cAllowReject.init();
    await cAllowReject.allow();
    expect(hAllowReject.rendered.at(-1)?.state).toBe("needs-access");

    const hEarlyDispose = makeHarness();
    createPopupController(hEarlyDispose.env).dispose();
    expect(hEarlyDispose.unsubscribed).toBe(false);

    const gateInit = createGate<unknown>();
    const gateStart = createGate<unknown>();
    const gateStop = createGate<unknown>();
    const gateAllow = createGate<boolean>();
    const hDisp = makeHarness({
      sendMessage: async (message) => {
        if (message.type === "hello") {
          return await gateInit.promise;
        }
        return message.type === "clip" ? await gateStart.promise : await gateStop.promise;
      },
      requestHostAccess: () => gateAllow.promise,
    });
    const cDisp = createPopupController(hDisp.env);
    const p1 = cDisp.init();
    await Promise.resolve();
    await Promise.resolve();
    const p2 = cDisp.start();
    const p3 = cDisp.stop();
    const p4 = cDisp.allow();
    await Promise.resolve();
    await Promise.resolve();
    const rendersBeforeDispose = hDisp.rendered.length;
    cDisp.dispose();
    expect(hDisp.unsubscribed).toBe(true);
    gateInit.resolve({ state: undefined });
    gateStart.resolve({ started: true });
    gateStop.resolve({ ok: true });
    gateAllow.resolve(true);
    await Promise.all([p1, p2, p3, p4]);
    await cDisp.allow();
    expect(hDisp.rendered).toHaveLength(rendersBeforeDispose);
  });

  it("preserves newer storage updates across awaits, clears sticky noAnswer, and guards Start double-clicks", async () => {
    const done = doneStored();

    const readGate = createGate<unknown>();
    const helloGate = createGate<unknown>();
    const hOrder = makeHarness({
      readStored: () => readGate.promise,
      sendMessage: async () => await helloGate.promise,
    });
    const cOrder = createPopupController(hOrder.env);
    const initP = cOrder.init();
    hOrder.emitStorage(done);
    expect(hOrder.rendered.at(-1)?.state).toBe("done");
    readGate.resolve(activeStored(false));
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    expect(hOrder.rendered.at(-1)?.state).toBe("done");
    hOrder.emitStorage(done);
    helloGate.resolve({ state: activeStored(false) });
    await initP;
    expect(hOrder.rendered.at(-1)?.state).toBe("done");

    const hLateTimeout = makeHarness({
      sendMessage: () => new Promise(() => undefined),
    });
    const cLateTimeout = createPopupController(hLateTimeout.env);
    const pTimeout = cLateTimeout.init();
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    hLateTimeout.emitStorage(activeStored(false));
    hLateTimeout.fireLatestTimer();
    await pTimeout;
    expect(hLateTimeout.rendered.at(-1)?.state).toBe("running");

    const hRecover = makeHarness({
      sendMessage: async (message) =>
        message.type === "hello" ? { state: undefined } : new Promise(() => undefined),
    });
    const cRecover = createPopupController(hRecover.env);
    await cRecover.init();
    const pClipSlow = cRecover.start();
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
    hRecover.fireLatestTimer();
    await pClipSlow;
    expect(hRecover.rendered.at(-1)?.state).toBe("error");
    hRecover.emitStorage(activeStored(false));
    expect(hRecover.rendered.at(-1)?.state).toBe("running");

    const clipRace = createGate<unknown>();
    const hDouble = makeHarness({
      sendMessage: async (message) => {
        hDouble.sent.push(message);
        if (message.type === "hello") {
          return { state: undefined };
        }
        return await clipRace.promise;
      },
    });
    const cDouble = createPopupController(hDouble.env);
    await cDouble.init();
    const pA = cDouble.start();
    const pB = cDouble.start();
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
    expect(hDouble.sent.filter((m) => m.type === "clip")).toHaveLength(1);
    const pStopEarly = cDouble.stop();
    await Promise.resolve();
    expect(hDouble.rendered.at(-1)?.state).toBe("checking");
    hDouble.emitStorage(done);
    clipRace.resolve({ locked: true, state: activeStored(false) });
    await Promise.all([pA, pB, pStopEarly]);
    expect(hDouble.rendered.at(-1)?.state).toBe("done");
  });

  it("keeps pre-run Stop from poisoning clip errors, delayed hello, or next Start", async () => {
    const preRunClipGate = createGate<unknown>();
    const secondStartGate = createGate<unknown>();
    let preRunClipCalls = 0;
    const hPreRunStop = makeHarness({
      sendMessage: async (message) => {
        if (message.type === "hello") {
          return { state: undefined };
        }
        if (message.type === "stop") {
          return { ok: true };
        }
        preRunClipCalls += 1;
        return preRunClipCalls === 1 ? await preRunClipGate.promise : await secondStartGate.promise;
      },
    });
    const cPreRunStop = createPopupController(hPreRunStop.env);
    await cPreRunStop.init();
    const flushTicks = async () => {
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
    };
    const pFirstStart = cPreRunStop.start();
    await flushTicks();
    expect(hPreRunStop.rendered.at(-1)?.state).toBe("checking");
    await cPreRunStop.stop();
    expect(hPreRunStop.rendered.at(-1)?.state).toBe("checking");
    preRunClipGate.resolve({ error: "interrupted" });
    await pFirstStart;
    expect(hPreRunStop.rendered.at(-1)?.state).toBe("error");
    const pSecondStart = cPreRunStop.start();
    await flushTicks();
    expect(hPreRunStop.rendered.at(-1)?.state).toBe("checking");
    secondStartGate.resolve({ started: true });
    await pSecondStart;
    hPreRunStop.emitStorage(activeStored(false));
    expect(hPreRunStop.rendered.at(-1)?.state).toBe("running");

    const hDelayedHelloStop = makeHarness({
      sendMessage: async (message) => {
        if (message.type === "hello") {
          return await createGate<unknown>().promise;
        }
        return { ok: true, started: true };
      },
    });
    const cDelayed = createPopupController(hDelayedHelloStop.env);
    void cDelayed.init();
    await Promise.resolve();
    await Promise.resolve();
    await cDelayed.start();
    await cDelayed.stop();
    expect(hDelayedHelloStop.rendered.at(-1)?.state).toBe("checking");
    cDelayed.dispose();

    const hClipErrAfterStorage = makeHarness({
      sendMessage: async (message) => {
        if (message.type === "hello") {
          return { state: undefined };
        }
        hClipErrAfterStorage.emitStorage(activeStored(false));
        return { error: "late" };
      },
    });
    const cClipErr = createPopupController(hClipErrAfterStorage.env);
    await cClipErr.init();
    await cClipErr.start();
    expect(hClipErrAfterStorage.rendered.at(-1)?.state).toBe("running");
    await cClipErr.stop();
    expect(hClipErrAfterStorage.rendered.at(-1)?.state).toBe("running");
  });

  it("schedules, caps, fires, and cancels the retryAt cooldown repaint timer", async () => {
    const blockedSoon: Stored = {
      schema: 1,
      run: null,
      last: {
        outcome: "blocked",
        endedAt: NOW - 1_000,
        total: 10,
        done: 0,
        clipped: 0,
        cardTotal: null,
        boostSkipped: 0,
        retryAt: NOW + 2_000,
        seen: true,
      },
      sweep: [],
      resweep: [],
    };
    const hRetry = makeHarness({
      readStored: async () => blockedSoon,
      sendMessage: async () => ({ state: blockedSoon }),
    });
    const cRetry = createPopupController(hRetry.env);
    await cRetry.init();
    expect(hRetry.rendered.at(-1)?.state).toBe("refused");
    expect(hRetry.rendered.at(-1)?.slots.retryAt).toBeDefined();
    const firstTimer = hRetry.timers.at(-1);
    expect(firstTimer?.ms).toBe(2_025);
    expect(firstTimer?.cancelled).toBe(false);
    hRetry.emitStorage(blockedSoon);
    expect(firstTimer?.cancelled).toBe(true);
    const retryTimer = hRetry.timers.at(-1);
    expect(retryTimer?.ms).toBe(2_025);
    expect(retryTimer?.cancelled).toBe(false);
    hRetry.setNow(NOW + 2_025);
    retryTimer?.fn();
    expect(hRetry.rendered.at(-1)?.state).toBe("refused");
    expect(hRetry.rendered.at(-1)?.slots.retryAt).toBeUndefined();

    const blockedFar: Stored = {
      ...blockedSoon,
      last: {
        outcome: "blocked",
        endedAt: NOW + 2_999_999_000,
        total: 10,
        done: 0,
        clipped: 0,
        cardTotal: null,
        boostSkipped: 0,
        retryAt: NOW + 3_000_000_000,
        seen: true,
      },
    };
    hRetry.emitStorage(blockedFar);
    const farTimer = hRetry.timers.at(-1);
    expect(farTimer?.ms).toBe(2_147_483_647);
    cRetry.dispose();
    expect(farTimer?.cancelled).toBe(true);
  });

  const mountOnSim = (sim: FakeChrome) => {
    const rendered: PopupView[] = [];
    let onChanged: ((raw: unknown) => void) | null = null;
    const origMapSet = sim.storage.set.bind(sim.storage);
    sim.storage.set = (key, value) => {
      const res = origMapSet(key, value);
      if (key === STORAGE_KEY) {
        onChanged?.(value);
      }
      return res;
    };
    const controller = createPopupController({
      now: () => sim.now,
      version: "1.0.0",
      isOnline: () => true,
      hasHostAccess: async () => true,
      requestHostAccess: async () => true,
      readStored: async () => sim.storage.get(STORAGE_KEY),
      getWindowId: async () => WIN,
      sendMessage: (message) => sim.sendMessage(message, POPUP_URL),
      onStorageChanged: (listener) => {
        onChanged = listener;
        return () => {
          onChanged = null;
        };
      },
      scheduleTimeout: () => () => undefined,
      render: (shown) => {
        rendered.push(shown);
      },
      focusStart: () => undefined,
    });
    return { controller, rendered };
  };

  it("stays on nothing-new when worker hello reply races behind a live settle write", async () => {
    const sim = new FakeChrome();
    sim.kroger.coupons = [];
    const settleGate = createGate<void>();
    const { controller, rendered } = mountOnSim(sim);

    expect(await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
      started: true,
    });
    sim.faults.storageSetGate = settleGate.promise;
    await sim.flushMicrotasks();

    const initPromise = controller.init();
    await sim.flushMicrotasks();
    sim.faults.storageSetGate = null;
    settleGate.resolve();
    await sim.advance(400);
    await initPromise;
    expect(rendered.at(-1)?.state).toBe("nothing-new");
    controller.dispose();
  });

  it("keeps showing running with Stop available if a pre-run Stop lands on a cold worker before clip starts", async () => {
    const sim = new FakeChrome();
    sim.kroger.clipDelayMs = 50;
    sim.storage.set(STORAGE_KEY, {
      schema: 1,
      run: null,
      last: null,
      sweep: [MARK],
      resweep: [],
    });
    const { controller, rendered } = mountOnSim(sim);

    await controller.init();
    sim.killWorker();
    const reconcileGate = createGate<void>();
    sim.faults.alarmCreateGate = reconcileGate.promise;
    const startP = controller.start();
    await sim.flushMicrotasks();
    const stopP = controller.stop();
    await sim.flushMicrotasks();
    sim.faults.alarmCreateGate = null;
    reconcileGate.resolve();
    await Promise.all([startP, stopP]);
    await sim.advance(100);
    expect(rendered.some((v) => v.state === "running")).toBe(true);
    expect(rendered.some((v) => v.state === "stopping")).toBe(false);
    await sim.advance(10_000);
    expect(rendered.at(-1)?.state).toBe("done");
    controller.dispose();
  });
});
