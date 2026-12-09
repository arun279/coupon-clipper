import { carriesMark, type Mark } from "./marks.ts";
import { parseMessage, type WindowId } from "./messages.ts";
import {
  type RecordRunResult,
  type RunPorts,
  type RunStatePatch,
  type RunTabInfo,
  runSession,
  type TabWaitResult,
} from "./run.ts";
import { at } from "./shape.ts";
import {
  advanceSweep,
  badge,
  parseState,
  type Result,
  STORAGE_KEY,
  type Stored,
  withSweep,
} from "./state.ts";
import { type Browser, isTabId, probeTab, send, type TabId } from "./transport.ts";
import { deadRunOutcome } from "./verdicts.ts";

export const ALARM_NAME = "coupon-clipper";
export const MIN_ALARM_SPACING_MS = 25_000;
export { STORAGE_KEY };

export interface WorkerTab {
  readonly id?: number | undefined;
  readonly url?: string | undefined;
  readonly status?: string | undefined;
  readonly active?: boolean | undefined;
  readonly frozen?: boolean | undefined;
  readonly discarded?: boolean | undefined;
}

export type TabUpdatedListener = (
  tabId: number,
  changeInfo: { url?: string | undefined; status?: string | undefined },
  tab: WorkerTab,
) => void;

export type TabRemovedListener = (tabId: number) => void;

export interface WorkerBrowser extends Browser {
  readonly storage: {
    readonly local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      setAccessLevel?(options: { accessLevel: "TRUSTED_CONTEXTS" }): Promise<void>;
    };
  };
  readonly alarms: {
    create(name: string, info: { periodInMinutes: number }): Promise<void>;
    clear(name: string): Promise<boolean>;
  };
  readonly tabs: {
    create(properties: { url: string; active: false; windowId?: number }): Promise<WorkerTab>;
    update(tabId: TabId, properties: { autoDiscardable: false }): Promise<unknown>;
    get(tabId: TabId): Promise<WorkerTab>;
    remove(tabId: TabId): Promise<void>;
    query(queryInfo: { url: string }): Promise<WorkerTab[]>;
    readonly onUpdated: {
      addListener(listener: TabUpdatedListener): void;
      removeListener(listener: TabUpdatedListener): void;
    };
    readonly onRemoved: {
      addListener(listener: TabRemovedListener): void;
      removeListener(listener: TabRemovedListener): void;
    };
  };
  readonly permissions: {
    contains(permissions: { origins: string[] }): Promise<boolean>;
  };
  readonly action: {
    setBadgeText(details: { text: string }): Promise<void>;
    setBadgeBackgroundColor(details: { color: string }): Promise<void>;
  };
}

export interface TraceSnapshot {
  readonly quietTicks: number;
  readonly pendingSettle: boolean;
}

export interface WorkerEnv {
  readonly popupUrl: string;
  readonly now: () => number;
  readonly monotonicNow: () => number;
  readonly newMark: () => Mark;
  readonly isOnline: () => boolean;
  readonly scheduleTimeout: (fn: () => void, ms: number) => () => void;
  readonly maxInFlight?: number | undefined;
  readonly trace?: ((action: string, snapshot?: TraceSnapshot) => void) | undefined;
  readonly browser: WorkerBrowser;
}

type WorkerReply =
  | { readonly state: Stored }
  | { readonly started: true }
  | { readonly joined: true }
  | { readonly locked: true; readonly state: Stored }
  | { readonly ok: true }
  | { readonly error: "storage" | "interrupted" };

export interface WorkerController {
  readonly startup: () => Promise<void>;
  readonly onAlarm: (name: string) => Promise<void>;
  readonly onMessage: (
    payload: unknown,
    senderUrl: string | undefined,
  ) => Promise<WorkerReply | undefined>;
}

interface ActiveDriver {
  readonly mark: Mark;
  abandoned: boolean;
  stop: boolean;
  recorded: boolean;
  wakeWaiter: (() => void) | null;
  readonly recordWaiters: Array<(ok: boolean) => void>;
}

const hasAnySweep = (state: Stored): boolean => state.sweep.length > 0 || state.resweep.length > 0;

const isRetryLocked = (state: Stored, now: number): boolean =>
  state.last?.outcome === "blocked" && state.last.retryAt !== null && state.last.retryAt > now;

const isAbandoned = (driver: ActiveDriver): boolean => driver.abandoned;

