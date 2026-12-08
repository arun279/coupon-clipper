import fc from "fast-check";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { clipRequest, listRequest, preferencesRequest, totalsRequest } from "../src/kroger.ts";
import {
  type Browser,
  connectTab,
  type Exchange,
  type PageResult,
  type PortEvent,
  probeHref,
  probeTab,
  type RelayPort,
  relayInPage,
  type TabState,
} from "../src/transport.ts";

const KROGER = "https://www.kroger.com";
const MiB = 1024 * 1024;
const MARK = "cc-00000000-0000-4000-8000-000000000001";
const headers = { "x-facility-id": "01400473" };
const okReply = { status: 200, contentType: "application/json", retryAfter: null, body: "{}" };

const createEvent = <T>() => {
  const listeners = new Set<(value: T) => void>();
  const event: PortEvent<T> = {
    addListener(callback) {
      listeners.add(callback);
    },
    removeListener(callback) {
      listeners.delete(callback);
    },
  };
  const emit = (value: T) => {
    for (const listener of [...listeners]) {
      listener(value);
    }
  };
  return { event, emit, count: () => listeners.size };
};

const createPortPair = (
  name: string,
  sender: RelayPort["sender"] = { tab: { id: 7 }, frameId: 0 },
) => {
  const workerMsg = createEvent<unknown>();
  const pageMsg = createEvent<unknown>();
  const workerDisc = createEvent<RelayPort>();
  const pageDisc = createEvent<RelayPort>();
  let disconnected = false;
  const workerPort: RelayPort = {
    name,
    sender,
    postMessage(message) {
      if (disconnected) {
        throw new Error("Attempting to use a disconnected port object");
      }
      pageMsg.emit(message);
    },
    disconnect() {
      if (disconnected) {
        return;
      }
      disconnected = true;
      pageDisc.emit(pagePort);
    },
    onMessage: workerMsg.event,
    onDisconnect: workerDisc.event,
  };
  const pagePort: RelayPort = {
    name,
    postMessage(message) {
      if (disconnected) {
        throw new Error("Attempting to use a disconnected port object");
      }
      workerMsg.emit(message);
    },
    disconnect() {
      if (disconnected) {
        return;
      }
      disconnected = true;
      workerDisc.emit(workerPort);
    },
    onMessage: pageMsg.event,
    onDisconnect: pageDisc.event,
  };
  return {
    workerPort,
    pagePort,
    emitToWorker: workerMsg.emit,
    disconnectFromPage: () => pagePort.disconnect(),
    workerListeners: () => workerMsg.count() + workerDisc.count(),
  };
};

const onPage = (origin = KROGER, href = `${KROGER}/savings/cl/coupons/#${MARK}`) => {
  vi.stubGlobal("location", { origin, href });
};

const answerFetch = (response: Response | Promise<Response>) => {
  const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(response));
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
};

const failFetchWith = (error: unknown) => {
  const fetchSpy = vi.fn<typeof fetch>(() => Promise.reject(error));
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
};

const streamOf = (chunks: readonly Uint8Array[], end?: unknown) => {
  const cancel = vi.fn();
  const pending = [...chunks];
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = pending.shift();
      if (chunk !== undefined) {
        controller.enqueue(chunk);
      } else if (end === undefined) {
        controller.close();
      } else {
        controller.error(end);
      }
    },
    cancel,
  });
  return { body, cancel };
};

const flush = async (done: () => boolean) => {
  for (let step = 0; step < 60 && !done(); step += 1) {
    await Promise.resolve();
  }
};

const settled = async <T>(promise: Promise<T>): Promise<T> => {
  let outcome: { ok: true; value: T } | { ok: false; reason: unknown } | undefined;
  void promise.then(
    (value) => {
      outcome = { ok: true, value };
    },
    (reason: unknown) => {
      outcome = { ok: false, reason };
    },
  );
  await flush(() => outcome !== undefined);
  if (outcome === undefined) {
    throw new Error("promise did not settle");
  }
  if (!outcome.ok) {
    throw outcome.reason;
  }
  return outcome.value;
};

