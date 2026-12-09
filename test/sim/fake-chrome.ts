import { WORST_CASE_STATE_LIMIT } from "../../scripts/thresholds.ts";
import type { TraceStep } from "../../scripts/trace-format.ts";
import type { Reply, Request } from "../../src/kroger.ts";
import { type Mark, signinUrl } from "../../src/marks.ts";
import { parseState, type Stored } from "../../src/state.ts";
import type { PageResult, TabId } from "../../src/transport.ts";
import {
  ALARM_NAME,
  createWorker,
  STORAGE_KEY,
  type TabRemovedListener,
  type TabUpdatedListener,
  type TraceSnapshot,
  type WorkerBrowser,
  type WorkerController,
  type WorkerEnv,
  type WorkerTab,
} from "../../src/worker.ts";
import { toMark, toTabId } from "../brands.ts";
import { clipReply, json, listBody, preferences } from "../replies.ts";

const FAULT_ACTIONS = new Set([
  "KrogerChanges",
  "SessionLapses",
  "GoOffline",
  "DriverCrash",
  "SignInLoadFails",
  "FreezeTab",
  "TabNavigatesAway",
]);

export type BoundaryKind =
  | "tabCreate"
  | "tabUpdate"
  | "tabRemove"
  | "pref"
  | "list"
  | "clip"
  | "totals"
  | "probe";

export interface SimTab {
  readonly id: TabId;
  url: string | undefined;
  status: "loading" | "complete";
  active: boolean;
  frozen: boolean;
  discarded: boolean;
  autoDiscardable: boolean;
  owner: "extension" | "user";
  simLoc?: string | undefined;
}

interface ScheduledTimer {
  readonly id: number;
  readonly dueAt: number;
  readonly fn: () => void;
  cancelled: boolean;
}

export const settledWithin = async <T>(promise: Promise<T>, rounds = 6): Promise<T> => {
  let cancelled = false;
  const limit = new Promise<never>((_resolve, reject) => {
    const step = (remaining: number) => {
      if (cancelled) {
        return;
      }
      if (remaining <= 0) {
        reject(new Error("promise did not settle within microtask bound"));
        return;
      }
      setImmediate(() => step(remaining - 1));
    };
    step(rounds);
  });
  try {
    return await Promise.race([promise, limit]);
  } finally {
    cancelled = true;
  }
};

export interface Gate {
  readonly promise: Promise<void>;
  readonly release: () => void;
}

export const createGate = (): Gate => {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
};

export interface SimFaults {
  failStorageSets: number;
  failStorageGets: number;
  failAccessLevel: number;
  omitSetAccessLevel: boolean;
  failAlarmCreates: number;
  failAlarmClears: number;
  failTabCreates: number;
  failTabUpdates: number;
  failTabRemoves: number;
  failTabQueries: number;
  missingTabIdOnCreate: boolean;
  includeMissingIdTabInQuery: boolean;
  dropTabOnNextUpdate: boolean;
  dropTabOnNextGet: boolean;
  dropTabOnNextRemove: boolean;
  storageSetGate: Promise<void> | null;
  alarmCreateGate: Promise<void> | null;
  tabCreateGate: Promise<void> | null;
  tabRemoveGate: Promise<void> | null;
  tabQueryGate: Promise<void> | null;
  autoRedirectDelayMs: number | null;
  signInOutcome: "coupons" | "login" | "refused" | "otherKroger" | "errorPage";
}

export interface KrogerBehavior {
  coupons: Array<{
    readonly id: string;
    addedToCard: boolean;
    readonly canBeAddedToCard: boolean;
    readonly specialSavings: Array<{ readonly name: string }>;
  }>;
  prefEmptyOnce: boolean;
  prefMode: "ok" | "empty" | "blocked" | "failing" | "outdated";
  listMode: "ok" | "blocked" | "failing" | "outdated";
  mutateCouponsOnClip: boolean;
  clipMode:
    | "ok"
    | "alreadyClipped"
    | "unavailable"
    | "refused"
    | "cardFull"
    | "blocked"
    | "failing"
    | "signedOut"
    | "outdated";
  clipModes: Array<KrogerBehavior["clipMode"]>;
  totalsBlocked: boolean;
  retryAfter: string | null;
  clipDelayMs: number;
  clipDelays: number[];
}

export const POPUP_URL = "chrome-extension://abcdefghijklmnop/popup.html";

