import { classifyClip, readTotals, retryAt } from "./kroger.ts";
import type { Outcome, Progress, Result, Run } from "./state.ts";
import type { Exchange } from "./transport.ts";

export const REFUSE_STREAK_LIMIT = 3;
export const MAX_CONCURRENT_CLIPS = 16;

type HaltOutcome = Exclude<Outcome, "done" | "nothingToClip" | "stopped">;

export type HaltVerdict =
  | { readonly outcome: "blocked"; readonly retryAt: number }
  | { readonly outcome: Exclude<HaltOutcome, "blocked">; readonly retryAt: null };

export interface ClipCounters {
  readonly total: number;
  readonly done: number;
  readonly clipped: number;
  readonly boostSkipped: number;
  readonly cardTotal: number | null;
  readonly cardChanged: boolean;
  readonly refusedStreak: number;
  readonly pendingHalt: HaltVerdict | null;
}

export type TotalsResolution =
  | { readonly kind: "cardTotal"; readonly cardTotal: number | null }
  | { readonly kind: "blocked"; readonly retryAt: number };

export const createCounters = (
  total: number,
  cardTotal: number | null,
  boostSkipped: number,
): ClipCounters => ({
  total,
  done: 0,
  clipped: 0,
  boostSkipped,
  cardTotal,
  cardChanged: false,
  refusedStreak: 0,
  pendingHalt: null,
});

export const toProgress = ({
  total,
  done,
  clipped,
  cardTotal,
  boostSkipped,
}: ClipCounters): Progress => ({
  total,
  done,
  clipped,
  cardTotal,
  boostSkipped,
});

export const buildResult = (
  progress: Progress,
  outcome: Outcome,
  endedAt: number,
  lockUntil: number | null,
): Result =>
  outcome === "blocked"
    ? { ...progress, outcome, endedAt, retryAt: lockUntil, seen: false }
    : { ...progress, outcome, endedAt, retryAt: null, seen: false };

export const exchangeFailure = (
  exchange: Extract<Exchange, { kind: "signedOut" | "failed" }>,
): HaltVerdict => {
  if (exchange.kind === "signedOut") {
    return { outcome: "needsSignIn", retryAt: null };
  }
  if (exchange.cause === "tabGone") {
    return { outcome: "tabClosed", retryAt: null };
  }
  if (exchange.cause === "badShape") {
    return { outcome: "outdated", retryAt: null };
  }
  return { outcome: "interrupted", retryAt: null };
};

export const krogerHalt = (
  halt:
    | { readonly kind: "signedOut" | "failing" | "unexpected" }
    | { readonly kind: "blocked"; readonly retryAfter: string | null },
  now: number,
): HaltVerdict => {
  switch (halt.kind) {
    case "signedOut":
      return { outcome: "needsSignIn", retryAt: null };
    case "blocked":
      return { outcome: "blocked", retryAt: retryAt(halt.retryAfter, now) };
    case "failing":
      return { outcome: "failing", retryAt: null };
    case "unexpected":
      return { outcome: "outdated", retryAt: null };
  }
};

export const mergeHalt = (existing: HaltVerdict | null, incoming: HaltVerdict): HaltVerdict => {
  if (existing?.outcome === "blocked" && incoming.outcome === "blocked") {
    return { outcome: "blocked", retryAt: Math.max(existing.retryAt, incoming.retryAt) };
  }
  if (incoming.outcome === "blocked") {
    return incoming;
  }
  return existing ?? incoming;
};

export const reduceClipExchange = (
  state: ClipCounters,
  exchange: Exchange,
  now: number,
): ClipCounters => {
  if (exchange.kind !== "reply") {
    return { ...state, pendingHalt: mergeHalt(state.pendingHalt, exchangeFailure(exchange)) };
  }
  const classified = classifyClip(exchange.reply);
  switch (classified.kind) {
    case "clipped":
      return {
        ...state,
        done: state.done + 1,
        clipped: state.clipped + 1,
        cardChanged: true,
        cardTotal: null,
        refusedStreak: 0,
      };
    case "alreadyClipped":
      return {
        ...state,
        done: state.done + 1,
        cardChanged: true,
        cardTotal: null,
        refusedStreak: 0,
      };
    case "unavailable":
      return {
        ...state,
        done: state.done + 1,
        refusedStreak: 0,
      };
    case "refused": {
      const nextStreak = Math.min(state.refusedStreak + 1, REFUSE_STREAK_LIMIT);
      const pendingHalt =
        nextStreak >= REFUSE_STREAK_LIMIT
          ? mergeHalt(state.pendingHalt, { outcome: "failing", retryAt: null })
          : state.pendingHalt;
      return { ...state, done: state.done + 1, refusedStreak: nextStreak, pendingHalt };
    }
    case "cardFull":
      return {
        ...state,
        pendingHalt: mergeHalt(state.pendingHalt, { outcome: "cardFull", retryAt: null }),
      };
    case "signedOut":
    case "blocked":
    case "failing":
    case "unexpected":
      return { ...state, pendingHalt: mergeHalt(state.pendingHalt, krogerHalt(classified, now)) };
  }
};

export const resolveTotalsExchange = (exchange: Exchange, now: number): TotalsResolution => {
  if (exchange.kind !== "reply") {
    return { kind: "cardTotal", cardTotal: null };
  }
  const parsed = readTotals(exchange.reply);
  if (parsed.kind === "totals") {
    return { kind: "cardTotal", cardTotal: parsed.totals.clippedSavingsTotalValue };
  }
  if (parsed.kind === "blocked") {
    return { kind: "blocked", retryAt: retryAt(parsed.retryAfter, now) };
  }
  return { kind: "cardTotal", cardTotal: null };
};

export const deadRunOutcome = (run: Run, now: number): Result => {
  if (run.outcome !== null) {
    return { ...run.outcome, seen: false };
  }
  const progress = run.progress ?? {
    total: 0,
    done: 0,
    clipped: 0,
    cardTotal: null,
    boostSkipped: 0,
  };
  return buildResult(progress, run.stop ? "stopped" : "interrupted", now, null);
};
