import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Browser,
  type BrowserContext,
  test as base,
  type CDPSession,
  chromium,
  expect,
  type Page,
} from "@playwright/test";
import { at, isObject } from "../../src/shape.ts";
import {
  createFakeKroger,
  type FakeHttpResponse,
  type FakeKrogerController,
  type KrogerScenario,
  makeCoupons,
} from "./fake-kroger.ts";

interface ExtensionSnapshot {
  readonly alarmNames: readonly string[];
  readonly storageBytes: number;
  readonly rawState: unknown;
}

export interface ActionPopupMetrics {
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly clientWidth: number;
  readonly clientHeight: number;
  readonly scrollWidth: number;
  readonly scrollHeight: number;
  readonly heading: string;
}

interface ActionPopupSession {
  readonly setState: (state: unknown) => Promise<void>;
  readonly setOffline: (offline: boolean) => Promise<void>;
  readonly waitForHeading: (expected: string | RegExp) => Promise<ActionPopupMetrics>;
  readonly close: () => Promise<void>;
}

export interface ExtensionSession {
  readonly context: BrowserContext;
  readonly extensionId: string;
  readonly kroger: FakeKrogerController;
  readonly errors: string[];
  readonly openPopup: () => Promise<Page>;
  readonly openActionPopup: () => Promise<ActionPopupSession>;
  readonly readSnapshot: (popup: Page) => Promise<ExtensionSnapshot>;
  readonly webTabUrls: () => Promise<string[]>;
  readonly workerOrigin: () => Promise<number>;
  readonly stopServiceWorker: () => Promise<void>;
  readonly measureWorkerHeap: () => Promise<number>;
  readonly measurePageHeap: (page: Page) => Promise<number>;
  readonly close: () => Promise<void>;
}

interface ExtensionFixture {
  readonly launch: (scenario?: Partial<KrogerScenario>) => Promise<ExtensionSession>;
}

interface RawCdpClient {
  readonly send: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string,
  ) => Promise<unknown>;
  readonly onEvent: (
    method: string,
    handler: (params: unknown, sessionId?: string) => void,
  ) => void;
  readonly close: () => void;
}

export const USER_KROGER_URL = "https://www.kroger.com/savings/cl/coupons/";
export const OLD_MARK_URL =
  "https://www.kroger.com/savings/cl/coupons/#cc-00000000-0000-4000-8000-000000000000";

const DIST_DIR = resolve("dist");

