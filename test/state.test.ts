import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isMark } from "../src/marks.ts";
import {
  advanceSweep,
  badge,
  type Progress,
  parseState,
  type Result,
  type Run,
  type Stored,
  withSweep,
} from "../src/state.ts";
import { LOCK_LIMIT_MS, markArb, progressArb, resultArb, runArb, storedArb } from "./states.ts";

const viaStorage = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const absent: Stored = { schema: 1, run: null, last: null, sweep: [], resweep: [] };

const countWrong = [undefined, null, -1, -0, 1.5, 10_000, Number.NaN, Infinity, "1", true, {}];
const timeWrong = [undefined, null, -1, -0, 1.5, 2 ** 53, Number.NaN, Infinity, "1", true, {}];
const flagWrong = [undefined, null, 0, 1, "true", {}];

const progressWrong = {
  total: countWrong,
  done: countWrong,
  clipped: countWrong,
  boostSkipped: countWrong,
  cardTotal: [undefined, -1, -0, Number.NaN, Infinity, "1", true, {}],
};

const resultWrong = {
  ...progressWrong,
  endedAt: timeWrong,
  retryAt: timeWrong.filter((value) => value !== null),
  seen: flagWrong,
  outcome: [undefined, null, "Done", "", "toString", 1, {}],
};

const runWrong = {
  mark: [undefined, null, "", "cc-x", `cc-${"0".repeat(36)}`, 1, {}],
  startedAt: timeWrong,
  clipAt: timeWrong.filter((value) => value !== null),
  stop: flagWrong,
};

type Edit<T> = (part: T) => unknown;

const progressContradictions: Edit<Progress>[] = [
  (progress) => ({ ...progress, done: progress.total + 1 }),
  (progress) => ({ ...progress, clipped: progress.done + 1 }),
];

const resultContradictions: Edit<Result>[] = [
  ...progressContradictions,
  (result) => ({ ...result, outcome: "done", retryAt: result.endedAt }),
  (result) => ({ ...result, outcome: "blocked", retryAt: result.endedAt - 1 }),
  (result) => ({ ...result, outcome: "blocked", retryAt: result.endedAt + LOCK_LIMIT_MS + 1 }),
];

const runContradictions: Edit<Run>[] = [
  (run) => ({ ...run, startedAt: Math.max(1, run.startedAt), clipAt: 0 }),
];

const edits = <T>(wrong: Record<string, readonly unknown[]>, contradictions: Edit<T>[]) =>
  fc.constantFrom<Edit<T>>(
    ...Object.entries(wrong).flatMap(([key, values]) =>
      values.map((value) => (part: T) => ({ ...part, [key]: value })),
    ),
    ...contradictions,
  );

type Part = "run" | "last" | "sweep" | "resweep";
type Damage = (state: Stored) => [Part, unknown][];

const damageArb = fc.oneof(
  edits<Result>(resultWrong, resultContradictions).map(
    (edit): Damage =>
      (state) =>
        state.last ? [["last", edit(state.last)]] : [],
  ),
  edits<Run>(runWrong, runContradictions).map(
    (edit): Damage =>
      (state) =>
        state.run ? [["run", edit(state.run)]] : [],
  ),
  edits<Progress>(progressWrong, progressContradictions).map(
    (edit): Damage =>
      ({ run }) =>
        run?.progress ? [["run", { ...run, progress: edit(run.progress) }]] : [],
  ),
  edits<Result>(resultWrong, resultContradictions).map(
    (edit): Damage =>
      ({ run }) =>
        run?.outcome ? [["run", { ...run, outcome: edit(run.outcome) }]] : [],
  ),
  fc
    .tuple(
      fc.constantFrom<Part>("run", "last", "sweep", "resweep"),
      fc.oneof(fc.string(), fc.double(), fc.boolean(), fc.constant(null)),
    )
    .map(
      ([part, value]): Damage =>
        () => [[part, value]],
    ),
);

const markOf = (value: unknown) =>
  typeof value === "object" && value !== null && "mark" in value ? value.mark : undefined;

const known = new Set([
  ...Object.keys(resultWrong),
  ...Object.keys(runWrong),
  "progress",
  "schema",
  "run",
  "last",
  "sweep",
  "resweep",
]);

const extrasArb = fc.dictionary(
  fc.string().filter((key) => !known.has(key)),
  fc.jsonValue(),
  { maxKeys: 3 },
);

