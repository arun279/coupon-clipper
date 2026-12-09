import { at } from "../../src/shape.ts";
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
  listSavingsTotal: number;
  cardSavingsTotal: number;
  onClipStart?: (inFlight: number, totalStarted: number) => void;
  clipGate?: Promise<void> | null;
}

interface IncomingRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly postData?: string | undefined;
}

interface RequestLog {
  readonly method: string;
  readonly path: string;
  readonly isTotals: boolean;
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
  readonly strayHosts: string[];
  readonly clippedCouponIds: string[];
  readonly lastBlockedAt: () => number | null;
  readonly stats: () => {
    readonly totalRequests: number;
    readonly prefCalls: number;
    readonly listCalls: number;
    readonly clipCalls: number;
    readonly totalsCalls: number;
    readonly peakInFlightClips: number;
  };
  readonly resetRunStats: () => void;
  readonly handleRequest: (incoming: IncomingRequest) => Promise<FakeHttpResponse>;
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

const headerValue = (
  headers: Readonly<Record<string, string>>,
  target: string,
): string | undefined => {
  const lowered = target.toLowerCase();
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === lowered) {
      return value;
    }
  }
  return undefined;
};

const expectedLafObject = JSON.stringify(preferences.data.modalityPreferences.lafObject);
const expectedFacilityId = (() => {
  const first = preferences.data.modalityPreferences.lafObject[0];
  if (first === undefined) {
    throw new Error("Recorded preferences fixture missing lafObject[0]");
  }
  return first.modality.handoffLocation.storeId;
})();

const parseClipCouponId = (incoming: IncomingRequest): string | undefined => {
  if (incoming.method !== "POST" || typeof incoming.postData !== "string") {
    return undefined;
  }
  if (
    headerValue(incoming.headers, "x-laf-object") !== expectedLafObject ||
    headerValue(incoming.headers, "x-facility-id") !== expectedFacilityId
  ) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(incoming.postData);
    const action = at(parsed, "action");
    const couponId = at(parsed, "couponId");
    return action === "CLIP" && typeof couponId === "string" && couponId.length > 0
      ? couponId
      : undefined;
  } catch {
    return undefined;
  }
};