export const withDeadline = async <T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${String(ms)}ms`));
        }, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};

const readWsEndpoint = (proc: ChildProcess): Promise<string> =>
  new Promise((resolveUrl, rejectUrl) => {
    let buffer = "";
    const finish = (cb: () => void) => {
      clearTimeout(timer);
      proc.stderr?.off("data", onChunk);
      proc.off("exit", onExit);
      proc.off("error", onError);
      cb();
    };
    const timer = setTimeout(() => {
      finish(() => {
        rejectUrl(new Error(`Chromium did not emit DevTools ws URL within 20s:\n${buffer}`));
      });
    }, 20_000);
    const onChunk = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buffer);
      const matched = match?.[1];
      if (matched !== undefined) {
        finish(() => {
          resolveUrl(matched);
        });
      }
    };
    const onExit = (code: number | null) => {
      finish(() => {
        rejectUrl(new Error(`Chromium exited early (${String(code)}):\n${buffer}`));
      });
    };
    const onError = (err: Error) => {
      finish(() => {
        rejectUrl(new Error(`Chromium failed to spawn: ${err.message}`));
      });
    };
    proc.stderr?.on("data", onChunk);
    proc.once("exit", onExit);
    proc.once("error", onError);
  });

const unpackedExtensionId = (dir: string): string => {
  const hex = createHash("sha256").update(realpathSync(dir)).digest("hex").slice(0, 32);
  return [...hex].map((ch) => String.fromCharCode(97 + Number.parseInt(ch, 16))).join("");
};

const connectRawCdp = async (wsUrl: string): Promise<RawCdpClient> => {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.addEventListener("open", () => resolveOpen(), { once: true });
    ws.addEventListener("error", () => rejectOpen(new Error("raw CDP websocket error")), {
      once: true,
    });
  });

  let nextId = 1;
  const pending = new Map<
    number,
    { readonly resolve: (val: unknown) => void; readonly reject: (err: Error) => void }
  >();
  const listeners = new Map<string, Array<(params: unknown, sessionId?: string) => void>>();

  const resolvePending = (id: number, parsed: unknown) => {
    const waiter = pending.get(id);
    if (waiter === undefined) {
      return;
    }
    pending.delete(id);
    const err = at(parsed, "error");
    if (isObject(err)) {
      waiter.reject(new Error(String(at(err, "message") ?? "CDP error")));
      return;
    }
    waiter.resolve(at(parsed, "result"));
  };

  ws.addEventListener("message", (event) => {
    const parsed: unknown = JSON.parse(typeof event.data === "string" ? event.data : "");
    const id = at(parsed, "id");
    if (typeof id === "number") {
      resolvePending(id, parsed);
      return;
    }
    const method = at(parsed, "method");
    if (typeof method !== "string") {
      return;
    }
    const sessionRaw = at(parsed, "sessionId");
    const sessionId = typeof sessionRaw === "string" ? sessionRaw : undefined;
    for (const handler of listeners.get(method) ?? []) {
      handler(at(parsed, "params"), sessionId);
    }
  });

  const send: RawCdpClient["send"] = (method, params = {}, sessionId) =>
    new Promise((resolveMsg, rejectMsg) => {
      if (ws.readyState !== WebSocket.OPEN) {
        rejectMsg(new Error("CDP websocket closed"));
        return;
      }
      const id = nextId;
      nextId += 1;
      pending.set(id, { resolve: resolveMsg, reject: rejectMsg });
      const payload =
        sessionId === undefined ? { id, method, params } : { id, sessionId, method, params };
      ws.send(JSON.stringify(payload));
    });

  const onEvent: RawCdpClient["onEvent"] = (method, handler) => {
    const existing = listeners.get(method) ?? [];
    existing.push(handler);
    listeners.set(method, existing);
  };

  const close = () => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error("CDP websocket closed"));
    }
    pending.clear();
    ws.close();
  };

  return { send, onEvent, close };
};

const toStringRecord = (value: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (!isObject(value)) {
    return out;
  }
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") {
      out[k] = v;
    }
  }
  return out;
};

const replyToFetch = async (
  rawCdp: RawCdpClient,
  requestId: string,
  response: FakeHttpResponse,
): Promise<void> => {
  if (response.kind === "fail") {
    await rawCdp
      .send("Fetch.failRequest", { requestId, errorReason: response.reason })
      .catch(() => undefined);
    return;
  }
  const responseHeaders = Object.entries(response.headers).map(([name, value]) => ({
    name,
    value,
  }));
  await rawCdp
    .send("Fetch.fulfillRequest", {
      requestId,
      responseCode: response.status,
      responseHeaders,
      body: Buffer.from(response.body, "utf8").toString("base64"),
    })
    .catch(() => undefined);
};

const attachFakeKroger = async (
  rawCdp: RawCdpClient,
  kroger: FakeKrogerController,
): Promise<void> => {
  rawCdp.onEvent("Fetch.requestPaused", (params) => {
    const requestId = at(params, "requestId");
    const request = at(params, "request");
    const method = at(request, "method");
    const url = at(request, "url");
    if (typeof requestId !== "string" || typeof method !== "string" || typeof url !== "string") {
      return;
    }
    const postDataRaw = at(request, "postData");
    const postData = typeof postDataRaw === "string" ? postDataRaw : undefined;
    const headers = toStringRecord(at(request, "headers"));
    void kroger
      .handleRequest({ method, url, headers, postData })
      .then((response) => replyToFetch(rawCdp, requestId, response))
      .catch(() =>
        rawCdp
          .send("Fetch.failRequest", { requestId, errorReason: "Failed" })
          .catch(() => undefined),
      );
  });
  await rawCdp.send("Fetch.enable", {
    patterns: [{ urlPattern: "https://*" }, { urlPattern: "http://*" }],
  });
};

const findExtensionTargetId = async (cdp: CDPSession, extensionId: string): Promise<string> => {
  const expectedUrl = `chrome-extension://${extensionId}/background.js`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const response = await cdp.send("Target.getTargets");
    for (const info of response.targetInfos) {
      if (info.type === "service_worker" && info.url === expectedUrl) {
        return info.targetId;
      }
    }
    await new Promise((r) => {
      setTimeout(r, 100);
    });
  }
  throw new Error(`Extension service worker ${expectedUrl} did not register within 15s`);
};

