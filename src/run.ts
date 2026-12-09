import {
  type Coupon,
  clipRequest,
  listRequest,
  preferencesRequest,
  type Request,
  readContext,
  readList,
  retryAt,
  type StoreHeaders,
  selectCoupons,
  totalsRequest,
} from "./kroger.ts";
import { type Mark, place, signinUrl } from "./marks.ts";
import type { WindowId } from "./messages.ts";
import type { Progress, Result } from "./state.ts";
import type { Exchange, ProbeResult, TabId } from "./transport.ts";
import {
  buildResult,
  type ClipCounters,
  createCounters,
  exchangeFailure,
  type HaltVerdict,
  krogerHalt,
  MAX_CONCURRENT_CLIPS,
  mergeHalt,
  reduceClipExchange,
  resolveTotalsExchange,
  toProgress,
} from "./verdicts.ts";

export const SIGNIN_DEADLINE_MS = 30_000;
export const SIGNIN_POLL_MS = 1_000;
export const PROGRESS_INTERVAL_MS = 250;
export const MAX_LIST_COUPONS = 9999;

export interface RunTabInfo {
  readonly url?: string | undefined;
  readonly status?: string | undefined;
}

export type TabWaitResult =
  | { readonly kind: "tab"; readonly tab: RunTabInfo }
  | { readonly kind: "closed" }
  | { readonly kind: "timeout" }
  | { readonly kind: "stopped" };

export interface RunStatePatch {
  readonly clipAt?: number | null;
  readonly progress: Progress;
  readonly outcome?: Result | null;
}

export type RecordRunResult = "ok" | "armFailed" | "recordFailed";

export interface RunPorts {
  readonly mark: Mark;
  readonly windowId: WindowId;
  readonly maxInFlight?: number | undefined;
  readonly now: () => number;
  readonly isOnline: () => boolean;
  readonly hasHostAccess: () => Promise<boolean>;
  readonly isStopped: () => boolean;
  readonly isAbandoned: () => boolean;
  readonly onProgress: () => void;
  readonly recordRun: () => Promise<RecordRunResult>;
  readonly openTab: (url: string, windowId: WindowId) => Promise<TabId>;
  readonly keepTabAwake: (tabId: TabId) => Promise<"ok" | "closed" | "failed">;
  readonly getTab: (tabId: TabId) => Promise<RunTabInfo | "closed">;
  readonly waitForTabUpdate: (tabId: TabId, timeoutMs: number) => Promise<TabWaitResult>;
  readonly probe: (tabId: TabId) => Promise<ProbeResult>;
  readonly send: (tabId: TabId, request: Request) => Promise<Exchange>;
  readonly closeTab: (tabId: TabId) => Promise<boolean>;
  readonly writeRunState: (patch: RunStatePatch) => Promise<boolean>;
  readonly settle: (result: Result, closeFailed: boolean) => Promise<boolean>;
  readonly clearAlarmIfIdle: () => Promise<boolean>;
  readonly trace?: ((action: string) => void) | undefined;
}

const emptyProgress = (): Progress => ({
  total: 0,
  done: 0,
  clipped: 0,
  cardTotal: null,
  boostSkipped: 0,
});

type StepFailure =
  | { readonly kind: "halt"; readonly verdict: HaltVerdict }
  | { readonly kind: "stopped" }
  | { readonly kind: "abandoned" };

type StepStatus = { readonly kind: "ok" } | StepFailure;

type StepOutcome<T> = ({ readonly kind: "ok" } & T) | StepFailure;

const interruptedHalt = (): HaltVerdict => ({ outcome: "interrupted", retryAt: null });
const tabClosedHalt = (): HaltVerdict => ({ outcome: "tabClosed", retryAt: null });

const emit = (ports: RunPorts, action: string) => {
  ports.trace?.(action);
};

interface RunContext {
  tabId: TabId | null;
  progress: Progress;
  wroteBlockedAhead: boolean;
}

const persistBlockedAhead = async (
  ports: RunPorts,
  state: RunContext,
  verdict: HaltVerdict,
): Promise<void> => {
  if (verdict.outcome === "blocked" && !state.wroteBlockedAhead) {
    state.wroteBlockedAhead = await ports.writeRunState({
      progress: state.progress,
      outcome: buildResult(state.progress, "blocked", ports.now(), verdict.retryAt),
    });
    ports.onProgress();
  }
};

