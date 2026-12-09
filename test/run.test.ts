import { describe, expect, it } from "vitest";
import type { Request } from "../src/kroger.ts";
import { signinUrl } from "../src/marks.ts";
import {
  MAX_LIST_COUPONS,
  PROGRESS_INTERVAL_MS,
  type RunPorts,
  type RunStatePatch,
  runSession,
  SIGNIN_DEADLINE_MS,
  SIGNIN_POLL_MS,
  type TabWaitResult,
} from "../src/run.ts";
import { at } from "../src/shape.ts";
import type { Result } from "../src/state.ts";
import type { Exchange, ProbeResult } from "../src/transport.ts";
import { toMark, toTabId, toWindowId } from "./brands.ts";
import { clipReply, json, listBody, preferences, recordedTotals } from "./replies.ts";

const MARK = toMark("cc-00000000-0000-4000-8000-000000000001");
const TAB = toTabId(11);
const WIN = toWindowId(2);
const READY_URL = `https://www.kroger.com/savings/cl/coupons/#${MARK}`;

const coupon = (id: string, extra: Partial<Record<string, unknown>> = {}) => ({
  id,
  addedToCard: false,
  canBeAddedToCard: true,
  specialSavings: [],
  ...extra,
});

interface Routes {
  readonly pref?: (request: Request) => Promise<Exchange> | Exchange;
  readonly list?: (request: Request) => Promise<Exchange> | Exchange;
  readonly clip?: (request: Request) => Promise<Exchange> | Exchange;
  readonly totals?: (request: Request) => Promise<Exchange> | Exchange;
}

interface Harness {
  now: number;
  online: boolean;
  hostAccess: boolean;
  stopped: boolean;
  abandoned: boolean;
  patches: RunStatePatch[];
  settled: Array<{ result: Result; closeFailed: boolean }>;
  closedTabs: number[];
  clearedAlarm: number;
  progressTicks: number;
  requests: Request[];
  trace: string[];
  ports: RunPorts;
}

const okPref = (): Exchange => ({ kind: "reply", reply: json(200, preferences) });
const okTotals = (): Exchange => ({ kind: "reply", reply: json(200, listBody([], false)) });
const okClip = (): Exchange => ({ kind: "reply", reply: clipReply("success") });
const okList = (items = [coupon("c1"), coupon("c2")], hasMore = false): Exchange => ({
  kind: "reply",
  reply: json(200, listBody(items, hasMore)),
});

const routeOf =
  (requests: Request[], routes: Routes): RunPorts["send"] =>
  async (_tabId, request) => {
    if (requests.length >= 64) {
      throw new Error("runSession exceeded request limit");
    }
    requests.push(request);
    if (request.path.includes("/preferences")) {
      return await (routes.pref ?? okPref)(request);
    }
    if (request.path.includes("page.size=1&")) {
      return await (routes.totals ?? okTotals)(request);
    }
    if (request.path.includes("/coupons")) {
      return await (routes.list ?? (() => okList()))(request);
    }
    return await (routes.clip ?? okClip)(request);
  };

const waitTicks = async (check: () => boolean, step?: () => void) => {
  for (let tick = 0; tick < 64; tick += 1) {
    if (check()) {
      return;
    }
    step?.();
    await Promise.resolve();
  }
  throw new Error("condition did not settle within 64 microtask ticks");
};

