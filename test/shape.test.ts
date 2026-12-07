import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { at, isObject } from "../src/shape.ts";

const primitive = fc.oneof(
  fc.string(),
  fc.double(),
  fc.boolean(),
  fc.bigInt(),
  fc.constant(null),
  fc.constant(undefined),
);
const objectLike = fc.oneof(fc.object(), fc.array(fc.anything()), fc.constant(new Date(0)));
const key = fc.stringMatching(/^k[a-z0-9]{0,6}$/);

const nest = (path: readonly string[], leaf: unknown): unknown =>
  path.reduceRight<unknown>((inner, name) => ({ [name]: inner }), leaf);

describe("isObject", () => {
  it("accepts every object and array and rejects every primitive", () => {
    fc.assert(
      fc.property(objectLike, primitive, (object, value) => {
        expect(isObject(object)).toBe(true);
        expect(isObject(value)).toBe(false);
      }),
    );
  });
});

describe("at", () => {
  it("returns the value itself when given no keys", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        expect(at(value)).toBe(value);
      }),
    );
  });

  it("follows a path of keys down to what sits at its end", () => {
    fc.assert(
      fc.property(fc.array(key, { minLength: 1, maxLength: 5 }), fc.anything(), (path, leaf) => {
        expect(at(nest(path, leaf), ...path)).toBe(leaf);
      }),
    );
  });

  it("gives undefined once a key is missing or a step is not an object", () => {
    fc.assert(
      fc.property(fc.array(key, { maxLength: 4 }), key, primitive, (path, next, value) => {
        expect(at(nest(path, {}), ...path, next)).toBeUndefined();
        expect(at(nest(path, value), ...path, next)).toBeUndefined();
      }),
    );
  });
});