const checkProbe = async (
  ports: RunPorts,
  state: RunContext,
  tabId: TabId,
): Promise<{ readonly kind: "continue" } | StepStatus> => {
  const probed = await ports.probe(tabId);
  ports.onProgress();
  if (ports.isAbandoned()) {
    return { kind: "abandoned" };
  }
  if (probed.kind === "tabGone") {
    emit(ports, "DriverProbe");
    return { kind: "halt", verdict: tabClosedHalt() };
  }
  if (probed.kind === "errorPage" || probed.kind === "failed") {
    emit(ports, "DriverProbe");
    return { kind: "halt", verdict: interruptedHalt() };
  }
  if (place(probed.url, true, ports.mark) === "signinLoaded") {
    const verdict: HaltVerdict = { outcome: "blocked", retryAt: retryAt(null, ports.now()) };
    await persistBlockedAhead(ports, state, verdict);
    emit(ports, "DriverProbe");
    return { kind: "halt", verdict };
  }
  emit(ports, "DriverProbe");
  return ports.isStopped() ? { kind: "stopped" } : { kind: "continue" };
};

const evaluateTab = async (
  ports: RunPorts,
  state: RunContext,
  tabId: TabId,
  tab: RunTabInfo | "closed",
): Promise<{ readonly kind: "wait" } | StepStatus> => {
  if (tab === "closed") {
    emit(ports, "DriverPoll");
    return { kind: "halt", verdict: tabClosedHalt() };
  }
  if (!ports.isOnline()) {
    emit(ports, "DriverPoll");
    return { kind: "halt", verdict: interruptedHalt() };
  }
  const location = place(tab.url, tab.status === "complete", ports.mark);
  if (location === "waiting") {
    return { kind: "wait" };
  }
  if (location === "refused") {
    const verdict: HaltVerdict = { outcome: "blocked", retryAt: retryAt(null, ports.now()) };
    await persistBlockedAhead(ports, state, verdict);
    emit(ports, "DriverPoll");
    return { kind: "halt", verdict };
  }
  emit(ports, "DriverPoll");
  if (location === "ready") {
    return ports.isStopped() ? { kind: "stopped" } : { kind: "ok" };
  }
  if (location === "unreadable") {
    const granted = await ports.hasHostAccess();
    ports.onProgress();
    emit(ports, "DriverAccess");
    if (ports.isAbandoned()) {
      return { kind: "abandoned" };
    }
    return {
      kind: "halt",
      verdict: granted ? { outcome: "needsSignIn", retryAt: null } : interruptedHalt(),
    };
  }
  const probed = await checkProbe(ports, state, tabId);
  return probed.kind === "continue" ? { kind: "wait" } : probed;
};

const landTab = async (ports: RunPorts, state: RunContext, tabId: TabId): Promise<StepStatus> => {
  const deadline = ports.now() + SIGNIN_DEADLINE_MS;
  let current = await ports.getTab(tabId);
  ports.onProgress();
  while (!ports.isAbandoned()) {
    const decision = await evaluateTab(ports, state, tabId, current);
    if (decision.kind !== "wait") {
      return decision;
    }
    if (ports.isStopped()) {
      emit(ports, "DriverPoll");
      return { kind: "stopped" };
    }
    const remaining = deadline - ports.now();
    if (remaining <= 0) {
      emit(ports, "DriverDeadline");
      return { kind: "halt", verdict: interruptedHalt() };
    }
    const next = await ports.waitForTabUpdate(tabId, Math.min(remaining, SIGNIN_POLL_MS));
    ports.onProgress();
    if (next.kind === "closed") {
      emit(ports, "DriverPoll");
      return { kind: "halt", verdict: tabClosedHalt() };
    }
    if (next.kind === "stopped") {
      emit(ports, "DriverPoll");
      return { kind: "stopped" };
    }
    current = next.kind === "tab" ? next.tab : await ports.getTab(tabId);
  }
  return { kind: "abandoned" };
};

const requestReply = async (
  ports: RunPorts,
  tabId: TabId,
  request: Request,
): Promise<StepOutcome<{ readonly reply: Extract<Exchange, { kind: "reply" }>["reply"] }>> => {
  const exchange = await ports.send(tabId, request);
  ports.onProgress();
  if (ports.isAbandoned()) {
    return { kind: "abandoned" };
  }
  if (exchange.kind !== "reply") {
    return { kind: "halt", verdict: exchangeFailure(exchange) };
  }
  return { kind: "ok", reply: exchange.reply };
};

