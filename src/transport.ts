import type { Reply, Request, StoreHeaders } from "./kroger.ts";
import { at, isWhole } from "./shape.ts";

type FailureCause = "tabGone" | "frozenOrTimedOut" | "network" | "offPage" | "badShape";

export type PageResult =
  | ({ tag: "reply" } & Reply)
  | { tag: "signedOut" | "offOrigin" | "refused" | "tooLarge" | "timeout" | "network" };

export type FailedExchange = { kind: "failed"; cause: FailureCause };

export type Exchange = { kind: "reply"; reply: Reply } | { kind: "signedOut" } | FailedExchange;

export type ProbeResult =
  | { kind: "url"; url: string }
  | { kind: "errorPage" }
  | { kind: "tabGone" }
  | { kind: "failed" };

export interface TabState {
  url?: string | undefined;
  frozen?: boolean | undefined;
  discarded?: boolean | undefined;
}

export interface PortEvent<T> {
  addListener(callback: (value: T) => void): void;
  removeListener(callback: (value: T) => void): void;
}

export interface RelayPort {
  name: string;
  sender?: { tab?: { id?: number | undefined } | undefined; frameId?: number | undefined };
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: PortEvent<unknown>;
  onDisconnect: PortEvent<RelayPort>;
}

interface RelayInjection {
  target: { tabId: number; frameIds: number[] };
  world: "ISOLATED";
  injectImmediately: true;
  func: typeof relayInPage;
  args: [string];
}

interface ProbeInjection {
  target: { tabId: number; frameIds: number[] };
  world: "ISOLATED";
  injectImmediately: true;
  func: typeof probeHref;
}

export interface Browser {
  runtime: {
    onConnect: PortEvent<RelayPort>;
  };
  scripting: {
    executeScript(injection: RelayInjection): Promise<unknown>;
    executeScript(injection: ProbeInjection): Promise<unknown>;
  };
  tabs: { get(tabId: number): Promise<TabState> };
}

export interface TabSession {
  send(request: Request): Promise<Exchange>;
  setHeaders(headers: StoreHeaders): Promise<FailedExchange | null>;
  clip(couponId: string): Promise<Exchange>;
  close(): void;
}

const REQUEST_DEADLINE_MS = 30_000;
const MAX_BODY_CHARS = 4 * 1024 * 1024;
const ERROR_PAGE_SNIPPET = "showing error page";

export function probeHref(): string {
  return location.href;
}

export function relayInPage(mark: string): string {
  const origin = "https://www.kroger.com";
  const maxBytes = 4 * 1024 * 1024;
  const methods = new Map([
    ["/atlas/v1/modality/preferences", "POST"],
    ["/atlas/v1/savings-coupons/v2/coupons", "GET"],
    ["/atlas/v1/savings-coupons/v1/clip-unclip", "POST"],
  ]);
  if (location.origin !== origin) {
    return "offOrigin";
  }
  const port = chrome.runtime.connect({ name: mark });
  let storeHeaders: Record<string, string> = {};
  const active = new Set<AbortController>();

  const toHeaders = (value: unknown): Record<string, string> =>
    typeof value === "object" && value !== null
      ? Object.fromEntries(
          Object.entries(value).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : {};

  const post = (payload: Record<string, unknown>) => {
    try {
      port.postMessage(payload);
    } catch {
      active.clear();
    }
  };

  const readBody = async (response: Response): Promise<PageResult> => {
    const decoder = new TextDecoder();
    let size = 0;
    let body = "";
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > maxBytes) {
        return { tag: "tooLarge" };
      }
      body += decoder.decode(chunk, { stream: true });
    }
    return {
      tag: "reply",
      status: response.status,
      contentType: response.headers.get("content-type") ?? "",
      retryAfter: response.headers.get("retry-after"),
      body: body + decoder.decode(),
    };
  };

  const perform = async (
    method: string,
    path: string,
    headers: Record<string, string>,
    body: string | null,
  ): Promise<PageResult> => {
    if (location.origin !== origin) {
      return { tag: "offOrigin" };
    }
    const url = URL.parse(path, origin);
    if (url?.origin !== origin || methods.get(url.pathname) !== method) {
      return { tag: "refused" };
    }
    const controller = new AbortController();
    active.add(controller);
    try {
      const response = await fetch(url, {
        method,
        headers,
        body,
        credentials: "same-origin",
        redirect: "manual",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]),
      });
      return response.type === "opaqueredirect" ? { tag: "signedOut" } : await readBody(response);
    } catch (error) {
      const timedOut =
        error instanceof DOMException &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      return { tag: timedOut ? "timeout" : "network" };
    } finally {
      active.delete(controller);
    }
  };

  const dispatch = (raw: Record<string, unknown>): Promise<PageResult> => {
    if (typeof raw.clipId === "string") {
      return perform(
        "POST",
        "/atlas/v1/savings-coupons/v1/clip-unclip",
        storeHeaders,
        JSON.stringify({ action: "CLIP", couponId: raw.clipId }),
      );
    }
    if (typeof raw.method === "string" && typeof raw.path === "string") {
      const body = typeof raw.body === "string" ? raw.body : null;
      return perform(raw.method, raw.path, toHeaders(raw.headers), body);
    }
    return Promise.resolve({ tag: "refused" });
  };

  port.onDisconnect.addListener(() => {
    storeHeaders = {};
    for (const controller of active) {
      controller.abort();
    }
    active.clear();
  });

  port.onMessage.addListener((raw: unknown) => {
    if (typeof raw !== "object" || raw === null) {
      return;
    }
    const record: Record<string, unknown> = { ...raw };
    if (typeof record.seq !== "number") {
      return;
    }
    const seq = record.seq;
    if (typeof record.setHeaders === "object" && record.setHeaders !== null) {
      storeHeaders = toHeaders(record.setHeaders);
      post({ seq, tag: "ready" });
      return;
    }
    void dispatch(record).then((result) => {
      post({ seq, ...result });
    });
  });

  return "connected";
}

