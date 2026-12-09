import { type CouponId, isCouponId } from "../src/kroger.ts";
import { isMark, type Mark } from "../src/marks.ts";
import { isWindowId, type WindowId } from "../src/messages.ts";
import { isTabId, type TabId } from "../src/transport.ts";

export const toMark = (value: string): Mark => {
  if (isMark(value)) {
    return value;
  }
  throw new Error(`invalid mark: ${value}`);
};

export const toCouponId = (value: string): CouponId => {
  if (isCouponId(value)) {
    return value;
  }
  throw new Error(`invalid coupon id: ${value}`);
};

export const toTabId = (value: number): TabId => {
  if (isTabId(value)) {
    return value;
  }
  throw new Error(`invalid tab id: ${String(value)}`);
};

export const toWindowId = (value: number): WindowId => {
  if (isWindowId(value)) {
    return value;
  }
  throw new Error(`invalid window id: ${String(value)}`);
};