const mountRelay = (origin = KROGER) => {
  onPage(origin);
  const pair = createPortPair(MARK);
  const sent: unknown[] = [];
  pair.workerPort.onMessage.addListener((message) => {
    sent.push(message);
  });
  vi.stubGlobal("chrome", {
    runtime: {
      connect: vi.fn(({ name }: { name: string }) => {
        expect(name).toBe(MARK);
        return pair.pagePort;
      }),
    },
  });
  const status = relayInPage(MARK);
  const ask = (payload: Record<string, unknown>) =>
    settled(
      new Promise<unknown>((resolve) => {
        const onReply = (message: unknown) => {
          pair.workerPort.onMessage.removeListener(onReply);
          resolve(message);
        };
        pair.workerPort.onMessage.addListener(onReply);
        pair.workerPort.postMessage(payload);
      }),
    );
  return { status, pair, ask, sent };
};

const createBrowser = (
  execute: (injection: unknown) => Promise<unknown>,
  getTab: (tabId: number) => Promise<TabState> = () => Promise.resolve({}),
) => {
  const onConnect = createEvent<RelayPort>();
  const executeScript = vi.fn(execute);
  const tabsGet = vi.fn(getTab);
  const browser: Browser = {
    runtime: { onConnect: onConnect.event },
    scripting: { executeScript },
    tabs: { get: tabsGet },
  };
  return { browser, onConnect, executeScript, tabsGet };
};

