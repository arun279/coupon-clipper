import { describe, expect, it } from "vitest";
import {
  type ClipReply,
  type Coupon,
  classifyClip,
  clipRequest,
  listRequest,
  preferencesRequest,
  type Reply,
  readContext,
  readList,
  readTotals,
  retryAt,
  selectCoupons,
  totalsRequest,
} from "../src/kroger.ts";
import {
  clipReply,
  html,
  json,
  listBody,
  preferences,
  recordedCoupons,
  recordedPage,
  recordedTotals,
} from "./replies.ts";

const laf = preferences.data.modalityPreferences.lafObject;
const storeId = laf[0]?.modality.handoffLocation.storeId;

const withPreferences = (modalityPreferences: unknown) =>
  json(200, { data: { modalityPreferences } });

describe("readContext", () => {
  it("builds the store headers Kroger requires from recorded preferences", () => {
    const reply = readContext(json(200, preferences));
    expect(reply).toEqual({
      kind: "context",
      headers: {
        accept: "application/json, text/plain, */*",
        "content-type": "application/json",
        "x-kroger-channel": "WEB",
        "x-laf-object": JSON.stringify(laf),
        "x-modality": JSON.stringify({ type: "PICKUP", locationId: storeId }),
        "x-modality-type": "PICKUP",
        "x-facility-id": storeId,
        "x-geo-location-v1": JSON.stringify(preferences.data.modalityPreferences.geoLocationV1),
      },
    });
  });

  it("escapes characters outside printable ASCII so the headers stay sendable", () => {
    const city = {
      ...preferences.data.modalityPreferences,
      lafObject: [{ ...laf[0], note: "naïve ☕\n" }],
    };
    const reply = readContext(withPreferences(city));
    const header = reply.kind === "context" ? reply.headers["x-laf-object"] : undefined;
    expect(header).toMatch(/^[\x20-\x7e]+$/);
    expect(JSON.parse(header ?? "")).toEqual(city.lafObject);
  });

  it.each([
    ["no data", {}],
    ["null data", { data: null }],
    ["no modality preferences", { data: {} }],
    ["null modality preferences", { data: { modalityPreferences: null } }],
  ])("reports no context when the reply has %s", (_, body) => {
    expect(readContext(json(200, body))).toEqual({ kind: "noContext" });
  });

  const modality = laf[0]?.modality;
  it.each([
    ["no lafObject", { geoLocationV1: {} }],
    ["no geo location", { lafObject: laf }],
    ["a geo location that is not an object", { lafObject: laf, geoLocationV1: "x" }],
    ["a geo location that is an array", { lafObject: laf, geoLocationV1: [] }],
    ["an empty lafObject", { lafObject: [], geoLocationV1: {} }],
    ["a lafObject that is not an array", { lafObject: { 0: laf[0] }, geoLocationV1: {} }],
    ["no store id", { lafObject: [{ modality: { type: "PICKUP" } }], geoLocationV1: {} }],
    [
      "a numeric store id",
      {
        lafObject: [{ modality: { ...modality, handoffLocation: { storeId: 1 } } }],
        geoLocationV1: {},
      },
    ],
    [
      "a store id with a line break",
      {
        lafObject: [{ modality: { ...modality, handoffLocation: { storeId: "014\r\n00473" } } }],
        geoLocationV1: {},
      },
    ],
    [
      "an empty modality type",
      { lafObject: [{ modality: { ...modality, type: "" } }], geoLocationV1: {} },
    ],
    [
      "a modality type with a space",
      { lafObject: [{ modality: { ...modality, type: "PICK UP" } }], geoLocationV1: {} },
    ],
    ["preferences that are a string", "<html>"],
  ])("reports an unexpected shape for preferences with %s", (_, body) => {
    expect(readContext(withPreferences(body))).toEqual({ kind: "unexpected" });
  });

  it.each<[string, Reply, ReturnType<typeof readContext>]>([
    ["signed out", json(401, {}), { kind: "signedOut" }],
    ["forbidden", json(403, {}, "120"), { kind: "blocked", retryAfter: "120" }],
    ["rate limited", json(429, {}), { kind: "blocked", retryAfter: null }],
    ["a server error", json(500, {}), { kind: "failing" }],
    ["a gateway timeout page", html(504), { kind: "failing" }],
    ["a challenge page", html(200), { kind: "blocked", retryAfter: null }],
    ["a missing page", html(404), { kind: "unexpected" }],
    [
      "a JSON error",
      json(400, { errors: { code: "LAF_OBJECTS_REQUIRED" } }),
      { kind: "unexpected" },
    ],
    [
      "JSON that does not parse",
      { ...json(200, {}), body: "{" },
      { kind: "blocked", retryAfter: null },
    ],
  ])("classifies %s", (_, reply, expected) => {
    expect(readContext(reply)).toEqual(expected);
  });
});

