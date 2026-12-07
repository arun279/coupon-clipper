import { at, isObject } from "./shape.ts";
import { parseState, type Stored } from "./state.ts";

export type Message = { type: "hello" } | { type: "clip"; windowId: number } | { type: "stop" };

export type Answer =
  | { kind: "state"; state: Stored }
  | { kind: "started" }
  | { kind: "joined" }
  | { kind: "ok" };

export interface Sender {
  id?: string | undefined;
  url?: string | undefined;
}

const hasKeys = (value: Record<string, unknown>, ...keys: readonly string[]) =>
  Object.keys(value).sort().join() === keys.join();

const isWindowId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export const parseMessage = (payload: unknown): Message | undefined => {
  if (!isObject(payload) || Array.isArray(payload)) {
    return undefined;
  }
  const type = payload.type;
  if ((type === "hello" || type === "stop") && hasKeys(payload, "type")) {
    return { type };
  }
  const windowId = payload.windowId;
  return type === "clip" && hasKeys(payload, "type", "windowId") && isWindowId(windowId)
    ? { type, windowId }
    : undefined;
};

export const isPopup = (sender: Sender, extensionId: string, popupUrl: string) =>
  sender.id === extensionId && sender.url === popupUrl;

const FLAGS = ["started", "joined", "ok"] as const;

export const parseAnswer = (payload: unknown): Answer | undefined => {
  if (!isObject(payload) || Array.isArray(payload)) {
    return undefined;
  }
  if (hasKeys(payload, "state")) {
    return { kind: "state", state: parseState(at(payload, "state")) };
  }
  const flag = FLAGS.find((name) => hasKeys(payload, name) && payload[name] === true);
  return flag === undefined ? undefined : { kind: flag };
};

export const answerOf = (answer: Answer) =>
  answer.kind === "state" ? { state: answer.state } : { [answer.kind]: true };
