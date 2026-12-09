import { clipReply, listBody, preferences } from "../replies.ts";

export interface FakeCoupon {
  readonly id: string;
  readonly addedToCard: boolean;
  readonly canBeAddedToCard: boolean;
  readonly specialSavings: readonly { readonly name: string }[];
}

export interface KrogerScenario {
  coupons: FakeCoupon[];
  signedIn: boolean;
  clipDelayMs: number;
  clipStatus: "success" | "blocked" | "cardFull" | "failing";
  retryAfter: string | null;
  malformedList: boolean;
  initialClippedCount: number;
  cardSavingsTotal: number;
  onClipStart?: (inFlight: number, totalStarted: number) => void;
  clipGate?: Promise<void> | null;
}

interface RequestLog {
  readonly method: string;
  readonly path: string;
  readonly host: string;
}

export type FakeHttpResponse =
  | {
      readonly kind: "fulfill";
      readonly status: number;
      readonly headers: Readonly<Record<string, string>>;
      readonly body: string;
    }
  | {
      readonly kind: "fail";
      readonly reason: "BlockedByClient";
    };

export interface FakeKrogerController {
  readonly scenario: KrogerScenario;
  readonly requests: RequestLog[];
  readonly strayHosts: string[];
  readonly stats: () => {
    readonly totalRequests: number;
    readonly signinCount: number;
    readonly prefCalls: number;
    readonly listCalls: number;
    readonly clipCalls: number;
    readonly totalsCalls: number;
    readonly peakInFlightClips: number;
  };
  readonly resetCounts: () => void;
  readonly handleRequest: (method: string, rawUrl: string) => Promise<FakeHttpResponse>;
}

const makeCoupon = (index: number, overrides: Partial<FakeCoupon> = {}): FakeCoupon => ({
  id: `fake-coupon-${String(index)}`,
  addedToCard: false,
  canBeAddedToCard: true,
  specialSavings: [],
  ...overrides,
});

export const makeCoupons = (count: number): FakeCoupon[] =>
  Array.from({ length: count }, (_, i) => makeCoupon(i + 1));

const buildListResponse = (
  coupons: readonly FakeCoupon[],
  clippedCount: number,
  savingsTotal: number,
) => {
  const base = listBody(coupons, false);
  return {
    ...base,
    meta: {
      coupons: {
        ...base.meta.coupons,
        userSavingsInfoByType: {
          ...base.meta.coupons.userSavingsInfoByType,
          standard: {
            clippedCount,
            clippedSavingsTotalValue: savingsTotal,
          },
        },
      },
    },
  };
};

const jsonResponse = (
  status: number,
  body: unknown,
  retryAfter: string | null = null,
): FakeHttpResponse => {
  const headers: Record<string, string> = { "content-type": "application/json; charset=utf-8" };
  if (retryAfter !== null) {
    headers["retry-after"] = retryAfter;
  }
  return {
    kind: "fulfill",
    status,
    headers,
    body: JSON.stringify(body),
  };
};