describe("readList", () => {
  it("reads a recorded page with Kroger's own totals", () => {
    const reply = readList(json(200, recordedPage));
    expect(reply).toEqual({
      kind: "page",
      hasMore: true,
      totals: {
        clippedCount: recordedTotals.clippedCount,
        clippedSavingsTotalValue: recordedTotals.clippedSavingsTotalValue,
      },
      coupons: recordedCoupons.slice(0, 72).map((coupon) => ({
        id: coupon.id,
        addedToCard: coupon.addedToCard,
        canBeAddedToCard: coupon.canBeAddedToCard,
        boostOnly: coupon.specialSavings.some((special) => special.name === "BME"),
      })),
    });
  });

  it("marks only coupons whose special savings include BME as Boost-only", () => {
    const reply = readList(json(200, recordedPage));
    const boost = reply.kind === "page" ? reply.coupons.filter((c) => c.boostOnly) : [];
    expect(boost.map((c) => c.id)).toEqual(
      recordedCoupons
        .slice(0, 72)
        .filter((c) => c.specialSavings.some((special) => special.name === "BME"))
        .map((c) => c.id),
    );
    expect(boost.length).toBeGreaterThan(0);
  });

  it("reads the last page", () => {
    expect(readList(json(200, listBody([], false)))).toMatchObject({
      kind: "page",
      hasMore: false,
    });
  });

  const first = recordedCoupons[0];
  it.each([
    ["an empty id", { ...first, id: "" }],
    ["a numeric id", { ...first, id: 4259310 }],
    ["no addedToCard", { ...first, addedToCard: undefined }],
    ["a string canBeAddedToCard", { ...first, canBeAddedToCard: "true" }],
    ["no specialSavings", { ...first, specialSavings: undefined }],
    ["a special saving without a name", { ...first, specialSavings: [{ displayName: "Boost" }] }],
    [
      "one nameless special saving among named ones",
      { ...first, specialSavings: [{ name: "BME" }, { displayName: "Boost" }] },
    ],
    ["a coupon that is not an object", "4259310"],
  ])("reports an unexpected shape when a coupon has %s", (_, broken) => {
    expect(readList(json(200, listBody([...recordedCoupons.slice(0, 3), broken], true)))).toEqual({
      kind: "unexpected",
    });
  });

  const meta = recordedPage.meta.coupons;
  const standard = meta.userSavingsInfoByType.standard;
  it.each([
    ["offers instead of coupons", { ...recordedPage, data: { offers: [] } }],
    ["no hasMore", { ...recordedPage, meta: { coupons: { ...meta, page: {} } } }],
    ["no totals", { ...recordedPage, meta: { coupons: { ...meta, userSavingsInfoByType: {} } } }],
    [
      "a fractional clipped count",
      {
        ...recordedPage,
        meta: {
          coupons: {
            ...meta,
            userSavingsInfoByType: { standard: { ...standard, clippedCount: 1.5 } },
          },
        },
      },
    ],
  ])("reports an unexpected shape for a page with %s", (_, body) => {
    expect(readList(json(200, body))).toEqual({ kind: "unexpected" });
  });

  it.each<[string, Reply, ReturnType<typeof readList>]>([
    ["a server error", json(500, {}), { kind: "failing" }],
    [
      "a missing store context error",
      json(400, { errors: { code: "LAF_OBJECTS_REQUIRED" } }),
      { kind: "unexpected" },
    ],
    ["an html page", html(200), { kind: "blocked", retryAfter: null }],
    ["a sign-in demand", clipReply("signedOut"), { kind: "signedOut" }],
  ])("classifies %s", (_, reply, expected) => {
    expect(readList(reply)).toEqual(expected);
  });
});

