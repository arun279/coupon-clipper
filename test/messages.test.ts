import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseMessage } from "../src/messages.ts";

const windowId = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER });
const messages = fc.oneof(
  fc.constant({ type: "hello" }),
  fc.constant({ type: "stop" }),
  windowId.map((id) => ({ type: "clip", windowId: id })),
);

describe("parseMessage", () => {
  it("accepts exactly the three messages the popup sends", () => {
    fc.assert(
      fc.property(messages, (message) => {
        expect(parseMessage(structuredClone(message))).toEqual(message);
      }),
    );
  });

  it("rejects any extra field", () => {
    fc.assert(
      fc.property(messages, fc.string(), fc.anything(), (message, key, value) => {
        fc.pre(!Object.hasOwn(message, key));
        expect(parseMessage({ ...message, [key]: value })).toBeUndefined();
      }),
    );
  });

  it("rejects a message missing a field", () => {
    expect(parseMessage({})).toBeUndefined();
    expect(parseMessage({ type: "clip" })).toBeUndefined();
    expect(parseMessage({ windowId: 1 })).toBeUndefined();
  });

  it("rejects a clip without a whole, non-negative window id", () => {
    const badIds = fc.oneof(
      fc.integer({ max: -1 }),
      fc.double().filter((value) => !Number.isInteger(value)),
      fc.constantFrom(-0, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY),
      fc.anything().filter((value) => typeof value !== "number"),
    );
    fc.assert(
      fc.property(badIds, (id) => {
        expect(parseMessage({ type: "clip", windowId: id })).toBeUndefined();
      }),
    );
  });

  it("passes nothing through that it was not sent", () => {
    fc.assert(
      fc.property(fc.anything(), (payload) => {
        const message = parseMessage(payload);
        if (message !== undefined) {
          expect(payload).toEqual(message);
        }
      }),
    );
    expect(parseMessage(Object.assign([], { type: "hello" }))).toBeUndefined();
    expect(parseMessage({ type: "start" })).toBeUndefined();
    expect(parseMessage({ type: "hello", windowId: 1 })).toBeUndefined();
  });
});
