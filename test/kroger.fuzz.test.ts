import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Coupon,
  classifyClip,
  clipRequest,
  listRequest,
  type Reply,
  readContext,
  readList,
  readTotals,
  retryAt,
  selectCoupons,
} from "../src/kroger.ts";
import {
  clipReply,
  json,
  listBody,
  preferences,
  recordedCoupons,
  recordedPage,
} from "./replies.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const dig = (value: unknown, ...keys: readonly string[]): unknown => {
  let current = value;
  for (const key of keys) {
    current = isRecord(current) ? current[key] : undefined;
  }
  return current;
};

const pathsOf = (value: unknown, path: readonly string[] = []): string[][] =>
  isRecord(value)
    ? Object.keys(value).flatMap((key) => [[...path, key], ...pathsOf(value[key], [...path, key])])
    : [];

const replaceAt = (value: unknown, path: readonly string[], replacement: unknown): unknown => {
  const copy: unknown = structuredClone(value);
  const parent = dig(copy, ...path.slice(0, -1));
  const key = path.at(-1);
  if (key === undefined || !isRecord(parent)) {
    return copy;
  }
  if (replacement !== undefined) {
    parent[key] = replacement;
  } else if (Array.isArray(parent)) {
    parent.splice(Number(key), 1);
  } else {
    delete parent[key];
  }
  return copy;
};

const mutationOf = (original: unknown) =>
  fc
    .tuple(
      fc.constantFrom(...pathsOf(original)),
      fc.option(fc.jsonValue({ maxDepth: 2 }), { nil: undefined }),
    )
    .map(([path, replacement]) => replaceAt(original, path, replacement));

const jsonContentType = fc.constantFrom(
  "application/json",
  "Application/JSON; charset=utf-8",
  "application/problem+json",
);

const anyContentType = fc.oneof(
  jsonContentType,
  fc.constantFrom("text/html", "", "application/octet-stream"),
  fc.string(),
);

const anyBody = fc.oneof(
  fc.jsonValue({ maxDepth: 4 }).map((value) => JSON.stringify(value)),
  fc.string(),
  mutationOf(recordedPage).map((value) => JSON.stringify(value)),
  mutationOf(preferences).map((value) => JSON.stringify(value)),
  mutationOf(JSON.parse(clipReply("success").body)).map((value) => JSON.stringify(value)),
);

const anyRetryAfter = fc.option(fc.string(), { nil: null });

const anyReply: fc.Arbitrary<Reply> = fc.record({
  status: fc.integer({ min: 100, max: 599 }),
  contentType: anyContentType,
  retryAfter: anyRetryAfter,
  body: anyBody,
});

const readers = { readContext, readList, readTotals, classifyClip };

const parsedOrUndefined = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

describe("every reply boundary", () => {
  it("never throws and answers with a kind the reader declares", () => {
    const halts = ["signedOut", "blocked", "failing", "unexpected"];
    const declared = [
      [readContext, ["context", "noContext"]],
      [readList, ["page"]],
      [readTotals, ["totals"]],
      [classifyClip, ["clipped", "alreadyClipped", "refused", "cardFull"]],
    ] as const;
    fc.assert(
      fc.property(anyReply, (reply) => {
        for (const [read, kinds] of declared) {
          expect([...halts, ...kinds]).toContain(read(reply).kind);
        }
      }),
    );
  });

  it("stops on sign-in, refusal and server errors whatever the body says", () => {
    const halting = fc.oneof(
      fc.constant(401),
      fc.constantFrom(403, 429),
      fc.integer({ min: 500, max: 599 }),
    );
    fc.assert(
      fc.property(
        halting,
        anyContentType,
        anyRetryAfter,
        anyBody,
        (status, contentType, retryAfter, body) => {
          const reply = { status, contentType, retryAfter, body };
          const expected =
            status === 401
              ? { kind: "signedOut" }
              : status >= 500
                ? { kind: "failing" }
                : { kind: "blocked", retryAfter };
          for (const read of Object.values(readers)) {
            expect(read(reply)).toEqual(expected);
          }
        },
      ),
    );
  });
});

