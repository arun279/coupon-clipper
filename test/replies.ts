import type { Reply } from "../src/kroger.ts";
import recording from "./fixtures/recording.json" with { type: "json" };

export const json = (status: number, body: unknown, retryAfter: string | null = null): Reply => ({
  status,
  contentType: "application/json; charset=utf-8",
  retryAfter,
  body: JSON.stringify(body),
});

export const html = (status: number): Reply => ({
  status,
  contentType: "text/html",
  retryAfter: null,
  body: "<!doctype html><title>Access Denied</title>",
});

const clipResponses = recording.clipResponses;

export const clipReply = (name: keyof typeof clipResponses) =>
  json(clipResponses[name].status, clipResponses[name].body);

export const preferences = recording.preferences;

export const recordedCoupons = recording.coupons;

export const recordedTotals = recording.couponsEnvelope.meta.coupons.userSavingsInfoByType.standard;

export const listBody = (coupons: readonly unknown[], hasMore: boolean) => ({
  data: { coupons },
  meta: {
    coupons: {
      ...recording.couponsEnvelope.meta.coupons,
      page: { ...recording.couponsEnvelope.meta.coupons.page, hasMore },
    },
  },
});

export const recordedPage = listBody(recordedCoupons.slice(0, 72), true);
