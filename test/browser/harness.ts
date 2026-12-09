import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Browser,
  type BrowserContext,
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

export interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

export const deferred = (): Deferred => {
  let done: (() => void) | null = null;
  const promise = new Promise<void>((resolveDeferred) => {
    done = resolveDeferred;
  });
  return {
    promise,
    resolve: () => {
      done?.();
    },
  };
};

export const idleCounts = async (
  session: ExtensionSession,
  popup: Page,
): Promise<{ readonly krogerTabs: number; readonly alarms: number }> => {
  const snap = await session.readSnapshot(popup);
  return {
    krogerTabs: snap.tabUrls.filter((u) => u.startsWith("https://www.kroger.com/")).length,
    alarms: snap.alarmNames.length,
  };
};

export const expectCleanIdle = async (
  session: ExtensionSession,
  popup: Page,
  expectedAlarms = 0,
): Promise<void> => {
  await expect
    .poll(() => idleCounts(session, popup), { timeout: 10_000 })
    .toEqual({ krogerTabs: 0, alarms: expectedAlarms });
  expect(session.kroger.strayHosts).toEqual([]);
  expect(session.errors).toEqual([]);
};

export const startGatedRun = async (
  couponCount: number,
): Promise<{
  readonly session: ExtensionSession;
  readonly popup: Page;
  readonly releaseClips: () => void;
}> => {
  const clipGate = deferred();
  const clipStarted = deferred();
  const session = await launchExtension({
    coupons: makeCoupons(couponCount),
    clipGate: clipGate.promise,
    onClipStart: () => {
      clipStarted.resolve();
    },
  });
  try {
    const popup = await session.openPopup();
    await popup.getByRole("button", { name: "Clip all coupons" }).click();
    await clipStarted.promise;
    return { session, popup, releaseClips: clipGate.resolve };
  } catch (err) {
    clipGate.resolve();
    await session.close();
    throw err;
  }
};

interface ExtensionSnapshot {
  readonly tabUrls: readonly string[];
  readonly alarmNames: readonly string[];
  readonly storageBytes: number;
  readonly rawState: unknown;
}

export interface ExtensionSession {
  readonly browser: Browser;
  readonly context: BrowserContext;
  readonly cdp: CDPSession;
  readonly extensionId: string;
  readonly launchArgs: readonly string[];
  readonly kroger: FakeKrogerController;
  readonly errors: string[];
  readonly openPopup: () => Promise<Page>;
  readonly readSnapshot: (popup: Page) => Promise<ExtensionSnapshot>;
  readonly stopServiceWorker: () => Promise<void>;
  readonly measureWorkerHeap: () => Promise<number>;
  readonly measurePageHeap: (page: Page) => Promise<number>;
  readonly close: () => Promise<void>;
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

const DIST_DIR = resolve("dist");

const readWsEndpoint = (proc: ChildProcess): Promise<string> =>
  new Promise((resolveUrl, rejectUrl) => {
    let buffer = "";
    const timer = setTimeout(() => {
      rejectUrl(new Error(`Chromium did not emit DevTools ws URL within 20s:\n${buffer}`));
    }, 20_000);

    const onChunk = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buffer);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        proc.stderr?.off("data", onChunk);
        resolveUrl(match[1]);
      }
    };

    proc.stderr?.on("data", onChunk);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`Chromium exited early (${String(code)}):\n${buffer}`));
    });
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
    void kroger
      .handleRequest(method, url)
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

const findExtensionTarget = async (
  cdp: CDPSession,
  extensionId: string,
): Promise<{ readonly id: string; readonly targetId: string }> => {
  const expectedUrl = `chrome-extension://${extensionId}/background.js`;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const response = await cdp.send("Target.getTargets");
    for (const info of response.targetInfos) {
      if (info.type === "service_worker" && info.url === expectedUrl) {
        return { id: extensionId, targetId: info.targetId };
      }
    }
    await new Promise((r) => {
      setTimeout(r, 100);
    });
  }
  throw new Error(`Extension service worker ${expectedUrl} did not register within 15s`);
};

