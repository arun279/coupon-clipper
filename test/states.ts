import fc from "fast-check";
import { OUTCOMES, type Progress, type Result, type Run, type Stored } from "../src/state.ts";
import { toMark } from "./brands.ts";

export const LOCK_LIMIT_MS = 24 * 60 * 60 * 1000;

export const markArb = fc.uuid({ version: 4 }).map((id) => toMark(`cc-${id}`));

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
  .map(
    ([progress, outcome, endedAt, wait, seen]): Result =>
      outcome === "blocked"
        ? { ...progress, outcome, endedAt, retryAt: wait !== null ? endedAt + wait : null, seen }
        : { ...progress, outcome, endedAt, retryAt: null, seen },
  );

export const runArb: fc.Arbitrary<Run> = fc
  .tuple(
    markArb,
    time,
    fc.option(fc.integer({ min: 0, max: 600_000 })),
    fc.boolean(),
    fc.option(resultArb),
    fc.option(progressArb),
  )
  .map(([mark, startedAt, delta, stop, outcome, progress]) => ({
    mark,
    startedAt,
    clipAt: delta === null ? null : Math.min(Number.MAX_SAFE_INTEGER, startedAt + delta),
    stop,
    outcome,
    progress,
  }));

const sweepBucketsArb = fc.uniqueArray(markArb, { maxLength: 8 }).chain((marks) =>
  fc.integer({ min: 0, max: marks.length }).map((split) => ({
    sweep: marks.slice(0, split),
    resweep: marks.slice(split),
  })),
);

export const storedArb: fc.Arbitrary<Stored> = fc
  .tuple(fc.option(runArb), fc.option(resultArb), sweepBucketsArb)
  .map(([run, last, buckets]) => ({
    schema: 1 as const,
    run,
    last,
    sweep: buckets.sweep,
    resweep: buckets.resweep,
  }));