const makeHarness = (overrides: Partial<RunPorts> = {}, routes: Routes = {}): Harness => {
  let waitCalls = 0;
  const state: Omit<Harness, "ports"> = {
    now: 100_000,
    online: true,
    hostAccess: true,
    stopped: false,
    abandoned: false,
    patches: [],
    settled: [],
    closedTabs: [],
    clearedAlarm: 0,
    progressTicks: 0,
    requests: [],
    trace: [],
  };
  const innerWait: RunPorts["waitForTabUpdate"] =
    overrides.waitForTabUpdate ?? (async () => ({ kind: "timeout" }));
  const ports: RunPorts = {
    mark: MARK,
    windowId: WIN,
    now: () => state.now,
    isOnline: () => state.online,
    hasHostAccess: async () => state.hostAccess,
    isStopped: () => state.stopped,
    isAbandoned: () => state.abandoned,
    onProgress: () => {
      state.progressTicks += 1;
    },
    recordRun: async () => "ok",
    openTab: async () => TAB,
    keepTabAwake: async () => "ok",
    getTab: async () => ({ url: READY_URL, status: "complete" }),
    probe: async () => ({ kind: "url", url: signinUrl(MARK) }),
    send: routeOf(state.requests, routes),
    closeTab: async (tabId) => {
      state.closedTabs.push(tabId);
      return true;
    },
    writeRunState: async (patch) => {
      state.patches.push(patch);
      return true;
    },
    settle: async (result, closeFailed) => {
      state.settled.push({ result, closeFailed });
      return true;
    },
    clearAlarmIfIdle: async () => {
      state.clearedAlarm += 1;
      return true;
    },
    trace: (action) => {
      state.trace.push(action);
    },
    ...overrides,
    waitForTabUpdate: async (tabId, timeoutMs) => {
      waitCalls += 1;
      if (waitCalls > 16) {
        throw new Error("waitForTabUpdate exceeded bound");
      }
      return await innerWait(tabId, timeoutMs);
    },
  };
  return Object.assign(state, { ports });
};

