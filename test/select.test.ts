import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Coupon, readList } from "../src/kroger.ts";
import { selectCoupons } from "../src/select.ts";
import { json, listBody, recordedCoupons } from "./replies.ts";

describe("selectCoupons", () => {
  const coupon: fc.Arbitrary<Coupon> = fc.record({
    id: fc.constantFrom("a", "b", "c", "d", "e", "f"),
    addedToCard: fc.boolean(),
    canBeAddedToCard: fc.boolean(),
    boostOnly: fc.boolean(),
  });

  it("selects exactly the first copy of every eligible coupon, in Kroger's order", () => {
    fc.assert(
      fc.property(fc.array(coupon, { maxLength: 20 }), (coupons) => {
        const firsts = coupons.filter(
          (c, index) => coupons.findIndex((o) => o.id === c.id) === index,
        );
        const { eligible, boostSkipped } = selectCoupons(coupons);
        expect(eligible).toEqual(
          firsts.filter((c) => !c.addedToCard && c.canBeAddedToCard && !c.boostOnly),
        );
        expect(boostSkipped).toBe(
          firsts.filter((c) => c.boostOnly && !c.addedToCard && c.canBeAddedToCard).length,
        );
      }),
    );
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