const isWebUrl = (url: string): boolean =>
  !url.startsWith("chrome-extension://") && !url.startsWith("chrome://");

interface ErrorWatcher {
  readonly watchSession: (sessionId: string) => Promise<void>;
  readonly unwatchSession: (sessionId: string) => void;
}

const watchExtensionErrors = async (
  rawCdp: RawCdpClient,
  extensionId: string,
  errors: string[],
): Promise<ErrorWatcher> => {
  const expectedUrl = `chrome-extension://${extensionId}/background.js`;
  const watchedSessions = new Set<string>();

  const watchSession = async (sessionId: string): Promise<void> => {
    watchedSessions.add(sessionId);
    await rawCdp.send("Runtime.enable", {}, sessionId);
  };

  const unwatchSession = (sessionId: string) => {
    watchedSessions.delete(sessionId);
  };

  const attachTarget = (targetId: string) => {
    void rawCdp
      .send("Target.attachToTarget", { targetId, flatten: true })
      .then((attached) => {
        const sessionId = at(attached, "sessionId");
        if (typeof sessionId !== "string") {
          return;
        }
        return watchSession(sessionId);
      })
      .catch(() => undefined);
  };

  rawCdp.onEvent("Runtime.exceptionThrown", (params, sessionId) => {
    if (sessionId === undefined || !watchedSessions.has(sessionId)) {
      return;
    }
    const details = at(params, "exceptionDetails");
    const description = at(details, "exception", "description");
    const text = at(details, "text");
    const message =
      typeof description === "string" ? description : typeof text === "string" ? text : "unknown";
    errors.push(`extension exception: ${message}`);
  });

  rawCdp.onEvent("Runtime.consoleAPICalled", (params, sessionId) => {
    if (sessionId === undefined || !watchedSessions.has(sessionId)) {
      return;
    }
    if (at(params, "type") !== "error") {
      return;
    }
    const args = at(params, "args");
    const parts = Array.isArray(args)
      ? args.map((item) => String(at(item, "value") ?? at(item, "description") ?? "error"))
      : ["error"];
    errors.push(`extension console.error: ${parts.join(" ")}`);
  });

  rawCdp.onEvent("Target.targetCreated", (params) => {
    const info = at(params, "targetInfo");
    if (at(info, "type") === "service_worker" && at(info, "url") === expectedUrl) {
      const targetId = at(info, "targetId");
      if (typeof targetId === "string") {
        attachTarget(targetId);
      }
    }
  });

  await rawCdp.send("Target.setDiscoverTargets", { discover: true });
  return { watchSession, unwatchSession };
};

const runWorkerCommands = async (
  rawCdp: RawCdpClient,
  targetId: string,
  commands: ReadonlyArray<readonly [string, Record<string, unknown>?]>,
): Promise<unknown> => {
  const attached = await rawCdp.send("Target.attachToTarget", { targetId, flatten: true });
  const sessionId = at(attached, "sessionId");
  if (typeof sessionId !== "string") {
    throw new Error("Failed to attach flattened CDP session to worker");
  }
  try {
    let lastResult: unknown;
    for (const [method, params] of commands) {
      lastResult = await rawCdp.send(method, params ?? {}, sessionId);
    }
    return lastResult;
  } finally {
    await rawCdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
  }
};