describe("classifyClip", () => {
  it("claims a clip only for a successful JSON reply listing modified coupons", () => {
    const success: unknown = JSON.parse(clipReply("success").body);
    const nearSuccess = fc.record({
      status: fc.oneof(fc.integer({ min: 200, max: 299 }), fc.integer({ min: 100, max: 599 })),
      contentType: fc.oneof(jsonContentType, anyContentType),
      retryAfter: anyRetryAfter,
      body: fc.oneof(fc.constant(success), mutationOf(success)).map((body) => JSON.stringify(body)),
    });
    let claimed = 0;
    fc.assert(
      fc.property(fc.oneof(anyReply, nearSuccess), (reply) => {
        if (classifyClip(reply).kind !== "clipped") {
          return;
        }
        claimed++;
        expect(reply.status).toBeGreaterThanOrEqual(200);
        expect(reply.status).toBeLessThan(300);
        expect(reply.contentType.toLowerCase()).toContain("json");
        const modified = dig(parsedOrUndefined(reply.body), "data", "modifiedCoupons");
        expect(Array.isArray(modified) && modified.length > 0).toBe(true);
        for (const entry of Array.isArray(modified) ? modified : []) {
          expect(dig(entry, "krogerCouponNumber")).toMatch(/^\S+$/);
        }
      }),
    );
    expect(claimed).toBeGreaterThan(100);
  });

  it("never claims a clip from a mutated success reply that lost its modified coupons", () => {
    const success = clipReply("success");
    fc.assert(
      fc.property(mutationOf(JSON.parse(success.body)), (body) => {
        const modified = dig(body, "data", "modifiedCoupons");
        fc.pre(!Array.isArray(modified) || modified.length === 0);
        expect(classifyClip({ ...success, body: JSON.stringify(body) }).kind).not.toBe("clipped");
      }),
    );
  });

  it("accepts the recorded success under any 2xx status and JSON content type", () => {
    const success = clipReply("success");
    fc.assert(
      fc.property(fc.integer({ min: 200, max: 299 }), jsonContentType, (status, contentType) => {
        expect(classifyClip({ ...success, status, contentType })).toEqual({ kind: "clipped" });
      }),
    );
  });
});

describe("readList", () => {
  const required = {
    id: fc.oneof(
      fc.constant(""),
      fc.integer(),
      fc.boolean(),
      fc.constant(null),
      fc.array(fc.string()),
    ),
    addedToCard: fc.oneof(fc.string(), fc.integer(), fc.constant(null), fc.constant(undefined)),
    canBeAddedToCard: fc.oneof(
      fc.string(),
      fc.integer(),
      fc.constant(null),
      fc.constant(undefined),
    ),
    specialSavings: fc.oneof(
      fc.string(),
      fc.constant({}),
      fc.constant(undefined),
      fc.constant([{}]),
    ),
  };
  const count = recordedPage.data.coupons.length;

  it("refuses the whole page when any coupon's required field has the wrong type", () => {
    const broken = fc.oneof(
      ...Object.entries(required).map(([field, value]) => fc.tuple(fc.constant(field), value)),
    );
    fc.assert(
      fc.property(fc.nat({ max: count - 1 }), broken, (index, [field, value]) => {
        const body = replaceAt(recordedPage, ["data", "coupons", String(index), field], value);
        expect(readList(json(200, body))).toEqual({ kind: "unexpected" });
      }),
    );
  });

  it("ignores changes to fields eligibility does not depend on", () => {
    const baseline = readList(json(200, recordedPage));
    const ignored = fc.constantFrom("title", "savings", "value", "status", "type", "extra");
    fc.assert(
      fc.property(
        fc.nat({ max: count - 1 }),
        ignored,
        fc.jsonValue({ maxDepth: 2 }),
        (index, field, value) => {
          const body = replaceAt(recordedPage, ["data", "coupons", String(index), field], value);
          expect(readList(json(200, body))).toEqual(baseline);
        },
      ),
    );
  });

  it("reads a mutated page either whole or not at all", () => {
    fc.assert(
      fc.property(mutationOf(recordedPage), (body) => {
        const reply = readList(json(200, body));
        expect(["page", "unexpected"]).toContain(reply.kind);
        if (reply.kind === "page") {
          reply.coupons.forEach((coupon, index) => {
            expect(coupon.id).toBe(dig(body, "data", "coupons", String(index), "id"));
          });
        }
      }),
    );
  });

  it("reports Kroger's totals, never a figure computed from the coupons", () => {
    const totals = fc.record({
      clippedCount: fc.nat(),
      clippedSavingsTotalValue: fc.double({ min: 0, max: 1e9, noNaN: true }),
    });
    const coupons = fc.subarray(recordedCoupons);
    fc.assert(
      fc.property(totals, coupons, fc.boolean(), (standard, page, hasMore) => {
        const body = replaceAt(
          listBody(page, hasMore),
          ["meta", "coupons", "userSavingsInfoByType", "standard"],
          standard,
        );
        expect(readList(json(200, body))).toMatchObject({
          kind: "page",
          hasMore,
          totals: standard,
        });
        expect(readTotals(json(200, body))).toEqual({ kind: "totals", totals: standard });
      }),
    );
  });
});

