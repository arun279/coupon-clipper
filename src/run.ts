import {
  type Coupon,
  classifyClip,
  clipRequest,
  listRequest,
  preferencesRequest,
  type Reply,
  type Request,
  readContext,
  readList,
  readTotals,
  retryAt,
  type StoreHeaders,
  selectCoupons,
  totalsRequest,
} from "./kroger.ts";
import { place, signinUrl } from "./marks.ts";
import type { Outcome, Progress, Result } from "./state.ts";
import type { Exchange, FailureCause } from "./transport.ts";

export const POLL_PAUSE_MS = 1000;
const WAVE_SIZE = 12;
export const SIGNIN_DEADLINE_MS = 30_000;
const FAILED_CLIPS_LIMIT = 3;
const NO_TAB = -1;

export type Effect =
  | { kind: "arm" }
  | { kind: "record" }
  | { kind: "open"; url: string; windowId: number }
  | { kind: "keep"; tabId: number }
  | { kind: "poll"; tabId: number; pause: number }
  | { kind: "access" }
  | { kind: "send"; tabId: number; request: Request }
  | { kind: "wave"; tabId: number; requests: readonly Request[] }
  | { kind: "progress"; progress: Progress }
  | { kind: "decide"; result: Result }
  | { kind: "close"; tabId: number }
  | { kind: "settle"; result: Result; keepMark: boolean }
  | { kind: "clear" };

export type Answer =
  | { kind: "done" }
  | { kind: "rejected" }
  | { kind: "gone" }
  | { kind: "opened"; tabId: number }
  | { kind: "tab"; url: string | undefined; complete: boolean }
  | { kind: "access"; granted: boolean }
  | { kind: "exchange"; exchange: Exchange }
  | { kind: "wave"; exchanges: readonly Exchange[] };

export interface Event {
  answer: Answer;
  stop: boolean;
  online: boolean;
  now: number;
  listed: boolean;
}

type WorkPhase =
  | "arm"
  | "record"
  | "open"
  | "keep"
  | "poll"
  | "access"
  | "context"
  | "list"
  | "progress"
  | "clip"
  | "totals";

type EndPhase = "decide" | "close" | "settle" | "clear";

interface Common {
  mark: string;
  windowId: number;
  tabId: number;
  deadline: number;
  headers: StoreHeaders;
  offset: number;
  found: readonly Coupon[];
  pending: readonly string[];
  progress: Progress;
  failedInRow: number;
}

type Working = Common & { phase: WorkPhase };

type Ending = Common & { phase: EndPhase; result: Result };

export type RunState = Working | Ending;

export interface Step {
  state: RunState;
  effect: Effect | null;
}

const zero: Progress = { total: 0, done: 0, clipped: 0, cardTotal: null, boostSkipped: 0 };

export const start = (mark: string, windowId: number): Step => ({
  state: {
    phase: "arm",
    mark,
    windowId,
    tabId: NO_TAB,
    deadline: 0,
    headers: {},
    offset: 0,
    found: [],
    pending: [],
    progress: zero,
    failedInRow: 0,
  },
  effect: { kind: "arm" },
});

const go = (state: Working, phase: WorkPhase, effect: Effect): Step => ({
  state: { ...state, phase },
  effect,
});

const end = (state: Common & { result: Result }, phase: EndPhase, effect: Effect | null): Step => ({
  state: { ...state, phase },
  effect,
});

