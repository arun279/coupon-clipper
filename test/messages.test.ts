import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import { parseMessage, type WindowId } from "../src/messages.ts";
import { toWindowId } from "./brands.ts";

const windowId = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }).map(toWindowId);
const messages = fc.oneof(
  fc.constant({ type: "hello" }),
  fc.constant({ type: "stop" }),
  windowId.map((id) => ({ type: "clip", windowId: id })),
);

describe("parseMessage", () => {
  it("accepts the three messages the popup sends and brands WindowId nominally", () => {
    expectTypeOf<number>().not.toExtend<WindowId>();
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
    expect(parseMessage({ type: "clip" })).toBeUndefined();
  });

  it("rejects unknown message types, arrays, primitives, and objects without a valid type", () => {
    const unknownType = fc
      .oneof(fc.string(), fc.mixedCase(fc.constantFrom("hello", "stop", "clip")), fc.anything())
      .filter((value) => value !== "hello" && value !== "stop" && value !== "clip");
    fc.assert(
      fc.property(unknownType, fc.option(windowId, { nil: undefined }), (type, id) => {
        const payload = id === undefined ? { type } : { type, windowId: id };
        expect(parseMessage(payload)).toBeUndefined();
      }),
    );
    fc.assert(
      fc.property(
        fc.oneof(
          fc.array(fc.anything()),
          fc.string(),
          fc.integer(),
          fc.boolean(),
          fc.constantFrom(null, undefined),
        ),
        (nonRecord) => {
          expect(parseMessage(nonRecord)).toBeUndefined();
        },
      ),
    );
  });
});
