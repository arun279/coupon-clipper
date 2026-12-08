import { type ClipReply, classifyClip, retryAt } from "./kroger.ts";
import type { Outcome, Progress } from "./state.ts";
import type { Exchange, FailureCause } from "./transport.ts";

const FAILED_CLIPS_LIMIT = 3;

type Counted = "clipped" | "alreadyClipped" | "unavailable" | "refused";

export type Halt = Exclude<ClipReply, { kind: Counted }>;

export interface Ending {
  outcome: Outcome;
  retryAt: number | null;
}

const haltOutcomes: Record<Halt["kind"], Outcome> = {
  signedOut: "needsSignIn",
  blocked: "blocked",
  failing: "failing",
  unexpected: "outdated",
  cardFull: "cardFull",
};

const failureOutcomes: Record<FailureCause, Outcome> = {
  tabGone: "tabClosed",
  frozenOrTimedOut: "interrupted",
  network: "interrupted",
  offPage: "interrupted",
  badShape: "outdated",
};

export const halted = (halt: Halt, now: number): Ending => ({
  outcome: haltOutcomes[halt.kind],
  retryAt: halt.kind === "blocked" ? retryAt(halt.retryAfter, now) : null,
});

const failed = (cause: FailureCause): Ending => ({
  outcome: failureOutcomes[cause],
  retryAt: null,
});

export const unanswered = (exchange: Exclude<Exchange, { kind: "reply" }>, now: number) =>
  exchange.kind === "signedOut" ? halted(exchange, now) : failed(exchange.cause);

interface Tally {
  progress: Progress;
  failedInRow: number;
  halts: readonly Halt[];
  failure: FailureCause | null;
}

const haltedBy = (tally: Tally, halt: Halt): Tally => ({ ...tally, halts: [...tally.halts, halt] });

const counted = (tally: Tally, kind: Counted): Tally => {
  const clipped = kind === "clipped";
  const cardChanged = clipped || kind === "alreadyClipped";
  const failedInRow = kind === "refused" ? tally.failedInRow + 1 : 0;
  const next = {
    ...tally,
    failedInRow,
    progress: {
      ...tally.progress,
      done: tally.progress.done + 1,
      clipped: tally.progress.clipped + (clipped ? 1 : 0),
      cardTotal: cardChanged ? null : tally.progress.cardTotal,
    },
  };
  return failedInRow >= FAILED_CLIPS_LIMIT ? haltedBy(next, { kind: "failing" }) : next;
};

const tallied = (tally: Tally, exchange: Exchange): Tally => {
  if (exchange.kind === "signedOut") {
    return haltedBy(tally, exchange);
  }
  if (exchange.kind === "failed") {
    return { ...tally, failure: tally.failure ?? exchange.cause };
  }
  const read = classifyClip(exchange.reply);
  return read.kind === "clipped" ||
    read.kind === "alreadyClipped" ||
    read.kind === "unavailable" ||
    read.kind === "refused"
    ? counted(tally, read.kind)
    : haltedBy(tally, read);
};

const waveEnding = ({ halts, failure }: Tally, now: number): Ending | null => {
  const waits = halts.flatMap((halt) =>
    halt.kind === "blocked" ? [retryAt(halt.retryAfter, now)] : [],
  );
  if (waits.length > 0) {
    return { outcome: "blocked", retryAt: Math.max(...waits) };
  }
  const [first] = halts;
  if (first !== undefined) {
    return halted(first, now);
  }
  return failure === null ? null : failed(failure);
};

export const tallyWave = (
  progress: Progress,
  failedInRow: number,
  exchanges: readonly Exchange[],
  now: number,
) => {
  const tally = exchanges.reduce<Tally>(tallied, {
    progress,
    failedInRow,
    halts: [],
    failure: null,
  });
  return {
    progress: tally.progress,
    failedInRow: tally.failedInRow,
    ending: waveEnding(tally, now),
  };
};