const decide = (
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

const sendFrom = (state: Working, phase: WorkPhase, request: Request): Step =>
  go(state, phase, { kind: "send", tabId: state.tabId, request });

const poll = (state: Working) =>
  go(state, "poll", { kind: "poll", tabId: state.tabId, pause: POLL_PAUSE_MS });

const untilStop = (state: Working, event: Event, then: () => Step) =>
  event.stop ? decide(state, "stopped", event.now) : then();

const exchangeFailures: Record<FailureCause | "signedOut", Outcome> = {
  signedOut: "needsSignIn",
  tabGone: "tabClosed",
  frozenOrTimedOut: "interrupted",
  network: "interrupted",
  offPage: "interrupted",
  badShape: "outdated",
};

type Halt =
  | { kind: "signedOut" }
  | { kind: "blocked"; retryAfter: string | null }
  | { kind: "failing" }
  | { kind: "unexpected" };

const haltOutcomes: Record<Halt["kind"], Outcome> = {
  signedOut: "needsSignIn",
  blocked: "blocked",
  failing: "failing",
  unexpected: "outdated",
};

const halt = (state: Working, read: Halt, now: number) =>
  decide(
    state,
    haltOutcomes[read.kind],
    now,
    read.kind === "blocked" ? retryAt(read.retryAfter, now) : null,
  );

const withReply = (state: Working, event: Event, read: (reply: Reply) => Step) => {
  const { answer } = event;
  if (answer.kind !== "exchange") {
    return decide(state, "interrupted", event.now);
  }
  const { exchange } = answer;
  if (exchange.kind === "reply") {
    return read(exchange.reply);
  }
  return decide(
    state,
    exchangeFailures[exchange.kind === "failed" ? exchange.cause : exchange.kind],
    event.now,
  );
};

const afterOpen = (state: Working, event: Event): Step => {
  const { answer } = event;
  if (answer.kind !== "opened") {
    return decide(state, "interrupted", event.now);
  }
  const opened = { ...state, tabId: answer.tabId, deadline: event.now + SIGNIN_DEADLINE_MS };
  return untilStop(opened, event, () => go(opened, "keep", { kind: "keep", tabId: answer.tabId }));
};

const afterKeep = (state: Working, event: Event): Step => {
  if (event.answer.kind === "gone") {
    return decide(state, "tabClosed", event.now);
  }
  if (event.answer.kind === "rejected") {
    return decide(state, "interrupted", event.now);
  }
  return untilStop(state, event, () => poll(state));
};

const afterPoll = (state: Working, event: Event): Step => {
  const { answer, now } = event;
  if (answer.kind === "gone") {
    return decide(state, "tabClosed", now);
  }
  if (answer.kind !== "tab" || !event.online) {
    return decide(state, "interrupted", now);
  }
  const where = place(answer.url, answer.complete, state.mark);
  if (where === "ready") {
    return untilStop(state, event, () => sendFrom(state, "context", preferencesRequest));
  }
  if (where === "unreadable") {
    return go(state, "access", { kind: "access" });
  }
  if (where === "refused") {
    return decide(state, "blocked", now);
  }
  return untilStop(state, event, () =>
    now > state.deadline ? decide(state, "interrupted", now) : poll(state),
  );
};

const afterAccess = (state: Working, event: Event) =>
  decide(
    state,
    event.answer.kind === "access" && event.answer.granted ? "needsSignIn" : "interrupted",
    event.now,
  );

const afterContext = (state: Working, event: Event) =>
  withReply(state, event, (reply) => {
    const read = readContext(reply);
    if (read.kind === "noContext") {
      return decide(state, "noContext", event.now);
    }
    if (read.kind !== "context") {
      return halt(state, read, event.now);
    }
    const ready = { ...state, headers: read.headers };
    return untilStop(ready, event, () => sendFrom(ready, "list", listRequest(read.headers, 0)));
  });

const nextRequest = (state: Working) =>
  state.pending.length === 0
    ? sendFrom(state, "totals", totalsRequest(state.headers))
    : go(state, "clip", {
        kind: "wave",
        tabId: state.tabId,
        requests: state.pending.slice(0, WAVE_SIZE).map((id) => clipRequest(state.headers, id)),
      });

const listed = (state: Working, event: Event, found: readonly Coupon[], cardTotal: number) => {
  const { eligible, boostSkipped } = selectCoupons(found);
  const progress: Progress = { ...zero, total: eligible.length, cardTotal, boostSkipped };
  const next = { ...state, progress, pending: eligible.map(({ id }) => id) };
  if (eligible.length === 0) {
    return decide(next, "nothingToClip", event.now);
  }
  return untilStop(next, event, () => go(next, "progress", { kind: "progress", progress }));
};

const afterList = (state: Working, event: Event) =>
  withReply(state, event, (reply) => {
    const read = readList(reply);
    if (read.kind !== "page") {
      return halt(state, read, event.now);
    }
    const found = [...state.found, ...read.coupons];
    if (!read.hasMore) {
      return listed(state, event, found, read.totals.clippedSavingsTotalValue);
    }
    if (read.coupons.length === 0) {
      return decide(state, "outdated", event.now);
    }
    const offset = state.offset + read.coupons.length;
    return sendFrom({ ...state, found, offset }, "list", listRequest(state.headers, offset));
  });

const afterProgress = (state: Working, event: Event) =>
  event.answer.kind === "rejected"
    ? decide(state, "interrupted", event.now)
    : untilStop(state, event, () => nextRequest(state));

interface Ended {
  outcome: Outcome;
  retryAfter: string | null;
}

interface Tally {
  progress: Progress;
  failedInRow: number;
  halted: Ended | null;
  failed: Outcome | null;
}

const haltedBy = (tally: Tally, outcome: Outcome, retryAfter: string | null = null): Tally =>
  tally.halted === null || (outcome === "blocked" && tally.halted.outcome !== "blocked")
    ? { ...tally, halted: { outcome, retryAfter } }
    : tally;

const counted = (tally: Tally, kind: "clipped" | "alreadyClipped" | "refused"): Tally => {
  const clipped = kind === "clipped";
  const failedInRow = kind === "refused" ? tally.failedInRow + 1 : 0;
  const next = {
    ...tally,
    failedInRow,
    progress: {
      ...tally.progress,
      done: tally.progress.done + 1,
      clipped: tally.progress.clipped + (clipped ? 1 : 0),
      cardTotal: clipped ? null : tally.progress.cardTotal,
    },
  };
  return failedInRow >= FAILED_CLIPS_LIMIT ? haltedBy(next, "failing") : next;
};

const tallied = (tally: Tally, exchange: Exchange): Tally => {
  if (exchange.kind === "signedOut") {
    return haltedBy(tally, "needsSignIn");
  }
  if (exchange.kind === "failed") {
    return { ...tally, failed: tally.failed ?? exchangeFailures[exchange.cause] };
  }
  const read = classifyClip(exchange.reply);
  switch (read.kind) {
    case "clipped":
    case "alreadyClipped":
    case "refused":
      return counted(tally, read.kind);
    case "cardFull":
      return haltedBy(tally, "cardFull");
    case "blocked":
      return haltedBy(tally, "blocked", read.retryAfter);
    case "signedOut":
    case "failing":
    case "unexpected":
      return haltedBy(tally, haltOutcomes[read.kind]);
  }
};

const afterWave = (state: Working, event: Event) => {
  const { answer, now } = event;
  if (answer.kind !== "wave") {
    return decide(state, "interrupted", now);
  }
  const { progress, failedInRow, halted, failed } = answer.exchanges.reduce(tallied, {
    progress: state.progress,
    failedInRow: state.failedInRow,
    halted: null,
    failed: null,
  });
  const next = {
    ...state,
    progress,
    failedInRow,
    pending: state.pending.slice(answer.exchanges.length),
  };
  if (halted !== null) {
    return decide(
      next,
      halted.outcome,
      now,
      halted.outcome === "blocked" ? retryAt(halted.retryAfter, now) : null,
    );
  }
  return failed === null
    ? go(next, "progress", { kind: "progress", progress })
    : decide(next, failed, now);
};

const afterTotals = (state: Working, event: Event) => {
  const { answer, now } = event;
  const read =
    answer.kind === "exchange" && answer.exchange.kind === "reply"
      ? readTotals(answer.exchange.reply)
      : null;
  if (read?.kind === "blocked") {
    return halt(state, read, now);
  }
  const cardTotal =
    read?.kind === "totals" ? read.totals.clippedSavingsTotalValue : state.progress.cardTotal;
  return decide({ ...state, progress: { ...state.progress, cardTotal } }, "done", now);
};

const settle = (state: Ending, keepMark: boolean) =>
  end(state, "settle", { kind: "settle", result: state.result, keepMark });

const afterDecide = (state: Ending) =>
  state.tabId === NO_TAB
    ? settle(state, false)
    : end(state, "close", { kind: "close", tabId: state.tabId });

const afterSettle = (state: Ending, event: Event) =>
  end(state, "clear", event.listed ? null : { kind: "clear" });

export const next = (state: RunState, event: Event): Step => {
  const failed = event.answer.kind === "rejected";
  switch (state.phase) {
    case "arm":
      return go(state, "record", { kind: "record" });
    case "record":
      return failed
        ? decide(state, "interrupted", event.now)
        : untilStop(state, event, () =>
            go(state, "open", {
              kind: "open",
              url: signinUrl(state.mark),
              windowId: state.windowId,
            }),
          );
    case "open":
      return afterOpen(state, event);
    case "keep":
      return afterKeep(state, event);
    case "poll":
      return afterPoll(state, event);
    case "access":
      return afterAccess(state, event);
    case "context":
      return afterContext(state, event);
    case "list":
      return afterList(state, event);
    case "progress":
      return afterProgress(state, event);
    case "clip":
      return afterWave(state, event);
    case "totals":
      return afterTotals(state, event);
    case "decide":
      return afterDecide(state);
    case "close":
      return settle(state, failed);
    case "settle":
      return afterSettle(state, event);
    case "clear":
      return end(state, "clear", null);
  }
};
