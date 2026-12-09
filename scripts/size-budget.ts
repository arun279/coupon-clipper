import { at, isObject, isWhole } from "../src/shape.ts";

export interface SizeBudget {
  readonly path: string;
  readonly limitBytes: number;
}

export interface SizeMeasurement {
  readonly path: string;
  readonly bytes: number;
  readonly limitBytes: number;
  readonly ok: boolean;
}

export interface SizeReport {
  readonly measurements: readonly SizeMeasurement[];
  readonly problems: readonly string[];
  readonly ok: boolean;
}

const parseLimitBytes = (raw: unknown): number | undefined => {
  if (isWhole(raw) && raw > 0) {
    return raw;
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  const match = /^(\d+)\s*B$/.exec(raw.trim());
  const parsed = match?.[1] === undefined ? NaN : Number(match[1]);
  return isWhole(parsed) && parsed > 0 ? parsed : undefined;
};

export const parseSizeBudgets = (raw: unknown): readonly SizeBudget[] | undefined => {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const budgets: SizeBudget[] = [];
  for (const entry of raw) {
    if (!isObject(entry)) {
      return undefined;
    }
    const path = at(entry, "path");
    const limitBytes = parseLimitBytes(at(entry, "limit"));
    if (typeof path !== "string" || path === "" || seen.has(path) || limitBytes === undefined) {
      return undefined;
    }
    seen.add(path);
    budgets.push({ path, limitBytes });
  }
  return budgets;
};

export const evaluateSizeBudgets = (
  budgets: readonly SizeBudget[],
  actualSizes: ReadonlyMap<string, number>,
): SizeReport => {
  const expectedPaths = new Set(budgets.map((b) => b.path));
  const problems: string[] = [];
  const measurements: SizeMeasurement[] = [];

  for (const budget of budgets) {
    const bytes = actualSizes.get(budget.path);
    if (bytes === undefined) {
      problems.push(`${budget.path}: missing built artifact`);
      measurements.push({
        path: budget.path,
        bytes: 0,
        limitBytes: budget.limitBytes,
        ok: false,
      });
    } else {
      const ok = bytes <= budget.limitBytes;
      if (!ok) {
        problems.push(
          `${budget.path}: ${String(bytes)} B exceeds limit ${String(budget.limitBytes)} B`,
        );
      }
      measurements.push({ path: budget.path, bytes, limitBytes: budget.limitBytes, ok });
    }
  }

  for (const path of [...actualSizes.keys()].sort()) {
    if (!expectedPaths.has(path)) {
      problems.push(`${path}: unexpected built artifact with no size budget`);
    }
  }

  return { measurements, problems, ok: problems.length === 0 };
};
