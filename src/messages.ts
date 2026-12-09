import { isObject, isWhole } from "./shape.ts";

declare const windowIdBrand: unique symbol;
export type WindowId = number & { readonly [windowIdBrand]: "WindowId" };

export const isWindowId = (value: unknown): value is WindowId => isWhole(value);

export type Message = { type: "hello" } | { type: "clip"; windowId: WindowId } | { type: "stop" };

export const parseMessage = (payload: unknown): Message | undefined => {
  if (!isObject(payload)) {
    return undefined;
  }
  const { type, windowId } = payload;
  const fields = Object.keys(payload).length;
  if ((type === "hello" || type === "stop") && fields === 1) {
    return { type };
  }
  return type === "clip" && fields === 2 && isWindowId(windowId) ? { type, windowId } : undefined;
};
