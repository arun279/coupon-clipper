import type { Coupon } from "./kroger.ts";

const isEligible = (coupon: Coupon) =>
  !coupon.addedToCard && coupon.canBeAddedToCard && !coupon.boostOnly;

const isBoostSkip = (coupon: Coupon) =>
  coupon.boostOnly && !coupon.addedToCard && coupon.canBeAddedToCard;

export const selectCoupons = (coupons: readonly Coupon[]) => {
  const seen = new Set<string>();
  const unique = coupons.filter(({ id }) => {
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    return true;
  });
  return { eligible: unique.filter(isEligible), boostSkipped: unique.filter(isBoostSkip).length };
};
