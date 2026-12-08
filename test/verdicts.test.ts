import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Reply } from "../src/kroger.ts";
import { clipRequest } from "../src/requests.ts";
import type { Exchange } from "../src/transport.ts";
import { tallyWave } from "../src/verdicts.ts";
import { exchangeFor, isRefusal } from "./kroger-replies.ts";
import { clipReply, json } from "./replies.ts";

const reply = (body: Reply): Exchange => ({ kind: "reply", reply: body });

const NOW = 1_700_000_000_000;
const zero = { total: 40, done: 0, clipped: 0, cardTotal: 12.5, boostSkipped: 0 };

const waveArb = fc.array(exchangeFor(clipRequest({}, "101"), 3), { maxLength: 12 });

describe("tallyWave", () => {
  it("lets a refusal anywhere in the wave decide the ending, with the first refusal's lock", () => {
    fc.assert(
      fc.property(waveArb, (exchanges) => {
        const refusal = exchanges
          .flatMap((exchange) => (exchange.kind === "reply" ? [exchange.reply] : []))
          .find(isRefusal);
        fc.pre(refusal !== undefined);
        const wait = refusal.retryAfter === null ? 30 * 60 * 1000 : 120_000;
        expect(tallyWave(zero, 0, exchanges, NOW).ending).toEqual({
          outcome: "blocked",
          retryAt: NOW + wait,
        });
      }),
    );
  });

  const cardFull = reply(json(422, { errors: { code: "TooManyCouponsOnCard" } }));
  const signedOut: Exchange = { kind: "signedOut" };
  const dropped: Exchange = { kind: "failed", cause: "network" };
  const clipped = reply(clipReply("success"));

  it.each([
    ["the first of two halts", [clipped, signedOut, cardFull], "needsSignIn"],
    ["the first of two halts, the other way round", [cardFull, clipped, signedOut], "cardFull"],
    ["a halt over a dropped request before it", [dropped, cardFull], "cardFull"],
    ["a dropped request when nothing halts", [clipped, dropped], "interrupted"],
  ])("ends on %s", (_, exchanges, outcome) => {
    expect(tallyWave(zero, 0, exchanges, NOW).ending).toEqual({ outcome, retryAt: null });
  });

  it("goes on when every clip was answered", () => {
    expect(tallyWave(zero, 0, [clipped, clipped], NOW)).toEqual({
      progress: { ...zero, done: 2, clipped: 2, cardTotal: null },
      failedInRow: 0,
      ending: null,
    });
  });
});