const openSession = async (
  getTab?: (tabId: number) => Promise<TabState>,
  configure?: (pair: ReturnType<typeof createPortPair>) => void,
) => {
  const pair = createPortPair(MARK, { tab: { id: 7 }, frameId: 0 });
  configure?.(pair);
  const harness = createBrowser(async () => {
    harness.onConnect.emit(pair.workerPort);
    return [{ result: "connected" }];
  }, getTab);
  const connected = await settled(connectTab(harness.browser, 7, MARK));
  if (connected.kind !== "session") {
    throw new Error(`Expected session, got ${connected.cause}`);
  }
  return { pair, session: connected.session, harness };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("probeHref", () => {
  it("returns the current location href", () => {
    onPage(KROGER, `${KROGER}/signin?redirectUrl=x`);
    expect(probeHref()).toBe(`${KROGER}/signin?redirectUrl=x`);
  });
});

describe("relayInPage", () => {
  it("refuses to connect off kroger.com", () => {
    const connect = vi.fn();
    vi.stubGlobal("chrome", { runtime: { connect } });
    for (const origin of [
      "http://www.kroger.com",
      "https://login.kroger.com",
      "https://www.kroger.com.evil.example",
      "null",
    ]) {
      onPage(origin);
      expect(relayInPage(MARK)).toBe("offOrigin");
    }
    expect(connect).not.toHaveBeenCalled();
  });

  it("sends allowed requests same-origin without following redirects and caches store headers for clips", async () => {
    const { status, ask } = mountRelay();
    expect(status).toBe("connected");
    const fetchSpy = answerFetch(new Response("{}", { status: 200 }));
    expect(await ask({ seq: 1, setHeaders: { ...headers, ignored: 123 } })).toEqual({
      seq: 1,
      tag: "ready",
    });
    const clipReply = await ask({ seq: 2, clipId: "4259310" });
    expect(clipReply).toEqual({
      seq: 2,
      tag: "reply",
      status: 200,
      contentType: "text/plain;charset=UTF-8",
      retryAfter: null,
      body: "{}",
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      new URL(`${KROGER}/atlas/v1/savings-coupons/v1/clip-unclip`),
      expect.objectContaining({
        method: "POST",
        headers,
        body: JSON.stringify({ action: "CLIP", couponId: "4259310" }),
        credentials: "same-origin",
        redirect: "manual",
      }),
    );
  });

  it("returns status, content type, retry hint and body for direct requests with string or non-string headers/body", async () => {
    const { ask } = mountRelay();
    const fetchSpy = answerFetch(
      new Response('{"ok":true}', {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "120" },
      }),
    );
    expect(
      await ask({
        seq: 3,
        method: preferencesRequest.method,
        path: preferencesRequest.path,
        headers: preferencesRequest.headers,
        body: '{"a":1}',
      }),
    ).toEqual({
      seq: 3,
      tag: "reply",
      status: 429,
      contentType: "application/json",
      retryAfter: "120",
      body: '{"ok":true}',
    });
    expect(fetchSpy).toHaveBeenLastCalledWith(
      expect.any(URL),
      expect.objectContaining({ body: '{"a":1}' }),
    );
    const badHeadersSpy = answerFetch(new Response("{}", { status: 200 }));
    await ask({
      seq: 4,
      method: "POST",
      path: preferencesRequest.path,
      headers: "not-obj",
      body: 99,
    });
    expect(badHeadersSpy).toHaveBeenLastCalledWith(
      expect.any(URL),
      expect.objectContaining({ headers: {}, body: null }),
    );
  });

  it("returns an empty body and empty content type when absent, and treats opaqueredirect as signedOut", async () => {
    const { ask } = mountRelay();
    answerFetch(new Response(null, { status: 204 }));
    expect(
      await ask({ seq: 1, method: "POST", path: preferencesRequest.path, headers: null }),
    ).toEqual({
      seq: 1,
      tag: "reply",
      status: 204,
      contentType: "",
      retryAfter: null,
      body: "",
    });
    answerFetch(Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" }));
    expect(await ask({ seq: 2, ...listRequest(headers, 0) })).toEqual({
      seq: 2,
      tag: "signedOut",
    });
  });

  it("reports offOrigin if location changes after connecting, and ignores non-sequenced messages", async () => {
    const { ask, pair, sent } = mountRelay();
    pair.workerPort.postMessage(null);
    pair.workerPort.postMessage("text");
    pair.workerPort.postMessage({ method: "POST" });
    expect(sent).toEqual([]);
    expect(await ask({ seq: 1 })).toEqual({ seq: 1, tag: "refused" });
    expect(await ask({ seq: 2, method: "POST" })).toEqual({ seq: 2, tag: "refused" });
    expect(await ask({ seq: 3, path: preferencesRequest.path })).toEqual({
      seq: 3,
      tag: "refused",
    });
    onPage("https://evil.example");
    const fetchSpy = answerFetch(new Response("{}"));
    expect(await ask({ seq: 4, ...preferencesRequest })).toEqual({ seq: 4, tag: "offOrigin" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allows every request Kroger builds and never fetches outside the three atlas endpoints", async () => {
    const { ask } = mountRelay();
    const allowed = new Set([
      "POST /atlas/v1/modality/preferences",
      "GET /atlas/v1/savings-coupons/v2/coupons",
      "POST /atlas/v1/savings-coupons/v1/clip-unclip",
    ]);
    const built = fc.oneof(
      fc.constant(preferencesRequest),
      fc.nat().map((offset) => listRequest(headers, offset)),
      fc.constant(totalsRequest(headers)),
      fc.string({ unit: "binary" }).map((id) => clipRequest(headers, id)),
    );
    await fc.assert(
      fc.asyncProperty(built, async (request) => {
        const fetchSpy = answerFetch(new Response("{}"));
        expect(await ask({ seq: 1, ...request })).toMatchObject({ tag: "reply", status: 200 });
        expect(fetchSpy).toHaveBeenCalledOnce();
      }),
    );

    const pathArb = fc.oneof(
      fc.string(),
      fc.webUrl(),
      fc.webPath(),
      fc
        .constantFrom(...[...allowed].map((entry) => entry.split(" ")[1] ?? ""))
        .chain((base) => fc.string().map((suffix) => base + suffix)),
    );
    await fc.assert(
      fc.asyncProperty(pathArb, fc.constantFrom("GET", "POST"), async (path, method) => {
        const fetchSpy = answerFetch(new Response("{}"));
        const result = await ask({ seq: 1, method, path, headers: {}, body: null });
        const target = fetchSpy.mock.calls[0]?.[0];
        if (target === undefined) {
          expect(result).toEqual({ seq: 1, tag: "refused" });
          return;
        }
        const url = new URL(String(target));
        expect(url.origin).toBe(KROGER);
        expect(allowed).toContain(`${method} ${url.pathname}`);
      }),
    );
  });

  it("reads up to 4 MiB across chunks, decodes split UTF-8, and cancels streams past 4 MiB", async () => {
    const { ask } = mountRelay();
    const chunk = new Uint8Array(MiB).fill(0x61);
    answerFetch(new Response(streamOf([chunk, chunk, chunk, chunk]).body));
    const exact = await ask({ seq: 1, ...preferencesRequest });
    expect(exact).toMatchObject({ tag: "reply" });
    if (typeof exact === "object" && exact !== null && "body" in exact) {
      expect(String(exact.body).length).toBe(4 * MiB);
    }

    const bytes = new TextEncoder().encode('{"note":"☕"}');
    answerFetch(new Response(streamOf([bytes.slice(0, 10), bytes.slice(10)]).body));
    expect(await ask({ seq: 2, ...preferencesRequest })).toMatchObject({ body: '{"note":"☕"}' });

    const cancel = vi.fn();
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(MiB));
      },
      cancel,
    });
    answerFetch(new Response(endless));
    expect(await ask({ seq: 3, ...preferencesRequest })).toEqual({ seq: 3, tag: "tooLarge" });
    expect(cancel).toHaveBeenCalled();
    expect(pulled).toBeLessThan(8);
  });

  it("maps fetch and stream errors cleanly, including TimeoutError and AbortError DOMExceptions", async () => {
    const { ask } = mountRelay();
    const errorArb = fc.oneof(
      fc.anything(),
      fc.constant(new TypeError("Failed to fetch")),
      fc.constant(new DOMException("signal timed out", "TimeoutError")),
      fc.constant(new DOMException("aborted", "AbortError")),
      fc.constant(new DOMException("nope", "NotAllowedError")),
    );
    let sawTimeout = 0;
    let sawNetwork = 0;
    await fc.assert(
      fc.asyncProperty(errorArb, async (error) => {
        failFetchWith(error);
        const result = await ask({ seq: 1, ...preferencesRequest });
        const expected =
          error instanceof DOMException &&
          (error.name === "TimeoutError" || error.name === "AbortError")
            ? "timeout"
            : "network";
        if (expected === "timeout") {
          sawTimeout += 1;
        } else {
          sawNetwork += 1;
        }
        expect(result).toEqual({ seq: 1, tag: expected });
      }),
    );
    expect(sawTimeout).toBeGreaterThan(20);
    expect(sawNetwork).toBeGreaterThan(20);

    answerFetch(new Response(streamOf([new Uint8Array(8)], new TypeError("broken")).body));
    expect(await ask({ seq: 2, ...preferencesRequest })).toEqual({ seq: 2, tag: "network" });
  });

  it("aborts in-flight fetches on disconnect and handles a throwing postMessage", async () => {
    const { pair } = mountRelay();
    let capturedSignal: AbortSignal | undefined;
    let resolveFetch: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: unknown, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      }),
    );
    pair.workerPort.postMessage({ seq: 1, ...preferencesRequest });
    expect(capturedSignal?.aborted).toBe(false);
    pair.workerPort.disconnect();
    expect(capturedSignal?.aborted).toBe(true);
    resolveFetch?.(new Response("{}"));
    await Promise.resolve();

    const broken = mountRelay();
    broken.pair.pagePort.postMessage = () => {
      throw new Error("disconnected");
    };
    expect(() => broken.pair.workerPort.postMessage({ seq: 1, setHeaders: headers })).not.toThrow();
  });
});

