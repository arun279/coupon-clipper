import { isMark } from "./marks.ts";
import { at, isObject } from "./shape.ts";

export const OUTCOMES = [
  "done",
  "nothingToClip",
  "cardFull",
  "stopped",
  "needsSignIn",
  "blocked",
  "failing",
  "outdated",
  "noContext",
  "tabClosed",
  "interrupted",
] as const;

export type Outcome = (typeof OUTCOMES)[number];

export interface Progress {
  total: number;
  done: number;
  clipped: number;
  cardTotal: number | null;
  boostSkipped: number;
}

export interface Result extends Progress {
  outcome: Outcome;
  endedAt: number;
  retryAt: number | null;
  seen: boolean;
}

export interface Run {
  mark: string;
  startedAt: number;
  stop: boolean;
  outcome: Result | null;
  progress: Progress | null;
}

export interface Stored {
  schema: 1;
  run: Run | null;
  last: Result | null;
  sweep: string[];
}

export interface Badge {
  text: string;
  color: string;
}

const MAX_SWEEP = 8;
const MAX_COUNT = 99_999;
const MAX_DOLLARS = 999_999;

export const empty: Stored = { schema: 1, run: null, last: null, sweep: [] };

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_COUNT;

const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isDollars = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_DOLLARS;

const isOutcome = (value: unknown): value is Outcome =>
  OUTCOMES.some((outcome) => outcome === value);

const orNull = <T>(value: unknown, read: (raw: unknown) => T | undefined): T | null | undefined =>
  value === null ? null : read(value);

const readProgress = (raw: unknown): Progress | undefined => {
  const total = at(raw, "total");
  const done = at(raw, "done");
  const clipped = at(raw, "clipped");
  const boostSkipped = at(raw, "boostSkipped");
  const cardTotal = orNull(at(raw, "cardTotal"), (value) => (isDollars(value) ? value : undefined));
  if (
    !isCount(total) ||
    !isCount(done) ||
    !isCount(clipped) ||
    !isCount(boostSkipped) ||
    cardTotal === undefined ||
    done > total ||
    clipped > done
  ) {
    return undefined;
  }
  return { total, done, clipped, cardTotal, boostSkipped };
};

const readResult = (raw: unknown): Result | undefined => {
  const progress = readProgress(raw);
  const outcome = at(raw, "outcome");
  const endedAt = at(raw, "endedAt");
  const seen = at(raw, "seen");
  const retryAt = orNull(at(raw, "retryAt"), (value) => (isTime(value) ? value : undefined));
  if (
    progress === undefined ||
    !isOutcome(outcome) ||
    !isTime(endedAt) ||
    typeof seen !== "boolean" ||
    retryAt === undefined
  ) {
    return undefined;
  }
  return { ...progress, outcome, endedAt, retryAt, seen };
};

const readRun = (raw: unknown): Run | undefined => {
  const mark = at(raw, "mark");
  const startedAt = at(raw, "startedAt");
  const stop = at(raw, "stop");
  const outcome = orNull(at(raw, "outcome"), readResult);
  const progress = orNull(at(raw, "progress"), readProgress);
  if (
    !isMark(mark) ||
    !isTime(startedAt) ||
    typeof stop !== "boolean" ||
    outcome === undefined ||
    progress === undefined
  ) {
    return undefined;
  }
  return { mark, startedAt, stop, outcome, progress };
};

const readSweep = (raw: unknown) =>
  Array.isArray(raw) ? [...new Set(raw.filter(isMark))].slice(-MAX_SWEEP) : [];

export const parseState = (raw: unknown): Stored =>
  isObject(raw) && raw.schema === 1
    ? {
        schema: 1,
        run: readRun(raw.run) ?? null,
        last: readResult(raw.last) ?? null,
        sweep: readSweep(raw.sweep),
      }
    : empty;

export const withSweep = (sweep: readonly string[], mark: string) =>
  [...sweep.filter((kept) => kept !== mark), mark].slice(-MAX_SWEEP);

const GREEN = "#0A6B3B";
const GRAY = "#48584E";
const INK = "#13251B";
const RED = "#B3261E";

const resultBadges: Record<Outcome, Badge> = {
  done: { text: "✓", color: GREEN },
  nothingToClip: { text: "✓", color: GREEN },
  cardFull: { text: "Full", color: INK },
  stopped: { text: "", color: GRAY },
  needsSignIn: { text: "!", color: RED },
  blocked: { text: "!", color: RED },
  tabClosed: { text: "!", color: RED },
  outdated: { text: "!", color: RED },
  failing: { text: "!", color: RED },
  noContext: { text: "!", color: RED },
  interrupted: { text: "!", color: RED },
};

export const badge = ({ run, last }: Stored): Badge => {
  if (run?.progress) {
    return { text: String(run.progress.total - run.progress.done), color: run.stop ? GRAY : GREEN };
  }
  if (run) {
    return { text: "...", color: GRAY };
  }
  return last && !last.seen ? resultBadges[last.outcome] : { text: "", color: GRAY };
};