const htmlResponse = (title: string, bodyText: string): FakeHttpResponse => ({
  kind: "fulfill",
  status: 200,
  headers: { "content-type": "text/html; charset=utf-8" },
  body: `<!doctype html><link rel="icon" href="data:,"><title>${title}</title><main>${bodyText}</main>`,
});

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export const createFakeKroger = (initial: Partial<KrogerScenario> = {}): FakeKrogerController => {
  const scenario: KrogerScenario = {
    coupons: makeCoupons(3),
    signedIn: true,
    clipDelayMs: 0,
    clipStatus: "success",
    retryAfter: null,
    malformedList: false,
    initialClippedCount: 10,
    cardSavingsTotal: 318.45,
    clipGate: null,
    ...initial,
  };

  const requests: RequestLog[] = [];
  const strayHosts: string[] = [];
  let inFlightClips = 0;
  let peakInFlightClips = 0;
  let clippedThisRun = 0;
  let clipStartedCount = 0;

  const resetCounts = () => {
    requests.length = 0;
    strayHosts.length = 0;
    inFlightClips = 0;
    peakInFlightClips = 0;
    clippedThisRun = 0;
    clipStartedCount = 0;
  };

  const handleClip = async (): Promise<FakeHttpResponse> => {
    inFlightClips += 1;
    clipStartedCount += 1;
    if (inFlightClips > peakInFlightClips) {
      peakInFlightClips = inFlightClips;
    }
    scenario.onClipStart?.(inFlightClips, clipStartedCount);
    try {
      if (scenario.clipGate !== null && scenario.clipGate !== undefined) {
        await scenario.clipGate;
      }
      if (scenario.clipDelayMs > 0) {
        await sleep(scenario.clipDelayMs);
      }
      if (scenario.clipStatus === "blocked") {
        return jsonResponse(429, { error: "rate_limited" }, scenario.retryAfter);
      }
      if (scenario.clipStatus === "cardFull") {
        return jsonResponse(422, { errors: { code: "TooManyCouponsOnCard" } });
      }
      if (scenario.clipStatus === "failing") {
        return jsonResponse(503, { error: "unavailable" });
      }
      clippedThisRun += 1;
      const ok = clipReply("success");
      return {
        kind: "fulfill",
        status: ok.status,
        headers: { "content-type": ok.contentType },
        body: ok.body,
      };
    } finally {
      inFlightClips -= 1;
    }
  };

  const handleSignin = (url: URL): FakeHttpResponse => {
    if (scenario.signedIn) {
      const redirect = url.searchParams.get("redirectUrl") ?? "/savings/cl/coupons/";
      return {
        kind: "fulfill",
        status: 302,
        headers: { location: `https://www.kroger.com${redirect}` },
        body: "",
      };
    }
    return {
      kind: "fulfill",
      status: 302,
      headers: { location: "https://login.kroger.com/oauth/authorize" },
      body: "",
    };
  };

  const handleCoupons = (url: URL): FakeHttpResponse => {
    if (scenario.malformedList) {
      return jsonResponse(200, { data: { coupons: [{ id: "broken-shape" }] }, meta: {} });
    }
    const isTotals = `${url.pathname}${url.search}`.includes("page.size=1&");
    const totalClipped = scenario.initialClippedCount + clippedThisRun;
    const body = buildListResponse(
      isTotals ? [] : scenario.coupons,
      totalClipped,
      scenario.cardSavingsTotal,
    );
    return jsonResponse(200, body);
  };

  const handleKrogerPath = async (url: URL): Promise<FakeHttpResponse> => {
    if (url.pathname === "/signin") {
      return handleSignin(url);
    }
    if (url.pathname.startsWith("/savings/cl/coupons")) {
      return htmlResponse("Kroger Digital Coupons", "Coupons");
    }
    if (url.pathname === "/atlas/v1/modality/preferences") {
      return jsonResponse(200, preferences);
    }
    if (url.pathname === "/atlas/v1/savings-coupons/v2/coupons") {
      return handleCoupons(url);
    }
    if (url.pathname === "/atlas/v1/savings-coupons/v1/clip-unclip") {
      return await handleClip();
    }
    return {
      kind: "fulfill",
      status: 404,
      headers: { "content-type": "text/plain" },
      body: "not found",
    };
  };

  const handleRequest = async (method: string, rawUrl: string): Promise<FakeHttpResponse> => {
    const url = new URL(rawUrl);
    if (url.hostname === "login.kroger.com" && !scenario.signedIn) {
      return htmlResponse("Sign In", "Sign In");
    }
    if (url.hostname !== "www.kroger.com") {
      strayHosts.push(url.hostname);
      return { kind: "fail", reason: "BlockedByClient" };
    }
    requests.push({ method, path: `${url.pathname}${url.search}`, host: url.hostname });
    return await handleKrogerPath(url);
  };

  const stats = () => ({
    totalRequests: requests.length,
    signinCount: requests.filter((r) => r.path.startsWith("/signin")).length,
    prefCalls: requests.filter((r) => r.path.startsWith("/atlas/v1/modality/preferences")).length,
    listCalls: requests.filter(
      (r) =>
        r.path.startsWith("/atlas/v1/savings-coupons/v2/coupons") &&
        !r.path.includes("page.size=1&"),
    ).length,
    clipCalls: requests.filter((r) => r.path.startsWith("/atlas/v1/savings-coupons/v1/clip-unclip"))
      .length,
    totalsCalls: requests.filter(
      (r) =>
        r.path.startsWith("/atlas/v1/savings-coupons/v2/coupons") &&
        r.path.includes("page.size=1&"),
    ).length,
    peakInFlightClips,
  });

  return { scenario, requests, strayHosts, stats, resetCounts, handleRequest };
};