describe("runSession happy path and clipping pool", () => {
  it("runs preferences, list, sliding-window clips up to maxInFlight, totals, close, settle, and alarm clear", async () => {
    let activeClips = 0;
    let peakClips = 0;
    const resolvers: Array<() => void> = [];
    const coupons = Array.from({ length: 6 }, (_, i) => coupon(`c${String(i)}`));
    const h = makeHarness(
      { maxInFlight: 3 },
      {
        list: () => okList(coupons),
        clip: async () => {
          activeClips += 1;
          peakClips = Math.max(peakClips, activeClips);
          await new Promise<void>((resolve) => {
            resolvers.push(() => {
              activeClips -= 1;
              h.now += PROGRESS_INTERVAL_MS;
              resolve();
            });
          });
          return okClip();
        },
      },
    );

    const running = runSession(h.ports);
    await waitTicks(() => resolvers.length >= 3);
    expect(peakClips).toBe(3);
    await waitTicks(
      () => h.settled.length > 0,
      () => {
        const next = resolvers.shift();
        next?.();
      },
    );
    await running;

    expect(peakClips).toBe(3);
    expect(h.requests.map((r) => r.method)).toEqual([
      "POST",
      "GET",
      "POST",
      "POST",
      "POST",
      "POST",
      "POST",
      "POST",
      "GET",
    ]);
    expect(h.settled).toEqual([
      {
        closeFailed: false,
        result: {
          total: 6,
          done: 6,
          clipped: 6,
          cardTotal: recordedTotals.clippedSavingsTotalValue,
          boostSkipped: 0,
          outcome: "done",
          endedAt: h.now,
          retryAt: null,
          seen: false,
        },
      },
    ]);
    expect(h.patches[0]?.clipAt).toBe(100_000);
    expect(h.patches).toHaveLength(6);
    expect(h.closedTabs).toEqual([TAB]);
    expect(h.clearedAlarm).toBe(1);
    expect(h.progressTicks).toBe(15);
    expect(h.requests.slice(2, 8).map((r) => at(JSON.parse(r.body ?? "{}"), "couponId"))).toEqual([
      "c0",
      "c1",
      "c2",
      "c3",
      "c4",
      "c5",
    ]);
    expect(h.trace).toEqual([
      "DriverRecord",
      "DriverOpen",
      "DriverKeep",
      "DriverPoll",
      "DriverContext",
      "DriverList",
      "DriverLaunchClip",
      "DriverLaunchClip",
      "DriverLaunchClip",
      "DriverReceiveClip",
      "DriverLaunchClip",
      "DriverReceiveClip",
      "DriverLaunchClip",
      "DriverReceiveClip",
      "DriverLaunchClip",
      "DriverReceiveClip",
      "DriverReceiveClip",
      "DriverReceiveClip",
      "DriverClipDone",
      "DriverTotals",
      "DriverDecide",
      "DriverClose",
      "DriverSettle",
      "DriverClear",
    ]);
  });

  it("skips totals when every coupon is unavailable, throttles progress writes, and ends nothingToClip when none are eligible", async () => {
    const unavailable = makeHarness(
      { trace: undefined, maxInFlight: 1 },
      {
        list: () => okList([coupon("c1"), coupon("c2")]),
        clip: () => {
          unavailable.now += PROGRESS_INTERVAL_MS - 1;
          return { kind: "reply", reply: clipReply("notAvailable") };
        },
      },
    );
    await runSession(unavailable.ports);
    expect(unavailable.settled[0]?.result).toMatchObject({
      outcome: "done",
      done: 2,
      clipped: 0,
      cardTotal: recordedTotals.clippedSavingsTotalValue,
    });
    expect(unavailable.patches).toHaveLength(3);
    expect(unavailable.patches[1]?.progress.done).toBe(2);
    expect(unavailable.requests).toHaveLength(4);

    const none = makeHarness(
      {},
      { list: () => okList([coupon("b1", { specialSavings: [{ name: "BME" }] })]) },
    );
    await runSession(none.ports);
    expect(none.settled[0]?.result).toMatchObject({
      outcome: "nothingToClip",
      total: 0,
      boostSkipped: 1,
      cardTotal: recordedTotals.clippedSavingsTotalValue,
    });
  });

  it("writes ahead blocked immediately during clip drain and stops launching new clips on stop or halt", async () => {
    const resolvers: Array<(ex: Exchange) => void> = [];
    const coupons = Array.from({ length: 5 }, (_, i) => coupon(`c${String(i)}`));
    const h = makeHarness(
      { maxInFlight: 2 },
      {
        list: () => okList(coupons),
        clip: () =>
          new Promise<Exchange>((resolve) => {
            resolvers.push(resolve);
          }),
      },
    );

    const running = runSession(h.ports);
    await waitTicks(() => resolvers.length >= 2);
    h.stopped = true;
    resolvers[0]?.({ kind: "reply", reply: json(429, {}, "120") });
    await waitTicks(() => h.patches.some((p) => p.outcome?.outcome === "blocked"));
    expect(h.patches.filter((p) => p.outcome?.outcome === "blocked")).toHaveLength(1);
    expect(resolvers).toHaveLength(2);
    h.now += PROGRESS_INTERVAL_MS * 2;
    resolvers[1]?.({ kind: "reply", reply: json(429, {}, "120") });
    await waitTicks(() => h.settled.length > 0);
    await running;

    expect(h.requests).toHaveLength(4);
    expect(h.patches.filter((p) => p.outcome?.outcome === "blocked")).toHaveLength(1);
    expect(h.settled[0]?.result).toMatchObject({
      outcome: "blocked",
      done: 0,
      clipped: 0,
      retryAt: 100_000 + PROGRESS_INTERVAL_MS * 2 + 120_000,
    });
  });

  it("retries blocked outcome persistence in finalizeRun when the mid-drain write-ahead fails", async () => {
    let writeCalls = 0;
    const h = makeHarness(
      {
        maxInFlight: 1,
        writeRunState: async (patch) => {
          writeCalls += 1;
          h.patches.push(patch);
          return writeCalls !== 2;
        },
      },
      {
        list: () => okList([coupon("c1")]),
        clip: () => ({ kind: "reply", reply: json(429, {}, "90") }),
      },
    );
    await runSession(h.ports);
    expect(h.patches.filter((p) => p.outcome?.outcome === "blocked")).toHaveLength(2);
    expect(h.settled[0]?.result).toMatchObject({
      outcome: "blocked",
      retryAt: 100_000 + 90_000,
    });
  });

  it("caps sign-in wait timeouts at SIGNIN_POLL_MS and falls back to remaining time near the deadline", async () => {
    const seenTimeouts: number[] = [];
    const h = makeHarness({
      getTab: async () => ({ url: signinUrl(MARK), status: "loading" }),
      waitForTabUpdate: async (_tabId, timeoutMs): Promise<TabWaitResult> => {
        seenTimeouts.push(timeoutMs);
        if (seenTimeouts.length === 1) {
          h.now += SIGNIN_DEADLINE_MS - 400;
          return { kind: "timeout" };
        }
        return { kind: "tab", tab: { url: READY_URL, status: "complete" } };
      },
    });
    await runSession(h.ports);
    expect(seenTimeouts).toEqual([SIGNIN_POLL_MS, 400]);
    expect(h.settled[0]?.result.outcome).toBe("done");
  });

  it("handles stop during clip drain, storage failure on clipAt/progress, and blocked totals", async () => {
    const stopDrain = makeHarness(
      { maxInFlight: 1 },
      {
        clip: () => {
          stopDrain.stopped = true;
          stopDrain.now += PROGRESS_INTERVAL_MS * 2;
          return okClip();
        },
      },
    );
    await runSession(stopDrain.ports);
    expect(stopDrain.settled[0]?.result).toMatchObject({ outcome: "stopped", done: 1, clipped: 1 });
    expect(stopDrain.patches).toHaveLength(2);

    const failClipAt = makeHarness({ writeRunState: async () => false });
    await runSession(failClipAt.ports);
    expect(failClipAt.settled[0]?.result.outcome).toBe("interrupted");

    let writes = 0;
    const failProgress = makeHarness(
      {
        maxInFlight: 1,
        writeRunState: async () => {
          writes += 1;
          return writes !== 2;
        },
      },
      {
        clip: () => {
          failProgress.now += PROGRESS_INTERVAL_MS;
          return okClip();
        },
      },
    );
    await runSession(failProgress.ports);
    expect(failProgress.settled[0]?.result).toMatchObject({ outcome: "interrupted", done: 1 });

    const blockedTotals = makeHarness(
      {},
      {
        list: () => okList([coupon("c1")]),
        totals: () => ({ kind: "reply", reply: json(403, {}) }),
      },
    );
    await runSession(blockedTotals.ports);
    expect(blockedTotals.settled[0]?.result.outcome).toBe("blocked");
  });
});