const evalCdpValue = async (
  rawCdp: RawCdpClient,
  sessionId: string,
  expression: string,
  options: { readonly awaitPromise?: boolean; readonly userGesture?: boolean } = {},
): Promise<unknown> => {
  const response = await rawCdp.send(
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
      awaitPromise: options.awaitPromise ?? false,
      userGesture: options.userGesture ?? false,
    },
    sessionId,
  );
  const exception = at(response, "exceptionDetails");
  if (exception !== undefined) {
    const desc = at(exception, "exception", "description") ?? at(exception, "text") ?? "CDP error";
    throw new Error(String(desc));
  }
  return at(response, "result", "value");
};

const findNormalWindowId = async (rawCdp: RawCdpClient, swSessionId: string): Promise<number> => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const id = await evalCdpValue(
      rawCdp,
      swSessionId,
      'chrome.windows.getAll({ populate: true }).then((ws) => ws.find((w) => w.type === "normal")?.id ?? null)',
      { awaitPromise: true },
    );
    if (typeof id === "number") {
      return id;
    }
    await new Promise((r) => {
      setTimeout(r, 100);
    });
  }
  throw new Error("No normal browser window found for chrome.action.openPopup");
};

const waitForNewPopupTarget = async (
  cdp: CDPSession,
  popupUrl: string,
  existingIds: ReadonlySet<string>,
): Promise<string> => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const response = await cdp.send("Target.getTargets");
    for (const info of response.targetInfos) {
      if (info.url === popupUrl && !existingIds.has(info.targetId)) {
        return info.targetId;
      }
    }
    await new Promise((r) => {
      setTimeout(r, 50);
    });
  }
  throw new Error(`Toolbar action popup ${popupUrl} did not open within 5s`);
};

const readNumberField = (obj: unknown, key: string): number | undefined => {
  const value = at(obj, key);
  return typeof value === "number" ? value : undefined;
};

const parseActionPopupMetrics = (raw: unknown): ActionPopupMetrics | undefined => {
  const innerWidth = readNumberField(raw, "innerWidth");
  const innerHeight = readNumberField(raw, "innerHeight");
  const clientWidth = readNumberField(raw, "clientWidth");
  const clientHeight = readNumberField(raw, "clientHeight");
  const scrollWidth = readNumberField(raw, "scrollWidth");
  const scrollHeight = readNumberField(raw, "scrollHeight");
  const heading = at(raw, "heading");
  if (
    innerWidth === undefined ||
    innerHeight === undefined ||
    clientWidth === undefined ||
    clientHeight === undefined ||
    scrollWidth === undefined ||
    scrollHeight === undefined ||
    typeof heading !== "string"
  ) {
    return undefined;
  }
  return {
    innerWidth,
    innerHeight,
    clientWidth,
    clientHeight,
    scrollWidth,
    scrollHeight,
    heading,
  };
};

const sameActionPopupMetrics = (a: ActionPopupMetrics, b: ActionPopupMetrics): boolean =>
  a.innerWidth === b.innerWidth &&
  a.innerHeight === b.innerHeight &&
  a.clientWidth === b.clientWidth &&
  a.clientHeight === b.clientHeight &&
  a.scrollWidth === b.scrollWidth &&
  a.scrollHeight === b.scrollHeight &&
  a.heading === b.heading;

const headingMatches = (heading: string, expected: string | RegExp): boolean =>
  typeof expected === "string" ? heading === expected : expected.test(heading);

const POPUP_METRICS_EXPR = `(() => {
  const de = document.documentElement;
  const h1 = document.querySelector("h1");
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    clientWidth: de.clientWidth,
    clientHeight: de.clientHeight,
    scrollWidth: de.scrollWidth,
    scrollHeight: de.scrollHeight,
    heading: h1 ? (h1.textContent ?? "").trim() : "",
  };
})()`;

