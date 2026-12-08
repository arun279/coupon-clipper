import { LONGEST_WAIT_MS } from "./kroger.ts";
import { isMark } from "./marks.ts";
import { at, isAmount, isObject, isWhole } from "./shape.ts";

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
  readonly total: number;
  readonly done: number;
  readonly clipped: number;
  readonly cardTotal: number | null;
  readonly boostSkipped: number;
}

export interface Result extends Progress {
  readonly outcome: Outcome;
  readonly endedAt: number;
  readonly retryAt: number | null;
  readonly seen: boolean;
}

export interface Run {
  readonly mark: string;
  readonly startedAt: number;
  readonly stop: boolean;
  readonly outcome: Result | null;
  readonly progress: Progress | null;
}

export interface Stored {
  readonly schema: 1;
  readonly run: Run | null;
  readonly last: Result | null;
  readonly sweep: readonly string[];
}

export interface Badge {
  readonly text: string;
  readonly color: string;
}

const MAX_SWEEP = 8;
export const MAX_COUNT = 9999;

const empty: Stored = { schema: 1, run: null, last: null, sweep: [] };

const isCount = (value: unknown): value is number => isWhole(value) && value <= MAX_COUNT;

const isOutcome = (value: unknown): value is Outcome =>
  OUTCOMES.some((outcome) => outcome === value);

const orNull = <T>(value: unknown, read: (raw: unknown) => T | undefined): T | null | undefined =>
  value === null ? null : read(value);

const isLock = (retryAt: number | null, outcome: Outcome, endedAt: number) =>
  retryAt === null ||
  (outcome === "blocked" && retryAt >= endedAt && retryAt - endedAt <= LONGEST_WAIT_MS);

const readProgress = (raw: unknown): Progress | undefined => {
  const total = at(raw, "total");
  const done = at(raw, "done");
  const clipped = at(raw, "clipped");
  const boostSkipped = at(raw, "boostSkipped");
  const cardTotal = orNull(at(raw, "cardTotal"), (value) => (isAmount(value) ? value : undefined));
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
  const retryAt = orNull(at(raw, "retryAt"), (value) => (isWhole(value) ? value : undefined));
  if (
    progress === undefined ||
    !isOutcome(outcome) ||
    !isWhole(endedAt) ||
    typeof seen !== "boolean" ||
    retryAt === undefined ||
    !isLock(retryAt, outcome, endedAt)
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
    !isWhole(startedAt) ||
    typeof stop !== "boolean" ||
    outcome === undefined ||
    progress === undefined
  ) {
    return undefined;
  }
  return { mark, startedAt, stop, outcome, progress };
};

export const withSweep = (sweep: readonly string[], mark: string): readonly string[] =>
  [...sweep.filter((kept) => kept !== mark), mark].slice(-MAX_SWEEP);

export const parseState = (raw: unknown): Stored => {
  if (!isObject(raw) || raw.schema !== 1) {
    return empty;
  }
  const run = readRun(raw.run);
  const listed: unknown[] = Array.isArray(raw.sweep) ? raw.sweep : [];
  const marks = [...listed, run === undefined ? at(raw.run, "mark") : undefined].filter(isMark);
  return {
    schema: 1,
    run: run ?? null,
    last: readResult(raw.last) ?? null,
    sweep: marks.reduce(withSweep, []),
  };
};

const GREEN = "#0A6B3B";
const GRAY = "#48584E";
const INK = "#13251B";
const RED = "#B3261E";

const NO_BADGE: Badge = { text: "", color: GRAY };
const CHECK: Badge = { text: "✓", color: GREEN };
const ALERT: Badge = { text: "!", color: RED };

const resultBadges: Record<Outcome, Badge> = {
  done: CHECK,
  nothingToClip: CHECK,
  cardFull: { text: "Full", color: INK },
  stopped: NO_BADGE,
  needsSignIn: ALERT,
  blocked: ALERT,
  tabClosed: ALERT,
  outdated: ALERT,
  failing: ALERT,
  noContext: ALERT,
  interrupted: ALERT,
};

export const badge = ({ run, last }: Stored): Badge => {
  if (run?.progress) {
    return { text: String(run.progress.total - run.progress.done), color: run.stop ? GRAY : GREEN };
  }
  if (run) {
    return { text: "...", color: GRAY };
  }
  return last && !last.seen ? resultBadges[last.outcome] : NO_BADGE;
};