describe("readContext", () => {
  const lafPath = ["data", "modalityPreferences", "lafObject"];

  it("builds headers only from well-formed preferences, every value printable ASCII", () => {
    let contexts = 0;
    fc.assert(
      fc.property(mutationOf(preferences), (body) => {
        const sent = json(200, body);
        const reply = readContext(sent);
        if (reply.kind !== "context") {
          return;
        }
        contexts++;
        const stored = dig(JSON.parse(sent.body), "data", "modalityPreferences");
        const modality = dig(stored, "lafObject", "0", "modality");
        for (const value of Object.values(reply.headers)) {
          expect(value).toMatch(/^[\x20-\x7e]+$/);
        }
        expect(JSON.parse(reply.headers["x-laf-object"] ?? "")).toEqual(dig(stored, "lafObject"));
        expect(reply.headers["x-facility-id"]).toBe(dig(modality, "handoffLocation", "storeId"));
        expect(reply.headers["x-modality-type"]).toBe(dig(modality, "type"));
        expect(JSON.parse(reply.headers["x-modality"] ?? "")).toEqual({
          type: dig(modality, "type"),
          locationId: dig(modality, "handoffLocation", "storeId"),
        });
        const geo: unknown = JSON.parse(reply.headers["x-geo-location-v1"] ?? "");
        expect(geo).toEqual(dig(stored, "geoLocationV1"));
        expect(isRecord(geo) && !Array.isArray(geo)).toBe(true);
      }),
    );
    expect(contexts).toBeGreaterThan(100);
  });

  it("keeps any text Kroger sends in the store data intact through the ASCII escaping", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (text) => {
        const body = replaceAt(preferences, [...lafPath, "0", "note"], text);
        const reply = readContext(json(200, body));
        const header = reply.kind === "context" ? reply.headers["x-laf-object"] : undefined;
        expect(header).toMatch(/^[\x20-\x7e]+$/);
        expect(dig(JSON.parse(header ?? ""), "0", "note")).toBe(text);
      }),
    );
  });
});

describe("selectCoupons", () => {
  const coupon: fc.Arbitrary<Coupon> = fc.record({
    id: fc.constantFrom("a", "b", "c", "d", "e", "f"),
    addedToCard: fc.boolean(),
    canBeAddedToCard: fc.boolean(),
    boostOnly: fc.boolean(),
  });

  it("selects exactly the first copy of every eligible coupon, in Kroger's order", () => {
    fc.assert(
      fc.property(fc.array(coupon, { maxLength: 20 }), (coupons) => {
        const firsts = coupons.filter(
          (c, index) => coupons.findIndex((o) => o.id === c.id) === index,
        );
        const { eligible, boostSkipped } = selectCoupons(coupons);
        expect(eligible).toEqual(
          firsts.filter((c) => !c.addedToCard && c.canBeAddedToCard && !c.boostOnly),
        );
        expect(boostSkipped).toBe(
          firsts.filter((c) => c.boostOnly && !c.addedToCard && c.canBeAddedToCard).length,
        );
      }),
    );
  });
});

describe("requests", () => {
  it("puts the offset, page size and unclipped filter into every list path", () => {
    fc.assert(
      fc.property(fc.nat(), (offset) => {
        const query = new URLSearchParams(listRequest({}, offset).path.split("?")[1]);
        expect(query.get("page.offset")).toBe(String(offset));
        expect(query.get("page.size")).toBe("1000");
        expect(query.get("filter.status")).toBe("unclipped");
      }),
    );
  });

  it("sends exactly the coupon id it was given, whatever characters it holds", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary" }), (id) => {
        expect(JSON.parse(clipRequest({}, id).body ?? "")).toEqual({
          action: "CLIP",
          couponId: id,
        });
      }),
    );
  });
});

describe("retryAt", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const day = 24 * 60 * 60 * 1000;

  it("never waits less than nothing or more than a day", () => {
    fc.assert(
      fc.property(fc.option(fc.string(), { nil: null }), (header) => {
        const at = retryAt(header, now);
        expect(at).toBeGreaterThanOrEqual(now);
        expect(at).toBeLessThanOrEqual(now + day);
      }),
    );
  });

  it("waits the number of seconds Kroger names, up to a day", () => {
    fc.assert(
      fc.property(fc.nat({ max: 200_000 }), (seconds) => {
        expect(retryAt(String(seconds), now)).toBe(now + Math.min(seconds * 1000, day));
      }),
    );
  });
});
