export type UpdateNotice = "update-ready" | "update-none" | null;

const VERSION_PART = /^(0|[1-9]\d{0,4})$/;
const MAX_VERSION_PART = 65535;
const MAX_VERSION_PARTS = 4;

export const parseVersion = (text: string): number[] | null => {
  const parts = text.split(".");
  if (parts.length > MAX_VERSION_PARTS) {
    return null;
  }
  const numbers: number[] = [];
  for (const part of parts) {
    if (!VERSION_PART.test(part)) {
      return null;
    }
    const value = Number(part);
    if (value > MAX_VERSION_PART) {
      return null;
    }
    numbers.push(value);
  }
  return numbers;
};

export const compareVersions = (a: readonly number[], b: readonly number[]): number => {
  const limit = Math.max(a.length, b.length);
  for (let index = 0; index < limit; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) {
      return Math.sign(difference);
    }
  }
  return 0;
};

export const resolveUpdateNotice = (haveRaw: string | null, latestRaw: string): UpdateNotice => {
  if (haveRaw === null) {
    return null;
  }
  const have = parseVersion(haveRaw);
  const latest = parseVersion(latestRaw);
  if (have === null || latest === null) {
    return null;
  }
  return compareVersions(have, latest) < 0 ? "update-ready" : "update-none";
};
