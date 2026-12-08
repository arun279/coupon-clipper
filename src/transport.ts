import type { Reply, Request } from "./kroger.ts";
import { at, isWhole } from "./shape.ts";

declare const tabIdBrand: unique symbol;
export type TabId = number & { readonly [tabIdBrand]: "TabId" };

export const isTabId = (value: unknown): value is TabId => isWhole(value);

type FailureCause = "tabGone" | "frozenOrTimedOut" | "network" | "offPage" | "badShape";

export type PageResult =
  | ({ tag: "reply" } & Reply)
  | { tag: "signedOut" | "offOrigin" | "refused" | "tooLarge" | "timeout" | "network" };

export type Exchange =
  | { kind: "reply"; reply: Reply }
  | { kind: "signedOut" }
  | { kind: "failed"; cause: FailureCause };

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

interface FetchInjection {
  target: { tabId: TabId; frameIds: number[] };
  world: "ISOLATED";
  injectImmediately: true;
  func: typeof fetchInPage;
  args: [Request];
}

interface ProbeInjection {
  target: { tabId: TabId; frameIds: number[] };
  world: "ISOLATED";
  injectImmediately: true;
  func: typeof probeHref;
}

export interface Browser {
  scripting: {
    executeScript(injection: FetchInjection): Promise<unknown>;
    executeScript(injection: ProbeInjection): Promise<unknown>;
  };
  tabs: { get(tabId: TabId): Promise<TabState> };
}

const REQUEST_DEADLINE_MS = 30_000;
const MAX_BODY_CHARS = 4 * 1024 * 1024;
const ERROR_PAGE_SNIPPET = "showing error page";

export function probeHref(): string {
  return location.href;
}

export async function fetchInPage(request: Request): Promise<PageResult> {
  const origin = "https://www.kroger.com";
  const maxBytes = 4 * 1024 * 1024;
  const methods = new Map([
    ["/atlas/v1/modality/preferences", "POST"],
    ["/atlas/v1/savings-coupons/v2/coupons", "GET"],
    ["/atlas/v1/savings-coupons/v1/clip-unclip", "POST"],
  ]);
  try {
    if (location.origin !== origin) {
      return { tag: "offOrigin" };
    }
    const url = URL.parse(request.path, origin);
    if (url?.origin !== origin || methods.get(url.pathname) !== request.method) {
      return { tag: "refused" };
    }
    const response = await fetch(url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      credentials: "same-origin",
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
    });
    if (response.type === "opaqueredirect") {
      return { tag: "signedOut" };
    }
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
  } catch (error) {
    const timedOut =
      error instanceof DOMException &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    return { tag: timedOut ? "timeout" : "network" };
  }
}

const failed = (cause: FailureCause): Exchange => ({ kind: "failed", cause });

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

const toExchange = (results: unknown): Exchange => {
  const result = singleResult(results);
  const tag = at(result, "tag");
  const reply = tag === "reply" ? toReply(result) : undefined;
  if (reply !== undefined) {
    return { kind: "reply", reply };
  }
  return pageFailures.get(tag) ?? failed("badShape");
};

const causeOf = async (browser: Browser, tabId: TabId): Promise<FailureCause> => {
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

const injectFetch = async (browser: Browser, tabId: TabId, request: Request) =>
  browser.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: "ISOLATED",
    injectImmediately: true,
    func: fetchInPage,
    args: [request],
  });

const exchange = (browser: Browser, tabId: TabId, request: Request): Promise<Exchange> =>
  injectFetch(browser, tabId, request).then(toExchange, () => causeOf(browser, tabId).then(failed));

export const send = (browser: Browser, tabId: TabId, request: Request): Promise<Exchange> =>
  withDeadline(exchange(browser, tabId, request), failed("frozenOrTimedOut"));

const injectProbe = async (browser: Browser, tabId: TabId) =>
  browser.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    world: "ISOLATED",
    injectImmediately: true,
    func: probeHref,
  });

export const probeTab = (browser: Browser, tabId: TabId): Promise<ProbeResult> => {
  const work = injectProbe(browser, tabId).then(
    (results): ProbeResult => {
      const url = singleResult(results);
      return typeof url === "string" ? { kind: "url", url } : { kind: "failed" };
    },
    async (error: unknown): Promise<ProbeResult> => {
      if (error instanceof Error && error.message.includes(ERROR_PAGE_SNIPPET)) {
        return { kind: "errorPage" };
      }
      return (await causeOf(browser, tabId)) === "tabGone"
        ? { kind: "tabGone" }
        : { kind: "failed" };
    },
  );
  return withDeadline(work, { kind: "failed" });
};