export class FakeChrome {
  now = 1_700_000_000_000;
  uptimeMs = 0;
  online = true;
  session: "in" | "lapsed" | "out" = "in";
  hostAccess = true;
  storage = new Map<string, unknown>();
  alarms = new Map<string, { readonly periodInMinutes: number; nextDueAt: number }>();
  tabs = new Map<TabId, SimTab>();
  badgeText = "";
  badgeColor = "";
  accessLevel: string | null = null;
  storageSetCalls = 0;
  tabQueryCalls = 0;
  tabCreateCalls: Array<{ readonly active: boolean; readonly windowId: number | undefined }> = [];
  closedUserTabs: TabId[] = [];
  maxStoredBytes = 0;
  activeClips = 0;
  peakClips = 0;
  faultCount = 0;
  requests: Request[] = [];
  trace: string[] = [];
  recordedSteps: TraceStep[] = [];
  sawRefusalInCurrentRun = false;
  refusalWriteFailed = false;
  invariantViolation: Error | null = null;
  beforeBoundary: ((kind: BoundaryKind) => Promise<void> | undefined) | undefined;
  worker: WorkerController;
  readonly maxInFlight: number;
  private readonly traceEnabled: boolean;
  private lastQuietTicks = 0;
  private lastPendingSettle = false;
  private currentExtTabId: TabId | null = null;

  faults: SimFaults = {
    failStorageSets: 0,
    failStorageGets: 0,
    failAccessLevel: 0,
    omitSetAccessLevel: false,
    failAlarmCreates: 0,
    failAlarmClears: 0,
    failTabCreates: 0,
    failTabUpdates: 0,
    failTabRemoves: 0,
    failTabQueries: 0,
    missingTabIdOnCreate: false,
    includeMissingIdTabInQuery: false,
    dropTabOnNextUpdate: false,
    dropTabOnNextGet: false,
    dropTabOnNextRemove: false,
    storageSetGate: null,
    alarmCreateGate: null,
    tabCreateGate: null,
    tabRemoveGate: null,
    tabQueryGate: null,
    autoRedirectDelayMs: 50,
    signInOutcome: "coupons",
  };

  kroger: KrogerBehavior = {
    coupons: [
      { id: "c1", addedToCard: false, canBeAddedToCard: true, specialSavings: [] },
      { id: "c2", addedToCard: false, canBeAddedToCard: true, specialSavings: [] },
      { id: "c3", addedToCard: false, canBeAddedToCard: true, specialSavings: [] },
    ],
    prefEmptyOnce: false,
    prefMode: "ok",
    listMode: "ok",
    mutateCouponsOnClip: false,
    clipMode: "ok",
    clipModes: [],
    totalsBlocked: false,
    retryAfter: "60",
    clipDelayMs: 0,
    clipDelays: [],
  };

  private nextTabNumber = 10;
  private nextMarkIndex = 1;
  private nextTimerId = 1;
  private prefCalls = 0;
  private pendingQueryFault = false;
  private timers: ScheduledTimer[] = [];
  private browserTimers: ScheduledTimer[] = [];
  private workerUpdatedListeners = new Set<TabUpdatedListener>();
  private workerRemovedListeners = new Set<TabRemovedListener>();

  constructor(maxInFlight = 4, traceEnabled = true) {
    this.maxInFlight = maxInFlight;
    this.traceEnabled = traceEnabled;
    this.worker = this.spawnWorker();
  }

  get listenerCount(): number {
    return this.workerUpdatedListeners.size + this.workerRemovedListeners.size;
  }

  get pendingTimerCount(): number {
    return this.timers.filter((t) => !t.cancelled).length;
  }

  readStored(): Stored {
    return parseState(this.storage.get(STORAGE_KEY));
  }

  addUserTab(url: string, active = true): TabId {
    const id = toTabId(this.nextTabNumber);
    this.nextTabNumber += 1;
    this.tabs.set(id, {
      id,
      url,
      status: "complete",
      active,
      frozen: false,
      discarded: false,
      autoDiscardable: true,
      owner: "user",
    });
    return id;
  }

  updateTab(
    id: TabId,
    patch: Partial<Pick<SimTab, "url" | "status" | "active" | "frozen" | "discarded" | "simLoc">>,
  ) {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    Object.assign(tab, patch);
    for (const listener of [...this.workerUpdatedListeners]) {
      listener(id, { url: tab.url, status: tab.status }, this.toWorkerTab(tab));
    }
  }

  private inferTabLoc(tab: SimTab): string {
    if (tab.simLoc !== undefined) {
      return tab.simLoc;
    }
    if (tab.url === undefined) {
      return "login";
    }
    if (tab.url.includes("/signin")) {
      if (tab.status === "loading") {
        return "signin";
      }
      return this.faults.signInOutcome === "errorPage" ? "errorPage" : "refused";
    }
    if (tab.url.includes("/connect-auth")) {
      return "connect";
    }
    if (tab.url.includes("/savings/cl/coupons/")) {
      return "coupons";
    }
    return tab.url.startsWith("https://www.kroger.com/") ? "otherKroger" : "away";
  }