const createActionPopupSession = async (
  cdp: CDPSession,
  rawCdp: RawCdpClient,
  extensionId: string,
  errorWatcher: ErrorWatcher,
): Promise<ActionPopupSession> => {
  const popupUrl = `chrome-extension://${extensionId}/popup.html`;
  const before = await cdp.send("Target.getTargets");
  const existingIds = new Set(
    before.targetInfos.filter((info) => info.url === popupUrl).map((info) => info.targetId),
  );
  const swTargetId = await findExtensionTargetId(cdp, extensionId);
  const swAttached = await rawCdp.send("Target.attachToTarget", {
    targetId: swTargetId,
    flatten: true,
  });
  const swSessionId = at(swAttached, "sessionId");
  if (typeof swSessionId !== "string") {
    throw new Error("Failed to attach flattened CDP session to worker");
  }
  try {
    const windowId = await findNormalWindowId(rawCdp, swSessionId);
    await evalCdpValue(
      rawCdp,
      swSessionId,
      `chrome.action.openPopup({ windowId: ${String(windowId)} })`,
      { awaitPromise: true, userGesture: true },
    );
  } finally {
    await rawCdp.send("Target.detachFromTarget", { sessionId: swSessionId }).catch(() => undefined);
  }
  const targetId = await waitForNewPopupTarget(cdp, popupUrl, existingIds);
  const attached = await rawCdp.send("Target.attachToTarget", { targetId, flatten: true });
  const sessionId = at(attached, "sessionId");
  if (typeof sessionId !== "string") {
    throw new Error("Failed to attach flattened CDP session to toolbar action popup");
  }
  await errorWatcher.watchSession(sessionId);
  const readMetrics = async (): Promise<ActionPopupMetrics> => {
    const raw = await evalCdpValue(rawCdp, sessionId, POPUP_METRICS_EXPR);
    const parsed = parseActionPopupMetrics(raw);
    if (parsed === undefined) {
      throw new Error("Malformed metrics from toolbar action popup");
    }
    return parsed;
  };
  return {
    setState: async (state: unknown) => {
      await evalCdpValue(
        rawCdp,
        sessionId,
        `chrome.storage.local.set({ state: ${JSON.stringify(state)} })`,
        { awaitPromise: true },
      );
    },
    setOffline: async (offline: boolean) => {
      await rawCdp.send("Network.enable", {}, sessionId);
      await rawCdp.send(
        "Network.emulateNetworkConditions",
        { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
        sessionId,
      );
    },
    waitForHeading: async (expected: string | RegExp) => {
      const deadline = Date.now() + 5_000;
      let previous: ActionPopupMetrics | null = null;
      while (Date.now() < deadline) {
        const current = await readMetrics();
        if (headingMatches(current.heading, expected)) {
          if (previous !== null && sameActionPopupMetrics(previous, current)) {
            return current;
          }
          previous = current;
        } else {
          previous = null;
        }
        await new Promise((r) => {
          setTimeout(r, 60);
        });
      }
      throw new Error(`Toolbar action popup did not settle on heading ${String(expected)}`);
    },
    close: async () => {
      errorWatcher.unwatchSession(sessionId);
      await rawCdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
      await cdp.send("Target.closeTarget", { targetId }).catch(() => undefined);
    },
  };
};

const buildLaunchArgs = (userDataDir: string): string[] => {
  const args = [
    "--headless=new",
    `--disable-extensions-except=${DIST_DIR}`,
    `--load-extension=${DIST_DIR}`,
    `--user-data-dir=${userDataDir}`,
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--use-mock-keychain",
    "--password-store=basic",
    "--host-resolver-rules=MAP * ~NOTFOUND",
  ];
  if (process.platform === "linux" && process.env.CI === "true") {
    args.push("--no-sandbox");
  }
  return args;
};

const launchExtension = async (
  initialScenario: Partial<KrogerScenario>,
  registerClose: (fn: () => Promise<void>) => void,
): Promise<ExtensionSession> => {
  if (!existsSync(join(DIST_DIR, "manifest.json"))) {
    throw new Error("dist/manifest.json missing; run pnpm build before browser tests");
  }
  const userDataDir = mkdtempSync(join(tmpdir(), "cc-chrome-"));
  const proc = spawn(chromium.executablePath(), buildLaunchArgs(userDataDir), {
    stdio: ["ignore", "ignore", "pipe"],
  });

  let rawCdp: RawCdpClient | null = null;
  let browser: Browser | null = null;
  let cdp: CDPSession | null = null;
  let closePromise: Promise<void> | null = null;

  const close = (): Promise<void> => {
    closePromise ??= (async () => {
      rawCdp?.close();
      await cdp?.detach().catch(() => undefined);
      await browser?.close().catch(() => undefined);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
        await new Promise<void>((done) => {
          const killTimer = setTimeout(() => {
            proc.kill("SIGKILL");
            done();
          }, 3_000);
          proc.once("exit", () => {
            clearTimeout(killTimer);
            done();
          });
        });
      }
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    })();
    return closePromise;
  };

  registerClose(close);

  try {
    const wsUrl = await readWsEndpoint(proc);
    rawCdp = await connectRawCdp(wsUrl);
    const kroger = createFakeKroger(initialScenario);
    const errors: string[] = [];
    const extensionId = unpackedExtensionId(DIST_DIR);

    await attachFakeKroger(rawCdp, kroger);
    const errorWatcher = await watchExtensionErrors(rawCdp, extensionId, errors);

    browser = await chromium.connectOverCDP(wsUrl);
    const context = browser.contexts()[0];
    if (context === undefined) {
      throw new Error("No default browser context available over CDP");
    }
    cdp = await browser.newBrowserCDPSession();

    context.on("page", (page) => {
      page.on("pageerror", (err) => {
        errors.push(`pageerror(${page.url()}): ${err.message}`);
      });
      page.on("console", (msg) => {
        if (msg.type() === "error" && page.url().startsWith("chrome-extension://")) {
          errors.push(`console.error(${page.url()}): ${msg.text()}`);
        }
      });
    });

    await findExtensionTargetId(cdp, extensionId);

    const activeCdp = cdp;
    const activeRawCdp = rawCdp;

    const openPopup = async (): Promise<Page> => {
      const page = await context.newPage();
      await page.setViewportSize({ width: 360, height: 600 });
      await page.goto(`chrome-extension://${extensionId}/popup.html`);
      return page;
    };

    const openActionPopup = (): Promise<ActionPopupSession> =>
      createActionPopupSession(activeCdp, activeRawCdp, extensionId, errorWatcher);

    const readSnapshot = async (popup: Page): Promise<ExtensionSnapshot> =>
      await popup.evaluate(async () => {
        const [alarms, storageBytes, items] = await Promise.all([
          chrome.alarms.getAll(),
          chrome.storage.local.getBytesInUse(),
          chrome.storage.local.get("state"),
        ]);
        return {
          alarmNames: alarms.map((a) => a.name),
          storageBytes,
          rawState: items.state,
        };
      });

    const webTabUrls = async (): Promise<string[]> => {
      const response = await activeCdp.send("Target.getTargets");
      return response.targetInfos
        .filter((info) => info.type === "page" && isWebUrl(info.url))
        .map((info) => info.url)
        .sort();
    };

    const workerOrigin = async (): Promise<number> => {
      const targetId = await findExtensionTargetId(activeCdp, extensionId);
      const result = await runWorkerCommands(activeRawCdp, targetId, [
        ["Runtime.evaluate", { expression: "performance.timeOrigin", returnByValue: true }],
      ]);
      const value = at(result, "result", "value");
      if (typeof value !== "number") {
        throw new Error("Missing numeric performance.timeOrigin from worker");
      }
      return value;
    };

    const stopServiceWorker = async (): Promise<void> => {
      const targetId = await findExtensionTargetId(activeCdp, extensionId);
      await activeCdp.send("Target.closeTarget", { targetId });
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const response = await activeCdp.send("Target.getTargets");
        const stillAlive = response.targetInfos.some((info) => info.targetId === targetId);
        if (!stillAlive) {
          return;
        }
        await new Promise((r) => {
          setTimeout(r, 50);
        });
      }
      throw new Error("Service worker target did not terminate");
    };

    const measureWorkerHeap = async (): Promise<number> => {
      const targetId = await findExtensionTargetId(activeCdp, extensionId);
      const usage = await runWorkerCommands(activeRawCdp, targetId, [
        ["HeapProfiler.enable"],
        ["HeapProfiler.collectGarbage"],
        ["Runtime.getHeapUsage"],
      ]);
      const used = at(usage, "usedSize");
      if (typeof used !== "number") {
        throw new Error("Missing usedSize from worker Runtime.getHeapUsage");
      }
      return used;
    };

    const measurePageHeap = async (page: Page): Promise<number> => {
      const pageCdp = await context.newCDPSession(page);
      try {
        await pageCdp.send("HeapProfiler.enable");
        await pageCdp.send("HeapProfiler.collectGarbage");
        const usage = await pageCdp.send("Runtime.getHeapUsage");
        return usage.usedSize;
      } finally {
        await pageCdp.detach().catch(() => undefined);
      }
    };

    return {
      context,
      extensionId,
      kroger,
      errors,
      openPopup,
      openActionPopup,
      readSnapshot,
      webTabUrls,
      workerOrigin,
      stopServiceWorker,
      measureWorkerHeap,
      measurePageHeap,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
};

export const test = base.extend<{ ext: ExtensionFixture }>({
  ext: async ({ browserName: _fixtureScope }, use) => {
    const cleanups: Array<() => Promise<void>> = [];
    const launch = (scenario: Partial<KrogerScenario> = {}): Promise<ExtensionSession> =>
      launchExtension(scenario, (fn) => {
        cleanups.push(fn);
      });
    try {
      await use({ launch });
    } finally {
      await Promise.allSettled(cleanups.map((fn) => fn()));
    }
  },
});

export { expect };

export const expectCleanIdle = async (
  session: ExtensionSession,
  popup: Page,
  expectedAlarms = 0,
  expectedWebTabs: readonly string[] = [],
): Promise<void> => {
  await expect
    .poll(
      async () => {
        const [snap, webTabs] = await Promise.all([
          session.readSnapshot(popup),
          session.webTabUrls(),
        ]);
        return { webTabs, alarms: snap.alarmNames.length };
      },
      { timeout: 10_000 },
    )
    .toEqual({ webTabs: [...expectedWebTabs].sort(), alarms: expectedAlarms });
  expect(session.kroger.strayHosts).toEqual([]);
  expect(session.errors).toEqual([]);
};

export const startGatedRun = async (
  ext: ExtensionFixture,
  couponCount: number,
  options: {
    readonly waitInFlight?: number;
    readonly preOpenUrls?: readonly string[];
  } = {},
): Promise<{
  readonly session: ExtensionSession;
  readonly popup: Page;
  readonly releaseClips: () => void;
}> => {
  const clipGate = Promise.withResolvers<void>();
  const clipReady = Promise.withResolvers<void>();
  const targetInFlight = options.waitInFlight ?? 1;
  const session = await ext.launch({
    coupons: makeCoupons(couponCount),
    clipGate: clipGate.promise,
    onClipStart: (inFlight) => {
      if (inFlight >= targetInFlight) {
        clipReady.resolve();
      }
    },
  });
  for (const url of options.preOpenUrls ?? []) {
    const tab = await session.context.newPage();
    await tab.goto(url);
  }
  const popup = await session.openPopup();
  await popup.getByRole("button", { name: "Clip all coupons" }).click();
  await withDeadline(clipReady.promise, 15_000, "waiting for gated clips to start");
  return { session, popup, releaseClips: clipGate.resolve };
};
