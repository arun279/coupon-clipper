import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { parseValue } from "../model/tla-values.ts";

type Value = boolean | number | string | Value[] | { [key: string]: Value };

const space = fc.constantFrom("", " ", "\n  ", "\n     ");

const valueArb: fc.Arbitrary<{ text: string; value: Value }> = fc.letrec<{
  value: { text: string; value: Value };
}>((tie) => ({
  value: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    fc.boolean().map((value) => ({ text: value ? "TRUE" : "FALSE", value })),
    fc.integer({ min: -9, max: 99_999 }).map((value) => ({ text: String(value), value })),
    fc.stringMatching(/^[a-zA-Z0-9 ]{0,8}$/).map((value) => ({ text: `"${value}"`, value })),
    fc
      .tuple(
        fc.constantFrom(["<<", ">>"] as const, ["{", "}"] as const),
        fc.array(tie("value"), { maxLength: 4 }),
        space,
      )
      .map(([[open, close], items, gap]) => ({
        text: `${open}${gap}${items.map(({ text }) => text).join(`,${gap}`)}${gap}${close}`,
        value: items.map(({ value }) => value),
      })),
    fc
      .tuple(
        fc.uniqueArray(fc.tuple(fc.stringMatching(/^[a-z][a-zA-Z]{0,6}$/), tie("value")), {
          selector: ([key]) => key,
          maxLength: 4,
        }),
        space,
      )
      .map(([fields, gap]) => ({
        text: `[${gap}${fields.map(([key, { text }]) => `${key} |-> ${text}`).join(`,${gap}`)}${gap}]`,
        value: Object.fromEntries(fields.map(([key, { value }]) => [key, value])),
      })),
  ),
})).value;

describe("TLC value parser", () => {
  it("reads back every value however TLC spaces it", () => {
    fc.assert(
      fc.property(valueArb, space, ({ text, value }, gap) => {
        expect(parseValue(`${gap}${text}${gap}`)).toEqual(value);
      }),
    );
  });

  it("rejects text left over after a value and values that never close", () => {
    fc.assert(
      fc.property(valueArb, ({ text }) => {
        expect(() => parseValue(`${text} 1`)).toThrow();
        expect(() => parseValue(`<<${text}`)).toThrow();
      }),
    );
  });
});