const settleWaiters = (driver: ActiveDriver, ok: boolean) => {
  const waiters = driver.recordWaiters.splice(0, driver.recordWaiters.length);
  for (const resolve of waiters) {
    resolve(ok);
  }
};

const removeOneTab = async (browser: WorkerBrowser, tabId: TabId): Promise<boolean> => {
  try {
    await browser.tabs.remove(tabId);
    return true;
  } catch {
    try {
      await browser.tabs.get(tabId);
      return false;
    } catch {
      return true;
    }
  }
};

const createTabInWindow = async (
  browser: WorkerBrowser,
  url: string,
  windowId: WindowId,
): Promise<TabId> => {
  let created: WorkerTab;
  try {
    created = await browser.tabs.create({ url, active: false, windowId });
  } catch {
    created = await browser.tabs.create({ url, active: false });
  }
  if (!isTabId(created.id)) {
    throw new Error("created tab has no valid id");
  }
  return created.id;
};

const waitTabWithListeners = (
  env: WorkerEnv,
  driver: ActiveDriver,
  tabId: TabId,
  timeoutMs: number,
): Promise<TabWaitResult> =>
  new Promise((resolve) => {
    const finish = (value: TabWaitResult) => {
      cancelTimer();
      env.browser.tabs.onUpdated.removeListener(onUpdated);
      env.browser.tabs.onRemoved.removeListener(onRemoved);
      driver.wakeWaiter = null;
      resolve(value);
    };
    const onUpdated: TabUpdatedListener = (updatedId, _changeInfo, tab) => {
      if (updatedId === tabId) {
        finish({ kind: "tab", tab: { url: tab.url, status: tab.status } });
      }
    };
    const onRemoved: TabRemovedListener = (removedId) => {
      if (removedId === tabId) {
        finish({ kind: "closed" });
      }
    };
    const cancelTimer = env.scheduleTimeout(() => finish({ kind: "timeout" }), timeoutMs);
    driver.wakeWaiter = () => finish({ kind: "stopped" });
    env.browser.tabs.onUpdated.addListener(onUpdated);
    env.browser.tabs.onRemoved.addListener(onRemoved);
  });

const keepAwake = async (
  browser: WorkerBrowser,
  tabId: TabId,
): Promise<"ok" | "closed" | "failed"> => {
  try {
    await browser.tabs.update(tabId, { autoDiscardable: false });
    return "ok";
  } catch {
    try {
      await browser.tabs.get(tabId);
      return "failed";
    } catch {
      return "closed";
    }
  }
};

const readTab = async (browser: WorkerBrowser, tabId: TabId): Promise<RunTabInfo | "closed"> => {
  try {
    const tab = await browser.tabs.get(tabId);
    return { url: tab.url, status: tab.status };
  } catch {
    return "closed";
  }
};

