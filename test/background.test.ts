import { afterEach, describe, expect, it, vi } from "vitest";
import { ALARM_NAME, STORAGE_KEY } from "../src/worker.ts";

const POPUP_URL = "chrome-extension://test-id/popup.html";

const flush = async () => {
  for (let i = 0; i < 60; i += 1) {
    await Promise.resolve();
  }
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("background.ts MV3 service worker wiring", () => {
  it("registers top-level listeners, sets TRUSTED_CONTEXTS, and wires chrome + clock + crypto APIs", async () => {
    let onInstalled: (() => void) | undefined;
    let onAlarm: ((alarm: { name: string }) => void) | undefined;
    let onMessage:
      | ((
          payload: unknown,
          sender: { url?: string },
          sendResponse: (reply: unknown) => void,
        ) => boolean)
      | undefined;

    const stored = new Map<string, unknown>();
    const accessArgs: unknown[] = [];
    let alarmsCreated = 0;
    let alarmsCleared = 0;
    let tabCreateCount = 0;
    let clearedTimers = 0;
    let perfNowCalls = 0;
    let scheduledCb: (() => void) | undefined;

    const fakeChrome = {
      runtime: {
        getURL: (path: string) => `chrome-extension://test-id/${path}`,
        onInstalled: {
          addListener: (fn: () => void) => {
            onInstalled = fn;
          },
        },
        onMessage: {
          addListener: (
            fn: (
              payload: unknown,
              sender: { url?: string },
              sendResponse: (reply: unknown) => void,
            ) => boolean,
          ) => {
            onMessage = fn;
          },
        },
      },
      storage: {
        local: {
          setAccessLevel: async (arg: unknown) => {
            accessArgs.push(arg);
            if (accessArgs.length === 1) {
              throw new Error("transient access level error");
            }
          },
          get: async (key: string) => (stored.has(key) ? { [key]: stored.get(key) } : {}),
          set: async (items: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(items)) {
              stored.set(k, v);
            }
          },
        },
      },
      alarms: {
        create: async () => {
          alarmsCreated += 1;
        },
        clear: async () => {
          alarmsCleared += 1;
          return true;
        },
        onAlarm: {
          addListener: (fn: (alarm: { name: string }) => void) => {
            onAlarm = fn;
          },
        },
      },
      tabs: {
        create: async () => {
          tabCreateCount += 1;
          return { id: 10, url: "https://www.kroger.com/signin", status: "loading" };
        },
        update: async () => ({}),
        get: async () => ({ id: 10, url: "https://www.kroger.com/signin", status: "loading" }),
        remove: async () => undefined,
        query: async () => [],
        onUpdated: { addListener: () => undefined, removeListener: () => undefined },
        onRemoved: { addListener: () => undefined, removeListener: () => undefined },
      },
      permissions: {
        contains: async () => true,
      },
      scripting: {
        executeScript: async () => [],
      },
      action: {
        setBadgeText: async () => undefined,
        setBadgeBackgroundColor: async () => undefined,
      },
    };

    vi.stubGlobal("chrome", fakeChrome);
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("performance", {
      now: () => {
        perfNowCalls += 1;
        return 50_000;
      },
    });
    vi.stubGlobal("crypto", { randomUUID: () => "11111111-1111-4111-8111-111111111111" });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_765_200_000_000);
    vi.stubGlobal("setTimeout", (fn: () => void) => {
      scheduledCb = fn;
      return 42;
    });
    vi.stubGlobal("clearTimeout", () => {
      clearedTimers += 1;
    });

    await import("../src/background.ts");
    await flush();

    expect(accessArgs).toEqual([{ accessLevel: "TRUSTED_CONTEXTS" }]);
    expect(onInstalled).toBeDefined();
    expect(onAlarm).toBeDefined();
    expect(onMessage).toBeDefined();

    onInstalled?.();
    await flush();
    expect(accessArgs).toEqual([
      { accessLevel: "TRUSTED_CONTEXTS" },
      { accessLevel: "TRUSTED_CONTEXTS" },
    ]);
    expect(alarmsCreated).toBe(1);
    expect(alarmsCleared).toBe(1);

    onAlarm?.({ name: ALARM_NAME });
    await flush();
    expect(alarmsCleared).toBe(2);

    const badReplies: unknown[] = [];
    expect(
      onMessage?.({ type: "hello" }, { url: "https://evil.example/" }, (r) => badReplies.push(r)),
    ).toBe(false);
    expect(onMessage?.({ type: "bad" }, { url: POPUP_URL }, (r) => badReplies.push(r))).toBe(false);
    expect(badReplies).toEqual([]);

    const helloReplies: unknown[] = [];
    expect(onMessage?.({ type: "hello" }, { url: POPUP_URL }, (r) => helloReplies.push(r))).toBe(
      true,
    );
    await flush();
    expect(helloReplies).toEqual([
      { state: { schema: 1, run: null, last: null, sweep: [], resweep: [] } },
    ]);

    const clipReplies: unknown[] = [];
    expect(
      onMessage?.({ type: "clip", windowId: 1 }, { url: POPUP_URL }, (r) => clipReplies.push(r)),
    ).toBe(true);
    await flush();
    expect(clipReplies).toEqual([{ started: true }]);
    expect(tabCreateCount).toBe(1);
    expect(perfNowCalls).toBeGreaterThanOrEqual(1);
    expect(stored.get(STORAGE_KEY)).toMatchObject({
      schema: 1,
      run: {
        mark: "cc-11111111-1111-4111-8111-111111111111",
        startedAt: 1_765_200_000_000,
      },
    });
    expect(scheduledCb).toBeDefined();

    const stopReplies: unknown[] = [];
    expect(onMessage?.({ type: "stop" }, { url: POPUP_URL }, (r) => stopReplies.push(r))).toBe(
      true,
    );
    await flush();
    expect(stopReplies).toEqual([{ ok: true }]);
    expect(clearedTimers).toBeGreaterThanOrEqual(1);
    nowSpy.mockRestore();
  });
});
