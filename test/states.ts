import fc from "fast-check";
import { OUTCOMES, type Progress, type Result, type Run, type Stored } from "../src/state.ts";

export const markArb = fc.uuid({ version: 4 }).map((id) => `cc-${id}`);

const count = fc.oneof(
  fc.constant(0),
  fc.integer({ min: 0, max: 5 }),
  fc.integer({ min: 0, max: 99_999 }),
);

export const progressArb: fc.Arbitrary<Progress> = fc
  .tuple(
    count,
    count,
    count,
    fc.option(fc.double({ min: 0, max: 999_999, noNaN: true }).map(Math.abs)),
    count,
  )
  .map(([a, b, c, cardTotal, boostSkipped]) => {
    const clipped = Math.min(a, b, c);
    const total = Math.max(a, b, c);
    return { total, done: a + b + c - clipped - total, clipped, cardTotal, boostSkipped };
  });

const time = fc.integer({ min: 0, max: 4_102_444_800_000 });

export const resultArb: fc.Arbitrary<Result> = fc
  .tuple(progressArb, fc.constantFrom(...OUTCOMES), time, fc.option(time), fc.boolean())
  .map(([progress, outcome, endedAt, retryAt, seen]) => ({
    ...progress,
    outcome,
    endedAt,
    retryAt,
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