export const createWorker = (env: WorkerEnv): WorkerController => {
  const alarmPeriodMinutes = 0.5;
  const watchdogQuietLimit = 2;
  const krogerOrigin = "https://www.kroger.com/*";
  let state: Stored = parseState(undefined);
  let reconcilePromise: Promise<void> | null = null;
  let writeChain: Promise<unknown> = Promise.resolve();
  let pendingSettle: Result | "dead" | null = null;
  let sweepInFlight = false;
  let lastAlarmAt: number | null = null;
  let quietTicks = 0;
  let activeDriver: ActiveDriver | null = null;
  let woke = false;

  const emit = (action: string) => {
    env.trace?.(action, { quietTicks, pendingSettle: pendingSettle !== null });
  };

  const markWoke = () => {
    if (!woke) {
      woke = true;
      emit("WakeWorker");
    }
  };

  const paintBadge = async (snapshot: Stored): Promise<void> => {
    const shown = badge(snapshot);
    await Promise.allSettled([
      env.browser.action.setBadgeText({ text: shown.text }),
      env.browser.action.setBadgeBackgroundColor({ color: shown.color }),
    ]);
  };

  const mutateState = (updater: (current: Stored) => Stored | null): Promise<boolean> => {
    const step = writeChain.then(async (): Promise<boolean> => {
      const next = updater(state);
      if (next === null) {
        return true;
      }
      try {
        await env.browser.storage.local.set({ [STORAGE_KEY]: next });
        state = next;
        await paintBadge(state);
        return true;
      } catch {
        return false;
      }
    });
    writeChain = step;
    return step;
  };

  const armAlarm = async (): Promise<void> => {
    await env.browser.alarms.create(ALARM_NAME, { periodInMinutes: alarmPeriodMinutes });
  };

  const clearAlarm = async (): Promise<boolean> => {
    try {
      await env.browser.alarms.clear(ALARM_NAME);
      return true;
    } catch {
      return false;
    }
  };

  const clearAlarmIfIdle = async (): Promise<boolean> => {
    if (
      activeDriver === null &&
      state.run === null &&
      pendingSettle === null &&
      !hasAnySweep(state)
    ) {
      return await clearAlarm();
    }
    return false;
  };

  const sweepMarks = async (
    marks: readonly Mark[],
    tracePrefix: string,
    emitRemove = true,
  ): Promise<boolean> => {
    let found: WorkerTab[];
    try {
      found = await env.browser.tabs.query({ url: krogerOrigin });
    } catch {
      emit(`${tracePrefix}Query`);
      if (emitRemove) {
        emit(`${tracePrefix}Remove`);
      }
      return false;
    }
    emit(`${tracePrefix}Query`);
    const ids = found
      .filter((tab) => tab.active !== true && carriesMark(tab.url, marks))
      .map((tab) => tab.id)
      .filter(isTabId);
    const outcomes = await Promise.all(ids.map((id) => removeOneTab(env.browser, id)));
    if (emitRemove) {
      emit(`${tracePrefix}Remove`);
    }
    return outcomes.every((ok) => ok);
  };

  const writeOffDeadRun = (fallbackResult?: Result): Promise<boolean> =>
    mutateState((current) => {
      if (current.run === null) {
        return null;
      }
      const dead = fallbackResult ?? current.run.outcome ?? deadRunOutcome(current.run, env.now());
      const buckets = withSweep(current.sweep, current.resweep, current.run.mark);
      return { schema: 1, run: null, last: dead, ...buckets };
    });

  const runReconcile = async (): Promise<void> => {
    await env.browser.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
    try {
      const raw = await env.browser.storage.local.get(STORAGE_KEY);
      const parsed = parseState(at(raw, STORAGE_KEY));
      if (parsed.run !== null || hasAnySweep(parsed)) {
        await armAlarm();
      } else {
        await clearAlarm();
      }
      state = parsed;
    } catch (error: unknown) {
      emit("ReconcileGet");
      throw error;
    }
    emit("ReconcileGet");
    if (state.run !== null) {
      const wrote = await writeOffDeadRun();
      if (!wrote) {
        emit("ReconcileArm");
        throw new Error("reconcile storage write failed");
      }
    }
    emit("ReconcileArm");
    if (hasAnySweep(state)) {
      await sweepMarks([...state.sweep, ...state.resweep], "Reconcile");
    }
    await paintBadge(state);
  };

  const ensureReconciled = async (): Promise<void> => {
    markWoke();
    if (reconcilePromise === null) {
      reconcilePromise = runReconcile().catch((error: unknown) => {
        reconcilePromise = null;
        throw error;
      });
    }
    await reconcilePromise;
  };

  const retryPendingSettle = async (
    onSettled?: () => void,
  ): Promise<"idle" | "settled" | "failed"> => {
    if (pendingSettle === null) {
      return "idle";
    }
    const wrote = await writeOffDeadRun(pendingSettle === "dead" ? undefined : pendingSettle);
    if (!wrote) {
      return "failed";
    }
    pendingSettle = null;
    quietTicks = 0;
    onSettled?.();
    await sweepMarks([...state.sweep, ...state.resweep], "Rescue");
    return "settled";
  };

  const runAlarmSweep = async (): Promise<void> => {
    if (sweepInFlight) {
      return;
    }
    sweepInFlight = true;
    try {
      const snapSweep = [...state.sweep];
      const snapResweep = [...state.resweep];
      const allRemoved = await sweepMarks([...snapSweep, ...snapResweep], "AlarmSweep", false);
      if (allRemoved) {
        await mutateState((current) => ({
          ...current,
          ...advanceSweep(current.sweep, current.resweep, snapSweep, snapResweep),
        }));
        emit("AlarmSweepRemove");
        const cleared = await clearAlarmIfIdle();
        emit("AlarmSweepAdvance");
        if (cleared) {
          emit("AlarmClear");
        }
      } else {
        emit("AlarmSweepRemove");
      }
    } finally {
      sweepInFlight = false;
    }
  };

  const rescueStuckDriver = async (driver: ActiveDriver): Promise<void> => {
    driver.abandoned = true;
    activeDriver = null;
    quietTicks = 0;
    driver.wakeWaiter?.();
    settleWaiters(driver, false);
    const wrote = await writeOffDeadRun();
    if (!wrote) {
      pendingSettle = "dead";
      emit("OnAlarm");
      return;
    }
    emit("OnAlarm");
    if (hasAnySweep(state)) {
      await sweepMarks([...state.sweep, ...state.resweep], "Rescue");
    }
    if (await clearAlarmIfIdle()) {
      emit("AlarmClear");
    }
  };

  const recordForDriver = async (driver: ActiveDriver): Promise<RecordRunResult> => {
    const failRecord = (outcome: "armFailed" | "recordFailed"): RecordRunResult => {
      if (activeDriver === driver) {
        activeDriver = null;
        quietTicks = 0;
      }
      settleWaiters(driver, false);
      return outcome;
    };
    try {
      await armAlarm();
    } catch {
      emit("HandleClip");
      return failRecord("armFailed");
    }
    emit("HandleClip");
    if (isAbandoned(driver)) {
      return "recordFailed";
    }
    quietTicks = 0;
    emit("DriverArm");
    const ok = await mutateState((current) =>
      isAbandoned(driver)
        ? null
        : {
            ...current,
            run: {
              mark: driver.mark,
              startedAt: env.now(),
              clipAt: null,
              stop: driver.stop,
              outcome: null,
              progress: null,
            },
          },
    );
    if (ok && !isAbandoned(driver)) {
      driver.recorded = true;
      quietTicks = 0;
      settleWaiters(driver, true);
      return "ok";
    }
    return failRecord("recordFailed");
  };

  const patchRunForDriver = (driver: ActiveDriver, patch: RunStatePatch): Promise<boolean> =>
    mutateState((current) => {
      if (isAbandoned(driver) || current.run === null) {
        return null;
      }
      return {
        ...current,
        run: {
          ...current.run,
          clipAt: patch.clipAt !== undefined ? patch.clipAt : current.run.clipAt,
          progress: patch.progress,
          outcome: patch.outcome !== undefined ? patch.outcome : current.run.outcome,
        },
      };
    });

  const settleForDriver = async (
    driver: ActiveDriver,
    result: Result,
    closeFailed: boolean,
  ): Promise<boolean> => {
    const ok = await mutateState((current) => {
      if (isAbandoned(driver)) {
        return null;
      }
      const buckets = closeFailed
        ? withSweep(current.sweep, current.resweep, driver.mark)
        : { sweep: current.sweep, resweep: current.resweep };
      return { schema: 1, run: null, last: result, ...buckets };
    });
    if (!isAbandoned(driver)) {
      if (!ok) {
        pendingSettle = result;
      }
      activeDriver = null;
      quietTicks = 0;
    }
    return ok;
  };

  const buildRunPorts = (driver: ActiveDriver, windowId: WindowId): RunPorts => ({
    mark: driver.mark,
    windowId,
    maxInFlight: env.maxInFlight,
    now: env.now,
    isOnline: env.isOnline,
    hasHostAccess: () => env.browser.permissions.contains({ origins: [krogerOrigin] }),
    isStopped: () => driver.stop,
    isAbandoned: () => isAbandoned(driver),
    onProgress: () => {
      if (!isAbandoned(driver)) {
        quietTicks = 0;
      }
    },
    recordRun: () => recordForDriver(driver),
    openTab: async (url, targetWindow) => {
      const createdId = await createTabInWindow(env.browser, url, targetWindow);
      if (isAbandoned(driver)) {
        await removeOneTab(env.browser, createdId);
      }
      return createdId;
    },
    keepTabAwake: (tabId) => keepAwake(env.browser, tabId),
    getTab: (tabId) => readTab(env.browser, tabId),
    waitForTabUpdate: (tabId, timeoutMs) => waitTabWithListeners(env, driver, tabId, timeoutMs),
    probe: (tabId) => probeTab(env.browser, tabId),
    send: (tabId, request) => send(env.browser, tabId, request),
    closeTab: (tabId) => removeOneTab(env.browser, tabId),
    writeRunState: (patch) => patchRunForDriver(driver, patch),
    settle: (result, closeFailed) => settleForDriver(driver, result, closeFailed),
    clearAlarmIfIdle: () => clearAlarmIfIdle(),
    trace: env.trace === undefined ? undefined : (action) => emit(action),
  });

  const launchDriver = (windowId: WindowId): Promise<WorkerReply> => {
    const driver: ActiveDriver = {
      mark: env.newMark(),
      abandoned: false,
      stop: false,
      recorded: false,
      wakeWaiter: null,
      recordWaiters: [],
    };
    activeDriver = driver;
    const recordPromise = new Promise<WorkerReply>((resolve) => {
      driver.recordWaiters.push((ok) => resolve(ok ? { started: true } : { error: "interrupted" }));
    });
    void runSession(buildRunPorts(driver, windowId));
    return recordPromise;
  };

  const handleHello = async (): Promise<WorkerReply> => {
    const settled = await retryPendingSettle(() => {
      emit("HandleHello");
    });
    if (settled === "failed") {
      emit("HandleHello");
      return { error: "storage" };
    }
    const snapshot = state;
    if (snapshot.last !== null && !snapshot.last.seen) {
      await mutateState((current) =>
        current.last !== null && !current.last.seen
          ? { ...current, last: { ...current.last, seen: true } }
          : null,
      );
    }
    if (settled === "idle") {
      emit("HandleHello");
    }
    return { state: snapshot };
  };

  const handleClip = async (windowId: WindowId): Promise<WorkerReply> => {
    if ((await retryPendingSettle()) === "failed") {
      return { error: "storage" };
    }
    const live = activeDriver;
    if (live !== null) {
      emit("HandleClip");
      if (live.recorded) {
        return { joined: true };
      }
      return await new Promise<WorkerReply>((resolve) => {
        live.recordWaiters.push((ok) => resolve(ok ? { joined: true } : { error: "interrupted" }));
      });
    }
    if (isRetryLocked(state, env.now())) {
      emit("HandleClip");
      return { locked: true, state };
    }
    return await launchDriver(windowId);
  };

  const handleStop = async (): Promise<WorkerReply> => {
    const live = activeDriver;
    if (live !== null) {
      await mutateState((current) =>
        current.run !== null && !current.run.stop
          ? { ...current, run: { ...current.run, stop: true } }
          : null,
      );
      live.stop = true;
    }
    emit("HandleStop");
    live?.wakeWaiter?.();
    return { ok: true };
  };

  const handleAlarmPendingSettle = async (): Promise<void> => {
    const settled = await retryPendingSettle(() => {
      emit("OnAlarm");
    });
    if (settled === "failed") {
      emit("OnAlarm");
    }
  };

  const dispatchAlarmTick = async (): Promise<void> => {
    if (pendingSettle !== null) {
      await handleAlarmPendingSettle();
      return;
    }
    if (activeDriver !== null && quietTicks >= watchdogQuietLimit) {
      await rescueStuckDriver(activeDriver);
      return;
    }
    if (activeDriver !== null) {
      quietTicks += 1;
      emit("OnAlarm");
      if (hasAnySweep(state)) {
        await runAlarmSweep();
      }
      return;
    }
    if (hasAnySweep(state)) {
      emit("OnAlarm");
      await runAlarmSweep();
      return;
    }
    const cleared = await clearAlarm();
    emit("OnAlarm");
    if (cleared) {
      emit("AlarmClear");
    }
  };

  return {
    startup: async () => {
      await armAlarm().catch(() => undefined);
      try {
        await ensureReconciled();
      } catch {
        return;
      }
    },
    onAlarm: async (name) => {
      if (name !== ALARM_NAME) {
        return;
      }
      try {
        await ensureReconciled();
      } catch {
        return;
      }
      const tickNow = env.monotonicNow();
      if (
        lastAlarmAt !== null &&
        tickNow >= lastAlarmAt &&
        tickNow - lastAlarmAt < MIN_ALARM_SPACING_MS
      ) {
        return;
      }
      lastAlarmAt = tickNow;
      await dispatchAlarmTick();
    },
    onMessage: async (payload, senderUrl) => {
      if (senderUrl !== env.popupUrl) {
        return undefined;
      }
      const message = parseMessage(payload);
      if (message === undefined) {
        return undefined;
      }
      try {
        await ensureReconciled();
      } catch {
        return { error: "storage" };
      }
      if (message.type === "hello") {
        return await handleHello();
      }
      if (message.type === "clip") {
        return await handleClip(message.windowId);
      }
      return await handleStop();
    },
  };
};
