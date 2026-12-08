import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isMark } from "../src/marks.ts";
import {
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

const absent: Stored = { schema: 1, run: null, last: null, sweep: [] };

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

const edits = <T>(wrong: Record<string, readonly unknown[]>, contradictions: Edit<T>[]) =>
  fc.constantFrom<Edit<T>>(
    ...Object.entries(wrong).flatMap(([key, values]) =>
      values.map((value) => (part: T) => ({ ...part, [key]: value })),
    ),
    ...contradictions,
  );

type Part = "run" | "last" | "sweep";
type Damage = (state: Stored) => [Part, unknown][];

const damageArb = fc.oneof(
  edits<Result>(resultWrong, resultContradictions).map(
    (edit): Damage =>
      (state) =>
        state.last ? [["last", edit(state.last)]] : [],
  ),
  edits<Run>(runWrong, []).map(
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
      fc.constantFrom<Part>("run", "last", "sweep"),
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
        stop: false,
        outcome: result,
        progress: most,
      },
      last: result,
      sweep: Array.from(
        { length: 8 },
        (_, index) => `cc-${String(index).repeat(8)}-0000-4000-8000-${"0".repeat(12)}`,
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

  it("drops exactly the damaged parts, keeps an unreadable run's mark for the sweep, and reads back what it keeps", () => {
    fc.assert(
      fc.property(
        storedArb,
        fc.array(damageArb, { minLength: 1, maxLength: 3 }),
        (state, damages) => {
          const damaged: Partial<Record<Part, unknown>> = Object.fromEntries(
            damages.flatMap((damage) => damage(state)),
          );
          const parsed = parseState({ ...state, ...damaged });
          const sweep = "sweep" in damaged ? [] : state.sweep;
          const orphan = markOf(damaged.run);
          expect(parsed).toEqual({
            schema: 1,
            run: "run" in damaged ? null : state.run,
            last: "last" in damaged ? null : state.last,
            sweep: isMark(orphan) ? withSweep(sweep, orphan) : sweep,
          });
          expect(parseState(viaStorage(parsed))).toEqual(parsed);
        },
      ),
    );
  });

  it("keeps the newest eight distinct marks, each where it was last written", () => {
    fc.assert(
      fc.property(
        fc
          .uniqueArray(markArb, { minLength: 1, maxLength: 12 })
          .chain((pool) => fc.array(fc.oneof(fc.constantFrom(...pool), fc.string(), fc.integer()))),
        (sweep) => {
          const newest: unknown[] = [];
          for (const value of sweep.toReversed()) {
            if (isMark(value) && !newest.includes(value) && newest.length < 8) {
              newest.unshift(value);
            }
          }
          expect(parseState({ ...absent, sweep }).sweep).toEqual(newest);
        },
      ),
    );
  });
});

describe("withSweep", () => {
  it("moves a known mark to the end and keeps the others in order", () => {
    fc.assert(
      fc.property(
        fc
          .uniqueArray(markArb, { minLength: 1, maxLength: 8 })
          .chain((sweep) => fc.tuple(fc.constant(sweep), fc.constantFrom(...sweep))),
        ([sweep, mark]) => {
          expect(withSweep(sweep, mark)).toEqual([...sweep.filter((kept) => kept !== mark), mark]);
        },
      ),
    );
  });

  it("adds a new mark at the end and forgets only the oldest when eight are kept", () => {
    fc.assert(
      fc.property(fc.uniqueArray(markArb, { maxLength: 9 }), (marks) => {
        const [mark = "", ...sweep] = marks;
        fc.pre(marks.length > 0);
        expect(withSweep(sweep, mark)).toEqual([
          ...(sweep.length < 8 ? sweep : sweep.slice(1)),
          mark,
        ]);
      }),
    );
  });
});

describe("badge", () => {
  const problem = [
    "needsSignIn",
    "blocked",
    "tabClosed",
    "outdated",
    "failing",
    "noContext",
    "interrupted",
  ];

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

  it("shows an unseen result until a popup opens", () => {
    fc.assert(
      fc.property(resultArb, (last) => {
        const shown = badge({ ...absent, last: { ...last, seen: false } });
        if (last.outcome === "done" || last.outcome === "nothingToClip") {
          expect(shown).toEqual({ text: "✓", color: "#0A6B3B" });
        } else if (last.outcome === "cardFull") {
          expect(shown).toEqual({ text: "Full", color: "#13251B" });
        } else if (problem.includes(last.outcome)) {
          expect(shown).toEqual({ text: "!", color: "#B3261E" });
        } else {
          expect(shown.text).toBe("");
        }
        expect(badge({ ...absent, last: { ...last, seen: true } }).text).toBe("");
      }),
    );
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