describe("runSession sign-in landing, context, pagination, and lifecycle edges", () => {
  it("handles sign-in waits, timeout final poll, deadline expiry, closed tab, offline, refused, and access check", async () => {
    let waits = 0;
    const waitsToReady = makeHarness({
      getTab: async () => ({ url: signinUrl(MARK), status: "loading" }),
      waitForTabUpdate: async (): Promise<TabWaitResult> => {
        waits += 1;
        return waits === 1
          ? { kind: "tab", tab: { url: "https://www.kroger.com/connect-auth", status: "complete" } }
          : { kind: "tab", tab: { url: READY_URL, status: "complete" } };
      },
    });
    await runSession(waitsToReady.ports);
    expect(waitsToReady.settled[0]?.result.outcome).toBe("done");
    expect(waitsToReady.progressTicks).toBeGreaterThanOrEqual(8);

    const deadlineHit = makeHarness({
      trace: undefined,
      getTab: async () => ({ url: signinUrl(MARK), status: "loading" }),
      waitForTabUpdate: async () => {
        deadlineHit.now += SIGNIN_DEADLINE_MS;
        return { kind: "timeout" };
      },
    });
    await runSession(deadlineHit.ports);
    expect(deadlineHit.settled[0]?.result.outcome).toBe("interrupted");

    const deadlineTraced = makeHarness({
      getTab: async () => ({ url: signinUrl(MARK), status: "loading" }),
      waitForTabUpdate: async () => {
        deadlineTraced.now += SIGNIN_DEADLINE_MS;
        return { kind: "timeout" };
      },
    });
    await runSession(deadlineTraced.ports);
    expect(deadlineTraced.trace).toContain("DriverDeadline");

    const closedDuringWait = makeHarness({
      getTab: async () => ({ url: signinUrl(MARK), status: "loading" }),
      waitForTabUpdate: async () => ({ kind: "closed" }),
    });
    await runSession(closedDuringWait.ports);
    expect(closedDuringWait.settled[0]?.result.outcome).toBe("tabClosed");
    expect(closedDuringWait.closedTabs).toEqual([]);
    expect(closedDuringWait.trace).toContain("DriverPoll");

    const stoppedDuringWait = makeHarness({
      getTab: async () => ({ url: signinUrl(MARK), status: "loading" }),
      waitForTabUpdate: async () => ({ kind: "stopped" }),
    });
    await runSession(stoppedDuringWait.ports);
    expect(stoppedDuringWait.settled[0]?.result.outcome).toBe("stopped");
    expect(stoppedDuringWait.trace).toContain("DriverPoll");

    const stoppedBeforeWait = makeHarness({
      getTab: async () => {
        stoppedBeforeWait.stopped = true;
        return { url: signinUrl(MARK), status: "loading" };
      },
    });
    await runSession(stoppedBeforeWait.ports);
    expect(stoppedBeforeWait.settled[0]?.result.outcome).toBe("stopped");
    expect(stoppedBeforeWait.trace).toContain("DriverPoll");

    const stoppedAtReady = makeHarness({
      getTab: async () => {
        stoppedAtReady.stopped = true;
        return { url: READY_URL, status: "complete" };
      },
    });
    await runSession(stoppedAtReady.ports);
    expect(stoppedAtReady.settled[0]?.result.outcome).toBe("stopped");

    const closedOnGet = makeHarness({ getTab: async () => "closed" });
    await runSession(closedOnGet.ports);
    expect(closedOnGet.settled[0]?.result.outcome).toBe("tabClosed");
    expect(closedOnGet.trace).toContain("DriverPoll");

    const offline = makeHarness();
    offline.online = false;
    await runSession(offline.ports);
    expect(offline.settled[0]?.result.outcome).toBe("interrupted");
    expect(offline.trace).toContain("DriverPoll");

    const refusedUrl = makeHarness({
      getTab: async () => ({ url: "https://www.kroger.com/other", status: "complete" }),
    });
    await runSession(refusedUrl.ports);
    expect(refusedUrl.settled[0]?.result.outcome).toBe("blocked");
    expect(refusedUrl.patches.filter((p) => p.outcome?.outcome === "blocked")).toHaveLength(1);

    const refusedUrlRetryWrite = makeHarness({
      getTab: async () => ({ url: "https://www.kroger.com/other", status: "complete" }),
      writeRunState: async (patch) => {
        refusedUrlRetryWrite.patches.push(patch);
        return refusedUrlRetryWrite.patches.length > 1;
      },
    });
    await runSession(refusedUrlRetryWrite.ports);
    expect(refusedUrlRetryWrite.settled[0]?.result.outcome).toBe("blocked");
    expect(
      refusedUrlRetryWrite.patches.filter((p) => p.outcome?.outcome === "blocked"),
    ).toHaveLength(2);

    const blockedOnContext = makeHarness(
      {},
      { pref: () => ({ kind: "reply", reply: json(429, {}, "60") }) },
    );
    await runSession(blockedOnContext.ports);
    expect(blockedOnContext.settled[0]?.result.outcome).toBe("blocked");
    expect(blockedOnContext.patches.filter((p) => p.outcome?.outcome === "blocked")).toHaveLength(
      1,
    );
    expect(blockedOnContext.trace).toContain("DriverContext");

    const blockedOnList = makeHarness(
      {},
      { list: () => ({ kind: "reply", reply: json(403, {}, "60") }) },
    );
    await runSession(blockedOnList.ports);
    expect(blockedOnList.settled[0]?.result.outcome).toBe("blocked");
    expect(blockedOnList.patches.filter((p) => p.outcome?.outcome === "blocked")).toHaveLength(1);
    expect(blockedOnList.trace).toContain("DriverList");

    const blockedOnTotals = makeHarness(
      {},
      {
        list: () => okList([coupon("c1")]),
        totals: () => ({ kind: "reply", reply: json(429, {}, "60") }),
      },
    );
    await runSession(blockedOnTotals.ports);
    expect(blockedOnTotals.settled[0]?.result.outcome).toBe("blocked");
    const totalsBlockedPatches = blockedOnTotals.patches.filter(
      (p) => p.outcome?.outcome === "blocked",
    );
    expect(totalsBlockedPatches).toHaveLength(1);
    expect(totalsBlockedPatches[0]?.outcome?.retryAt).toBe(blockedOnTotals.now + 60_000);
    expect(blockedOnTotals.trace).toContain("DriverTotals");

    const needsSignIn = makeHarness({ getTab: async () => ({ status: "complete" }) });
    await runSession(needsSignIn.ports);
    expect(needsSignIn.settled[0]?.result.outcome).toBe("needsSignIn");
    expect(needsSignIn.trace).toContain("DriverAccess");
    expect(needsSignIn.progressTicks).toBe(6);

    const noAccess = makeHarness({
      trace: undefined,
      getTab: async () => ({ status: "complete" }),
    });
    noAccess.hostAccess = false;
    await runSession(noAccess.ports);
    expect(noAccess.settled[0]?.result.outcome).toBe("interrupted");
  });

  it("handles signinLoaded probe outcomes accurately", async () => {
    const cases: ReadonlyArray<readonly [ProbeResult, string]> = [
      [{ kind: "tabGone" }, "tabClosed"],
      [{ kind: "errorPage" }, "interrupted"],
      [{ kind: "failed" }, "interrupted"],
      [{ kind: "url", url: signinUrl(MARK) }, "blocked"],
    ];
    for (const [probeResult, expectedOutcome] of cases) {
      const h = makeHarness({
        getTab: async () => ({ url: signinUrl(MARK), status: "complete" }),
        probe: async () => probeResult,
      });
      await runSession(h.ports);
      expect(h.settled[0]?.result.outcome).toBe(expectedOutcome);
      expect(h.trace).toContain("DriverProbe");
      const expectedTicks =
        expectedOutcome === "tabClosed" ? 5 : expectedOutcome === "blocked" ? 7 : 6;
      expect(h.progressTicks).toBe(expectedTicks);
    }

    const probeMovedAndStopped = makeHarness({
      getTab: async () => ({ url: signinUrl(MARK), status: "complete" }),
      probe: async () => {
        probeMovedAndStopped.stopped = true;
        return { kind: "url", url: READY_URL };
      },
    });
    await runSession(probeMovedAndStopped.ports);
    expect(probeMovedAndStopped.settled[0]?.result.outcome).toBe("stopped");

    const probeMovedAndWaits = makeHarness({
      getTab: async () => ({ url: signinUrl(MARK), status: "complete" }),
      probe: async () => ({ kind: "url", url: "https://www.kroger.com/connect-auth" }),
      waitForTabUpdate: async () => ({ kind: "tab", tab: { url: READY_URL, status: "complete" } }),
    });
    await runSession(probeMovedAndWaits.ports);
    expect(probeMovedAndWaits.settled[0]?.result.outcome).toBe("done");
  });

  it("retries empty-200 preferences once and handles multi-page lists", async () => {
    let prefCalls = 0;
    const retryPref = makeHarness(
      {},
      {
        pref: () => {
          prefCalls += 1;
          return prefCalls === 1 ? { kind: "reply", reply: json(200, { data: {} }) } : okPref();
        },
        list: (req) =>
          req.path.includes("page.offset=1")
            ? okList([coupon("p2")], false)
            : okList([coupon("p1")], true),
      },
    );
    await runSession(retryPref.ports);
    expect(prefCalls).toBe(2);
    expect(retryPref.requests.filter((r) => r.path.includes("page.offset=1"))).toHaveLength(1);
    expect(retryPref.settled[0]?.result).toMatchObject({ outcome: "done", clipped: 2 });
  });

  it("handles context/list halts, stops, and pagination limits", async () => {
    const cases: ReadonlyArray<readonly [Routes, string]> = [
      [{ pref: () => ({ kind: "reply", reply: json(200, { data: {} }) }) }, "noContext"],
      [{ pref: () => ({ kind: "failed", cause: "network" }) }, "interrupted"],
      [{ pref: () => ({ kind: "signedOut" }) }, "needsSignIn"],
      [{ pref: () => ({ kind: "failed", cause: "tabGone" }) }, "tabClosed"],
      [{ pref: () => ({ kind: "failed", cause: "badShape" }) }, "outdated"],
      [{ pref: () => ({ kind: "reply", reply: json(401, {}) }) }, "needsSignIn"],
      [{ list: () => ({ kind: "signedOut" }) }, "needsSignIn"],
      [{ list: () => ({ kind: "reply", reply: json(500, {}) }) }, "failing"],
      [{ list: () => okList([], true) }, "outdated"],
      [
        {
          list: () =>
            okList(
              Array.from({ length: MAX_LIST_COUPONS + 1 }, (_, i) => coupon(`h${String(i)}`)),
              false,
            ),
        },
        "outdated",
      ],
    ];
    for (const [routes, expected] of cases) {
      const h = makeHarness({}, routes);
      await runSession(h.ports);
      expect(h.settled[0]?.result.outcome).toBe(expected);
      expect(h.trace).toContain("DriverContext");
      if (routes.list !== undefined) {
        expect(h.trace).toContain("DriverList");
      }
      if (expected === "noContext") {
        expect(h.requests).toHaveLength(2);
      }
    }

    const exactLimit = makeHarness(
      {},
      {
        list: () =>
          okList(
            Array.from({ length: MAX_LIST_COUPONS }, (_, i) =>
              coupon(`e${String(i)}`, { addedToCard: true }),
            ),
            false,
          ),
      },
    );
    await runSession(exactLimit.ports);
    expect(exactLimit.settled[0]?.result.outcome).toBe("nothingToClip");

    const contextStop = makeHarness(
      {},
      {
        pref: () => {
          contextStop.stopped = true;
          return okPref();
        },
      },
    );
    await runSession(contextStop.ports);
    expect(contextStop.settled[0]?.result.outcome).toBe("stopped");

    const listStop = makeHarness(
      {},
      {
        list: () => {
          listStop.stopped = true;
          return okList([coupon("c1")]);
        },
      },
    );
    await runSession(listStop.ports);
    expect(listStop.settled[0]?.result.outcome).toBe("stopped");
  });

  it("handles record failure, keepTabAwake failures, openTab rejection, close/settle failure, and abandonment", async () => {
    const armFail = makeHarness({ recordRun: async () => "armFailed" });
    await runSession(armFail.ports);
    expect(armFail.settled).toEqual([]);
    expect(armFail.clearedAlarm).toBe(1);
    expect(armFail.trace).toEqual([]);

    const recordFail = makeHarness({ recordRun: async () => "recordFailed" });
    await runSession(recordFail.ports);
    expect(recordFail.settled).toEqual([]);
    expect(recordFail.clearedAlarm).toBe(1);
    expect(recordFail.trace).toEqual(["DriverRecord", "DriverClear"]);

    const recordFailNoClear = makeHarness({
      recordRun: async () => "recordFailed",
      clearAlarmIfIdle: async () => false,
    });
    await runSession(recordFailNoClear.ports);
    expect(recordFailNoClear.trace).toEqual(["DriverRecord"]);

    const stoppedBeforeOpen = makeHarness();
    stoppedBeforeOpen.stopped = true;
    await runSession(stoppedBeforeOpen.ports);
    expect(stoppedBeforeOpen.settled[0]?.result.outcome).toBe("stopped");
    expect(stoppedBeforeOpen.closedTabs).toEqual([]);

    const stoppedAfterOpen = makeHarness({
      openTab: async () => {
        stoppedAfterOpen.stopped = true;
        return TAB;
      },
    });
    await runSession(stoppedAfterOpen.ports);
    expect(stoppedAfterOpen.settled[0]?.result.outcome).toBe("stopped");
    expect(stoppedAfterOpen.closedTabs).toEqual([TAB]);
    expect(stoppedAfterOpen.trace).not.toContain("DriverKeep");

    const keepClosed = makeHarness({ keepTabAwake: async () => "closed" });
    await runSession(keepClosed.ports);
    expect(keepClosed.settled[0]?.result.outcome).toBe("tabClosed");

    const keepFailed = makeHarness({ keepTabAwake: async () => "failed" });
    await runSession(keepFailed.ports);
    expect(keepFailed.settled[0]?.result.outcome).toBe("interrupted");

    const stoppedAfterKeep = makeHarness({
      keepTabAwake: async () => {
        stoppedAfterKeep.stopped = true;
        return "ok";
      },
    });
    await runSession(stoppedAfterKeep.ports);
    expect(stoppedAfterKeep.settled[0]?.result.outcome).toBe("stopped");
    expect(stoppedAfterKeep.trace).not.toContain("DriverPoll");

    const openThrows = makeHarness({
      openTab: async () => {
        throw new Error("window gone");
      },
    });
    await runSession(openThrows.ports);
    expect(openThrows.settled[0]?.result.outcome).toBe("interrupted");
    expect(openThrows.trace).toContain("DriverOpen");

    const unexpectedThrow = makeHarness({
      keepTabAwake: async () => {
        throw new Error("unexpected");
      },
    });
    await runSession(unexpectedThrow.ports);
    expect(unexpectedThrow.settled[0]?.result.outcome).toBe("interrupted");

    const closeFails = makeHarness({ closeTab: async () => false });
    await runSession(closeFails.ports);
    expect(closeFails.settled[0]?.closeFailed).toBe(true);
    expect(closeFails.clearedAlarm).toBe(0);

    const settleFails = makeHarness({ settle: async () => false });
    await runSession(settleFails.ports);
    expect(settleFails.clearedAlarm).toBe(0);

    const clearAlarmFails = makeHarness({ clearAlarmIfIdle: async () => false });
    await runSession(clearAlarmFails.ports);
    expect(clearAlarmFails.trace).not.toContain("DriverClear");

    const abandonRunners: Array<
      readonly [(h: Harness) => [Partial<RunPorts>, Routes], (h: Harness) => void]
    > = [
      [
        (h) => [
          {
            recordRun: async () => {
              h.abandoned = true;
              return "ok";
            },
          },
          {},
        ],
        (h) => expect(h.trace).toEqual([]),
      ],
      [
        (h) => [
          {
            openTab: async () => {
              h.abandoned = true;
              throw new Error("abandoned open");
            },
          },
          {},
        ],
        (h) => expect(h.trace).toEqual(["DriverRecord"]),
      ],
      [
        (h) => [
          {
            openTab: async () => {
              h.abandoned = true;
              return TAB;
            },
          },
          {},
        ],
        (h) => expect(h.trace).toEqual(["DriverRecord", "DriverOpen"]),
      ],
      [
        (h) => [
          {
            keepTabAwake: async () => {
              h.abandoned = true;
              return "ok";
            },
          },
          {},
        ],
        (h) => expect(h.trace).toEqual(["DriverRecord", "DriverOpen", "DriverKeep"]),
      ],
      [
        (h) => [
          {
            getTab: async () => {
              h.abandoned = true;
              return { url: READY_URL, status: "complete" };
            },
          },
          {},
        ],
        (h) => expect(h.trace).not.toContain("DriverPoll"),
      ],
      [
        (h) => [
          {
            getTab: async () => ({ status: "complete" }),
            hasHostAccess: async () => {
              h.abandoned = true;
              return true;
            },
          },
          {},
        ],
        (h) => expect(h.trace).not.toContain("DriverDecide"),
      ],
      [
        (h) => [
          {
            getTab: async () => ({ url: signinUrl(MARK), status: "complete" }),
            probe: async () => {
              h.abandoned = true;
              return { kind: "url", url: READY_URL };
            },
          },
          {},
        ],
        (h) => {
          expect(h.trace).not.toContain("DriverProbe");
          expect(h.trace).not.toContain("DriverContext");
        },
      ],
      [
        (h) => [
          {},
          {
            pref: () => {
              h.abandoned = true;
              return okPref();
            },
          },
        ],
        (h) => {
          expect(h.requests).toHaveLength(1);
          expect(h.trace).not.toContain("DriverContext");
        },
      ],
      [
        (h) => [
          {},
          {
            list: () => {
              h.abandoned = true;
              return okList([coupon("c1")]);
            },
          },
        ],
        (h) => {
          expect(h.requests).toHaveLength(2);
          expect(h.trace).not.toContain("DriverList");
        },
      ],
      [
        (h) => [
          {},
          {
            clip: () => {
              h.abandoned = true;
              return okClip();
            },
          },
        ],
        (h) => expect(h.trace).not.toContain("DriverReceiveClip"),
      ],
      [
        (h) => [
          {},
          {
            totals: () => {
              h.abandoned = true;
              return okTotals();
            },
          },
        ],
        (h) => {
          expect(h.trace).not.toContain("DriverTotals");
          expect(h.trace).not.toContain("DriverDecide");
        },
      ],
      [
        (h) => [
          {
            closeTab: async () => {
              h.abandoned = true;
              return true;
            },
          },
          {},
        ],
        (h) => expect(h.trace).not.toContain("DriverSettle"),
      ],
    ];
    for (const [build, verify] of abandonRunners) {
      const h = makeHarness();
      const [overrides, routes] = build(h);
      Object.assign(h.ports, { ...overrides, send: routeOf(h.requests, routes) });
      await runSession(h.ports);
      expect(h.settled).toEqual([]);
      expect(h.clearedAlarm).toBe(0);
      verify(h);
    }
  });
});
