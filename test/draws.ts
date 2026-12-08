import fc from "fast-check";

export type Draw = <T>(arbitrary: fc.Arbitrary<T>) => T;

export const draws: fc.Arbitrary<Draw> = fc
  .constant(null)
  .chain(() => fc.gen())
  .map(
    (gen): Draw =>
      (arbitrary) =>
        gen(() => arbitrary),
  );
