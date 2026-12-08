import { type Coupon, type Reply, readContext, readList, readTotals } from "./kroger.ts";
import { place, signinUrl } from "./marks.ts";
import { clipRequest, listRequest, preferencesRequest, totalsRequest } from "./requests.ts";
import { selectCoupons } from "./select.ts";
import { MAX_COUNT, type Progress } from "./state.ts";
import {
  decide,
  type Ended,
  type EndPhase,
  type Event,
  end,
  finish,
  go,
  lost,
  poll,
  type RunState,
  refused,
  type Step,
  sendFrom,
  untilStop,
  type Working,
  type WorkPhase,
} from "./step.ts";
import { halted, tallyWave, unanswered } from "./verdicts.ts";

const SIGNIN_DEADLINE_MS = 30_000;
const WAVE_SIZE = 12;
const NO_TAB = -1;

const zero: Progress = { total: 0, done: 0, clipped: 0, cardTotal: null, boostSkipped: 0 };

export const start = (mark: string, windowId: number): Step => ({
  state: {
    phase: "record",
    mark,
    windowId,
    tabId: NO_TAB,
    deadline: 0,
    headers: {},
    found: [],
    pending: [],
    progress: zero,
    failedInRow: 0,
  },
  effect: { kind: "record" },
});

const withReply = (state: Working, event: Event, read: (reply: Reply) => Step) => {
  const { answer, now } = event;
  if (answer.kind !== "exchange") {
    return decide(state, "interrupted", now);
  }
  const { exchange } = answer;
  return exchange.kind === "reply"
    ? read(exchange.reply)
    : finish(state, unanswered(exchange, now), now);
};

const afterOpen = (state: Working, event: Event): Step => {
  const { answer } = event;
  if (answer.kind !== "opened") {
    return decide(state, "interrupted", event.now);
  }
  const opened = { ...state, tabId: answer.tabId, deadline: event.now + SIGNIN_DEADLINE_MS };
  return untilStop(opened, event, () => go(opened, "keep", { kind: "keep", tabId: answer.tabId }));
};

const afterKeep = (state: Working, event: Event): Step =>
  event.answer.kind === "gone" || event.answer.kind === "rejected"
    ? lost(state, event.answer, event.now)
    : untilStop(state, event, () => poll(state));

const afterPoll = (state: Working, event: Event): Step => {
  const { answer, now } = event;
  if (answer.kind !== "tab" || !answer.online) {
    return lost(state, answer, now);
  }
  switch (place(answer.url, answer.complete, state.mark)) {
    case "ready":
      return untilStop(state, event, () => sendFrom(state, "context", preferencesRequest));
    case "unreadable":
      return go(state, "access", { kind: "access" });
    case "signinLoaded":
      return go(state, "probe", { kind: "probe", tabId: state.tabId });
    case "refused":
      return refused(state, now);
    case "waiting":
      return untilStop(state, event, () =>
        now > state.deadline ? decide(state, "interrupted", now) : poll(state),
      );
  }
};

const afterProbe = (state: Working, event: Event) => {
  const { answer, now } = event;
  if (answer.kind !== "probed") {
    return lost(state, answer, now);
  }
  return place(answer.url, true, state.mark) === "signinLoaded"
    ? refused(state, now)
    : untilStop(state, event, () => poll(state));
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
      return finish(state, halted(read, event.now), event.now);
    }
    const ready = { ...state, headers: read.headers };
    return untilStop(ready, event, () => sendFrom(ready, "list", listRequest(read.headers, 0)));
  });

const wave = (state: Working) =>
  go(state, "clip", {
    kind: "wave",
    tabId: state.tabId,
    requests: state.pending.slice(0, WAVE_SIZE).map((id) => clipRequest(state.headers, id)),
  });

const listed = (state: Working, event: Event, found: readonly Coupon[], cardTotal: number) => {
  const { eligible, boostSkipped } = selectCoupons(found);
  const progress: Progress = { ...zero, total: eligible.length, cardTotal, boostSkipped };
  const next = { ...state, found: [], progress, pending: eligible.map(({ id }) => id) };
  if (eligible.length === 0) {
    return decide(next, "nothingToClip", event.now);
  }
  return untilStop(next, event, () => go(next, "progress", { kind: "progress", progress }));
};

