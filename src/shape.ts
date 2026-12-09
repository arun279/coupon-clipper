export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const ownProperty = (record: Record<string, unknown>, key: string): unknown => {
  for (const [entryKey, entryValue] of Object.entries(record)) {
    if (entryKey === key) {
      return entryValue;
    }
  }
  return undefined;
};

export const at = (value: unknown, ...keys: readonly string[]): unknown =>
  keys.reduce<unknown>(
    (current, key) => (isObject(current) ? ownProperty(current, key) : undefined),
    value,
  );

export const isAmount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && !Object.is(value, -0);

export const isWhole = (value: unknown): value is number =>
  isAmount(value) && Number.isSafeInteger(value);