  private projectExtTabs(stored: Stored): {
    readonly extTabLoc: string;
    readonly extTabCount: number;
  } {
    const extTabs = [...this.tabs.values()].filter((tab) => tab.owner === "extension");
    if (extTabs.length === 0) {
      return { extTabLoc: "none", extTabCount: 0 };
    }
    const runMark = stored.run?.mark;
    const current =
      (runMark !== undefined
        ? extTabs.find((t) => t.url?.includes(runMark) === true)
        : undefined) ??
      (this.currentExtTabId !== null
        ? extTabs.find((t) => t.id === this.currentExtTabId)
        : undefined) ??
      extTabs[0];
    return {
      extTabLoc: current === undefined ? "none" : this.inferTabLoc(current),
      extTabCount: extTabs.length,
    };
  }

  recordEvent(action: string, clipReplyTag = "none", snapshot?: TraceSnapshot) {
    if (FAULT_ACTIONS.has(action)) {
      this.faultCount += 1;
    }
    if (this.pendingQueryFault && action.endsWith("Remove")) {
      this.pendingQueryFault = false;
      this.faultCount += 1;
    }
    if (snapshot !== undefined) {
      this.lastQuietTicks = snapshot.quietTicks;
      this.lastPendingSettle = snapshot.pendingSettle;
    }
    const stored = this.readStored();
    const retryLocked =
      stored.last?.outcome === "blocked" &&
      stored.last.retryAt !== null &&
      stored.last.retryAt > this.now;
    const { extTabLoc, extTabCount } = this.projectExtTabs(stored);
    this.recordedSteps.push({
      action,
      storedActive: stored.run !== null,
      storedStop: stored.run?.stop === true,
      storedOutcome: stored.run?.outcome?.outcome ?? "none",
      lastOutcome: stored.last?.outcome ?? "none",
      sweepNonEmpty: stored.sweep.length > 0,
      resweepNonEmpty: stored.resweep.length > 0,
      alarmArmed: this.alarms.has(ALARM_NAME),
      retryLocked,
      faults: this.faultCount,
      extTabLoc,
      extTabCount,
      quietTicks: this.lastQuietTicks,
      pendingSettle: this.lastPendingSettle,
      clipReply: action === "ClipLands" ? clipReplyTag : "none",
    });
  }

  userCloseTab(id: TabId) {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    this.tabs.delete(id);
    if (tab.owner === "extension") {
      this.faultCount += 1;
    }
    this.recordEvent("UserClosesTab");
    for (const listener of [...this.workerRemovedListeners]) {
      listener(id);
    }
  }

