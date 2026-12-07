import fc from "fast-check";

fc.configureGlobal(
  process.env.FUZZ === "release" ? { numRuns: 10_000 } : { seed: 20261202, numRuns: 1000 },
);
