import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildResult,
  createCounters,
  deadRunOutcome,
  exchangeFailure,
  type HaltVerdict,
  krogerHalt,
  MAX_CONCURRENT_CLIPS,
  mergeHalt,
  REFUSE_STREAK_LIMIT,
  reduceClipExchange,
  resolveTotalsExchange,
  toProgress,
} from "../src/verdicts.ts";
import { toMark } from "./brands.ts";
import { clipReply, json, listBody, recordedTotals } from "./replies.ts";

const NOW = 1_700_000_000_000;
const HALF_HOUR_MS = 30 * 60 * 1000;

describe("verdicts constants and helpers", () => {
  it("exports the plan concurrency and consecutive-refused limits and builds results cleanly", () => {
    expect(REFUSE_STREAK_LIMIT).toBe(3);
    expect(MAX_CONCURRENT_CLIPS).toBe(16);
    const counters = createCounters(10, 42.5, 2);
    expect(toProgress(counters)).toEqual({
      total: 10,
      done: 0,
      clipped: 0,
      cardTotal: 42.5,
      boostSkipped: 2,
    });
    expect(buildResult(toProgress(counters), "blocked", NOW, NOW + 60_000)).toEqual({
      total: 10,
      done: 0,
      clipped: 0,
      cardTotal: 42.5,
      boostSkipped: 2,
      outcome: "blocked",
      endedAt: NOW,
      retryAt: NOW + 60_000,
      seen: false,
    });
    expect(buildResult(toProgress(counters), "done", NOW, NOW + 60_000)).toEqual({
      total: 10,
      done: 0,
      clipped: 0,
      cardTotal: 42.5,
      boostSkipped: 2,
      outcome: "done",
      endedAt: NOW,
      retryAt: null,
      seen: false,
    });
  });

  it("maps every transport failure and Kroger halt accurately", () => {
    expect(exchangeFailure({ kind: "signedOut" })).toEqual({
      outcome: "needsSignIn",
      retryAt: null,
    });
    expect(exchangeFailure({ kind: "failed", cause: "tabGone" })).toEqual({
      outcome: "tabClosed",
      retryAt: null,
    });
    expect(exchangeFailure({ kind: "failed", cause: "badShape" })).toEqual({
      outcome: "outdated",
      retryAt: null,
    });
    for (const cause of ["frozenOrTimedOut", "network", "offPage"] as const) {
      expect(exchangeFailure({ kind: "failed", cause })).toEqual({
        outcome: "interrupted",
        retryAt: null,
      });
    }

    expect(krogerHalt({ kind: "signedOut" }, NOW)).toEqual({
      outcome: "needsSignIn",
      retryAt: null,
    });
    expect(krogerHalt({ kind: "failing" }, NOW)).toEqual({ outcome: "failing", retryAt: null });
    expect(krogerHalt({ kind: "unexpected" }, NOW)).toEqual({ outcome: "outdated", retryAt: null });
    expect(krogerHalt({ kind: "blocked", retryAfter: "120" }, NOW)).toEqual({
      outcome: "blocked",
      retryAt: NOW + 120_000,
    });
  });
});

describe("mergeHalt", () => {
  it("always prioritizes blocked over any other halt and keeps the longest Retry-After wait", () => {
    const haltArb: fc.Arbitrary<HaltVerdict> = fc.oneof(
      fc
        .integer({ min: NOW, max: NOW + 86_400_000 })
        .map((until): HaltVerdict => ({ outcome: "blocked", retryAt: until })),
      fc
        .constantFrom(
          "cardFull",
          "needsSignIn",
          "failing",
          "outdated",
          "noContext",
          "tabClosed",
          "interrupted",
        )
        .map((outcome): HaltVerdict => ({ outcome, retryAt: null })),
    );

    fc.assert(
      fc.property(haltArb, haltArb, (first, second) => {
        const merged = mergeHalt(first, second);
        if (first.outcome === "blocked" && second.outcome === "blocked") {
          expect(merged).toEqual({
            outcome: "blocked",
            retryAt: Math.max(first.retryAt, second.retryAt),
          });
        } else if (first.outcome === "blocked") {
          expect(merged).toEqual(first);
        } else if (second.outcome === "blocked") {
          expect(merged).toEqual(second);
        } else {
          expect(merged).toEqual(first);
        }
      }),
    );

    expect(mergeHalt(null, { outcome: "failing", retryAt: null })).toEqual({
      outcome: "failing",
      retryAt: null,
    });
  });
});