const afterList = (state: Working, event: Event) =>
  withReply(state, event, (reply) => {
    const read = readList(reply);
    if (read.kind !== "page") {
      return finish(state, halted(read, event.now), event.now);
    }
    const found = [...state.found, ...read.coupons];
    if (found.length > MAX_COUNT) {
      return decide(state, "outdated", event.now);
    }
    if (!read.hasMore) {
      return listed(state, event, found, read.totals.clippedSavingsTotalValue);
    }
    const known = new Set(state.found.map(({ id }) => id));
    if (read.coupons.every(({ id }) => known.has(id))) {
      return decide(state, "outdated", event.now);
    }
    const more = { ...state, found };
    return untilStop(more, event, () =>
      sendFrom(more, "list", listRequest(state.headers, found.length)),
    );
  });

const afterProgress = (state: Working, event: Event) => {
  if (event.answer.kind === "rejected") {
    return decide(state, "interrupted", event.now);
  }
  return state.pending.length === 0
    ? sendFrom(state, "totals", totalsRequest(state.headers))
    : untilStop(state, event, () => wave(state));
};

const afterWave = (state: Working, event: Event) => {
  const { answer, now } = event;
  if (answer.kind !== "wave") {
    return decide(state, "interrupted", now);
  }
  const { progress, failedInRow, ending } = tallyWave(
    state.progress,
    state.failedInRow,
    answer.exchanges,
    now,
  );
  const next = {
    ...state,
    progress,
    failedInRow,
    pending: state.pending.slice(answer.exchanges.length),
  };
  return ending === null
    ? go(next, "progress", { kind: "progress", progress })
    : finish(next, ending, now);
};

const afterTotals = (state: Working, event: Event) => {
  const { answer, now } = event;
  const read =
    answer.kind === "exchange" && answer.exchange.kind === "reply"
      ? readTotals(answer.exchange.reply)
      : null;
  if (read?.kind === "blocked") {
    return finish(state, halted(read, now), now);
  }
  const cardTotal =
    read?.kind === "totals" ? read.totals.clippedSavingsTotalValue : state.progress.cardTotal;
  return decide({ ...state, progress: { ...state.progress, cardTotal } }, "done", now);
};

const settle = (state: Ended, keepMark: boolean) =>
  end(state, "settle", { kind: "settle", result: state.result, keepMark });

const afterDecide = (state: Ended) =>
  state.tabId === NO_TAB || state.result.outcome === "tabClosed"
    ? settle(state, false)
    : end(state, "close", { kind: "close", tabId: state.tabId });

const afterSettle = (state: Ended, { answer }: Event) =>
  end(state, "clear", answer.kind === "settled" && !answer.sweepPending ? { kind: "clear" } : null);

const afterRecord = (state: Working, event: Event) =>
  event.answer.kind === "rejected"
    ? decide(state, "interrupted", event.now)
    : untilStop(state, event, () =>
        go(state, "open", { kind: "open", url: signinUrl(state.mark), windowId: state.windowId }),
      );

const working: Record<WorkPhase, (state: Working, event: Event) => Step> = {
  record: afterRecord,
  open: afterOpen,
  keep: afterKeep,
  poll: afterPoll,
  probe: afterProbe,
  access: afterAccess,
  context: afterContext,
  list: afterList,
  progress: afterProgress,
  clip: afterWave,
  totals: afterTotals,
};

const ending: Record<EndPhase, (state: Ended, event: Event) => Step> = {
  decide: afterDecide,
  close: (state, event) => settle(state, event.answer.kind === "rejected"),
  settle: afterSettle,
  clear: (state) => end(state, "clear", null),
};

export const next = (state: RunState, event: Event): Step =>
  "result" in state ? ending[state.phase](state, event) : working[state.phase](state, event);
