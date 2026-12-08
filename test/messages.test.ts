import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseMessage } from "../src/messages.ts";

const windowId = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER });
const messages = fc.oneof(
  fc.constant({ type: "hello" }),
  fc.constant({ type: "stop" }),
  windowId.map((id) => ({ type: "clip", windowId: id })),
);
const types = fc.constantFrom("hello", "stop", "clip");
const nearMisses = fc.oneof(
  fc.anything(),
  fc.record(
    {
      type: fc.oneof(types, types, fc.mixedCase(types), fc.anything()),
      windowId: fc.oneof(windowId, fc.anything()),
      extra: fc.anything(),
    },
    { requiredKeys: [], noNullPrototype: true },
  ),
);

describe("parseMessage", () => {
  it("accepts the three messages the popup sends", () => {
    fc.assert(
      fc.property(messages, (message) => {
        expect(parseMessage(message)).toStrictEqual(message);
      }),
    );
  });

  it("rejects any extra field, whatever its name", () => {
    fc.assert(
      fc.property(messages, fc.string(), fc.anything(), (message, key, value) => {
        fc.pre(!Object.hasOwn(message, key));
        expect(parseMessage({ ...message, [key]: value })).toBeUndefined();
      }),
    );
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

  it("returns nothing, or exactly what it was sent", () => {
    fc.assert(
      fc.property(nearMisses, (payload) => {
        const message = parseMessage(payload);
        expect(message === undefined ? payload : message).toStrictEqual(payload);
      }),
    );
  });
});
