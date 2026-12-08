import fc from "fast-check";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  clipRequest,
  listRequest,
  preferencesRequest,
  type Request,
  totalsRequest,
} from "../src/requests.ts";
import {
  type Browser,
  type Exchange,
  fetchInPage,
  type PageResult,
  send,
  type TabState,
} from "../src/transport.ts";

const KROGER = "https://www.kroger.com";
const MiB = 1024 * 1024;

const onPage = (origin = KROGER) => {
  vi.stubGlobal("location", { origin });
};

const answer = (response: Response | Promise<Response>) => {
  const fetchSpy = vi.fn<typeof fetch>(() => Promise.resolve(response));
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
};

const failWith = (error: unknown) => {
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

const headers = { "x-facility-id": "01400473" };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("fetchInPage", () => {
  it("sends an allowed request same-origin, without following redirects, with a 25 s timeout", async () => {
    onPage();
    const signal = new AbortController().signal;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(signal);
    const fetchSpy = answer(new Response("{}", { status: 200 }));
    const request = clipRequest(headers, "4259310");
    await fetchInPage(request);
    expect(timeout).toHaveBeenCalledWith(25_000);
    expect(fetchSpy).toHaveBeenCalledWith(new URL(`${KROGER}${request.path}`), {
      method: "POST",
      headers,
      body: request.body,
      credentials: "same-origin",
      redirect: "manual",
      signal,
    });
  });

  it("returns Kroger's status, content type, retry hint and body", async () => {
    onPage();
    answer(
      new Response('{"ok":true}', {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "120" },
      }),
    );
    expect(await fetchInPage(preferencesRequest)).toEqual({
      tag: "reply",
      status: 429,
      contentType: "application/json",
      retryAfter: "120",
      body: '{"ok":true}',
    });
  });

  it("returns an empty body and no content type when Kroger sends neither", async () => {
    onPage();
    answer(new Response(null, { status: 204 }));
    expect(await fetchInPage(preferencesRequest)).toEqual({
      tag: "reply",
      status: 204,
      contentType: "",
      retryAfter: null,
      body: "",
    });
  });

  it("treats a redirect as signed out", async () => {
    onPage();
    answer(Object.defineProperty(new Response(null), "type", { value: "opaqueredirect" }));
    expect(await fetchInPage(listRequest(headers, 0))).toEqual({ tag: "signedOut" });
  });

  it.each([
    "http://www.kroger.com",
    "https://login.kroger.com",
    "https://www.kroger.com.evil.example",
    "null",
  ])("refuses to run on %s", async (origin) => {
    onPage(origin);
    const fetchSpy = answer(new Response("{}"));
    expect(await fetchInPage(preferencesRequest)).toEqual({ tag: "offOrigin" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  const refused: [string, Request][] = [
    ["another atlas path", { ...preferencesRequest, path: "/atlas/v1/stores" }],
    ["a GET to the clip path", { ...clipRequest(headers, "1"), method: "GET" }],
    ["a POST to the list path", { ...listRequest(headers, 0), method: "POST" }],
    [
      "a protocol-relative path",
      { ...preferencesRequest, path: "//evil.example/atlas/v1/modality/preferences" },
    ],
    [
      "an absolute foreign URL",
      { ...preferencesRequest, path: "https://evil.example/atlas/v1/modality/preferences" },
    ],
    [
      "a path that climbs out",
      { ...preferencesRequest, path: "/atlas/v1/modality/preferences/../../../auth/api/sign-in" },
    ],
    [
      "a path with a trailing slash",
      { ...preferencesRequest, path: "/atlas/v1/modality/preferences/" },
    ],
    ["a path that does not parse", { ...preferencesRequest, path: "http://[" }],
  ];
  it.each(refused)("refuses %s without fetching", async (_, request) => {
    onPage();
    const fetchSpy = answer(new Response("{}"));
    expect(await fetchInPage(request)).toEqual({ tag: "refused" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allows every request the Kroger module builds", async () => {
    onPage();
    const built = fc.oneof(
      fc.constant(preferencesRequest),
      fc.nat().map((offset) => listRequest(headers, offset)),
      fc.constant(totalsRequest(headers)),
      fc.string({ unit: "binary" }).map((id) => clipRequest(headers, id)),
    );
    await fc.assert(
      fc.asyncProperty(built, async (request) => {
        const fetchSpy = answer(new Response("{}"));
        expect(await fetchInPage(request)).toMatchObject({ tag: "reply", status: 200 });
        expect(fetchSpy).toHaveBeenCalledOnce();
      }),
    );
  });

  it("never fetches a path outside the three atlas endpoints, whatever the request", async () => {
    onPage();
    const allowed = new Set([
      "POST /atlas/v1/modality/preferences",
      "GET /atlas/v1/savings-coupons/v2/coupons",
      "POST /atlas/v1/savings-coupons/v1/clip-unclip",
    ]);
    const path = fc.oneof(
      fc.string(),
      fc.webUrl(),
      fc.webPath(),
      fc
        .constantFrom(...[...allowed].map((entry) => entry.split(" ")[1] ?? ""))
        .chain((base) => fc.string().map((suffix) => base + suffix)),
    );
    await fc.assert(
      fc.asyncProperty(path, fc.constantFrom("GET", "POST"), async (requestPath, method) => {
        const fetchSpy = answer(new Response("{}"));
        const result = await fetchInPage({ method, path: requestPath, headers: {}, body: null });
        const target = fetchSpy.mock.calls[0]?.[0];
        if (target === undefined) {
          expect(result).toEqual({ tag: "refused" });
          return;
        }
        const url = new URL(String(target));
        expect(url.origin).toBe(KROGER);
        expect(allowed).toContain(`${method} ${url.pathname}`);
      }),
    );
  });

  it.each<[string, unknown, PageResult["tag"]]>([
    ["a network failure", new TypeError("Failed to fetch"), "network"],
    ["the 25 s timeout", new DOMException("signal timed out", "TimeoutError"), "timeout"],
    ["an abort", new DOMException("aborted", "AbortError"), "timeout"],
    ["another DOM error", new DOMException("nope", "NotAllowedError"), "network"],
  ])("reports %s without throwing", async (_, error, tag) => {
    onPage();
    failWith(error);
    expect(await fetchInPage(preferencesRequest)).toEqual({ tag });
  });

  it("never throws, whatever fetch rejects with", async () => {
    onPage();
    await fc.assert(
      fc.asyncProperty(fc.anything(), async (error) => {
        failWith(error);
        expect(await fetchInPage(preferencesRequest)).toEqual({ tag: "network" });
      }),
    );
  });

  it("reads a body of exactly 2 MiB across chunks", async () => {
    onPage();
    const chunk = new Uint8Array(MiB).fill(0x61);
    answer(new Response(streamOf([chunk, chunk]).body));
    const result = await fetchInPage(preferencesRequest);
    expect(result.tag === "reply" && result.body.length).toBe(2 * MiB);
  });

  it("stops reading and cancels the download past 2 MiB", async () => {
    onPage();
    const cancel = vi.fn();
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(MiB / 2));
      },
      cancel,
    });
    answer(new Response(endless));
    expect(await fetchInPage(preferencesRequest)).toEqual({ tag: "tooLarge" });
    expect(cancel).toHaveBeenCalled();
    expect(pulled).toBeLessThan(8);
  });

  it("decodes a character split across chunks", async () => {
    onPage();
    const bytes = new TextEncoder().encode('{"note":"☕"}');
    answer(new Response(streamOf([bytes.slice(0, 10), bytes.slice(10)]).body));
    expect(await fetchInPage(preferencesRequest)).toMatchObject({ body: '{"note":"☕"}' });
  });

  it.each<[string, unknown, PageResult["tag"]]>([
    ["breaks", new TypeError("network error"), "network"],
    ["times out", new DOMException("signal timed out", "TimeoutError"), "timeout"],
  ])("reports a body that %s mid-download", async (_, error, tag) => {
    onPage();
    answer(new Response(streamOf([new Uint8Array(10)], error).body));
    expect(await fetchInPage(preferencesRequest)).toEqual({ tag });
  });
});

type Execute = Browser["scripting"]["executeScript"];

const browserWith = (
  execute: Execute,
  getTab: (tabId: number) => Promise<TabState> = () => Promise.resolve({}),
) => ({
  scripting: { executeScript: vi.fn(execute) },
  tabs: { get: vi.fn(getTab) },
});

const pageAnswers = (result: unknown) =>
  browserWith(() => Promise.resolve([{ frameId: 0, documentId: "d", result }]));

const reply = { status: 200, contentType: "application/json", retryAfter: null, body: "{}" };

describe("send", () => {
  it("gives up after 30 s on a call that never settles, and clears its timer", async () => {
    vi.useFakeTimers();
    const browser = browserWith(() => new Promise(() => undefined));
    const pending = send(browser, 1, preferencesRequest);
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(await pending).toEqual({ kind: "failed", cause: "frozenOrTimedOut" });
    expect(browser.tabs.get).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("injects the request function into the tab's top frame in the isolated world", async () => {
    const browser = pageAnswers({ tag: "reply", ...reply });
    const request = listRequest(headers, 72);
    expect(await send(browser, 7, request)).toEqual({ kind: "reply", reply });
    expect(browser.scripting.executeScript).toHaveBeenCalledWith({
      target: { tabId: 7, frameIds: [0] },
      world: "ISOLATED",
      func: fetchInPage,
      args: [request],
    });
    expect(browser.tabs.get).not.toHaveBeenCalled();
  });

  it("accepts Chrome's own API object", () => {
    expectTypeOf<typeof chrome>().toExtend<Browser>();
  });

  it.each<[PageResult | { tag: "constructor" }, Exchange]>([
    [{ tag: "signedOut" }, { kind: "signedOut" }],
    [{ tag: "offOrigin" }, { kind: "failed", cause: "offPage" }],
    [{ tag: "refused" }, { kind: "failed", cause: "badShape" }],
    [{ tag: "tooLarge" }, { kind: "failed", cause: "badShape" }],
    [{ tag: "timeout" }, { kind: "failed", cause: "frozenOrTimedOut" }],
    [{ tag: "network" }, { kind: "failed", cause: "network" }],
    [{ tag: "constructor" }, { kind: "failed", cause: "badShape" }],
  ])("maps the page result %o to %o", async (result, expected) => {
    expect(await send(pageAnswers(result), 1, preferencesRequest)).toEqual(expected);
  });

  it.each([
    ["nothing", undefined],
    ["no results", []],
    [
      "two frames",
      [{ result: { tag: "reply", ...reply } }, { result: { tag: "reply", ...reply } }],
    ],
    ["a result without a value", [{ frameId: 0 }]],
    ["status 0", [{ result: { tag: "reply", ...reply, status: 0 } }]],
    ["status 99", [{ result: { tag: "reply", ...reply, status: 99 } }]],
    ["status 600", [{ result: { tag: "reply", ...reply, status: 600 } }]],
    ["a fractional status", [{ result: { tag: "reply", ...reply, status: 200.5 } }]],
    ["a NaN status", [{ result: { tag: "reply", ...reply, status: Number.NaN } }]],
    ["a string status", [{ result: { tag: "reply", ...reply, status: "200" } }]],
    ["a numeric content type", [{ result: { tag: "reply", ...reply, contentType: 1 } }]],
    ["a numeric retry hint", [{ result: { tag: "reply", ...reply, retryAfter: 120 } }]],
    ["no body", [{ result: { tag: "reply", ...reply, body: undefined } }]],
    ["a body over 2 MiB", [{ result: { tag: "reply", ...reply, body: "x".repeat(2 * MiB + 1) } }]],
  ])("reports a bad shape for %s", async (_, results) => {
    const browser = browserWith(() => Promise.resolve(results));
    expect(await send(browser, 1, preferencesRequest)).toEqual({
      kind: "failed",
      cause: "badShape",
    });
  });

  it("accepts a body of exactly 2 MiB and the edges of the status range", async () => {
    for (const status of [100, 599]) {
      const body = "x".repeat(2 * MiB);
      const result = await send(
        pageAnswers({ tag: "reply", ...reply, status, body }),
        1,
        preferencesRequest,
      );
      expect(result).toEqual({ kind: "reply", reply: { ...reply, status, body } });
    }
  });

  const wellFormed = fc.record({
    status: fc.integer({ min: 100, max: 599 }),
    contentType: fc.string(),
    retryAfter: fc.option(fc.string(), { nil: null }),
    body: fc.string(),
  });

  it("passes every well-formed reply through unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(wellFormed, async (value) => {
        const exchange = await send(pageAnswers({ tag: "reply", ...value }), 1, preferencesRequest);
        expect(exchange).toEqual({ kind: "reply", reply: value });
      }),
    );
  });

  it("turns any value the page hands back into a known result, and a reply only when it is well formed", async () => {
    const validReply = wellFormed.map((value) => ({ tag: "reply", ...value }));
    const result = fc.oneof(
      fc.anything(),
      validReply,
      validReply.chain((valid) =>
        fc
          .constantFrom(...Object.keys(valid))
          .chain((key) => fc.anything().map((value) => ({ ...valid, [key]: value }))),
      ),
    );
    await fc.assert(
      fc.asyncProperty(result, async (value) => {
        const exchange = await send(pageAnswers(value), 1, preferencesRequest);
        expect(["reply", "signedOut", "failed"]).toContain(exchange.kind);
        if (exchange.kind === "reply") {
          expect({ tag: "reply", ...exchange.reply }).toEqual(value);
          expect(Number.isInteger(exchange.reply.status)).toBe(true);
        }
      }),
    );
  });

  it.each<[string, () => Promise<TabState>, string]>([
    ["the tab is gone", () => Promise.reject(new Error("No tab with id: 1")), "tabGone"],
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
    ["the tab shows Kroger's sign-in", () => Promise.resolve({ frozen: false }), "offPage"],
    [
      "the tab is on a look-alike host",
      () => Promise.resolve({ url: "https://www.kroger.com.evil.example/" }),
      "offPage",
    ],
    [
      "the tab is on Kroger",
      () =>
        Promise.resolve({ frozen: false, discarded: false, url: `${KROGER}/savings/cl/coupons/` }),
      "network",
    ],
  ])("names the cause of a failed injection when %s", async (_, getTab, cause) => {
    const browser = browserWith(() => Promise.reject(new Error("Cannot access")), getTab);
    expect(await send(browser, 3, preferencesRequest)).toEqual({ kind: "failed", cause });
    expect(browser.tabs.get).toHaveBeenCalledWith(3);
  });

  it("names the cause when executeScript throws instead of rejecting", async () => {
    const browser = browserWith(
      () => {
        throw new TypeError("Error in invocation of scripting.executeScript");
      },
      () => Promise.resolve({ url: `${KROGER}/savings/cl/coupons/` }),
    );
    expect(await send(browser, 3, preferencesRequest)).toEqual({
      kind: "failed",
      cause: "network",
    });
  });

  it("never throws, whatever executeScript and tabs.get reject or resolve with", async () => {
    const settle = fc.oneof(
      fc.anything().map((value) => () => Promise.reject(value)),
      fc.anything().map((value) => () => Promise.resolve(value)),
    );
    const tab = fc.oneof(
      fc.anything().map((value) => () => Promise.reject(value)),
      fc
        .record({
          url: fc.option(fc.webUrl(), { nil: undefined }),
          frozen: fc.boolean(),
          discarded: fc.boolean(),
        })
        .map((value) => () => Promise.resolve(value)),
    );
    await fc.assert(
      fc.asyncProperty(settle, tab, async (execute, getTab) => {
        const exchange = await send(browserWith(execute, getTab), 1, preferencesRequest);
        expect(["reply", "signedOut", "failed"]).toContain(exchange.kind);
      }),
    );
  });

  it("keeps the 30 s limit when naming the cause hangs too", async () => {
    vi.useFakeTimers();
    const browser = browserWith(
      () => Promise.reject(new Error("Frame removed")),
      () => new Promise(() => undefined),
    );
    const pending = send(browser, 1, preferencesRequest);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await pending).toEqual({ kind: "failed", cause: "frozenOrTimedOut" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears its timer when the page answers", async () => {
    vi.useFakeTimers();
    await send(pageAnswers({ tag: "reply", ...reply }), 1, preferencesRequest);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a page answer that arrives after the deadline", async () => {
    vi.useFakeTimers();
    let rejectLate: (reason: Error) => void = () => undefined;
    const late = new Promise<unknown>((_, reject) => {
      rejectLate = reject;
    });
    const pending = send(
      browserWith(() => late),
      1,
      preferencesRequest,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    rejectLate(new Error("Tab closed"));
    expect(await pending).toEqual({ kind: "failed", cause: "frozenOrTimedOut" });
  });
});
