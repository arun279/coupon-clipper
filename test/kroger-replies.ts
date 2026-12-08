import fc from "fast-check";
import type { Reply } from "../src/kroger.ts";
import type { Request } from "../src/requests.ts";
import type { Exchange } from "../src/transport.ts";
import { clipReply, html, json, listBody, preferences } from "./replies.ts";

const couponArb = fc.record({
  id: fc.integer({ min: 101, max: 200 }).map(String),
  addedToCard: fc.constantFrom(false, false, false, true),
  canBeAddedToCard: fc.constantFrom(true, true, true, false),
  specialSavings: fc.constantFrom([], [{ name: "BME" }], [{ name: "CL" }]),
  savings: fc.integer({ min: 0, max: 50 }),
});

const repeated = {
  id: "100",
  addedToCard: false,
  canBeAddedToCard: true,
  specialSavings: [],
  savings: 1,
};

export const listReply = (coupons: readonly unknown[], hasMore: boolean, cardTotal: number) => {
  const body = listBody(coupons, hasMore);
  const standard = {
    clippedCount: 3,
    clippedSavingsTotalValue: cardTotal,
    expiringCount: 0,
    unclippedCount: 0,
  };
  return json(200, {
    ...body,
    meta: { coupons: { ...body.meta.coupons, userSavingsInfoByType: { standard } } },
  });
};

export const contextReply = json(200, preferences);

export const requestKind = ({ path }: Request) =>
  path.includes("modality")
    ? "context"
    : path.includes("clip-unclip")
      ? "clip"
      : path.includes("page.size=1&")
        ? "totals"
        : "list";

export const isRefusal = ({ status, contentType }: Reply) =>
  status === 403 || status === 429 || (status < 300 && !contentType.includes("json"));

const refusals = fc.constantFrom(json(403, {}), json(429, {}, "120"), html(200), html(403));

const failures = fc.constantFrom(
  clipReply("signedOut"),
  json(500, {}),
  html(503),
  json(200, { data: {} }),
  json(418, {}),
  json(200, []),
);

const cardTotalArb = fc.double({ min: 0, max: 900, noNaN: true }).map(Math.abs);

const goodReply = (request: Request): fc.Arbitrary<Reply> => {
  if (request.path.includes("modality")) {
    return fc.constant(contextReply);
  }
  if (request.path.includes("clip-unclip")) {
    return fc.oneof(
      {
        weight: 40,
        arbitrary: fc.constantFrom(
          clipReply("success"),
          clipReply("success"),
          clipReply("alreadyAdded"),
          clipReply("notAvailable"),
        ),
      },
      fc.constant(
        json(422, {
          errors: {
            reason: "This card already been loaded with maximum number of coupons.",
            code: "TooManyCouponsOnCard",
            statusCode: 422,
          },
        }),
      ),
    );
  }
  if (request.path.includes("page.size=1&")) {
    return cardTotalArb.map((value) => listReply([], false, value));
  }
  return fc.oneof(
    {
      weight: 20,
      arbitrary: fc
        .tuple(fc.array(couponArb, { maxLength: 40, size: "max" }), fc.boolean(), cardTotalArb)
        .map(([coupons, more, value]) => listReply(coupons, more && coupons.length > 0, value)),
    },
    { weight: 1, arbitrary: cardTotalArb.map((value) => listReply([], true, value)) },
    { weight: 2, arbitrary: cardTotalArb.map((value) => listReply([repeated], true, value)) },
  );
};

const causes = ["tabGone", "frozenOrTimedOut", "network", "badShape", "offPage"] as const;

export const exchangeFor = (request: Request, odds: number): fc.Arbitrary<Exchange> =>
  fc.oneof(
    {
      weight: odds,
      arbitrary: goodReply(request).map((reply) => ({ kind: "reply" as const, reply })),
    },
    { weight: 1, arbitrary: refusals.map((reply) => ({ kind: "reply" as const, reply })) },
    { weight: 2, arbitrary: failures.map((reply) => ({ kind: "reply" as const, reply })) },
    { weight: 1, arbitrary: fc.constant({ kind: "signedOut" as const }) },
    {
      weight: 1,
      arbitrary: fc.constantFrom(...causes).map((cause) => ({ kind: "failed" as const, cause })),
    },
  );
