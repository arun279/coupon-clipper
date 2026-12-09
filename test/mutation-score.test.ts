import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { collectSourceFiles } from "../scripts/architecture.ts";
import {
  expectedMutatedFiles,
  isMutationGroup,
  MUTATION_GROUP_NAMES,
  MUTATION_GROUPS,
} from "../scripts/mutation-groups.ts";
import { scoreOf } from "../scripts/mutation-score.ts";
import { at as readProp } from "../src/shape.ts";

const LIMIT = "Hit limit reached (101/100)";

const mutantArb = (status: fc.Arbitrary<string>, reason: fc.Arbitrary<string | undefined>) =>
  fc.record({
    status,
    statusReason: reason,
    mutatorName: fc.constantFrom("BooleanLiteral", "BlockStatement"),
    location: fc.record({
      start: fc.record({ line: fc.nat(500), column: fc.nat(80) }),
    }),
  });

const reasons = fc.constantFrom(
  undefined,
  "expected 1 to be 2",
  "Test timed out in 5000ms.",
  LIMIT,
);

const STATUSES = [
  "Killed",
  "Survived",
  "NoCoverage",
  "RuntimeError",
  "Timeout",
  "Ignored",
  "CompileError",
];

const known = mutantArb(fc.constantFrom(...STATUSES), reasons);

type Mutant = typeof known extends fc.Arbitrary<infer T> ? T : never;

const clockOnly = ({ status, statusReason }: Mutant) =>
  status === "Timeout" && statusReason !== LIMIT;

const one = (status: string, statusReason?: string) =>
  scoreOf([{ status, statusReason, mutatorName: "x", location: { start: { line: 1, column: 1 } } }])
    ?.score;

describe("scoreOf", () => {
  it.each([
    ["Killed", undefined, 100],
    ["Killed", "expected 1 to be 2", 100],
    ["Timeout", LIMIT, 100],
    ["Timeout", undefined, 0],
    ["Timeout", "Test timed out in 5000ms.", 0],
    ["Survived", undefined, 0],
    ["NoCoverage", undefined, 0],
    ["RuntimeError", "boom", 0],
    ["Ignored", undefined, 100],
    ["CompileError", undefined, 100],
  ])("scores a lone %s mutant (reason %s) at %d", (status, reason, score) => {
    expect(one(status, reason)).toBe(score);
  });

  it("counts detected mutants out of every detected or missed one", () => {
    expect(
      scoreOf([
        { status: "Killed" },
        { status: "Timeout", statusReason: LIMIT },
        { status: "Killed" },
        { status: "Survived" },
        { status: "Ignored" },
      ])?.score,
    ).toBe(75);
  });

  it("refuses a file holding any status it does not know", () => {
    fc.assert(
      fc.property(
        fc.array(known),
        fc.oneof(fc.constantFrom("Pending", "killed", "timeout", ""), fc.string()),
        fc.nat(),
        (mutants, status, at) => {
          fc.pre(!STATUSES.includes(status));
          const spot = at % (mutants.length + 1);
          expect(
            scoreOf([...mutants.slice(0, spot), { status }, ...mutants.slice(spot)]),
          ).toBeUndefined();
        },
      ),
    );
  });

  it("scores a result only a timer caught exactly like a survivor, never like a kill", () => {
    fc.assert(
      fc.property(fc.array(known, { minLength: 1 }), (mutants) => {
        const asSurvivors = mutants.map((mutant) =>
          clockOnly(mutant) ? { ...mutant, status: "Survived" } : mutant,
        );
        const asKills = mutants.map((mutant) =>
          clockOnly(mutant) ? { ...mutant, status: "Killed" } : mutant,
        );
        const score = scoreOf(mutants)?.score;
        expect(score).toBe(scoreOf(asSurvivors)?.score);
        expect(scoreOf(asKills)?.score ?? 0).toBeGreaterThanOrEqual(score ?? 101);
      }),
    );
  });

  it("is unmoved by mutants Stryker could not run", () => {
    fc.assert(
      fc.property(
        fc.array(known),
        fc.array(mutantArb(fc.constantFrom("Ignored", "CompileError"), reasons)),
        (mutants, skipped) => {
          expect(scoreOf([...mutants, ...skipped])?.score).toBe(scoreOf(mutants)?.score);
        },
      ),
    );
  });

  it("names every missed mutant that Stryker's own survivor list leaves out, and no other", () => {
    fc.assert(
      fc.property(fc.array(known), (mutants) => {
        const left = mutants.filter(
          (mutant) => clockOnly(mutant) || mutant.status === "RuntimeError",
        );
        expect(scoreOf(mutants)?.alsoMissed).toEqual(
          left.map(
            ({ location, mutatorName, status }) =>
              `${String(location.start.line)}:${String(location.start.column)} ${mutatorName} ${status}`,
          ),
        );
      }),
    );
  });

  it("keeps MUTATION_GROUPS disjoint and exactly equal to stryker.config.json mutate files", () => {
    const config: unknown = JSON.parse(readFileSync("stryker.config.json", "utf8"));
    const mutate = readProp(config, "mutate");
    expect(Array.isArray(mutate)).toBe(true);
    const configured: string[] = [];
    if (Array.isArray(mutate)) {
      for (const entry of mutate) {
        if (entry === "src/**/*.ts") {
          configured.push(...collectSourceFiles("src").keys());
        } else if (typeof entry === "string") {
          configured.push(entry);
        }
      }
    }
    const flat = MUTATION_GROUP_NAMES.flatMap((group) => MUTATION_GROUPS[group]);
    expect(new Set(flat).size).toBe(flat.length);
    expect([...expectedMutatedFiles()].sort()).toEqual([...new Set(configured)].sort());
    expect(isMutationGroup("engine")).toBe(true);
    expect(isMutationGroup("other")).toBe(false);
    expect(expectedMutatedFiles("ui").size).toBe(MUTATION_GROUPS.ui.length);
  });
});