const withExtras = (state: Stored, extras: Record<string, unknown>) => ({
  ...extras,
  ...state,
  last: state.last && { ...extras, ...state.last },
  run: state.run && {
    ...extras,
    ...state.run,
    progress: state.run.progress && { ...extras, ...state.run.progress },
    outcome: state.run.outcome && { ...extras, ...state.run.outcome },
  },
});

const dedupeNewest = (values: readonly unknown[]): string[] => {
  const kept: string[] = [];
  for (const value of values.toReversed()) {
    if (isMark(value) && !kept.includes(value)) {
      kept.unshift(value);
    }
  }
  return kept;
};

const expectedBuckets = (pending: readonly unknown[], ready: readonly unknown[]) => {
  const sweep = dedupeNewest(pending).slice(-8);
  const room = 8 - sweep.length;
  const resweep =
    room > 0
      ? dedupeNewest(ready)
          .filter((mark) => !sweep.includes(mark))
          .slice(-room)
      : [];
  return { sweep, resweep };
};

describe("parseState", () => {
  it("reads back every state it can write, ignoring keys it does not know at any depth", () => {
    fc.assert(
      fc.property(storedArb, extrasArb, (state, extras) => {
        const parsed = parseState(viaStorage(withExtras(state, extras)));
        expect(parsed).toEqual(state);
        expect(JSON.stringify(parsed).length).toBeLessThan(1000);
      }),
    );
  });

  it("fits the largest state it accepts in under 1 KB", () => {
    const most = {
      total: 9999,
      done: 9999,
      clipped: 9999,
      cardTotal: 2 ** -1022,
      boostSkipped: 9999,
    };
    const result = {
      ...most,
      outcome: "blocked",
      endedAt: Number.MAX_SAFE_INTEGER - LOCK_LIMIT_MS,
      retryAt: Number.MAX_SAFE_INTEGER,
      seen: false,
    };
    const largest = {
      schema: 1,
      run: {
        mark: `cc-${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
        startedAt: Number.MAX_SAFE_INTEGER,
        clipAt: Number.MAX_SAFE_INTEGER,
        stop: false,
        outcome: result,
        progress: most,
      },
      last: result,
      sweep: Array.from(
        { length: 4 },
        (_, index) => `cc-${String(index).repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
      ),
      resweep: Array.from(
        { length: 4 },
        (_, index) => `cc-${String(index + 4).repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
      ),
    };
    expect(parseState(largest)).toEqual(largest);
    expect(JSON.stringify(largest).length).toBeLessThan(1000);
  });

  it("reads anything that is not a record of this schema as an empty state", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.anything().filter((value) => markOf(value) === undefined),
          storedArb.chain((state) =>
            fc
              .oneof(fc.constant(undefined), fc.integer(), fc.string(), fc.constant("1"))
              .filter((schema) => schema !== 1)
              .map((schema) => ({ ...state, schema })),
          ),
        ),
        (raw) => {
          fc.pre(typeof raw !== "object" || raw === null || !("schema" in raw) || raw.schema !== 1);
          expect(parseState(raw)).toEqual(absent);
        },
      ),
    );
  });

  it("drops damaged parts, preserves an unreadable run's mark in sweep, and stays idempotent", () => {
    fc.assert(
      fc.property(
        storedArb,
        fc.array(damageArb, { minLength: 1, maxLength: 3 }),
        (state, damages) => {
          const damaged: Partial<Record<Part, unknown>> = Object.fromEntries(
            damages.flatMap((damage) => damage(state)),
          );
          const parsed = parseState({ ...state, ...damaged });
          const baseSweep = "sweep" in damaged ? [] : state.sweep;
          const baseResweep = "resweep" in damaged ? [] : state.resweep;
          const orphan = markOf(damaged.run);
          const buckets = expectedBuckets(
            isMark(orphan) ? [...baseSweep, orphan] : baseSweep,
            baseResweep,
          );
          expect(parsed).toEqual({
            schema: 1,
            run: "run" in damaged ? null : state.run,
            last: "last" in damaged ? null : state.last,
            ...buckets,
          });
          expect(parseState(viaStorage(parsed))).toEqual(parsed);
        },
      ),
    );
  });

  it("keeps at most eight distinct valid marks across sweep and resweep, prioritizing fresh sweep marks", () => {
    fc.assert(
      fc.property(
        fc
          .uniqueArray(markArb, { minLength: 1, maxLength: 12 })
          .chain((pool) =>
            fc.tuple(
              fc.array(fc.oneof(fc.constantFrom(...pool), fc.string(), fc.integer())),
              fc.array(fc.oneof(fc.constantFrom(...pool), fc.string(), fc.integer())),
            ),
          ),
        ([rawSweep, rawResweep]) => {
          const parsed = parseState({ ...absent, sweep: rawSweep, resweep: rawResweep });
          const all = [...parsed.sweep, ...parsed.resweep];
          expect(all.length).toBeLessThanOrEqual(8);
          expect(new Set(all).size).toBe(all.length);
          expect(all.every(isMark)).toBe(true);
          expect(parsed.sweep).toEqual(dedupeNewest(rawSweep).slice(-8));
        },
      ),
    );
  });
});

describe("sweep lifecycle", () => {
  it("withSweep queues a mark into pending sweep, deduplicates from resweep, and caps total at eight", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(markArb, { minLength: 1, maxLength: 10 }),
        fc.integer({ min: 0, max: 9 }),
        (marks, splitRaw) => {
          const [mark = "", ...rest] = marks;
          const split = Math.min(splitRaw, rest.length);
          const pending = rest.slice(0, split);
          const ready = rest.slice(split);
          const next = withSweep(pending, ready, mark);
          expect(next.pending.at(-1)).toBe(mark);
          expect(next.ready).not.toContain(mark);
          expect(next.pending.length + next.ready.length).toBeLessThanOrEqual(8);
          const unique = new Set([...next.pending, ...next.ready]);
          expect(unique.size).toBe(next.pending.length + next.ready.length);
        },
      ),
    );
  });

  it("advanceSweep promotes swept pending marks to resweep, retires swept resweep marks, and preserves newly added marks", () => {
    fc.assert(
      fc.property(fc.uniqueArray(markArb, { minLength: 3, maxLength: 8 }), (marks) => {
        const [oldReady = "", sweptPending = "", addedLater = "", ...extra] = marks;
        const next = advanceSweep(
          [sweptPending, addedLater],
          [oldReady, ...extra],
          [sweptPending],
          [oldReady],
        );
        expect(next.pending).toEqual([addedLater]);
        expect(next.ready).toContain(sweptPending);
        expect(next.ready).not.toContain(oldReady);
        for (const untouched of extra) {
          expect(next.ready).toContain(untouched);
        }
      }),
    );
  });
});

describe("badge", () => {
  it("counts coupons left while clipping, gray once stopping, whatever the last result was", () => {
    fc.assert(
      fc.property(runArb, progressArb, fc.option(resultArb), (run, progress, last) => {
        const shown = badge({ ...absent, last, run: { ...run, progress } });
        expect(shown.text).toBe(String(progress.total - progress.done));
        expect(shown.color).toBe(run.stop ? "#48584E" : "#0A6B3B");
      }),
    );
  });

  it("shows a gray ellipsis before the coupons are counted", () => {
    fc.assert(
      fc.property(runArb, fc.option(resultArb), (run, last) => {
        expect(badge({ ...absent, last, run: { ...run, progress: null } })).toEqual({
          text: "...",
          color: "#48584E",
        });
      }),
    );
  });

  it.each([
    ["done", "✓", "#0A6B3B"],
    ["nothingToClip", "✓", "#0A6B3B"],
    ["cardFull", "Full", "#13251B"],
    ["stopped", "", "#48584E"],
    ["needsSignIn", "!", "#B3261E"],
    ["blocked", "!", "#B3261E"],
    ["tabClosed", "!", "#B3261E"],
    ["outdated", "!", "#B3261E"],
    ["failing", "!", "#B3261E"],
    ["noContext", "!", "#B3261E"],
    ["interrupted", "!", "#B3261E"],
  ] as const)("shows %s badge when unseen and clears it once seen", (outcome, text, color) => {
    const base: Result = {
      outcome,
      total: 10,
      done: 4,
      clipped: 4,
      cardTotal: null,
      boostSkipped: 0,
      endedAt: 1000,
      retryAt: null,
      seen: false,
    };
    expect(badge({ ...absent, last: base })).toEqual({ text, color });
    expect(badge({ ...absent, last: { ...base, seen: true } }).text).toBe("");
  });

  it("shows no badge when idle with no result", () => {
    expect(badge(absent).text).toBe("");
  });

  it("never needs more than the four characters a toolbar badge fits", () => {
    fc.assert(
      fc.property(storedArb, (state) => {
        expect(badge(state).text.length).toBeLessThanOrEqual(4);
      }),
    );
  });
});