  userTakesOverTab(id: TabId, url: string) {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      throw new Error(`No tab with id: ${String(id)}`);
    }
    tab.owner = "user";
    tab.active = true;
    tab.url = url;
    tab.status = "complete";
    tab.simLoc = "coupons";
    this.session = "in";
    this.recordEvent("ResidualUserSignIn");
  }

  userLeavesTab(id: TabId) {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    tab.active = false;
    this.recordEvent("UserLeavesTab");
  }

  thawTab(id: TabId) {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    tab.frozen = false;
    this.recordEvent("ThawTab");
  }

  errorPageReloads(id: TabId) {
    const tab = this.tabs.get(id);
    if (tab === undefined) {
      return;
    }
    tab.status = "loading";
    tab.simLoc = "signin";
    this.recordEvent("ErrorPageReloads");
  }

  tabNavigatesAway(id: TabId) {
    this.updateTab(id, {
      url: "https://other.example/",
      status: "complete",
      simLoc: "away",
    });
    this.recordEvent("TabNavigatesAway");
  }

  goOffline() {
    this.online = false;
    for (const timer of this.browserTimers) {
      timer.cancelled = true;
    }
    this.browserTimers = [];
    for (const tab of this.tabs.values()) {
      if (this.inferTabLoc(tab) === "connect") {
        this.updateTab(tab.id, {
          url: "https://other.example/",
          status: "complete",
          simLoc: "away",
        });
      }
    }
    this.recordEvent("GoOffline");
  }

  private resetWorkerRuntime(action: "KillWorker" | "IdleStop"): WorkerController {
    this.workerUpdatedListeners.clear();
    this.workerRemovedListeners.clear();
    for (const timer of this.timers) {
      timer.cancelled = true;
    }
    this.timers = [];
    this.activeClips = 0;
    this.lastQuietTicks = 0;
    this.lastPendingSettle = false;
    if (
      this.sawRefusalInCurrentRun &&
      this.refusalWriteFailed &&
      this.readStored().run?.outcome?.outcome !== "blocked"
    ) {
      this.sawRefusalInCurrentRun = false;
      this.refusalWriteFailed = false;
    }
    this.recordEvent(action);
    this.worker = this.spawnWorker();
    return this.worker;
  }

  killWorker(): WorkerController {
    return this.resetWorkerRuntime("KillWorker");
  }

  idleStopWorker(): WorkerController {
    return this.resetWorkerRuntime("IdleStop");
  }

  async flushMicrotasks(rounds = 3): Promise<void> {
    for (let i = 0; i < rounds; i += 1) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
  }

  async sendMessage(payload: unknown, senderUrl: string | undefined = POPUP_URL) {
    return await settledWithin(this.worker.onMessage(payload, senderUrl));
  }

  advanceClock(ms: number) {
    this.now += ms;
    this.uptimeMs += ms;
  }

  async advance(ms: number): Promise<void> {
    await this.flushMicrotasks();
    const target = this.now + ms;
    let stepped = true;
    let steps = 0;
    while (stepped) {
      steps += 1;
      if (steps > 2_000) {
        throw new Error("FakeChrome.advance exceeded step limit");
      }
      stepped = false;
      const nextTimer = [...this.timers, ...this.browserTimers]
        .filter((t) => !t.cancelled && t.dueAt <= target)
        .sort((a, b) => a.dueAt - b.dueAt)[0];
      const alarm = this.alarms.get(ALARM_NAME);
      const alarmDue =
        alarm !== undefined && alarm.nextDueAt <= target ? alarm.nextDueAt : undefined;
      if (nextTimer !== undefined && (alarmDue === undefined || nextTimer.dueAt <= alarmDue)) {
        nextTimer.cancelled = true;
        this.uptimeMs += Math.max(0, nextTimer.dueAt - this.now);
        this.now = nextTimer.dueAt;
        nextTimer.fn();
        await this.flushMicrotasks();
        stepped = true;
      } else if (alarm !== undefined && alarmDue !== undefined) {
        this.uptimeMs += Math.max(0, alarmDue - this.now);
        this.now = alarmDue;
        alarm.nextDueAt = this.now + Math.round(alarm.periodInMinutes * 60_000);
        this.recordEvent("AlarmFire");
        await this.worker.onAlarm(ALARM_NAME);
        await this.flushMicrotasks();
        stepped = true;
      }
    }
    this.uptimeMs += Math.max(0, target - this.now);
    this.now = target;
    await this.flushMicrotasks();
  }

  async fireAlarmNow(): Promise<void> {
    this.recordEvent("AlarmFire");
    await this.worker.onAlarm(ALARM_NAME);
    await this.flushMicrotasks();
  }

  private checkInvariantsNow() {
    if (this.closedUserTabs.length > 0) {
      throw new Error(`Invariant NeverClosesUsersTab violated: ${this.closedUserTabs.join(",")}`);
    }
    if (this.peakClips > this.maxInFlight) {
      throw new Error(
        `Invariant BoundedInFlight violated: ${String(this.peakClips)} > ${String(this.maxInFlight)}`,
      );
    }
    if (this.maxStoredBytes >= WORST_CASE_STATE_LIMIT) {
      throw new Error(`Invariant StoredStateUnder1KB violated: ${String(this.maxStoredBytes)} B`);
    }
    const stored = this.readStored();
    if (stored.run !== null) {
      const matchingRunTabs = [...this.tabs.values()].filter(
        (tab) => tab.owner === "extension" && tab.url?.includes(stored.run?.mark ?? "") === true,
      );
      if (matchingRunTabs.length > 1) {
        throw new Error(`Invariant OneRunTab violated: ${String(matchingRunTabs.length)} tabs`);
      }
    }
    if (this.sawRefusalInCurrentRun && stored.run === null) {
      if (stored.last?.outcome !== "blocked" || stored.last.retryAt === null) {
        throw new Error(
          `Invariant RefusalIsShown violated: last=${stored.last?.outcome ?? "none"} retryAt=${String(stored.last?.retryAt ?? null)}`,
        );
      }
      this.sawRefusalInCurrentRun = false;
    }
    if (this.badgeText.length > 4) {
      throw new Error(`Badge exceeds 4 chars: "${this.badgeText}"`);
    }
  }

  assertInvariants() {
    if (this.invariantViolation !== null) {
      throw this.invariantViolation;
    }
    this.checkInvariantsNow();
  }

  plantExtensionTab(id: TabId, url: string) {
    this.tabs.set(id, {
      id,
      url,
      status: "complete",
      active: false,
      frozen: false,
      discarded: false,
      autoDiscardable: false,
      owner: "extension",
    });
  }

  private async takeGate(
    key: "storageSetGate" | "alarmCreateGate" | "tabCreateGate" | "tabRemoveGate" | "tabQueryGate",
  ) {
    const gate = this.faults[key];
    if (gate !== null) {
      this.faults[key] = null;
      await gate;
    }
  }

  private requireTab(tabId: TabId): SimTab {
    const tab = this.tabs.get(tabId);
    if (tab === undefined) {
      throw new Error(`No tab with id: ${String(tabId)}`);
    }
    return tab;
  }

  private nextMark(): Mark {
    const hex = this.nextMarkIndex.toString(16).padStart(8, "0");
    this.nextMarkIndex += 1;
    return toMark(`cc-${hex}-0000-4000-8000-000000000000`);
  }

  private scheduleOn(list: ScheduledTimer[], fn: () => void, ms: number): () => void {
    const timer: ScheduledTimer = {
      id: this.nextTimerId,
      dueAt: this.now + Math.max(0, ms),
      fn,
      cancelled: false,
    };
    this.nextTimerId += 1;
    list.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }

  private schedule(fn: () => void, ms: number): () => void {
    return this.scheduleOn(this.timers, fn, ms);
  }

  private scheduleBrowser(fn: () => void, ms: number): () => void {
    return this.scheduleOn(this.browserTimers, fn, ms);
  }

  private toWorkerTab(tab: SimTab): WorkerTab {
    return {
      id: tab.id,
      url: tab.url,
      status: tab.status,
      active: tab.active,
      frozen: tab.frozen,
      discarded: tab.discarded,
    };
  }

  private scheduleRedirect(tabId: TabId, url: string) {
    const delay = this.faults.autoRedirectDelayMs;
    if (delay === null) {
      return;
    }
    const parsed = URL.parse(url);
    const redirectTarget = parsed?.searchParams.get("redirectUrl");
    if (redirectTarget === null || redirectTarget === undefined) {
      return;
    }
    const outcome = this.faults.signInOutcome;
    this.scheduleBrowser(() => {
      if (!this.tabs.has(tabId) || !this.online) {
        return;
      }
      if (outcome === "coupons") {
        this.updateTab(tabId, { url: "https://www.kroger.com/connect-auth", status: "complete" });
        this.recordEvent("SignInLands");
        this.scheduleBrowser(() => {
          if (!this.tabs.has(tabId) || !this.online) {
            return;
          }
          this.updateTab(tabId, {
            url: `https://www.kroger.com${redirectTarget}`,
            status: "complete",
          });
          this.recordEvent("ConnectAuthLands");
        }, delay);
      } else if (outcome === "login") {
        this.updateTab(tabId, { url: undefined, status: "complete" });
        this.recordEvent("SignInLands");
      } else if (outcome === "otherKroger") {
        this.updateTab(tabId, { url: "https://www.kroger.com/savings", status: "complete" });
        this.recordEvent("SignInLands");
      } else if (outcome === "errorPage") {
        this.updateTab(tabId, { url, status: "complete" });
        this.recordEvent("SignInLoadFails");
      } else {
        this.updateTab(tabId, { url, status: "complete" });
        this.recordEvent("SignInLands");
      }
    }, delay);
  }

  private respondToPreferences(): Reply {
    this.prefCalls += 1;
    if (this.session !== "in") {
      return json(401, {});
    }
    if (this.kroger.prefMode === "empty" || (this.kroger.prefEmptyOnce && this.prefCalls === 1)) {
      return json(200, { data: {} });
    }
    if (this.kroger.prefMode === "failing") {
      return json(503, {});
    }
    if (this.kroger.prefMode === "outdated") {
      return json(404, { error: "moved" });
    }
    if (
      this.kroger.prefMode === "blocked" ||
      (this.kroger.clipMode === "blocked" && this.faults.signInOutcome === "otherKroger")
    ) {
      this.sawRefusalInCurrentRun = true;
      return json(429, {}, this.kroger.retryAfter);
    }
    return json(200, preferences);
  }

  private markClippedCoupon(body: string | null, mode: KrogerBehavior["clipMode"]) {
    if (mode !== "ok" || !this.kroger.mutateCouponsOnClip) {
      return;
    }
    const parsed: unknown = JSON.parse(body ?? "{}");
    const targetId =
      typeof parsed === "object" && parsed !== null && "couponId" in parsed
        ? parsed.couponId
        : undefined;
    for (const coupon of this.kroger.coupons) {
      if (coupon.id === targetId) {
        coupon.addedToCard = true;
      }
    }
  }

  private respondToList(): Reply {
    if (this.session !== "in") {
      return json(401, {});
    }
    if (this.kroger.listMode === "blocked") {
      this.sawRefusalInCurrentRun = true;
      return json(403, {}, this.kroger.retryAfter);
    }
    if (this.kroger.listMode === "failing" || this.kroger.prefMode === "failing") {
      return json(503, {});
    }
    if (this.kroger.listMode === "outdated" || this.kroger.prefMode === "outdated") {
      return json(404, { error: "moved" });
    }
    return json(200, listBody(this.kroger.coupons, false));
  }

  private respondToTotals(): Reply {
    if (this.kroger.totalsBlocked) {
      this.sawRefusalInCurrentRun = true;
      return json(403, {}, this.kroger.retryAfter);
    }
    if (this.session !== "in") {
      return json(401, {});
    }
    return json(200, listBody([], false));
  }

  private respondToKroger(request: Request): { readonly reply: Reply; readonly clipTag: string } {
    this.requests.push(request);
    if (request.path.includes("/preferences")) {
      return { reply: this.respondToPreferences(), clipTag: "none" };
    }
    if (request.path.includes("page.size=1&")) {
      return { reply: this.respondToTotals(), clipTag: "none" };
    }
    if (request.path.includes("/coupons")) {
      return { reply: this.respondToList(), clipTag: "none" };
    }
    const mode =
      this.session !== "in" ? "signedOut" : (this.kroger.clipModes.shift() ?? this.kroger.clipMode);
    this.markClippedCoupon(request.body, mode);
    return this.respondToClip(mode);
  }

  private respondToClip(mode: KrogerBehavior["clipMode"]): {
    readonly reply: Reply;
    readonly clipTag: string;
  } {
    switch (mode) {
      case "ok":
        return { reply: clipReply("success"), clipTag: "clipped" };
      case "alreadyClipped":
        this.faultCount += 1;
        return { reply: clipReply("alreadyAdded"), clipTag: "alreadyClipped" };
      case "unavailable":
        this.faultCount += 1;
        return { reply: clipReply("notAvailable"), clipTag: "unavailable" };
      case "refused":
        this.faultCount += 1;
        return { reply: json(422, { errors: { code: "CouponExpired" } }), clipTag: "refused" };
      case "cardFull":
        return {
          reply: json(422, { errors: { code: "TooManyCouponsOnCard" } }),
          clipTag: "cardFull",
        };
      case "blocked":
        this.sawRefusalInCurrentRun = true;
        return { reply: json(429, {}, this.kroger.retryAfter), clipTag: "blocked" };
      case "failing":
        return { reply: json(503, {}), clipTag: "failing" };
      case "signedOut":
        return { reply: json(401, {}), clipTag: "signedOut" };
      case "outdated":
        return { reply: json(200, { unexpected: true }), clipTag: "outdated" };
    }
  }

  private async waitBoundary(kind: BoundaryKind): Promise<void> {
    const gate = this.beforeBoundary?.(kind);
    if (gate !== undefined) {
      await gate;
    }
  }

  private boundaryOf(request: Request): BoundaryKind {
    if (request.path.includes("/preferences")) {
      return "pref";
    }
    if (request.path.includes("page.size=1&")) {
      return "totals";
    }
    return request.path.includes("/coupons") ? "list" : "clip";
  }

  private requireLiveTab(tabId: TabId): SimTab {
    const tab = this.requireTab(tabId);
    if (tab.frozen || tab.discarded) {
      throw new Error("Tab is frozen or discarded");
    }
    return tab;
  }

  private async probeInTab(tabId: TabId): Promise<unknown> {
    await this.waitBoundary("probe");
    const tab = this.requireLiveTab(tabId);
    if (this.faults.signInOutcome === "errorPage") {
      throw new Error("Frame with ID 0 is showing error page");
    }
    return [{ frameId: 0, result: tab.url ?? "" }];
  }

  private async executeInTab(tabId: TabId, request: Request | undefined): Promise<unknown> {
    if (request === undefined) {
      return await this.probeInTab(tabId);
    }
    const tabBefore = this.requireLiveTab(tabId);
    if (tabBefore.url?.startsWith("https://www.kroger.com/") !== true) {
      return [{ frameId: 0, result: { tag: "offOrigin" } satisfies PageResult }];
    }
    const kind = this.boundaryOf(request);
    const isClip = kind === "clip";
    if (isClip) {
      this.activeClips += 1;
      this.peakClips = Math.max(this.peakClips, this.activeClips);
    }
    const finish = (): unknown => {
      if (isClip) {
        this.activeClips -= 1;
      }
      const tabNow = this.tabs.get(tabId);
      if (tabNow === undefined) {
        return Promise.reject(new Error("Tab closed"));
      }
      if (tabNow.url?.startsWith("https://www.kroger.com/") !== true) {
        return [{ frameId: 0, result: { tag: "offOrigin" } satisfies PageResult }];
      }
      const { reply, clipTag } = this.respondToKroger(request);
      if (isClip) {
        this.recordEvent("ClipLands", clipTag);
      }
      return [{ frameId: 0, result: { tag: "reply", ...reply } satisfies PageResult }];
    };
    const boundaryGate = this.beforeBoundary?.(kind);
    if (boundaryGate !== undefined) {
      await boundaryGate;
      return finish();
    }
    const clipDelay = isClip ? (this.kroger.clipDelays.shift() ?? this.kroger.clipDelayMs) : 0;
    if (isClip && clipDelay > 0) {
      return await new Promise((resolve, reject) => {
        this.schedule(() => {
          Promise.resolve(finish()).then(resolve, reject);
        }, clipDelay);
      });
    }
    return finish();
  }

  private recordInvariantCheck() {
    try {
      this.checkInvariantsNow();
    } catch (error: unknown) {
      if (this.invariantViolation === null) {
        this.invariantViolation = error instanceof Error ? error : new Error(String(error));
      }
    }
  }

  private buildBrowser(): WorkerBrowser {
    const updatedListeners = this.workerUpdatedListeners;
    const removedListeners = this.workerRemovedListeners;
    return {
      scripting: {
        executeScript: (injection) => {
          const args = "args" in injection ? injection.args : undefined;
          return this.executeInTab(injection.target.tabId, args?.[0]);
        },
      },
      storage: {
        local: {
          get: async (key) => {
            if (this.faults.failStorageGets > 0) {
              this.faults.failStorageGets -= 1;
              this.faultCount += 1;
              throw new Error("storage.get failed");
            }
            const raw = this.storage.get(key);
            return raw === undefined ? {} : { [key]: JSON.parse(JSON.stringify(raw)) };
          },
          set: async (items) => {
            await this.takeGate("storageSetGate");
            this.storageSetCalls += 1;
            if (this.faults.failStorageSets > 0) {
              this.faults.failStorageSets -= 1;
              this.faultCount += 1;
              if (
                this.sawRefusalInCurrentRun &&
                this.readStored().run?.outcome?.outcome !== "blocked"
              ) {
                this.refusalWriteFailed = true;
              }
              throw new Error("storage.set failed");
            }
            for (const [key, value] of Object.entries(items)) {
              const serialized = JSON.stringify(value);
              if (key === STORAGE_KEY) {
                this.maxStoredBytes = Math.max(this.maxStoredBytes, Buffer.byteLength(serialized));
              }
              this.storage.set(key, JSON.parse(serialized));
            }
            if (this.readStored().run?.outcome?.outcome === "blocked") {
              this.refusalWriteFailed = false;
            }
            this.recordInvariantCheck();
          },
          ...(this.faults.omitSetAccessLevel
            ? {}
            : {
                setAccessLevel: async ({ accessLevel }: { accessLevel: "TRUSTED_CONTEXTS" }) => {
                  if (this.faults.failAccessLevel > 0) {
                    this.faults.failAccessLevel -= 1;
                    throw new Error("storage.setAccessLevel failed");
                  }
                  this.accessLevel = accessLevel;
                },
              }),
        },
      },
      alarms: {
        create: async (name, info) => {
          await this.takeGate("alarmCreateGate");
          if (this.faults.failAlarmCreates > 0) {
            this.faults.failAlarmCreates -= 1;
            this.faultCount += 1;
            throw new Error("alarms.create failed");
          }
          this.alarms.set(name, {
            periodInMinutes: info.periodInMinutes,
            nextDueAt: this.now + Math.round(info.periodInMinutes * 60_000),
          });
        },
        clear: async (name) => {
          if (this.faults.failAlarmClears > 0) {
            this.faults.failAlarmClears -= 1;
            throw new Error("alarms.clear failed");
          }
          return this.alarms.delete(name);
        },
      },
      tabs: {
        create: async ({ url, active, windowId }) => {
          await this.takeGate("tabCreateGate");
          await this.waitBoundary("tabCreate");
          this.tabCreateCalls.push({ active, windowId });
          if (this.faults.failTabCreates > 0) {
            this.faults.failTabCreates -= 1;
            if (windowId === undefined) {
              this.faultCount += 1;
            }
            throw new Error(windowId === undefined ? "tabs.create failed" : "window gone");
          }
          if (this.faults.missingTabIdOnCreate) {
            return { url };
          }
          const id = toTabId(this.nextTabNumber);
          this.nextTabNumber += 1;
          const tab: SimTab = {
            id,
            url,
            status: "loading",
            active: false,
            frozen: false,
            discarded: false,
            autoDiscardable: true,
            owner: "extension",
          };
          this.tabs.set(id, tab);
          this.currentExtTabId = id;
          this.scheduleRedirect(id, url);
          return this.toWorkerTab(tab);
        },
        update: async (tabId, { autoDiscardable }) => {
          await this.waitBoundary("tabUpdate");
          if (this.faults.dropTabOnNextUpdate) {
            this.faults.dropTabOnNextUpdate = false;
            this.tabs.delete(tabId);
          }
          const tab = this.requireTab(tabId);
          if (this.faults.failTabUpdates > 0) {
            this.faults.failTabUpdates -= 1;
            this.faultCount += 1;
            throw new Error("tabs.update failed");
          }
          tab.autoDiscardable = autoDiscardable;
          return this.toWorkerTab(tab);
        },
        get: async (tabId) => {
          if (this.faults.dropTabOnNextGet) {
            this.faults.dropTabOnNextGet = false;
            this.tabs.delete(tabId);
          }
          return this.toWorkerTab(this.requireTab(tabId));
        },
        remove: async (tabId) => {
          await this.takeGate("tabRemoveGate");
          await this.waitBoundary("tabRemove");
          if (this.faults.dropTabOnNextRemove) {
            this.faults.dropTabOnNextRemove = false;
            this.tabs.delete(tabId);
            throw new Error(`No tab with id: ${String(tabId)}`);
          }
          const tab = this.requireTab(tabId);
          if (this.faults.failTabRemoves > 0) {
            this.faults.failTabRemoves -= 1;
            this.faultCount += 1;
            throw new Error("tabs.remove failed");
          }
          if (tab.owner === "user") {
            this.closedUserTabs.push(tabId);
          }
          this.tabs.delete(tabId);
          for (const listener of [...removedListeners]) {
            listener(tabId);
          }
        },
        query: async (queryInfo) => {
          this.tabQueryCalls += 1;
          await this.takeGate("tabQueryGate");
          if (this.faults.failTabQueries > 0) {
            this.faults.failTabQueries -= 1;
            this.pendingQueryFault = true;
            throw new Error("tabs.query failed");
          }
          if (queryInfo.url !== "https://www.kroger.com/*") {
            return [];
          }
          const matched: WorkerTab[] = [...this.tabs.values()]
            .filter((tab) => tab.url?.startsWith("https://www.kroger.com/") === true)
            .map((tab) => this.toWorkerTab(tab));
          if (this.faults.includeMissingIdTabInQuery) {
            matched.push({
              url: matched[0]?.url ?? "https://www.kroger.com/savings/cl/coupons/",
              status: "complete",
              active: false,
            });
          }
          return matched;
        },
        onUpdated: {
          addListener: (listener) => {
            updatedListeners.add(listener);
          },
          removeListener: (listener) => {
            updatedListeners.delete(listener);
          },
        },
        onRemoved: {
          addListener: (listener) => {
            removedListeners.add(listener);
          },
          removeListener: (listener) => {
            removedListeners.delete(listener);
          },
        },
      },
      permissions: {
        contains: async (permissions) => {
          const ok =
            this.hostAccess &&
            permissions.origins.length === 1 &&
            permissions.origins[0] === "https://www.kroger.com/*";
          if (!ok) {
            this.faultCount += 1;
          }
          return ok;
        },
      },
      action: {
        setBadgeText: async ({ text }) => {
          this.badgeText = text;
        },
        setBadgeBackgroundColor: async ({ color }) => {
          this.badgeColor = color;
        },
      },
    };
  }

  private spawnWorker(): WorkerController {
    const env: WorkerEnv = {
      popupUrl: POPUP_URL,
      now: () => this.now,
      monotonicNow: () => this.uptimeMs,
      newMark: () => this.nextMark(),
      isOnline: () => this.online,
      scheduleTimeout: (fn, ms) => this.schedule(fn, ms),
      maxInFlight: this.maxInFlight,
      trace: this.traceEnabled
        ? (action, snapshot) => {
            if (action === "DriverRecord") {
              this.sawRefusalInCurrentRun = false;
              this.refusalWriteFailed = false;
            }
            this.trace.push(action);
            this.recordEvent(action, "none", snapshot);
          }
        : undefined,
      browser: this.buildBrowser(),
    };
    return createWorker(env);
  }
}

export const signinUrlFor = signinUrl;