export const createFakeKroger = (initial: Partial<KrogerScenario> = {}): FakeKrogerController => {
  const scenario: KrogerScenario = {
    coupons: makeCoupons(3),
    signedIn: true,
    clipDelayMs: 0,
    clipStatus: "success",
    retryAfter: null,
    malformedList: false,
    initialClippedCount: 10,
    listSavingsTotal: 250.0,
    cardSavingsTotal: 318.45,
    clipGate: null,
    ...initial,
  };

  const requests: RequestLog[] = [];
  const strayHosts: string[] = [];
  const clippedCouponIds: string[] = [];
  let inFlightClips = 0;
  let peakInFlightClips = 0;
  let clippedThisRun = 0;
  let clipStartedCount = 0;
  let blockedAt: number | null = null;

  const resetRunStats = () => {
    requests.length = 0;
    clippedCouponIds.length = 0;
    inFlightClips = 0;
    peakInFlightClips = 0;
    clippedThisRun = 0;
    clipStartedCount = 0;
    blockedAt = null;
  };

  const clipOutcomeResponse = (couponId: string): FakeHttpResponse => {
    if (scenario.clipStatus === "blocked") {
      blockedAt = Date.now();
      return jsonResponse(429, { error: "rate_limited" }, scenario.retryAfter);
    }
    if (scenario.clipStatus === "cardFull") {
      return jsonResponse(422, { errors: { code: "TooManyCouponsOnCard" } });
    }
    if (scenario.clipStatus === "failing") {
      return jsonResponse(503, { error: "unavailable" });
    }
    clippedThisRun += 1;
    clippedCouponIds.push(couponId);
    const ok = clipReply("success");
    return {
      kind: "fulfill",
      status: ok.status,
      headers: { "content-type": ok.contentType },
      body: ok.body,
    };
  };

  const handleClip = async (incoming: IncomingRequest): Promise<FakeHttpResponse> => {
    const couponId = parseClipCouponId(incoming);
    if (couponId === undefined) {
      return jsonResponse(400, { error: "invalid_clip_request" });
    }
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
      return clipOutcomeResponse(couponId);
    } finally {
      inFlightClips -= 1;
    }
  };

  const handleSignin = (url: URL): FakeHttpResponse => {
    const location = scenario.signedIn
      ? `https://www.kroger.com${url.searchParams.get("redirectUrl") ?? "/savings/cl/coupons/"}`
      : "https://login.kroger.com/oauth/authorize";
    return { kind: "fulfill", status: 302, headers: { location }, body: "" };
  };

  const handleCoupons = (url: URL): FakeHttpResponse => {
    if (scenario.malformedList) {
      return jsonResponse(200, { data: { coupons: [{ id: "broken-shape" }] }, meta: {} });
    }
    const isTotals = url.searchParams.get("page.size") === "1";
    const totalClipped = scenario.initialClippedCount + clippedThisRun;
    const savingsTotal = isTotals ? scenario.cardSavingsTotal : scenario.listSavingsTotal;
    const body = buildListResponse(isTotals ? [] : scenario.coupons, totalClipped, savingsTotal);
    return jsonResponse(200, body);
  };

  const handleKrogerPath = async (
    incoming: IncomingRequest,
    url: URL,
  ): Promise<FakeHttpResponse> => {
    if (url.pathname === "/signin") {
      return handleSignin(url);
    }
    if (url.pathname.startsWith("/savings/cl/coupons")) {
      return htmlResponse("Kroger Digital Coupons", "Coupons");
    }
    if (url.pathname === "/atlas/v1/modality/preferences") {
      return incoming.method === "POST"
        ? jsonResponse(200, preferences)
        : jsonResponse(405, { error: "method_not_allowed" });
    }
    if (url.pathname === "/atlas/v1/savings-coupons/v2/coupons") {
      return handleCoupons(url);
    }
    if (url.pathname === "/atlas/v1/savings-coupons/v1/clip-unclip") {
      return await handleClip(incoming);
    }
    return {
      kind: "fulfill",
      status: 404,
      headers: { "content-type": "text/plain" },
      body: "not found",
    };
  };

  const handleRequest = async (incoming: IncomingRequest): Promise<FakeHttpResponse> => {
    const url = new URL(incoming.url);
    if (url.hostname === "login.kroger.com" && !scenario.signedIn) {
      return htmlResponse("Sign In", "Sign In");
    }
    if (url.hostname !== "www.kroger.com") {
      strayHosts.push(url.hostname);
      return { kind: "fail", reason: "BlockedByClient" };
    }
    requests.push({
      method: incoming.method,
      path: `${url.pathname}${url.search}`,
      isTotals:
        url.pathname === "/atlas/v1/savings-coupons/v2/coupons" &&
        url.searchParams.get("page.size") === "1",
    });
    return await handleKrogerPath(incoming, url);
  };

  const stats = () => ({
    totalRequests: requests.length,
    prefCalls: requests.filter((r) => r.path.startsWith("/atlas/v1/modality/preferences")).length,
    listCalls: requests.filter(
      (r) => r.path.startsWith("/atlas/v1/savings-coupons/v2/coupons") && !r.isTotals,
    ).length,
    clipCalls: requests.filter((r) => r.path.startsWith("/atlas/v1/savings-coupons/v1/clip-unclip"))
      .length,
    totalsCalls: requests.filter((r) => r.isTotals).length,
    peakInFlightClips,
  });

  return {
    scenario,
    strayHosts,
    clippedCouponIds,
    lastBlockedAt: () => blockedAt,
    stats,
    resetRunStats,
    handleRequest,
  };
};
