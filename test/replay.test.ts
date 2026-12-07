import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { isObject } from "../src/shape.ts";
import { createReplay, type State, type Step } from "./replay.ts";

vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

const stepsOf = (value: unknown): Step[] =>
  Array.isArray(value)
    ? value.map((step: unknown) => {
        const action = isObject(step) ? step.action : undefined;
        const changes = isObject(step) ? step.changes : undefined;
        if (typeof action !== "string" || !isObject(changes)) {
          throw new Error("a trace step needs an action and its changes");
        }
        return { action, changes };
      })
    : [];

const load = (file: string) => {
  const parsed: unknown = JSON.parse(readFileSync(`test/traces/${file}`, "utf8"));
  return isObject(parsed)
    ? Object.entries(parsed).map(([name, steps]) => [name, stepsOf(steps)] as const)
    : [];
};

const replay = async (steps: readonly Step[]) => {
  const harness = createReplay();
  let state: State = {};
  for (const [index, { action, changes }] of steps.entries()) {
    const pre = state;
    state = { ...state, ...changes };
    await harness.apply(action, pre, state);
    expect(
      { step: index, action, ...harness.observed(state) },
      `step ${String(index)} ${action}`,
    ).toEqual({ step: index, action, ...harness.expected(state) });
  }
  expect(harness.errors).toEqual([]);
};

describe.each(["witness.json", "random.json"])(
  "the worker follows every model trace in %s",
  (file) => {
    it.each(load(file))("%s", async (_, steps) => {
      await replay(steps);
    });
  },
);