const watchWorkerExceptions = async (
  rawCdp: RawCdpClient,
  extensionId: string,
  errors: string[],
): Promise<void> => {
  const expectedUrl = `chrome-extension://${extensionId}/background.js`;
  const watchedSessions = new Set<string>();

  const attachTarget = (targetId: string) => {
    void rawCdp
      .send("Target.attachToTarget", { targetId, flatten: true })
      .then((attached) => {
        const sessionId = at(attached, "sessionId");
        if (typeof sessionId !== "string") {
          return;
        }
        watchedSessions.add(sessionId);
        return rawCdp.send("Runtime.enable", {}, sessionId);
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
    errors.push(`worker exception: ${message}`);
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
};

const runWorkerCommands = async (
  rawCdp: RawCdpClient,
  targetId: string,
  commands: readonly string[],
): Promise<unknown> => {
  const attached = await rawCdp.send("Target.attachToTarget", { targetId, flatten: true });
  const sessionId = at(attached, "sessionId");
  if (typeof sessionId !== "string") {
    throw new Error("Failed to attach flattened CDP session to worker");
  }
  try {
    let lastResult: unknown;
    for (const method of commands) {
      lastResult = await rawCdp.send(method, {}, sessionId);
    }
    return lastResult;
  } finally {
    await rawCdp.send("Target.detachFromTarget", { sessionId }).catch(() => undefined);
  }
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

export const launchExtension = async (
  initialScenario: Partial<KrogerScenario> = {},
): Promise<ExtensionSession> => {
  if (!existsSync(join(DIST_DIR, "manifest.json"))) {
    throw new Error("dist/manifest.json missing; run pnpm build before browser tests");
  }
  const userDataDir = mkdtempSync(join(tmpdir(), "cc-chrome-"));
  const launchArgs = buildLaunchArgs(userDataDir);
  const proc = spawn(chromium.executablePath(), launchArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });

  let rawCdp: RawCdpClient | null = null;
  let browser: Browser | null = null;
  let cdp: CDPSession | null = null;

  const close = async (): Promise<void> => {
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
    rmSync(userDataDir, { recursive: true, force: true });
  };

  try {
    const wsUrl = await readWsEndpoint(proc);
    rawCdp = await connectRawCdp(wsUrl);
    const kroger = createFakeKroger(initialScenario);
    const errors: string[] = [];
    const extensionId = unpackedExtensionId(DIST_DIR);

    await attachFakeKroger(rawCdp, kroger);
    await watchWorkerExceptions(rawCdp, extensionId, errors);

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

    await findExtensionTarget(cdp, extensionId);

    const activeBrowser = browser;
    const activeCdp = cdp;
    const activeRawCdp = rawCdp;

    const openPopup = async (): Promise<Page> => {
      const page = await context.newPage();
      await page.setViewportSize({ width: 340, height: 600 });
      await page.goto(`chrome-extension://${extensionId}/popup.html`);
      return page;
    };

    const readSnapshot = async (popup: Page): Promise<ExtensionSnapshot> =>
      await popup.evaluate(async () => {
        const [tabs, alarms, storageBytes, items] = await Promise.all([
          chrome.tabs.query({}),
          chrome.alarms.getAll(),
          chrome.storage.local.getBytesInUse(),
          chrome.storage.local.get("state"),
        ]);
        return {
          tabUrls: tabs.map((t) => t.url ?? ""),
          alarmNames: alarms.map((a) => a.name),
          storageBytes,
          rawState: items.state,
        };
      });

    const stopServiceWorker = async (): Promise<void> => {
      const target = await findExtensionTarget(activeCdp, extensionId);
      await activeCdp.send("Target.closeTarget", { targetId: target.targetId });
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const response = await activeCdp.send("Target.getTargets");
        const stillAlive = response.targetInfos.some((info) => info.targetId === target.targetId);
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
      const target = await findExtensionTarget(activeCdp, extensionId);
      const usage = await runWorkerCommands(activeRawCdp, target.targetId, [
        "HeapProfiler.enable",
        "HeapProfiler.collectGarbage",
        "Runtime.getHeapUsage",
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
      browser: activeBrowser,
      context,
      cdp: activeCdp,
      extensionId,
      launchArgs,
      kroger,
      errors,
      openPopup,
      readSnapshot,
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
