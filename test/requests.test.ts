import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { clipRequest, listRequest, preferencesRequest, totalsRequest } from "../src/requests.ts";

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

  it("pages unclipped coupons 72 at a time by item offset", () => {
    expect(listRequest(headers, 144)).toEqual({
      method: "GET",
      path: "/atlas/v1/savings-coupons/v2/coupons?projections=coupons.compact&filter.status=unclipped&page.size=72&page.offset=144",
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

  it("puts the offset, page size and unclipped filter into every list path", () => {
    fc.assert(
      fc.property(fc.nat(), (offset) => {
        const query = new URLSearchParams(listRequest({}, offset).path.split("?")[1]);
        expect(query.get("page.offset")).toBe(String(offset));
        expect(query.get("page.size")).toBe("72");
        expect(query.get("filter.status")).toBe("unclipped");
      }),
    );
  });

  it("sends exactly the coupon id it was given, whatever characters it holds", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (id) => {
        expect(JSON.parse(clipRequest({}, id).body ?? "")).toEqual({
          action: "CLIP",
          couponId: id,
        });
      }),
    );
  });
});
