import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { clipRequest } from "../src/requests.ts";
import { tallyWave } from "../src/verdicts.ts";
import { exchangeFor, isRefusal } from "./kroger-replies.ts";

const NOW = 1_700_000_000_000;
const zero = { total: 40, done: 0, clipped: 0, cardTotal: 12.5, boostSkipped: 0 };

const waveArb = fc.array(exchangeFor(clipRequest({}, "101"), 3), { maxLength: 12 });

describe("tallyWave", () => {
  it("lets a refusal anywhere in the wave decide the ending, with the longest lock any refusal asked for", () => {
    fc.assert(
      fc.property(waveArb, (exchanges) => {
        const waits = exchanges
          .flatMap((exchange) => (exchange.kind === "reply" ? [exchange.reply] : []))
          .filter(isRefusal)
          .map(({ retryAfter }) => (retryAfter === null ? 30 * 60 * 1000 : 120_000));
        fc.pre(waits.length > 0);
        expect(tallyWave(zero, 0, exchanges, NOW).ending).toEqual({
          outcome: "blocked",
          retryAt: NOW + Math.max(...waits),
        });
      }),
    );
  });
});