describe("readTotals", () => {
  it("reads Kroger's clipped count and savings", () => {
    expect(readTotals(json(200, listBody([], false)))).toEqual({
      kind: "totals",
      totals: { clippedCount: 151, clippedSavingsTotalValue: 498.62000000000006 },
    });
  });

  it.each([
    ["a negative count", { clippedCount: -1, clippedSavingsTotalValue: 0 }],
    ["a count past the safe integer range", { clippedCount: 2 ** 53, clippedSavingsTotalValue: 0 }],
    ["a string count", { clippedCount: "1", clippedSavingsTotalValue: 0 }],
    ["negative savings", { clippedCount: 1, clippedSavingsTotalValue: -0.01 }],
    ["string savings", { clippedCount: 1, clippedSavingsTotalValue: "1" }],
  ])("reports an unexpected shape for %s", (_, standard) => {
    const body = { meta: { coupons: { userSavingsInfoByType: { standard } } } };
    expect(readTotals(json(200, body))).toEqual({ kind: "unexpected" });
  });

  it("reports an unexpected shape for savings that overflow to infinity", () => {
    const body = `{"meta":{"coupons":{"userSavingsInfoByType":{"standard":{"clippedCount":1,"clippedSavingsTotalValue":1e999}}}}}`;
    expect(readTotals({ ...json(200, {}), body })).toEqual({ kind: "unexpected" });
  });

  it("passes refusals through", () => {
    expect(readTotals(json(429, {}, "60"))).toEqual({ kind: "blocked", retryAfter: "60" });
  });
});

describe("classifyClip", () => {
  const success = clipReply("success");
  it.each<[string, Reply, ClipReply]>([
    ["success", success, { kind: "clipped" }],
    [
      "success with an uppercase content type",
      { ...success, contentType: "Application/JSON" },
      { kind: "clipped" },
    ],
    ["success without modified coupons", json(200, {}), { kind: "unexpected" }],
    [
      "success with an empty modified list",
      json(200, { data: { modifiedCoupons: [] } }),
      { kind: "unexpected" },
    ],
    [
      "success where one modified coupon lacks its number",
      json(200, { data: { modifiedCoupons: [{ krogerCouponNumber: "800000274131" }, {}] } }),
      { kind: "unexpected" },
    ],
    [
      "a redirect status carrying the success body",
      { ...success, status: 300 },
      { kind: "unexpected" },
    ],
    [
      "success whose modified coupon has no coupon number",
      json(200, { data: { modifiedCoupons: [{ loyaltyCardNumber: "0" }] } }),
      { kind: "unexpected" },
    ],
    [
      "success status carrying errors",
      json(200, { errors: { code: "INTERNAL" } }),
      { kind: "unexpected" },
    ],
    ["already added", clipReply("alreadyAdded"), { kind: "alreadyClipped" }],
    ["coupon not available", clipReply("notAvailable"), { kind: "refused" }],
    ["missing store headers on clip", clipReply("missingLaf"), { kind: "refused" }],
    ["card full", json(422, { errors: { code: "TooManyCouponsOnCard" } }), { kind: "cardFull" }],
    ["a 422 without an error code", json(422, { errors: {} }), { kind: "unexpected" }],
    [
      "a 422 with a numeric error code",
      json(422, { errors: { code: 400 } }),
      { kind: "unexpected" },
    ],
    [
      "a 422 whose code names an object property",
      json(422, { errors: { code: "constructor" } }),
      { kind: "refused" },
    ],
    ["signed out", clipReply("signedOut"), { kind: "signedOut" }],
    ["list without store headers", clipReply("listWithoutLaf"), { kind: "unexpected" }],
    ["rate limited", json(429, {}, "30"), { kind: "blocked", retryAfter: "30" }],
    ["bot challenge page", html(200), { kind: "blocked", retryAfter: null }],
    ["forbidden html", html(403), { kind: "blocked", retryAfter: null }],
    ["server error", json(500, { errors: { code: "INTERNAL" } }), { kind: "failing" }],
    ["service unavailable page", html(503), { kind: "failing" }],
  ])("%s", (_, reply, expected) => {
    expect(classifyClip(reply)).toEqual(expected);
  });
});

