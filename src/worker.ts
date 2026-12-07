import { carriesMark, newMark } from "./marks.ts";
import { answerOf, isPopup, type Message, parseMessage, type Sender } from "./messages.ts";
import { type Answer, type Effect, type Event, next, type Step, start } from "./run.ts";
import { at } from "./shape.ts";
import { badge, parseState, type Result, type Run, type Stored, withSweep } from "./state.ts";
import { send, type Browser as Transport } from "./transport.ts";

const WATCHDOG = "watchdog";
const PERIOD_MINUTES = 0.5;
const KROGER_TABS = "https://www.kroger.com/*";
const QUIET_FIRINGS = 2;

interface Listener<A extends unknown[]> {
  addListener(callback: (...args: A) => unknown): void;
}

export interface TabInfo {
  id?: number | undefined;
  url?: string | undefined;
  status?: string | undefined;
  active?: boolean | undefined;
  frozen?: boolean | undefined;
  discarded?: boolean | undefined;
}

export interface Browser extends Transport {
  runtime: {
    id: string;
    getURL(path: string): string;
    onMessage: Listener<[unknown, Sender, Answered]>;
    onInstalled: Listener<[unknown]>;
  };
  alarms: {
    create(name: string, info: { periodInMinutes: number }): Promise<void>;
    clear(name: string): Promise<boolean>;
    onAlarm: Listener<[{ name: string }]>;
  };
  storage: {
    local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    };
  };
  tabs: Transport["tabs"] & {
    create(properties: { url: string; active: boolean; windowId?: number }): Promise<TabInfo>;
    update(tabId: number, properties: { autoDiscardable: boolean }): Promise<unknown>;
    remove(tabId: number): Promise<void>;
    query(info: { url: string }): Promise<TabInfo[]>;
  };
  permissions: { contains(permissions: { origins: string[] }): Promise<boolean> };
  action: {
    setBadgeText(details: { text: string }): Promise<void>;
    setBadgeBackgroundColor(details: { color: string }): Promise<void>;
  };
}

export interface Host {
  now(): number;
  sleep(ms: number): Promise<void>;
  online(): boolean;
  report(error: unknown): void;
}

type Answered = (answer: unknown) => void;

interface Driver {
  mark: string;
  stop: boolean;
  quiet: number;
  wasRecorded: boolean;
  recorded: PromiseWithResolvers<void>;
  finished: PromiseWithResolvers<void>;
}

const isMissing = (error: unknown, what: "tab" | "window") =>
  error instanceof Error && error.message.startsWith(`No ${what} with id`);

const outcomeOf = (call: Promise<unknown>): Promise<Answer> =>
  call.then(
    () => ({ kind: "done" }),
    (error: unknown) => (isMissing(error, "tab") ? { kind: "gone" } : { kind: "rejected" }),
  );