const failed = (cause: FailureCause): FailedExchange => ({ kind: "failed", cause });

const pageFailures = new Map<unknown, Exchange>([
  ["signedOut", { kind: "signedOut" }],
  ["offOrigin", failed("offPage")],
  ["timeout", failed("frozenOrTimedOut")],
  ["network", failed("network")],
] satisfies [PageResult["tag"], Exchange][]);

const singleResult = (results: unknown): unknown =>
  Array.isArray(results) && results.length === 1 ? at(results, "0", "result") : null;

const toReply = (result: unknown): Reply | undefined => {
  const status = at(result, "status");
  const contentType = at(result, "contentType");
  const retryAfter = at(result, "retryAfter");
  const body = at(result, "body");
  if (
    !isWhole(status) ||
    status < 100 ||
    status > 599 ||
    typeof contentType !== "string" ||
    (retryAfter !== null && typeof retryAfter !== "string") ||
    typeof body !== "string" ||
    body.length > MAX_BODY_CHARS
  ) {
    return undefined;
  }
  return { status, contentType, retryAfter, body };
};

const toExchange = (result: unknown): Exchange => {
  const tag = at(result, "tag");
  const reply = tag === "reply" ? toReply(result) : undefined;
  if (reply !== undefined) {
    return { kind: "reply", reply };
  }
  return pageFailures.get(tag) ?? failed("badShape");
};

const causeOf = async (browser: Browser, tabId: number): Promise<FailureCause> => {
  try {
    const tab = await browser.tabs.get(tabId);
    if (tab.frozen === true || tab.discarded === true) {
      return "frozenOrTimedOut";
    }
    return tab.url?.startsWith("https://www.kroger.com/") === true ? "network" : "offPage";
  } catch {
    return "tabGone";
  }
};

const withDeadline = async <T>(work: Promise<T>, fallback: T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => {
      resolve(fallback);
    }, REQUEST_DEADLINE_MS);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
};

type RawOutcome = { ok: true; value: unknown } | { ok: false; failure: FailedExchange };

