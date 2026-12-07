import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { at } from "../../src/shape.ts";
import { type Cdp, type CdpEvent, connectCdp } from "./cdp.ts";
import type { Kroger } from "./kroger.ts";

const DIST = resolve("dist");

const BACKGROUND_FLAGS = [
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
];

const extensionIdOf = (path: string) =>
  [...createHash("sha256").update(path).digest("hex").slice(0, 32)]
    .map((digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)))
    .join("");

const devtoolsUrl = (browser: ChildProcess) =>
  new Promise<string>((found, failed) => {
    let output = "";
    browser.stderr?.on("data", (chunk) => {
      output += String(chunk);
      const url = /DevTools listening on (ws:\S+)/.exec(output)?.[1];
      if (url !== undefined) {
        found(url);
      }
    });
    browser.on("exit", (code, signal) =>
      failed(new Error(`Chromium exited with ${String(code ?? signal)}:\n${output}`)),
    );
  });

const text = (value: unknown) => (typeof value === "string" ? value : "");

export interface LaunchOptions {
  throttled: boolean;
  headed: boolean;
}

export const launch = async (kroger: Kroger, { throttled, headed }: LaunchOptions) => {
  const extensionId = extensionIdOf(DIST);
  const origin = `chrome-extension://${extensionId}`;
  const profile = mkdtempSync(join(tmpdir(), "coupon-clipper-"));
  const chromiumProcess = spawn(
    chromium.executablePath(),
    [
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      `--load-extension=${DIST}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--use-mock-keychain",
      "--proxy-server=http://127.0.0.1:9",
      ...(headed ? [] : ["--headless=new"]),
      ...(throttled ? [] : BACKGROUND_FLAGS),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const endpoint = await devtoolsUrl(chromiumProcess);
  const cdp: Cdp = await connectCdp(endpoint);
  const errors: string[] = [];
  const workerSessions = new Set<string>();
  let workerSession = "";

  const attached = async ({ params, sessionId }: CdpEvent) => {
    const session = text(at(params, "sessionId"));
    const type = at(params, "targetInfo", "type");
    const url = text(at(params, "targetInfo", "url"));
    if (type === "service_worker" && url.startsWith(origin)) {
      workerSessions.add(session);
      workerSession = session;
      await cdp.send("Runtime.enable", {}, session);
    }
    if (at(params, "waitingForDebugger") === true) {
      await cdp.send("Runtime.runIfWaitingForDebugger", {}, session);
    }
    return sessionId;
  };

  const paused = async ({ params, sessionId }: CdpEvent) => {
    const requestId = text(at(params, "requestId"));
    const postData = at(params, "request", "postData");
    const answer = await kroger.answer(
      text(at(params, "request", "url")),
      text(at(params, "request", "method")),
      typeof postData === "string" ? postData : undefined,
    );
    await (answer === null
      ? cdp.send("Fetch.failRequest", { requestId, errorReason: "AddressUnreachable" }, sessionId)
      : cdp.send(
          "Fetch.fulfillRequest",
          {
            requestId,
            responseCode: answer.status,
            responseHeaders: Object.entries(answer.headers).map(([name, value]) => ({
              name,
              value,
            })),
            body: Buffer.from(answer.body).toString("base64"),
          },
          sessionId,
        )
    ).catch(() => undefined);
  };

  const noted = ({ method, params, sessionId }: CdpEvent) => {
    if (sessionId === undefined || !workerSessions.has(sessionId)) {
      return;
    }
    if (method === "Runtime.exceptionThrown") {
      errors.push(`worker: ${JSON.stringify(at(params, "exceptionDetails"))}`);
    }
    if (method === "Runtime.consoleAPICalled" && at(params, "type") === "error") {
      errors.push(`worker console: ${JSON.stringify(at(params, "args"))}`);
    }
  };

  cdp.on((event) => {
    noted(event);
    const handling =
      event.method === "Target.attachedToTarget"
        ? attached(event)
        : event.method === "Fetch.requestPaused"
          ? paused(event)
          : null;
    handling?.catch(() => undefined);
  });
  await cdp.send("Fetch.enable", {
    patterns: [{ urlPattern: "http://*" }, { urlPattern: "https://*" }],
  });
  await cdp.send("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
    filter: [{ type: "service_worker" }],
  });

  const browser = await chromium.connectOverCDP(endpoint);
  const [context] = browser.contexts();
  if (context === undefined) {
    throw new Error("Chromium started without a browser context");
  }

  const targets = async () => {
    const infos = at(await cdp.send("Target.getTargets"), "targetInfos");
    return Array.isArray(infos) ? infos.map((info: unknown) => info) : [];
  };

  const workerTarget = async () =>
    (await targets()).find(
      (info) => at(info, "type") === "service_worker" && text(at(info, "url")).startsWith(origin),
    );

  const popup = async (): Promise<Page> => {
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(`popup: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") {
        errors.push(`popup console: ${message.text()}`);
      }
    });
    await page.goto(`${origin}/popup.html`);
    return page;
  };

  const stopWorker = async () => {
    const target = await workerTarget();
    if (target !== undefined) {
      await cdp.send("Target.closeTarget", { targetId: text(at(target, "targetId")) });
    }
  };

  const inWorker = async (expression: string) =>
    at(
      await cdp.send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        workerSession,
      ),
      "result",
      "value",
    );

  const alarms = () =>
    inWorker("chrome.alarms.getAll().then((all) => all.map(({ name }) => name))");

  const workerHeap = async () => {
    await cdp.send("HeapProfiler.collectGarbage", {}, workerSession);
    return Number(at(await cdp.send("Runtime.getHeapUsage", {}, workerSession), "usedSize"));
  };

  const pauseWorkerWhen = async (condition: string) => {
    await cdp.send("Debugger.enable", {}, workerSession);
    await inWorker(`{
      const area = chrome.storage.local;
      const set = area.set.bind(area);
      area.set = (items) => {
        const issued = set(items);
        if (${condition}) {
          debugger;
        }
        return issued;
      };
    }`);
    return new Promise<void>((done) => {
      const off = cdp.on(({ method, sessionId }) => {
        if (method === "Debugger.paused" && sessionId === workerSession) {
          off();
          done();
        }
      });
    });
  };

  const krogerTabs = () => context.pages().filter((page) => page.url().includes("kroger.com"));

  const close = async () => {
    await browser.close().catch(() => undefined);
    cdp.close();
    chromiumProcess.kill();
    await new Promise((done) => {
      chromiumProcess.once("exit", done);
      setTimeout(done, 2000);
    });
    rmSync(profile, { recursive: true, force: true });
  };

  return {
    extensionId,
    cdp,
    context,
    errors,
    popup,
    workerTarget,
    stopWorker,
    inWorker,
    alarms,
    workerHeap,
    pauseWorkerWhen,
    krogerTabs,
    targets,
    close,
  };
};

export type Harness = Awaited<ReturnType<typeof launch>>;
