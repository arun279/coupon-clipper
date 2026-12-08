import { type Coupon, retryAt } from "./kroger.ts";
import type { Request, StoreHeaders } from "./requests.ts";
import type { Outcome, Progress, Result } from "./state.ts";
import type { Exchange } from "./transport.ts";
import type { Ending } from "./verdicts.ts";

const POLL_PAUSE_MS = 100;

export type Effect =
  | { kind: "record" }
  | { kind: "open"; url: string; windowId: number }
  | { kind: "keep" | "probe" | "close"; tabId: number }
  | { kind: "poll"; tabId: number; pause: number }
  | { kind: "access" }
  | { kind: "send"; tabId: number; request: Request }
  | { kind: "wave"; tabId: number; requests: readonly Request[] }
  | { kind: "progress"; progress: Progress }
  | { kind: "decide"; result: Result }
  | { kind: "settle"; result: Result; keepMark: boolean }
  | { kind: "clear" };

export type Answer =
  | { kind: "done" }
  | { kind: "rejected" }
  | { kind: "gone" }
  | { kind: "opened"; tabId: number }
  | { kind: "tab"; url: string | undefined; complete: boolean; online: boolean }
  | { kind: "probed"; url: string | undefined }
  | { kind: "settled"; sweepPending: boolean }
  | { kind: "access"; granted: boolean }
  | { kind: "exchange"; exchange: Exchange }
  | { kind: "wave"; exchanges: readonly Exchange[] };

export interface Event {
  answer: Answer;
  stop: boolean;
  now: number;
}

export type WorkPhase =
  | "record"
  | "open"
  | "keep"
  | "poll"
  | "probe"
  | "access"
  | "context"
  | "list"
  | "progress"
  | "clip"
  | "totals";

export type EndPhase = "decide" | "close" | "settle" | "clear";

interface Common {
  readonly mark: string;
  readonly windowId: number;
  readonly tabId: number;
  readonly deadline: number;
  readonly headers: StoreHeaders;
  readonly found: readonly Coupon[];
  readonly pending: readonly string[];
  readonly progress: Progress;
  readonly failedInRow: number;
}

export type Working = Common & { phase: WorkPhase };

export type Ended = Common & { phase: EndPhase; result: Result };

export type RunState = Working | Ended;

export interface Step {
  state: RunState;
  effect: Effect | null;
}

export const go = (state: Working, phase: WorkPhase, effect: Effect): Step => ({
  state: { ...state, phase },
  effect,
});

export const end = (
  state: Common & { result: Result },
  phase: EndPhase,
  effect: Effect | null,
): Step => ({
  state: { ...state, phase },
  effect,
});

export const decide = (
  state: Working,
  outcome: Outcome,
  now: number,
  blockedUntil: number | null = null,
): Step => {
  const result: Result = {
    ...state.progress,
    outcome,
    endedAt: now,
    retryAt: blockedUntil,
    seen: false,
  };
  return end({ ...state, result }, "decide", { kind: "decide", result });
};

export const sendFrom = (state: Working, phase: WorkPhase, request: Request): Step =>
  go(state, phase, { kind: "send", tabId: state.tabId, request });

export const poll = (state: Working) =>
  go(state, "poll", { kind: "poll", tabId: state.tabId, pause: POLL_PAUSE_MS });

export const untilStop = (state: Working, event: Event, then: () => Step) =>
  event.stop ? decide(state, "stopped", event.now) : then();

export const finish = (state: Working, ending: Ending, now: number) =>
  decide(state, ending.outcome, now, ending.retryAt);

export const refused = (state: Working, now: number) =>
  decide(state, "blocked", now, retryAt(null, now));

export const lost = (state: Working, answer: Answer, now: number) =>
  decide(state, answer.kind === "gone" ? "tabClosed" : "interrupted", now);
