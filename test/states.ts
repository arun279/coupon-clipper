import fc from "fast-check";
import { OUTCOMES, type Progress, type Result, type Run, type Stored } from "../src/state.ts";

export const LOCK_LIMIT_MS = 24 * 60 * 60 * 1000;

export const markArb = fc.uuid({ version: 4 }).map((id) => `cc-${id}`);

const count = fc.oneof(
  fc.constant(0),
  fc.integer({ min: 0, max: 5 }),
  fc.integer({ min: 0, max: 9999 }),
);

const amount = fc.oneof(
  fc.constant(0),
  fc.double({ min: 0, max: 900, noNaN: true }),
  fc.double({ min: 0, noNaN: true, noDefaultInfinity: true }),
);

export const progressArb: fc.Arbitrary<Progress> = fc
  .tuple(count, count, count, fc.option(amount), count)
  .map(([a, b, c, cardTotal, boostSkipped]) => {
    const clipped = Math.min(a, b, c);
    const total = Math.max(a, b, c);
    return { total, done: a + b + c - clipped - total, clipped, cardTotal, boostSkipped };
  });

const time = fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER });

export const resultArb: fc.Arbitrary<Result> = fc
  .tuple(
    progressArb,
    fc.constantFrom(...OUTCOMES),
    fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER - LOCK_LIMIT_MS }),
    fc.option(fc.integer({ min: 0, max: LOCK_LIMIT_MS })),
    fc.boolean(),
  )
  .map(([progress, outcome, endedAt, wait, seen]) => ({
    ...progress,
    outcome,
    endedAt,
    retryAt: outcome === "blocked" && wait !== null ? endedAt + wait : null,
    seen,
  }));

export const runArb: fc.Arbitrary<Run> = fc.record({
  mark: markArb,
  startedAt: time,
  stop: fc.boolean(),
  outcome: fc.option(resultArb),
  progress: fc.option(progressArb),
});

export const storedArb: fc.Arbitrary<Stored> = fc.record({
  schema: fc.constant(1 as const),
  run: fc.option(runArb),
  last: fc.option(resultArb),
  sweep: fc.uniqueArray(markArb, { maxLength: 8 }),
});
