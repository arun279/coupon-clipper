import { LONGEST_WAIT_MS } from "../src/kroger.ts";

export const worstCaseState = () => {
  const most = {
    total: 9999,
    done: 9999,
    clipped: 9999,
    cardTotal: 1.2345678901234567e-6,
    boostSkipped: 9999,
  };
  const result = {
    ...most,
    outcome: "blocked",
    endedAt: Number.MAX_SAFE_INTEGER - LONGEST_WAIT_MS,
    retryAt: Number.MAX_SAFE_INTEGER,
    seen: false,
  };
  return {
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
};