const loadContext = async (
  ports: RunPorts,
  state: RunContext,
  tabId: TabId,
): Promise<StepOutcome<{ readonly headers: StoreHeaders }>> => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await requestReply(ports, tabId, preferencesRequest);
    if (response.kind !== "ok") {
      if (response.kind !== "abandoned") {
        emit(ports, "DriverContext");
      }
      return response;
    }
    const reply = readContext(response.reply);
    if (reply.kind === "context") {
      emit(ports, "DriverContext");
      return ports.isStopped() ? { kind: "stopped" } : { kind: "ok", headers: reply.headers };
    }
    if (reply.kind !== "noContext") {
      const verdict = krogerHalt(reply, ports.now());
      await persistBlockedAhead(ports, state, verdict);
      emit(ports, "DriverContext");
      return { kind: "halt", verdict };
    }
    emit(ports, "DriverContext");
  }
  return { kind: "halt", verdict: { outcome: "noContext", retryAt: null } };
};

const loadEligible = async (
  ports: RunPorts,
  state: RunContext,
  tabId: TabId,
  headers: StoreHeaders,
): Promise<
  StepOutcome<{
    readonly eligible: readonly Coupon[];
    readonly boostSkipped: number;
    readonly cardTotal: number | null;
  }>
> => {
  const collected: Coupon[] = [];
  let offset = 0;
  let cardTotal: number | null = null;
  let hasMore = true;
  while (hasMore) {
    const response = await requestReply(ports, tabId, listRequest(headers, offset));
    if (response.kind !== "ok") {
      if (response.kind !== "abandoned") {
        emit(ports, "DriverList");
      }
      return response;
    }
    const reply = readList(response.reply);
    if (reply.kind !== "page") {
      const verdict = krogerHalt(reply, ports.now());
      await persistBlockedAhead(ports, state, verdict);
      emit(ports, "DriverList");
      return { kind: "halt", verdict };
    }
    emit(ports, "DriverList");
    if (ports.isStopped()) {
      return { kind: "stopped" };
    }
    cardTotal = reply.totals.clippedSavingsTotalValue;
    collected.push(...reply.coupons);
    if (collected.length > MAX_LIST_COUPONS || (reply.hasMore && reply.coupons.length === 0)) {
      return { kind: "halt", verdict: { outcome: "outdated", retryAt: null } };
    }
    hasMore = reply.hasMore;
    offset += reply.coupons.length;
  }
  const { eligible, boostSkipped } = selectCoupons(collected);
  return { kind: "ok", eligible, boostSkipped, cardTotal };
};

interface PoolResult {
  readonly counters: ClipCounters;
  readonly wroteBlockedAhead: boolean;
}

const persistAfterClip = async (
  ports: RunPorts,
  counters: ClipCounters,
  wroteBlockedAhead: boolean,
  lastProgressAt: number,
): Promise<{
  readonly counters: ClipCounters;
  readonly wroteBlockedAhead: boolean;
  readonly lastProgressAt: number;
}> => {
  if (counters.pendingHalt?.outcome === "blocked" && !wroteBlockedAhead) {
    const progress = toProgress(counters);
    const wrote = await ports.writeRunState({
      progress,
      outcome: buildResult(progress, "blocked", ports.now(), counters.pendingHalt.retryAt),
    });
    return { counters, wroteBlockedAhead: wrote, lastProgressAt };
  }
  const now = ports.now();
  if (
    counters.pendingHalt === null &&
    !ports.isStopped() &&
    now - lastProgressAt >= PROGRESS_INTERVAL_MS
  ) {
    const ok = await ports.writeRunState({ progress: toProgress(counters) });
    const nextCounters = ok
      ? counters
      : { ...counters, pendingHalt: mergeHalt(counters.pendingHalt, interruptedHalt()) };
    return { counters: nextCounters, wroteBlockedAhead, lastProgressAt: now };
  }
  return { counters, wroteBlockedAhead, lastProgressAt };
};

