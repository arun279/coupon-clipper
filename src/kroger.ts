import { BASE_HEADERS, type StoreHeaders } from "./requests.ts";
import { at, isObject } from "./shape.ts";

export interface Reply {
  status: number;
  contentType: string;
  retryAfter: string | null;
  body: string;
}

type Halt =
  | { kind: "signedOut" }
  | { kind: "blocked"; retryAfter: string | null }
  | { kind: "failing" }
  | { kind: "unexpected" };

export interface Coupon {
  id: string;
  addedToCard: boolean;
  canBeAddedToCard: boolean;
  boostOnly: boolean;
}

interface Totals {
  clippedCount: number;
  clippedSavingsTotalValue: number;
}

export type ContextReply =
  | { kind: "context"; headers: StoreHeaders }
  | { kind: "noContext" }
  | Halt;

export type ListReply =
  | { kind: "page"; coupons: Coupon[]; hasMore: boolean; totals: Totals }
  | Halt;

export type TotalsReply = { kind: "totals"; totals: Totals } | Halt;

export type ClipReply = { kind: "clipped" | "alreadyClipped" | "refused" | "cardFull" } | Halt;

const BLOCKED_WAIT_MS = 30 * 60 * 1000;
const LONGEST_WAIT_MS = 24 * 60 * 60 * 1000;

const unexpected = { kind: "unexpected" } as const;

const clipCodes = new Map<string, ClipReply>([
  ["CouponAlreadyAdded", { kind: "alreadyClipped" }],
  ["TooManyCouponsOnCard", { kind: "cardFull" }],
]);

const isSuccess = (status: number) => status >= 200 && status < 300;

const isToken = (value: unknown): value is string =>
  typeof value === "string" && /^[\x21-\x7e]+$/.test(value);

const parseJson = ({ contentType, body }: Reply): unknown => {
  if (!contentType.toLowerCase().includes("json")) {
    return undefined;
  }
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

type Screened = { kind: "json"; status: number; json: unknown } | Halt;

const screen = (reply: Reply): Screened => {
  const { status, retryAfter } = reply;
  if (status === 401) {
    return { kind: "signedOut" };
  }
  if (status === 403 || status === 429) {
    return { kind: "blocked", retryAfter };
  }
  if (status >= 500) {
    return { kind: "failing" };
  }
  const json = parseJson(reply);
  if (json !== undefined) {
    return { kind: "json", status, json };
  }
  return isSuccess(status) ? { kind: "blocked", retryAfter } : unexpected;
};

const successJson = (reply: Reply): Screened => {
  const screened = screen(reply);
  return screened.kind === "json" && !isSuccess(screened.status) ? unexpected : screened;
};

const asciiJson = (value: unknown) =>
  JSON.stringify(value).replace(
    /[^\x20-\x7e]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const contextFrom = (preferences: unknown): ContextReply => {
  const laf = at(preferences, "lafObject");
  const geo = at(preferences, "geoLocationV1");
  const type = at(laf, "0", "modality", "type");
  const storeId = at(laf, "0", "modality", "handoffLocation", "storeId");
  if (
    !Array.isArray(laf) ||
    !isObject(geo) ||
    Array.isArray(geo) ||
    !isToken(type) ||
    !isToken(storeId)
  ) {
    return unexpected;
  }
  return {
    kind: "context",
    headers: {
      ...BASE_HEADERS,
      "x-laf-object": asciiJson(laf),
      "x-modality": asciiJson({ type, locationId: storeId }),
      "x-modality-type": type,
      "x-facility-id": storeId,
      "x-geo-location-v1": asciiJson(geo),
    },
  };
};

export const readContext = (reply: Reply): ContextReply => {
  const screened = successJson(reply);
  if (screened.kind !== "json") {
    return screened;
  }
  const preferences = at(screened.json, "data", "modalityPreferences");
  return preferences === undefined || preferences === null
    ? { kind: "noContext" }
    : contextFrom(preferences);
};

const toCoupon = (raw: unknown): Coupon | undefined => {
  const id = at(raw, "id");
  const addedToCard = at(raw, "addedToCard");
  const canBeAddedToCard = at(raw, "canBeAddedToCard");
  const specials = at(raw, "specialSavings");
  if (
    typeof id !== "string" ||
    id === "" ||
    typeof addedToCard !== "boolean" ||
    typeof canBeAddedToCard !== "boolean" ||
    !Array.isArray(specials)
  ) {
    return undefined;
  }
  const names = specials.map((special) => at(special, "name"));
  if (!names.every((name) => typeof name === "string")) {
    return undefined;
  }
  return { id, addedToCard, canBeAddedToCard, boostOnly: names.includes("BME") };
};

const totalsFrom = (json: unknown): Totals | undefined => {
  const standard = at(json, "meta", "coupons", "userSavingsInfoByType", "standard");
  const clippedCount = at(standard, "clippedCount");
  const clippedSavingsTotalValue = at(standard, "clippedSavingsTotalValue");
  if (
    typeof clippedCount !== "number" ||
    !Number.isSafeInteger(clippedCount) ||
    clippedCount < 0 ||
    typeof clippedSavingsTotalValue !== "number" ||
    !Number.isFinite(clippedSavingsTotalValue) ||
    clippedSavingsTotalValue < 0
  ) {
    return undefined;
  }
  return { clippedCount, clippedSavingsTotalValue };
};

export const readList = (reply: Reply): ListReply => {
  const screened = successJson(reply);
  if (screened.kind !== "json") {
    return screened;
  }
  const raw = at(screened.json, "data", "coupons");
  const hasMore = at(screened.json, "meta", "coupons", "page", "hasMore");
  const totals = totalsFrom(screened.json);
  if (!Array.isArray(raw) || typeof hasMore !== "boolean" || totals === undefined) {
    return unexpected;
  }
  const coupons = raw.map(toCoupon);
  return coupons.every((coupon) => coupon !== undefined)
    ? { kind: "page", coupons, hasMore, totals }
    : unexpected;
};

export const readTotals = (reply: Reply): TotalsReply => {
  const screened = successJson(reply);
  if (screened.kind !== "json") {
    return screened;
  }
  const totals = totalsFrom(screened.json);
  return totals === undefined ? unexpected : { kind: "totals", totals };
};

const confirmsClip = (json: unknown) => {
  const modified = at(json, "data", "modifiedCoupons");
  return (
    Array.isArray(modified) &&
    modified.length > 0 &&
    modified.every((entry) => isToken(at(entry, "krogerCouponNumber")))
  );
};

export const classifyClip = (reply: Reply): ClipReply => {
  const screened = screen(reply);
  if (screened.kind !== "json") {
    return screened;
  }
  if (isSuccess(screened.status)) {
    return confirmsClip(screened.json) ? { kind: "clipped" } : unexpected;
  }
  const code = at(screened.json, "errors", "code");
  if (screened.status !== 422 || typeof code !== "string") {
    return unexpected;
  }
  return clipCodes.get(code) ?? { kind: "refused" };
};

const waitFrom = (retryAfter: string, now: number) =>
  /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - now;

export const retryAt = (retryAfter: string | null, now: number): number => {
  const wait = retryAfter === null ? Number.NaN : waitFrom(retryAfter.trim(), now);
  return (
    now + (Number.isNaN(wait) ? BLOCKED_WAIT_MS : Math.min(Math.max(wait, 0), LONGEST_WAIT_MS))
  );
};