describe("reduceClipExchange", () => {
  const okClip = { kind: "reply", reply: clipReply("success") } as const;
  const already = {
    kind: "reply",
    reply: json(422, { errors: { code: "CouponAlreadyAdded" } }),
  } as const;
  const unavailable = {
    kind: "reply",
    reply: json(422, { errors: { code: "CouponNotAvailable" } }),
  } as const;
  const refused = {
    kind: "reply",
    reply: json(422, { errors: { code: "CouponExpired" } }),
  } as const;
  const cardFull = {
    kind: "reply",
    reply: json(422, { errors: { code: "TooManyCouponsOnCard" } }),
  } as const;

  it("tracks clipped, alreadyClipped, unavailable streak reset, and three consecutive refused replies", () => {
    let state = createCounters(10, 55.25, 1);

    state = reduceClipExchange(state, refused, NOW);
    state = reduceClipExchange(state, refused, NOW);
    expect(state.refusedStreak).toBe(2);
    expect(state.pendingHalt).toBeNull();
    expect(state.cardChanged).toBe(false);
    expect(state.cardTotal).toBe(55.25);

    state = reduceClipExchange(state, unavailable, NOW);
    expect(state.refusedStreak).toBe(0);
    expect(state.done).toBe(3);
    expect(state.clipped).toBe(0);
    expect(state.cardChanged).toBe(false);
    expect(state.cardTotal).toBe(55.25);

    state = reduceClipExchange(state, refused, NOW);
    state = reduceClipExchange(state, refused, NOW);
    state = reduceClipExchange(state, refused, NOW);
    expect(state.refusedStreak).toBe(3);
    expect(state.pendingHalt).toEqual({ outcome: "failing", retryAt: null });

    const fourthRefused = reduceClipExchange(state, refused, NOW);
    expect(fourthRefused.refusedStreak).toBe(3);

    const afterClip = reduceClipExchange(createCounters(5, 10, 0), okClip, NOW);
    expect(afterClip).toMatchObject({
      done: 1,
      clipped: 1,
      cardChanged: true,
      cardTotal: null,
      refusedStreak: 0,
    });

    const afterAlready = reduceClipExchange(createCounters(5, 10, 0), already, NOW);
    expect(afterAlready).toMatchObject({
      done: 1,
      clipped: 0,
      cardChanged: true,
      cardTotal: null,
      refusedStreak: 0,
    });
  });

  it("records halts for transport errors, cardFull, signedOut, blocked, failing, and unexpected replies", () => {
    const base = createCounters(5, 10, 0);
    expect(reduceClipExchange(base, { kind: "failed", cause: "network" }, NOW).pendingHalt).toEqual(
      { outcome: "interrupted", retryAt: null },
    );
    expect(reduceClipExchange(base, cardFull, NOW).pendingHalt).toEqual({
      outcome: "cardFull",
      retryAt: null,
    });
    expect(
      reduceClipExchange(base, { kind: "reply", reply: json(401, {}) }, NOW).pendingHalt,
    ).toEqual({ outcome: "needsSignIn", retryAt: null });
    expect(
      reduceClipExchange(base, { kind: "reply", reply: json(429, {}, "90") }, NOW).pendingHalt,
    ).toEqual({ outcome: "blocked", retryAt: NOW + 90_000 });
    expect(
      reduceClipExchange(base, { kind: "reply", reply: json(503, {}) }, NOW).pendingHalt,
    ).toEqual({ outcome: "failing", retryAt: null });
    expect(
      reduceClipExchange(base, { kind: "reply", reply: json(200, { unexpected: true }) }, NOW)
        .pendingHalt,
    ).toEqual({ outcome: "outdated", retryAt: null });
  });
});

describe("resolveTotalsExchange and deadRunOutcome", () => {
  it("reads totals, propagates blocked with retryAt, and falls back to null cardTotal on other failures", () => {
    const totalsReply = json(200, listBody([], false));
    expect(resolveTotalsExchange({ kind: "reply", reply: totalsReply }, NOW)).toEqual({
      kind: "cardTotal",
      cardTotal: recordedTotals.clippedSavingsTotalValue,
    });
    expect(resolveTotalsExchange({ kind: "reply", reply: json(403, {}) }, NOW)).toEqual({
      kind: "blocked",
      retryAt: NOW + HALF_HOUR_MS,
    });
    expect(resolveTotalsExchange({ kind: "reply", reply: json(500, {}) }, NOW)).toEqual({
      kind: "cardTotal",
      cardTotal: null,
    });
    expect(resolveTotalsExchange({ kind: "failed", cause: "network" }, NOW)).toEqual({
      kind: "cardTotal",
      cardTotal: null,
    });
  });

  it("recovers write-ahead outcome first, then stopped, then interrupted for a dead run", () => {
    const mark = toMark("cc-00000000-0000-4000-8000-000000000001");
    const progress = { total: 4, done: 2, clipped: 2, cardTotal: null, boostSkipped: 0 };
    const blocked = buildResult(progress, "blocked", NOW - 1000, NOW + 60_000);

    expect(
      deadRunOutcome(
        {
          mark,
          startedAt: NOW - 5000,
          clipAt: NOW - 3000,
          stop: true,
          outcome: { ...blocked, seen: true },
          progress,
        },
        NOW,
      ),
    ).toEqual({ ...blocked, seen: false });

    expect(
      deadRunOutcome(
        { mark, startedAt: NOW - 5000, clipAt: null, stop: true, outcome: null, progress },
        NOW,
      ),
    ).toEqual({
      ...progress,
      outcome: "stopped",
      endedAt: NOW,
      retryAt: null,
      seen: false,
    });

    expect(
      deadRunOutcome(
        { mark, startedAt: NOW - 5000, clipAt: null, stop: false, outcome: null, progress: null },
        NOW,
      ),
    ).toEqual({
      total: 0,
      done: 0,
      clipped: 0,
      cardTotal: null,
      boostSkipped: 0,
      outcome: "interrupted",
      endedAt: NOW,
      retryAt: null,
      seen: false,
    });
  });
});