const runClipPool = async (
  ports: RunPorts,
  tabId: TabId,
  headers: StoreHeaders,
  eligible: readonly Coupon[],
  initial: ClipCounters,
): Promise<PoolResult> => {
  const limit = ports.maxInFlight ?? MAX_CONCURRENT_CLIPS;
  let counters = initial;
  let wroteBlockedAhead = false;
  let lastProgressAt = ports.now();
  const startedOk = await ports.writeRunState({
    clipAt: lastProgressAt,
    progress: toProgress(counters),
  });
  ports.onProgress();
  if (!startedOk) {
    emit(ports, "DriverLaunchClip");
    return {
      counters: { ...counters, pendingHalt: interruptedHalt() },
      wroteBlockedAhead: false,
    };
  }
  const remaining = [...eligible].reverse();
  const inFlight = new Map<number, Promise<{ readonly id: number; readonly exchange: Exchange }>>();
  let nextId = 0;

  const launchAvailable = () => {
    while (
      !ports.isAbandoned() &&
      !ports.isStopped() &&
      counters.pendingHalt === null &&
      inFlight.size < limit
    ) {
      const coupon = remaining.pop();
      if (coupon === undefined) {
        break;
      }
      const id = nextId;
      nextId += 1;
      emit(ports, "DriverLaunchClip");
      inFlight.set(
        id,
        ports.send(tabId, clipRequest(headers, coupon.id)).then((exchange) => ({ id, exchange })),
      );
    }
  };

  launchAvailable();
  while (inFlight.size > 0) {
    const settled = await Promise.race(inFlight.values());
    inFlight.delete(settled.id);
    if (ports.isAbandoned()) {
      return { counters, wroteBlockedAhead };
    }
    counters = reduceClipExchange(counters, settled.exchange, ports.now());
    const persisted = await persistAfterClip(ports, counters, wroteBlockedAhead, lastProgressAt);
    counters = persisted.counters;
    wroteBlockedAhead = persisted.wroteBlockedAhead;
    lastProgressAt = persisted.lastProgressAt;
    ports.onProgress();
    emit(ports, "DriverReceiveClip");
    launchAvailable();
  }
  return { counters, wroteBlockedAhead };
};

const finishAfterPool = async (
  ports: RunPorts,
  state: RunContext,
  tabId: TabId,
  headers: StoreHeaders,
  counters: ClipCounters,
): Promise<{ readonly progress: Progress; readonly result: Result } | undefined> => {
  emit(ports, "DriverClipDone");
  const progress = toProgress(counters);
  if (counters.pendingHalt !== null) {
    return {
      progress,
      result: buildResult(
        progress,
        counters.pendingHalt.outcome,
        ports.now(),
        counters.pendingHalt.retryAt,
      ),
    };
  }
  if (ports.isStopped()) {
    return { progress, result: buildResult(progress, "stopped", ports.now(), null) };
  }
  if (!counters.cardChanged) {
    return { progress, result: buildResult(progress, "done", ports.now(), null) };
  }
  const totalsExchange = await ports.send(tabId, totalsRequest(headers));
  ports.onProgress();
  if (ports.isAbandoned()) {
    return undefined;
  }
  const resolved = resolveTotalsExchange(totalsExchange, ports.now());
  if (resolved.kind === "blocked") {
    await persistBlockedAhead(ports, state, { outcome: "blocked", retryAt: resolved.retryAt });
    emit(ports, "DriverTotals");
    return { progress, result: buildResult(progress, "blocked", ports.now(), resolved.retryAt) };
  }
  emit(ports, "DriverTotals");
  const finalProgress: Progress = { ...progress, cardTotal: resolved.cardTotal };
  return { progress: finalProgress, result: buildResult(finalProgress, "done", ports.now(), null) };
};

const resultFromOutcome = (
  outcome: StepFailure,
  progress: Progress,
  now: number,
): Result | undefined => {
  if (outcome.kind === "halt") {
    return buildResult(progress, outcome.verdict.outcome, now, outcome.verdict.retryAt);
  }
  if (outcome.kind === "stopped") {
    return buildResult(progress, "stopped", now, null);
  }
  return undefined;
};

