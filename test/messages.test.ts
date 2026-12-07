import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Answer, answerOf, isPopup, parseAnswer, parseMessage } from "../src/messages.ts";
import { storedArb } from "./states.ts";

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
        fc.pre(!(key in message));
        expect(parseMessage({ ...message, [key]: value })).toBeUndefined();
      }),
    );
  });

  it("rejects a clip without a usable window id", () => {
    fc.assert(
      fc.property(fc.anything(), (id) => {
        fc.pre(!(typeof id === "number" && Number.isSafeInteger(id) && id >= 0));
        expect(parseMessage({ type: "clip", windowId: id })).toBeUndefined();
        expect(parseMessage({ type: "clip" })).toBeUndefined();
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
    expect(parseMessage(["hello"])).toBeUndefined();
    expect(parseMessage({ type: "start" })).toBeUndefined();
    expect(parseMessage({ type: "start", windowId: 1 })).toBeUndefined();
    expect(parseMessage({ windowId: 1, type: "clip" })).toEqual({ type: "clip", windowId: 1 });
    expect(parseMessage({ type: "clip", windowId: 0 })).toEqual({ type: "clip", windowId: 0 });
  });
});

describe("isPopup", () => {
  const id = "a".repeat(32);
  const popup = `chrome-extension://${id}/popup.html`;

  it("accepts only this extension's popup page", () => {
    expect(isPopup({ id, url: popup }, id, popup)).toBe(true);
    expect(isPopup({ id, url: `chrome-extension://${id}/other.html` }, id, popup)).toBe(false);
    expect(isPopup({ id: "x", url: popup }, id, popup)).toBe(false);
    expect(isPopup({ url: popup }, id, popup)).toBe(false);
    expect(isPopup({ id }, id, popup)).toBe(false);
  });
});

describe("parseAnswer", () => {
  const answers: fc.Arbitrary<Answer> = fc.oneof(
    storedArb.map((state) => ({ kind: "state" as const, state })),
    fc.constantFrom<Answer>({ kind: "started" }, { kind: "joined" }, { kind: "ok" }),
  );

  it("reads back every answer the worker sends", () => {
    fc.assert(
      fc.property(answers, (answer) => {
        expect(parseAnswer(JSON.parse(JSON.stringify(answerOf(answer))))).toEqual(answer);
      }),
    );
  });

  it("rejects anything else", () => {
    fc.assert(
      fc.property(fc.anything(), (payload) => {
        const answer = parseAnswer(payload);
        if (answer !== undefined && answer.kind !== "state") {
          expect(payload).toEqual({ [answer.kind]: true });
        }
      }),
    );
    expect(parseAnswer({ started: false })).toBeUndefined();
    expect(parseAnswer({ started: true, joined: true })).toBeUndefined();
    expect(parseAnswer(null)).toBeUndefined();
    expect(parseAnswer([{ ok: true }])).toBeUndefined();
  });
});