describe("selectCoupons", () => {
  const coupon = (id: string, extra: Partial<Coupon> = {}): Coupon => ({
    id,
    addedToCard: false,
    canBeAddedToCard: true,
    boostOnly: false,
    ...extra,
  });

  it("drops clipped, unclippable and Boost-only coupons", () => {
    const picked = selectCoupons([
      coupon("a", { addedToCard: true }),
      coupon("b", { canBeAddedToCard: false }),
      coupon("c", { boostOnly: true }),
      coupon("d"),
    ]);
    expect(picked).toEqual({ eligible: [coupon("d")], boostSkipped: 1 });
  });

  it("keeps Kroger's order and the first copy of a repeated coupon", () => {
    const picked = selectCoupons([
      coupon("b"),
      coupon("a"),
      coupon("b", { addedToCard: true }),
      coupon("c"),
    ]);
    expect(picked.eligible.map((c) => c.id)).toEqual(["b", "a", "c"]);
  });

  it("counts only Boost coupons that could have been added", () => {
    const picked = selectCoupons([
      coupon("a", { boostOnly: true }),
      coupon("b", { boostOnly: true, canBeAddedToCard: false }),
      coupon("c", { boostOnly: true, addedToCard: true }),
      coupon("a", { boostOnly: true }),
    ]);
    expect(picked).toEqual({ eligible: [], boostSkipped: 1 });
  });

  it("selects recorded coupons in the order Kroger listed them", () => {
    const reply = readList(json(200, listBody(recordedCoupons, false)));
    const coupons = reply.kind === "page" ? reply.coupons : [];
    const expected = recordedCoupons.filter(
      (c) =>
        !c.addedToCard && c.canBeAddedToCard && !c.specialSavings.some((s) => s.name === "BME"),
    );
    expect(selectCoupons(coupons).eligible.map((c) => c.id)).toEqual(expected.map((c) => c.id));
    expect(expected.length).toBeGreaterThan(70);
  });
});

describe("requests", () => {
  const headers = { "x-facility-id": "01400473" };

  it("asks for store preferences with a POST and the web channel header", () => {
    expect(preferencesRequest).toEqual({
      method: "POST",
      path: "/atlas/v1/modality/preferences?filter.restrictLafToFc=false",
      headers: {
        accept: "application/json, text/plain, */*",
        "content-type": "application/json",
        "x-kroger-channel": "WEB",
      },
      body: null,
    });
  });

  it("pages unclipped coupons 1000 at a time by item offset", () => {
    expect(listRequest(headers, 2000)).toEqual({
      method: "GET",
      path: "/atlas/v1/savings-coupons/v2/coupons?projections=coupons.compact&filter.status=unclipped&page.size=1000&page.offset=2000",
      headers,
      body: null,
    });
  });

  it("reads totals from a one-coupon page at the start", () => {
    expect(totalsRequest(headers)).toMatchObject({
      method: "GET",
      path: "/atlas/v1/savings-coupons/v2/coupons?projections=coupons.compact&filter.status=unclipped&page.size=1&page.offset=0",
    });
  });

  it("clips one coupon by id", () => {
    const request = clipRequest(headers, 'id"with quote');
    expect(request).toEqual({
      method: "POST",
      path: "/atlas/v1/savings-coupons/v1/clip-unclip",
      headers,
      body: JSON.stringify({ action: "CLIP", couponId: 'id"with quote' }),
    });
  });
});

describe("retryAt", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const minutes = (count: number) => count * 60 * 1000;

  it.each<[string, string | null, number]>([
    ["no header", null, now + minutes(30)],
    ["seconds", "120", now + 120_000],
    ["seconds with spaces", " 90 ", now + 90_000],
    ["zero seconds", "0", now],
    ["an HTTP date", "Wed, 02 Dec 2026 12:05:00 GMT", now + minutes(5)],
    ["a date that starts with digits", "2026-12-02T12:05:00Z", now + minutes(5)],
    ["a date that ends with digits", "Wed, 02 Dec 2026 12:05:00 +0000", now + minutes(5)],
    ["a date in the past", "Wed, 02 Dec 2026 11:00:00 GMT", now],
    ["a wait longer than a day", "999999", now + minutes(24 * 60)],
    ["a number too large to represent", "9".repeat(400), now + minutes(24 * 60)],
    ["a negative number", "-5", now],
    ["garbage", "soon", now + minutes(30)],
    ["an empty header", "", now + minutes(30)],
  ])("waits as long as %s says", (_, header, expected) => {
    expect(retryAt(header, now)).toBe(expected);
  });
});