describe("connectTab and TabSession", () => {
  it("accepts Chrome's own API object", () => {
    expectTypeOf<typeof chrome>().toExtend<Browser>();
  });

  it("injects relayInPage immediately into top frame isolated world, ignores unrelated ports, and handles concurrent calls", async () => {
    vi.useFakeTimers();
    const pair = createPortPair(MARK, { tab: { id: 7 }, frameId: 0 });
    const noSender = createPortPair(MARK, {});
    delete noSender.workerPort.sender;
    const noTab = createPortPair(MARK, { frameId: 0 });
    const wrongName = createPortPair("other", { tab: { id: 7 }, frameId: 0 });
    const wrongTab = createPortPair(MARK, { tab: { id: 8 }, frameId: 0 });
    const wrongFrame = createPortPair(MARK, { tab: { id: 7 }, frameId: 1 });
    const { browser, onConnect, executeScript } = createBrowser(async () => {
      onConnect.emit(noSender.workerPort);
      onConnect.emit(noTab.workerPort);
      onConnect.emit(wrongName.workerPort);
      onConnect.emit(wrongTab.workerPort);
      onConnect.emit(wrongFrame.workerPort);
      onConnect.emit(pair.workerPort);
      return [{ frameId: 0, result: "connected" }];
    });

    const connected = await settled(connectTab(browser, 7, MARK));
    expect(connected.kind).toBe("session");
    expect(vi.getTimerCount()).toBe(0);
    expect(executeScript).toHaveBeenCalledWith({
      target: { tabId: 7, frameIds: [0] },
      world: "ISOLATED",
      injectImmediately: true,
      func: relayInPage,
      args: [MARK],
    });
    expect(onConnect.count()).toBe(0);
    if (connected.kind !== "session") {
      return;
    }

    const received: unknown[] = [];
    pair.pagePort.onMessage.addListener((message) => {
      received.push(message);
    });
    const p1 = connected.session.setHeaders(headers);
    const p2 = connected.session.send(preferencesRequest);
    const p3 = connected.session.clip("42");

    pair.emitToWorker({ notSeq: true });
    pair.emitToWorker({ seq: 999, tag: "ready" });
    pair.emitToWorker({ seq: 3, tag: "reply", ...okReply });
    pair.emitToWorker({ seq: 1, tag: "ready" });
    pair.emitToWorker({ seq: 2, tag: "signedOut" });

    expect(await settled(p1)).toBeNull();
    expect(await settled(p2)).toEqual({ kind: "signedOut" });
    expect(await settled(p3)).toEqual({ kind: "reply", reply: okReply });
    expect(vi.getTimerCount()).toBe(0);
    expect(received).toEqual([
      { seq: 1, setHeaders: headers },
      {
        seq: 2,
        method: preferencesRequest.method,
        path: preferencesRequest.path,
        headers: preferencesRequest.headers,
        body: preferencesRequest.body,
      },
      { seq: 3, clipId: "42" },
    ]);

    const disconnectSpy = vi.spyOn(pair.workerPort, "disconnect");
    const pendingBeforeClose = connected.session.clip("44");
    connected.session.close();
    connected.session.close();
    expect(disconnectSpy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(pair.workerListeners()).toBe(0);
    expect(await settled(pendingBeforeClose)).toEqual({ kind: "failed", cause: "network" });
    expect(await settled(connected.session.clip("43"))).toEqual({
      kind: "failed",
      cause: "network",
    });
  });

  it("handles port arriving after executeScript resolves", async () => {
    vi.useFakeTimers();
    const pair = createPortPair(MARK, { tab: { id: 7 }, frameId: 0 });
    const { browser, onConnect } = createBrowser(async () => [{ result: "connected" }]);
    const pending = connectTab(browser, 7, MARK);
    await Promise.resolve();
    onConnect.emit(pair.workerPort);
    const result = await settled(pending);
    expect(result.kind).toBe("session");
    if (result.kind === "session") {
      result.session.close();
    }
  });

  it.each<[unknown, Exchange["kind"], string]>([
    [[{ result: "offOrigin" }], "failed", "offPage"],
    [[{ result: "unexpected" }], "failed", "badShape"],
    [[{ result: "connected" }, { result: "connected" }], "failed", "badShape"],
    [{ 0: { result: "connected" }, length: 1 }, "failed", "badShape"],
    [[], "failed", "badShape"],
    [undefined, "failed", "badShape"],
  ])("maps bad handshake result %o to failed(%s)", async (results, _, cause) => {
    const pair = createPortPair(MARK, { tab: { id: 7 }, frameId: 0 });
    const disconnectSpy = vi.spyOn(pair.workerPort, "disconnect");
    const { browser, onConnect } = createBrowser(async () => {
      onConnect.emit(pair.workerPort);
      return results;
    });
    expect(await settled(connectTab(browser, 7, MARK))).toEqual({ kind: "failed", cause });
    expect(disconnectSpy).toHaveBeenCalledOnce();
    expect(onConnect.count()).toBe(0);
  });

  it("handles disconnect throwing during failed handshake cleanup and close", async () => {
    const pair = createPortPair(MARK, { tab: { id: 7 }, frameId: 0 });
    pair.workerPort.disconnect = () => {
      throw new Error("already gone");
    };
    const { browser, onConnect } = createBrowser(async () => {
      onConnect.emit(pair.workerPort);
      return [{ result: "offOrigin" }];
    });
    expect(await connectTab(browser, 7, MARK)).toEqual({ kind: "failed", cause: "offPage" });

    const okPair = createPortPair(MARK, { tab: { id: 7 }, frameId: 0 });
    okPair.workerPort.disconnect = () => {
      throw new Error("already gone");
    };
    const okBrowser = createBrowser(async () => {
      okBrowser.onConnect.emit(okPair.workerPort);
      return [{ result: "connected" }];
    });
    const session = await connectTab(okBrowser.browser, 7, MARK);
    expect(session.kind).toBe("session");
    if (session.kind === "session") {
      expect(() => session.session.close()).not.toThrow();
    }
  });

  it("times out connectTab and individual session requests at 30 s", async () => {
    vi.useFakeTimers();
    const hanging = createBrowser(() => new Promise(() => undefined));
    const pendingConnect = connectTab(hanging.browser, 7, MARK);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await settled(pendingConnect)).toEqual({ kind: "failed", cause: "frozenOrTimedOut" });
    expect(hanging.onConnect.count()).toBe(0);

    const { session } = await openSession();
    const req = session.clip("1");
    await vi.advanceTimersByTimeAsync(29_999);
    let done = false;
    void req.then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await settled(req)).toEqual({ kind: "failed", cause: "frozenOrTimedOut" });
    expect(vi.getTimerCount()).toBe(0);
    session.close();
  });

  it("settles all in-flight calls with causeOf immediately on port disconnect or throwing postMessage", async () => {
    vi.useFakeTimers();
    const { pair, session } = await openSession(() =>
      Promise.reject(new Error("No tab with id: 7")),
    );
    const c1 = session.clip("1");
    const c2 = session.setHeaders(headers);
    pair.disconnectFromPage();
    expect(pair.workerListeners()).toBe(0);
    expect(await settled(c1)).toEqual({ kind: "failed", cause: "tabGone" });
    expect(await settled(c2)).toEqual({ kind: "failed", cause: "tabGone" });
    expect(vi.getTimerCount()).toBe(0);
    expect(await settled(session.send(preferencesRequest))).toEqual({
      kind: "failed",
      cause: "tabGone",
    });

    const hangingCause = await openSession(() => new Promise(() => undefined));
    const c3 = hangingCause.session.clip("2");
    hangingCause.pair.disconnectFromPage();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await settled(c3)).toEqual({ kind: "failed", cause: "frozenOrTimedOut" });

    const broken = await openSession(
      () => Promise.resolve({ frozen: true, url: `${KROGER}/` }),
      (p) => {
        p.workerPort.postMessage = () => {
          throw new Error("disconnected");
        };
      },
    );
    expect(await settled(broken.session.clip("1"))).toEqual({
      kind: "failed",
      cause: "frozenOrTimedOut",
    });
  });

  it("maps every page result tag, bad shapes, and 4 MiB boundary accurately", async () => {
    vi.useFakeTimers();
    const { pair, session } = await openSession();
    let nextResult: unknown;
    pair.pagePort.onMessage.addListener((message) => {
      if (typeof message === "object" && message !== null && "seq" in message) {
        const extra =
          typeof nextResult === "object" && nextResult !== null ? nextResult : { tag: nextResult };
        pair.emitToWorker({ seq: message.seq, ...extra });
      }
    });

    const cases: [PageResult | { tag: "constructor" }, Exchange][] = [
      [{ tag: "signedOut" }, { kind: "signedOut" }],
      [{ tag: "offOrigin" }, { kind: "failed", cause: "offPage" }],
      [{ tag: "refused" }, { kind: "failed", cause: "badShape" }],
      [{ tag: "tooLarge" }, { kind: "failed", cause: "badShape" }],
      [{ tag: "timeout" }, { kind: "failed", cause: "frozenOrTimedOut" }],
      [{ tag: "network" }, { kind: "failed", cause: "network" }],
      [{ tag: "constructor" }, { kind: "failed", cause: "badShape" }],
    ];
    for (const [pageResult, expected] of cases) {
      nextResult = pageResult;
      expect(await settled(session.send(preferencesRequest))).toEqual(expected);
    }

    nextResult = { tag: "notReady" };
    expect(await settled(session.setHeaders(headers))).toEqual({
      kind: "failed",
      cause: "badShape",
    });

    for (const bad of [
      { tag: "reply", ...okReply, status: 99 },
      { tag: "reply", ...okReply, status: 600 },
      { tag: "reply", ...okReply, status: 200.5 },
      { tag: "reply", ...okReply, contentType: 1 },
      { tag: "reply", ...okReply, retryAfter: 120 },
      { tag: "reply", ...okReply, body: undefined },
      { tag: "reply", ...okReply, body: "x".repeat(4 * MiB + 1) },
    ]) {
      nextResult = bad;
      expect(await settled(session.send(preferencesRequest))).toEqual({
        kind: "failed",
        cause: "badShape",
      });
    }

    for (const status of [100, 599]) {
      const body = "x".repeat(4 * MiB);
      nextResult = { tag: "reply", ...okReply, status, body };
      expect(await settled(session.send(preferencesRequest))).toEqual({
        kind: "reply",
        reply: { ...okReply, status, body },
      });
    }

    const wellFormed = fc.record({
      status: fc.integer({ min: 100, max: 599 }),
      contentType: fc.string(),
      retryAfter: fc.option(fc.string(), { nil: null }),
      body: fc.string(),
    });
    const anyResult = fc.oneof(
      fc.anything(),
      wellFormed.map((value) => ({ tag: "reply", ...value })),
    );
    await fc.assert(
      fc.asyncProperty(anyResult, async (value) => {
        nextResult = value;
        const exchange = await settled(session.send(preferencesRequest));
        expect(["reply", "signedOut", "failed"]).toContain(exchange.kind);
        if (exchange.kind === "reply") {
          expect({ tag: "reply", ...exchange.reply }).toEqual(value);
        }
      }),
    );

    session.close();
  });

  it.each<[string, () => Promise<TabState>, string]>([
    ["the tab is gone", () => Promise.reject(new Error("No tab with id: 3")), "tabGone"],
    [
      "the tab is frozen",
      () => Promise.resolve({ frozen: true, url: `${KROGER}/` }),
      "frozenOrTimedOut",
    ],
    [
      "the tab is discarded",
      () => Promise.resolve({ discarded: true, url: `${KROGER}/` }),
      "frozenOrTimedOut",
    ],
    ["the tab has no readable address", () => Promise.resolve({ frozen: false }), "offPage"],
    [
      "the tab is off kroger",
      () => Promise.resolve({ url: "https://login.kroger.com/" }),
      "offPage",
    ],
    ["the tab is still on kroger", () => Promise.resolve({ url: `${KROGER}/savings/` }), "network"],
  ])("names the cause of a failed injection when %s", async (_, getTab, cause) => {
    const { browser } = createBrowser(() => Promise.reject(new Error("Cannot access")), getTab);
    expect(await settled(connectTab(browser, 3, MARK))).toEqual({ kind: "failed", cause });
  });
});