const openAndLand = async (
  ports: RunPorts,
  state: RunContext,
): Promise<StepOutcome<{ readonly tabId: TabId }>> => {
  if (ports.isStopped()) {
    return { kind: "stopped" };
  }
  let tabId: TabId;
  try {
    tabId = await ports.openTab(signinUrl(ports.mark), ports.windowId);
  } catch {
    ports.onProgress();
    if (ports.isAbandoned()) {
      return { kind: "abandoned" };
    }
    emit(ports, "DriverOpen");
    return { kind: "halt", verdict: interruptedHalt() };
  }
  state.tabId = tabId;
  ports.onProgress();
  emit(ports, "DriverOpen");
  if (ports.isAbandoned()) {
    return { kind: "abandoned" };
  }
  if (ports.isStopped()) {
    return { kind: "stopped" };
  }
  const awake = await ports.keepTabAwake(tabId);
  ports.onProgress();
  emit(ports, "DriverKeep");
  if (ports.isAbandoned()) {
    return { kind: "abandoned" };
  }
  if (awake !== "ok") {
    return { kind: "halt", verdict: awake === "closed" ? tabClosedHalt() : interruptedHalt() };
  }
  if (ports.isStopped()) {
    return { kind: "stopped" };
  }
  const landed = await landTab(ports, state, tabId);
  return landed.kind === "ok" ? { kind: "ok", tabId } : landed;
};

const executeRunBody = async (ports: RunPorts, state: RunContext): Promise<Result | undefined> => {
  const opened = await openAndLand(ports, state);
  if (opened.kind !== "ok") {
    return resultFromOutcome(opened, state.progress, ports.now());
  }
  const context = await loadContext(ports, state, opened.tabId);
  if (context.kind !== "ok") {
    return resultFromOutcome(context, state.progress, ports.now());
  }
  const listed = await loadEligible(ports, state, opened.tabId, context.headers);
  if (listed.kind !== "ok") {
    return resultFromOutcome(listed, state.progress, ports.now());
  }
  const initialCounters = createCounters(
    listed.eligible.length,
    listed.cardTotal,
    listed.boostSkipped,
  );
  state.progress = toProgress(initialCounters);
  if (listed.eligible.length === 0) {
    return buildResult(state.progress, "nothingToClip", ports.now(), null);
  }
  const pooled = await runClipPool(
    ports,
    opened.tabId,
    context.headers,
    listed.eligible,
    initialCounters,
  );
  state.progress = toProgress(pooled.counters);
  state.wroteBlockedAhead = pooled.wroteBlockedAhead;
  if (ports.isAbandoned()) {
    return undefined;
  }
  const finished = await finishAfterPool(
    ports,
    state,
    opened.tabId,
    context.headers,
    pooled.counters,
  );
  if (finished === undefined) {
    return undefined;
  }
  state.progress = finished.progress;
  return finished.result;
};

const finalizeRun = async (ports: RunPorts, state: RunContext, result: Result): Promise<void> => {
  if (!state.wroteBlockedAhead || result.outcome !== "blocked") {
    await ports.writeRunState({ progress: state.progress, outcome: result });
  }
  ports.onProgress();
  emit(ports, "DriverDecide");
  let closeFailed = false;
  if (state.tabId !== null && result.outcome !== "tabClosed") {
    closeFailed = !(await ports.closeTab(state.tabId));
    ports.onProgress();
    emit(ports, "DriverClose");
  }
  if (ports.isAbandoned()) {
    return;
  }
  const settled = await ports.settle(result, closeFailed);
  emit(ports, "DriverSettle");
  if (!ports.isAbandoned() && settled && !closeFailed && (await ports.clearAlarmIfIdle())) {
    emit(ports, "DriverClear");
  }
};

export const runSession = async (ports: RunPorts): Promise<void> => {
  const recordStatus = await ports.recordRun();
  if (ports.isAbandoned()) {
    return;
  }
  if (recordStatus === "armFailed") {
    await ports.clearAlarmIfIdle();
    return;
  }
  emit(ports, "DriverRecord");
  if (recordStatus !== "ok") {
    if (await ports.clearAlarmIfIdle()) {
      emit(ports, "DriverClear");
    }
    return;
  }
  const state: RunContext = {
    tabId: null,
    progress: emptyProgress(),
    wroteBlockedAhead: false,
  };
  let result: Result | undefined;
  try {
    result = await executeRunBody(ports, state);
  } catch {
    result = buildResult(state.progress, "interrupted", ports.now(), null);
  } finally {
    if (result !== undefined && !ports.isAbandoned()) {
      await finalizeRun(ports, state, result);
    }
  }
};