export const createWorker = (chrome: Browser, host: Host) => {
  const popupUrl = chrome.runtime.getURL("popup.html");
  let memory: Stored = parseState(undefined);
  let driver: Driver | null = null;
  let reconciled: Promise<void> | null = null;
  let alarmWork = Promise.resolve();

  const ignore = (call: Promise<unknown>) => {
    call.catch(() => undefined);
  };

  const showBadge = () => {
    const { text, color } = badge(memory);
    ignore(chrome.action.setBadgeText({ text }));
    ignore(chrome.action.setBadgeBackgroundColor({ color }));
  };

  const write = (update: (stored: Stored) => Stored) => {
    memory = update(memory);
    showBadge();
    return chrome.storage.local.set({ state: memory });
  };

  const arm = () => chrome.alarms.create(WATCHDOG, { periodInMinutes: PERIOD_MINUTES });

  const disarm = () => chrome.alarms.clear(WATCHDOG);

  const writeOff = (run: Run) => {
    const result: Result = {
      ...(run.progress ?? { total: 0, done: 0, clipped: 0, cardTotal: null, boostSkipped: 0 }),
      outcome: run.stop ? "stopped" : "interrupted",
      endedAt: host.now(),
      retryAt: null,
      seen: false,
      ...run.outcome,
    };
    return write((stored) => ({
      ...stored,
      run: null,
      last: result,
      sweep: withSweep(stored.sweep, run.mark),
    }));
  };

  const closeMarked = async () => {
    const tabs = await chrome.tabs.query({ url: KROGER_TABS }).catch(() => null);
    const marks = memory.sweep;
    if (tabs === null) {
      return { marks, closed: false };
    }
    const doomed = tabs.filter((tab) => tab.active !== true && carriesMark(tab.url, marks));
    const closed = await Promise.all(
      doomed.flatMap(({ id }) => (id === undefined ? [] : [outcomeOf(chrome.tabs.remove(id))])),
    );
    return { marks, closed: closed.every(({ kind }) => kind !== "rejected") };
  };

  const settleDead = async (run: Run) => {
    await writeOff(run);
    await closeMarked();
  };

  const reconcile = async () => {
    const raw: unknown = await chrome.storage.local.get("state");
    memory = parseState(at(raw, "state"));
    const dead = memory.run;
    await (dead !== null || memory.sweep.length > 0 ? arm() : disarm());
    showBadge();
    if (dead !== null) {
      await settleDead(dead);
    }
  };

  const ready = () => {
    reconciled ??= reconcile();
    return reconciled;
  };

  const updateRun = (run: Driver, update: (current: Run) => Run) =>
    write((stored) =>
      stored.run?.mark === run.mark ? { ...stored, run: update(stored.run) } : stored,
    );

  const finish = (run: Driver) => {
    if (driver === run) {
      driver = null;
    }
    run.recorded.resolve();
    run.finished.resolve();
  };

  const perform = async (effect: Effect, run: Driver): Promise<Answer> => {
    switch (effect.kind) {
      case "arm":
        return outcomeOf(arm());
      case "record": {
        const recording = write((stored) => ({
          ...stored,
          run: {
            mark: run.mark,
            startedAt: host.now(),
            stop: run.stop,
            outcome: null,
            progress: null,
          },
        }));
        run.wasRecorded = true;
        run.recorded.resolve();
        return outcomeOf(recording);
      }
      case "open":
        return chrome.tabs
          .create({ url: effect.url, active: false, windowId: effect.windowId })
          .catch((error: unknown) =>
            isMissing(error, "window")
              ? chrome.tabs.create({ url: effect.url, active: false })
              : Promise.reject(error),
          )
          .then(
            (tab): Answer =>
              tab.id === undefined ? { kind: "rejected" } : { kind: "opened", tabId: tab.id },
            (): Answer => ({ kind: "rejected" }),
          );
      case "keep":
        return outcomeOf(chrome.tabs.update(effect.tabId, { autoDiscardable: false }));
      case "poll":
        await host.sleep(effect.pause);
        return chrome.tabs.get(effect.tabId).then(
          (tab: TabInfo): Answer => ({
            kind: "tab",
            url: tab.url,
            complete: tab.status === "complete",
          }),
          (error: unknown): Answer =>
            isMissing(error, "tab") ? { kind: "gone" } : { kind: "rejected" },
        );
      case "access":
        return chrome.permissions.contains({ origins: [KROGER_TABS] }).then(
          (granted): Answer => ({ kind: "access", granted }),
          (): Answer => ({ kind: "rejected" }),
        );
      case "send":
        return { kind: "exchange", exchange: await send(chrome, effect.tabId, effect.request) };
      case "wave":
        return {
          kind: "wave",
          exchanges: await Promise.all(
            effect.requests.map((request) => send(chrome, effect.tabId, request)),
          ),
        };
      case "progress":
        return outcomeOf(
          updateRun(run, (current) => ({
            ...current,
            startedAt: current.progress === null ? host.now() : current.startedAt,
            progress: effect.progress,
          })),
        );
      case "decide":
        return outcomeOf(updateRun(run, (current) => ({ ...current, outcome: effect.result })));
      case "close":
        return outcomeOf(chrome.tabs.remove(effect.tabId));
      case "settle":
        return outcomeOf(
          write((stored) => ({
            ...stored,
            run: null,
            last: effect.result,
            sweep: effect.keepMark ? withSweep(stored.sweep, run.mark) : stored.sweep,
          })),
        );
      case "clear":
        finish(run);
        ignore(disarm());
        return { kind: "done" };
    }
  };

  const queueSweep = (mark: string) =>
    Promise.all([
      write((stored) => ({ ...stored, sweep: [...new Set([...stored.sweep, mark])] })),
      arm(),
    ]);

  const drive = async (run: Driver, first: Step, answered: Answered) => {
    let step = first;
    while (step.effect !== null) {
      const effect: Effect = step.effect;
      const answer = await perform(effect, run);
      if (driver !== run) {
        if (answer.kind === "opened") {
          await queueSweep(run.mark);
        }
        return;
      }
      run.quiet = 0;
      if (effect.kind === "record") {
        answered(answerOf({ kind: "started" }));
      }
      const event: Event = {
        answer,
        stop: run.stop,
        online: host.online(),
        now: host.now(),
        listed: memory.sweep.length > 0,
      };
      step = next(step.state, event);
    }
    finish(run);
  };

  const claim = (windowId: number, answered: Answered) => {
    const run: Driver = {
      mark: newMark(),
      stop: false,
      quiet: 0,
      wasRecorded: false,
      recorded: Promise.withResolvers(),
      finished: Promise.withResolvers(),
    };
    driver = run;
    drive(run, start(run.mark, windowId), answered).catch(host.report);
  };

  const hello = (answered: Answered) => {
    answered(answerOf({ kind: "state", state: memory }));
    const last = memory.last;
    if (last !== null && !last.seen) {
      ignore(write((stored) => ({ ...stored, last: { ...last, seen: true } })));
    }
  };

  const stop = (answered: Answered) => {
    const current = memory.run;
    if (driver !== null) {
      driver.stop = true;
      if (current?.mark === driver.mark) {
        ignore(write((stored) => ({ ...stored, run: { ...current, stop: true } })));
      }
    }
    answered(answerOf({ kind: "ok" }));
  };

  const clip = async (windowId: number, answered: Answered) => {
    for (let run = driver; run !== null && memory.run?.mark !== run.mark; run = driver) {
      await (run.wasRecorded ? run.finished : run.recorded).promise;
    }
    if (memory.run === null) {
      claim(windowId, answered);
    } else {
      answered(answerOf({ kind: "joined" }));
    }
  };

  const handle = async (message: Message, answered: Answered) => {
    await ready();
    switch (message.type) {
      case "hello":
        hello(answered);
        return;
      case "stop":
        stop(answered);
        return;
      case "clip":
        await clip(message.windowId, answered);
    }
  };

  const sweepAgain = async () => {
    const { marks, closed } = await closeMarked();
    if (!closed) {
      return;
    }
    await write((stored) => ({
      ...stored,
      sweep: stored.sweep.filter((mark) => !marks.includes(mark)),
    }));
    if (driver === null && memory.run === null && memory.sweep.length === 0) {
      await disarm();
    }
  };

  const rescue = async (run: Driver) => {
    finish(run);
    const dead = memory.run;
    if (dead !== null) {
      await settleDead(dead);
    } else if (memory.sweep.length === 0) {
      await disarm();
    }
  };

  const onAlarm = async () => {
    await ready();
    if (driver !== null && driver.quiet >= QUIET_FIRINGS) {
      await rescue(driver);
      return;
    }
    if (driver !== null) {
      driver.quiet += 1;
    }
    if (memory.sweep.length > 0) {
      await sweepAgain();
    } else if (driver === null) {
      await disarm();
    }
  };

  chrome.runtime.onMessage.addListener((payload, sender, respond) => {
    const message = parseMessage(payload);
    if (message === undefined || !isPopup(sender, chrome.runtime.id, popupUrl)) {
      return false;
    }
    handle(message, respond).catch(host.report);
    return true;
  });

  chrome.alarms.onAlarm.addListener(({ name }) => {
    if (name === WATCHDOG) {
      alarmWork = alarmWork.then(onAlarm).catch(host.report);
    }
  });

  chrome.runtime.onInstalled.addListener(() => {
    ignore(arm());
  });

  ready().catch(host.report);
};