describe("probeTab", () => {
  it("returns the page url when probeHref succeeds", async () => {
    vi.useFakeTimers();
    const { browser, executeScript } = createBrowser(async () => [
      { frameId: 0, result: `${KROGER}/signin?redirectUrl=x` },
    ]);
    expect(await settled(probeTab(browser, 5))).toEqual({
      kind: "url",
      url: `${KROGER}/signin?redirectUrl=x`,
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(executeScript).toHaveBeenCalledWith({
      target: { tabId: 5, frameIds: [0] },
      world: "ISOLATED",
      injectImmediately: true,
      func: probeHref,
    });
  });

  it("distinguishes error pages, gone tabs, bad probe shapes, and other failures", async () => {
    const errorPage = createBrowser(() =>
      Promise.reject(new Error("Frame with ID 0 is showing error page")),
    );
    expect(await settled(probeTab(errorPage.browser, 5))).toEqual({ kind: "errorPage" });

    const gone = createBrowser(
      () => Promise.reject(new Error("Cannot access")),
      () => Promise.reject(new Error("No tab with id: 5")),
    );
    expect(await settled(probeTab(gone.browser, 5))).toEqual({ kind: "tabGone" });

    const other = createBrowser(
      () => Promise.reject(new Error("Cannot access")),
      () => Promise.resolve({ url: `${KROGER}/signin` }),
    );
    expect(await settled(probeTab(other.browser, 5))).toEqual({ kind: "failed" });

    const badShape = createBrowser(async () => [{ result: 123 }]);
    expect(await settled(probeTab(badShape.browser, 5))).toEqual({ kind: "failed" });

    const twoFrames = createBrowser(async () => [{ result: KROGER }, { result: KROGER }]);
    expect(await settled(probeTab(twoFrames.browser, 5))).toEqual({ kind: "failed" });

    const empty = createBrowser(async () => []);
    expect(await settled(probeTab(empty.browser, 5))).toEqual({ kind: "failed" });
  });

  it("times out after 30 s when the tab hangs", async () => {
    vi.useFakeTimers();
    const hanging = createBrowser(() => new Promise(() => undefined));
    const pending = probeTab(hanging.browser, 5);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await settled(pending)).toEqual({ kind: "failed" });
    expect(vi.getTimerCount()).toBe(0);
  });
});
