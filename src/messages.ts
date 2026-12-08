import { isObject, isWhole } from "./shape.ts";

export type Message = { type: "hello" } | { type: "clip"; windowId: number } | { type: "stop" };

export const parseMessage = (payload: unknown): Message | undefined => {
  if (!isObject(payload) || Array.isArray(payload)) {
    return undefined;
  }
  const { type, windowId } = payload;
  const fields = Object.keys(payload).length;
  if ((type === "hello" || type === "stop") && fields === 1) {
    return { type };
  }
  return type === "clip" && fields === 2 && isWhole(windowId) ? { type, windowId } : undefined;
};