const createSession = (browser: Browser, tabId: number, port: RelayPort): TabSession => {
  let nextSeq = 1;
  let closed = false;
  let disconnectCause: Promise<FailureCause> | null = null;
  const pending = new Map<
    number,
    { timer: ReturnType<typeof setTimeout>; resolve: (value: RawOutcome) => void }
  >();

  const settleAll = (failure: FailedExchange) => {
    for (const [seq, entry] of pending) {
      clearTimeout(entry.timer);
      pending.delete(seq);
      entry.resolve({ ok: false, failure });
    }
  };

  const onMessage = (message: unknown) => {
    const seq = at(message, "seq");
    if (!isWhole(seq)) {
      return;
    }
    const entry = pending.get(seq);
    if (entry === undefined) {
      return;
    }
    clearTimeout(entry.timer);
    pending.delete(seq);
    entry.resolve({ ok: true, value: message });
  };

  const detach = () => {
    closed = true;
    port.onMessage.removeListener(onMessage);
    port.onDisconnect.removeListener(onDisconnect);
  };

  const onDisconnect = () => {
    detach();
    disconnectCause ??= withDeadline(causeOf(browser, tabId), "frozenOrTimedOut");
    void disconnectCause.then((cause) => {
      settleAll(failed(cause));
    });
  };

  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(onDisconnect);

  const callRaw = (payload: Record<string, unknown>): Promise<RawOutcome> => {
    if (closed) {
      return (disconnectCause ?? Promise.resolve<FailureCause>("network")).then((cause) => ({
        ok: false,
        failure: failed(cause),
      }));
    }
    const seq = nextSeq;
    nextSeq += 1;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(seq);
        resolve({ ok: false, failure: failed("frozenOrTimedOut") });
      }, REQUEST_DEADLINE_MS);
      pending.set(seq, { timer, resolve });
      try {
        port.postMessage({ seq, ...payload });
      } catch {
        onDisconnect();
      }
    });
  };

  const callExchange = async (payload: Record<string, unknown>): Promise<Exchange> => {
    const raw = await callRaw(payload);
    return raw.ok ? toExchange(raw.value) : raw.failure;
  };

  return {
    send: (request) =>
      callExchange({
        method: request.method,
        path: request.path,
        headers: request.headers,
        body: request.body,
      }),
    setHeaders: async (headers) => {
      const raw = await callRaw({ setHeaders: headers });
      if (!raw.ok) {
        return raw.failure;
      }
      return at(raw.value, "tag") === "ready" ? null : failed("badShape");
    },
    clip: (couponId) => callExchange({ clipId: couponId }),
    close: () => {
      if (closed) {
        return;
      }
      detach();
      settleAll(failed("network"));
      try {
        port.disconnect();
      } catch {
        disconnectCause = Promise.resolve("network");
      }
    },
  };
};

const isMatchingPort = (port: RelayPort, tabId: number, mark: string) =>
  port.name === mark && port.sender?.tab?.id === tabId && port.sender.frameId === 0;

const injectRelay = async (browser: Browser, tabId: number, mark: string) =>
  browser.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: "ISOLATED",
    injectImmediately: true,
    func: relayInPage,
    args: [mark],
  });

export const connectTab = async (
  browser: Browser,
  tabId: number,
  mark: string,
): Promise<{ kind: "session"; session: TabSession } | FailedExchange> => {
  const matched: { port: RelayPort | null } = { port: null };
  const { promise: portReady, resolve: resolvePort } = Promise.withResolvers<RelayPort>();
  const onConnect = (port: RelayPort) => {
    if (isMatchingPort(port, tabId, mark)) {
      matched.port = port;
      browser.runtime.onConnect.removeListener(onConnect);
      resolvePort(port);
    }
  };
  browser.runtime.onConnect.addListener(onConnect);
  const work = (async (): Promise<{ kind: "session"; session: TabSession } | FailedExchange> => {
    let results: unknown;
    try {
      results = await injectRelay(browser, tabId, mark);
    } catch {
      return failed(await causeOf(browser, tabId));
    }
    const status = singleResult(results);
    if (status === "offOrigin") {
      return failed("offPage");
    }
    if (status !== "connected") {
      return failed("badShape");
    }
    return { kind: "session", session: createSession(browser, tabId, await portReady) };
  })();
  try {
    const outcome = await withDeadline(work, failed("frozenOrTimedOut"));
    if (outcome.kind !== "session" && matched.port !== null) {
      try {
        matched.port.disconnect();
      } catch {
        matched.port = null;
      }
    }
    return outcome;
  } finally {
    browser.runtime.onConnect.removeListener(onConnect);
  }
};

const injectProbe = async (browser: Browser, tabId: number) =>
  browser.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: "ISOLATED",
    injectImmediately: true,
    func: probeHref,
  });

export const probeTab = async (browser: Browser, tabId: number): Promise<ProbeResult> => {
  const work = injectProbe(browser, tabId).then(
    (results): ProbeResult => {
      const url = singleResult(results);
      return typeof url === "string" ? { kind: "url", url } : { kind: "failed" };
    },
    async (error: unknown): Promise<ProbeResult> => {
      if (error instanceof Error && error.message.toLowerCase().includes(ERROR_PAGE_SNIPPET)) {
        return { kind: "errorPage" };
      }
      return (await causeOf(browser, tabId)) === "tabGone"
        ? { kind: "tabGone" }
        : { kind: "failed" };
    },
  );
  return withDeadline(work, { kind: "failed" });
};
