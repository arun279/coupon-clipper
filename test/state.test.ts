import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { badge, empty, OUTCOMES, parseState, type Stored, withSweep } from "../src/state.ts";
import { markArb, progressArb, resultArb, runArb, storedArb } from "./states.ts";

const viaStorage = (state: Stored): unknown => JSON.parse(JSON.stringify(state));

const garbage = fc.oneof(
  fc.anything(),
  fc.constant(null),
  fc.string(),
  fc.double(),
  fc.constant(-1),
  fc.constant(1.5),
);

describe("parseState", () => {
  it("reads back every state it can write", () => {
    fc.assert(
      fc.property(storedArb, (state) => {
        expect(parseState(viaStorage(state))).toEqual(state);
      }),
    );
  });

  it("stays under 1 KB", () => {
    fc.assert(
      fc.property(storedArb, (state) => {
        expect(JSON.stringify(state).length).toBeLessThan(1024);
      }),
    );
  });

  it("turns anything into a readable state that reads back unchanged", () => {
    fc.assert(
      fc.property(fc.oneof(garbage, storedArb.map(viaStorage)), (raw) => {
        const state = parseState(raw);
        expect(parseState(viaStorage(state))).toEqual(state);
      }),
    );
  });

  it("treats a state from another schema as absent", () => {
    fc.assert(
      fc.property(
        storedArb,
        fc.oneof(fc.constant(undefined), fc.integer(), fc.string()),
        (state, schema) => {
          fc.pre(schema !== 1);
          expect(parseState({ ...state, schema })).toEqual(empty);
        },
      ),
    );
  });

  it("drops only the part that is unreadable", () => {
    const part = fc.constantFrom("run", "last", "sweep");
    fc.assert(
      fc.property(storedArb, part, garbage, (state, key, value) => {
        fc.pre(!Array.isArray(value) && value !== null);
        const parsed = parseState({ ...state, [key]: value });
        expect(parsed).toEqual({ ...state, [key]: key === "sweep" ? [] : null });
      }),
    );
  });

  const isCount = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 99_999;
  const isTime = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  const resultFields: Record<string, (value: unknown) => boolean> = {
    total: isCount,
    done: isCount,
    clipped: isCount,
    boostSkipped: isCount,
    endedAt: isTime,
    retryAt: (value) => value === null || isTime(value),
    cardTotal: (value) =>
      value === null || (typeof value === "number" && value >= 0 && value <= 999_999),
    seen: (value) => typeof value === "boolean",
    outcome: (value) => typeof value === "string" && OUTCOMES.some((outcome) => outcome === value),
  };
  const runFields: Record<string, (value: unknown) => boolean> = {
    mark: (value) => typeof value === "string" && /^cc-[0-9a-f-]{36}$/.test(value),
    startedAt: isTime,
    stop: (value) => typeof value === "boolean",
    outcome: (value) => typeof value === "object",
    progress: (value) => typeof value === "object",
  };
  const wrong = fc.oneof(
    garbage,
    fc.constantFrom(-1, 1.5, 100_000, 1_000_000, Number.POSITIVE_INFINITY, Number.NaN, "1", true),
  );

  it("drops a result with any field that cannot be true", () => {
    fc.assert(
      fc.property(
        resultArb,
        fc.constantFrom(...Object.keys(resultFields)),
        wrong,
        (result, key, value) => {
          fc.pre(resultFields[key]?.(value) === false);
          expect(parseState({ ...empty, last: { ...result, [key]: value } }).last).toBeNull();
        },
      ),
    );
  });

  it("drops a run with any field that cannot be true", () => {
    fc.assert(
      fc.property(runArb, fc.constantFrom(...Object.keys(runFields)), wrong, (run, key, value) => {
        fc.pre(runFields[key]?.(value) === false);
        expect(parseState({ ...empty, run: { ...run, [key]: value } }).run).toBeNull();
      }),
    );
  });

  it("drops figures that contradict each other", () => {
    fc.assert(
      fc.property(resultArb, (result) => {
        expect(
          parseState({ ...empty, last: { ...result, done: result.total + 1 } }).last,
        ).toBeNull();
        expect(
          parseState({ ...empty, last: { ...result, clipped: result.done + 1 } }).last,
        ).toBeNull();
      }),
    );
  });

  it("keeps only well-formed, distinct marks, at most eight", () => {
    fc.assert(
      fc.property(
        fc
          .uniqueArray(markArb, { minLength: 1, maxLength: 12 })
          .chain((pool) => fc.array(fc.oneof(fc.constantFrom(...pool), fc.string()))),
        (sweep) => {
          const parsed = parseState({ ...empty, sweep }).sweep;
          const kept = new Set(sweep.filter((value) => /^cc-[0-9a-f-]{36}$/.test(value)));
          expect(new Set(parsed).size).toBe(parsed.length);
          expect(parsed.every((value) => kept.has(value))).toBe(true);
          expect(parsed.length).toBe(Math.min(8, kept.size));
        },
      ),
    );
  });

  it("keeps the newest eight marks in the order they were written", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(markArb, { maxLength: 12 }),
        fc.array(fc.string()),
        (marks, junk) => {
          const sweep = marks.flatMap((value, index) => [value, ...junk.slice(index, index + 1)]);
          expect(parseState({ ...empty, sweep }).sweep).toEqual(marks.slice(-8));
        },
      ),
    );
  });
});

describe("withSweep", () => {
  it("adds a mark once and forgets the oldest beyond eight", () => {
    fc.assert(
      fc.property(
        fc
          .uniqueArray(markArb, { maxLength: 8 })
          .chain((sweep) =>
            fc.tuple(
              fc.constant(sweep),
              fc.oneof(markArb, ...sweep.map((kept) => fc.constant(kept))),
            ),
          ),
        ([sweep, mark]) => {
          const next = withSweep(sweep, mark);
          expect(next.at(-1)).toBe(mark);
          expect(new Set(next).size).toBe(next.length);
          expect(next.length).toBe(Math.min(8, new Set([...sweep, mark]).size));
        },
      ),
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

  it("counts coupons left while clipping, gray once stopping", () => {
    fc.assert(
      fc.property(runArb, progressArb, (run, progress) => {
        const shown = badge({ ...empty, run: { ...run, progress } });
        expect(shown.text).toBe(String(progress.total - progress.done));
        expect(shown.color).toBe(run.stop ? "#48584E" : "#0A6B3B");
      }),
    );
  });

  it("shows a gray ellipsis before the coupons are counted", () => {
    fc.assert(
      fc.property(runArb, fc.option(resultArb), (run, last) => {
        expect(badge({ ...empty, last, run: { ...run, progress: null } })).toEqual({
          text: "...",
          color: "#48584E",
        });
      }),
    );
  });

  it("shows an unseen result until a popup opens", () => {
    fc.assert(
      fc.property(resultArb, (last) => {
        const shown = badge({ ...empty, last: { ...last, seen: false } });
        const expected =
          last.outcome === "done" || last.outcome === "nothingToClip"
            ? { text: "✓", color: "#0A6B3B" }
            : last.outcome === "cardFull"
              ? { text: "Full", color: "#13251B" }
              : problem.includes(last.outcome)
                ? { text: "!", color: "#B3261E" }
                : { text: "", color: "#48584E" };
        expect(shown).toEqual(expected);
        expect(badge({ ...empty, last: { ...last, seen: true } }).text).toBe("");
      }),
    );
    expect(badge(empty).text).toBe("");
  });
});
