import type { Reply, Request } from "../src/kroger.ts";
import type { Sender } from "../src/messages.ts";
import type { PageResult } from "../src/transport.ts";
import type { Browser, Host, TabInfo } from "../src/worker.ts";

const KROGER = "https://www.kroger.com";
const EXTENSION = "a".repeat(32);
const POPUP_URL = `chrome-extension://${EXTENSION}/popup.html`;
export const POPUP: Sender = { id: EXTENSION, url: POPUP_URL };

export interface FakeTab {
  id: number;
  url: string | undefined;
  status: "loading" | "complete";
  active: boolean;
  frozen: boolean;
  windowId: number;
  user: boolean;
  keep?: boolean;
  discarded?: boolean;
  scripted?: boolean;
}

export interface Call {
  api: string;
  detail: unknown;
  deliver: () => void;
  fail: (error: Error) => void;
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: Error };

export interface Kroger {
  signedIn: boolean;
  reply(request: Request): Reply;
}

export type Rejects = (api: string) => boolean;

type Respond = (answer: unknown) => void;
type MessageListener = (payload: unknown, sender: Sender, respond: Respond) => unknown;
type AlarmListener = (alarm: { name: string }) => unknown;
type InstalledListener = (details: unknown) => unknown;

const missing = (what: "tab" | "window", id: number) =>
  new Error(`No ${what} with id: ${String(id)}.`);

const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const fail = <T>(error: Error): Outcome<T> => ({ ok: false, error });

export const createWorld = (kroger: Kroger, rejects: Rejects) => {
  const tabs = new Map<number, FakeTab>();
  const alarms = new Set<string>();
  const periodic = new Set<string>();
  const pending: Call[] = [];
  const messageListeners: MessageListener[] = [];
  const alarmListeners: AlarmListener[] = [];
  const installedListeners: InstalledListener[] = [];
  const closedUserTabs: number[] = [];
  const stored: Record<string, unknown> = {};
  const writes: unknown[] = [];
  const issuedAt: number[] = [];
  const errors: unknown[] = [];
  const world = {
    tabs,
    alarms,
    pending,
    stored,
    writes,
    issuedAt,
    errors,
    closedUserTabs,
    windows: new Set([1, 2]),
    badge: { text: "", color: "" },
    now: 1_700_000_000_000,
    online: true,
    access: true,
    generation: 0,
    alive: false,
    hasRead: false,
    nextTabId: 100,
  };

  const browser = (generation: number): Browser => {
    const live = () => world.alive && world.generation === generation;

    const hold = <T>(
      api: string,
      outcome: () => Outcome<T>,
      detail: unknown = undefined,
      atIssue = true,
    ): Promise<T> => {
      if (!live()) {
        return new Promise<T>(() => undefined);
      }
      const issued = atIssue ? outcome() : undefined;
      return new Promise<T>((resolve, reject) => {
        pending.push({
          api,
          detail,
          deliver: () => {
            const settled = issued ?? outcome();
            if (settled.ok) {
              resolve(settled.value);
            } else {
              reject(settled.error);
            }
          },
          fail: reject,
        });
      });
    };

    const unlessRejected = <T>(api: string, outcome: () => Outcome<T>, detail: unknown) =>
      hold(
        api,
        () => (rejects(api) ? fail<T>(new Error(`${api} failed`)) : outcome()),
        detail,
        false,
      );

    const withTab = <T>(api: string, tabId: number, use: (tab: FakeTab) => T) =>
      unlessRejected(
        api,
        () => {
          const tab = tabs.get(tabId);
          return tab === undefined ? fail<T>(missing("tab", tabId)) : ok(use(tab));
        },
        tabId,
      );

    const view = (tab: FakeTab): TabInfo => ({ ...tab });

    const page = (tab: FakeTab, request: Request): PageResult => {
      if (tab.url === undefined || !tab.url.startsWith(`${KROGER}/`)) {
        return { tag: "offOrigin" };
      }
      return kroger.signedIn ? { tag: "reply", ...kroger.reply(request) } : { tag: "signedOut" };
    };

    return {
      runtime: {
        id: EXTENSION,
        getURL: (path) => `chrome-extension://${EXTENSION}/${path}`,
        onMessage: { addListener: (callback) => messageListeners.push(callback) },
        onInstalled: { addListener: (callback) => installedListeners.push(callback) },
      },
      alarms: {
        create: (name, { periodInMinutes }) =>
          hold("alarms.create", () => {
            alarms.add(name);
            if (periodInMinutes >= 0.5) {
              periodic.add(name);
            } else {
              periodic.delete(name);
            }
            return ok(undefined);
          }),
        clear: (name) =>
          hold("alarms.clear", () => {
            periodic.delete(name);
            return ok(alarms.delete(name));
          }),
        onAlarm: { addListener: (callback) => alarmListeners.push(callback) },
      },
      storage: {
        local: {
          get: (key) =>
            hold("storage.get", () => ok({ [key]: structuredClone(stored[key]) })).then((items) => {
              world.hasRead = true;
              return items;
            }),
          set: (items) => {
            const issued = world.now;
            return hold(
              "storage.set",
              () => {
                Object.assign(stored, structuredClone(items));
                writes.push(structuredClone(items.state));
                issuedAt.push(issued);
                return ok(undefined);
              },
              structuredClone(items.state),
            );
          },
        },
      },
      tabs: {
        create: ({ url, active, windowId }) =>
          unlessRejected(
            "tabs.create",
            () => {
              if (windowId !== undefined && !world.windows.has(windowId)) {
                return fail<TabInfo>(missing("window", windowId));
              }
              const tab: FakeTab = {
                id: world.nextTabId,
                url,
                status: "loading",
                active,
                frozen: false,
                windowId: windowId ?? 1,
                user: false,
              };
              world.nextTabId += 1;
              tabs.set(tab.id, tab);
              return ok(view(tab));
            },
            { url, active, windowId },
          ),
        update: (tabId, { autoDiscardable }) =>
          withTab("tabs.update", tabId, (tab) => {
            tab.keep = autoDiscardable === false;
            return view(tab);
          }),
        get: (tabId) => withTab("tabs.get", tabId, view),
        remove: (tabId) =>
          withTab("tabs.remove", tabId, (tab) => {
            tabs.delete(tab.id);
            if (tab.user) {
              closedUserTabs.push(tab.id);
            }
          }),
        query: ({ url: pattern }) =>
          unlessRejected(
            "tabs.query",
            () =>
              ok(
                [...tabs.values()]
                  .filter(({ url }) => pattern === `${KROGER}/*` && url?.startsWith(`${KROGER}/`))
                  .map(view),
              ),
            pattern,
          ),
      },
      scripting: {
        executeScript: ({ target, args: [request] }) =>
          unlessRejected(
            "scripting.executeScript",
            () => {
              const tab = tabs.get(target.tabId);
              if (tab !== undefined) {
                tab.scripted = true;
              }
              return tab?.url === undefined || tab.discarded === true
                ? fail(new Error("Cannot access contents of the page."))
                : ok([{ result: page(tab, request) }]);
            },
            { tabId: target.tabId, request },
          ),
      },
      permissions: {
        contains: ({ origins }) =>
          unlessRejected(
            "permissions.contains",
            () => ok(world.access && origins.length === 1 && origins[0] === `${KROGER}/*`),
            origins,
          ),
      },
      action: {
        setBadgeText: ({ text }) =>
          hold("action.setBadgeText", () => {
            world.badge.text = text;
            return ok(undefined);
          }),
        setBadgeBackgroundColor: ({ color }) =>
          hold("action.setBadgeBackgroundColor", () => {
            world.badge.color = color;
            return ok(undefined);
          }),
      },
    };
  };

  const host = (generation: number): Host => ({
    now: () => world.now,
    sleep: (ms) =>
      world.generation === generation
        ? new Promise<void>((resolve, reject) => {
            pending.push({
              api: "sleep",
              detail: ms,
              deliver: () => {
                world.now += ms;
                resolve();
              },
              fail: reject,
            });
          })
        : new Promise<void>(() => undefined),
    online: () => world.online,
    report: (error) => {
      errors.push(error);
    },
  });

  const kill = () => {
    world.alive = false;
    world.hasRead = false;
    world.generation += 1;
    pending.length = 0;
    messageListeners.length = 0;
    alarmListeners.length = 0;
    installedListeners.length = 0;
  };

  const boot = (create: (browser: Browser, host: Host) => void) => {
    if (!world.alive) {
      world.alive = true;
      create(browser(world.generation), host(world.generation));
    }
  };

  const deliver = (index: number) => {
    const [call] = pending.splice(index, 1);
    call?.deliver();
  };

  const message = (payload: unknown, respond: Respond, sender: Sender = POPUP) => {
    const channel = { open: true };
    const answer = (value: unknown) => {
      if (channel.open) {
        respond(value);
      }
    };
    const kept = messageListeners
      .map((listener) => listener(payload, sender, answer))
      .includes(true);
    channel.open = kept;
    return kept;
  };

  const fireAlarm = () => {
    if (!periodic.has("watchdog")) {
      alarms.delete("watchdog");
    }
    for (const listener of alarmListeners) {
      listener({ name: "watchdog" });
    }
  };

  const installed = (reason: "install" | "update") => {
    for (const listener of installedListeners) {
      listener({ reason });
    }
  };

  const forgetBadge = () => {
    world.badge = { text: "", color: "" };
  };

  const reload = () => {
    kill();
    forgetBadge();
    alarms.clear();
    periodic.clear();
  };

  const update = (create: (browser: Browser, host: Host) => void) => {
    reload();
    boot(create);
    installed("update");
  };

  const restart = () => {
    kill();
    forgetBadge();
    const restored = [...tabs.values()];
    tabs.clear();
    for (const tab of restored) {
      tabs.set(world.nextTabId, { ...tab, id: world.nextTabId });
      world.nextTabId += 1;
    }
  };

  const land = () => {
    for (const tab of tabs.values()) {
      const target = URL.parse(tab.url ?? "")?.searchParams.get("redirectUrl");
      if (tab.status === "loading" && target !== null && target !== undefined) {
        tab.url = kroger.signedIn ? `${KROGER}${target}` : undefined;
      } else {
        tab.status = "complete";
      }
    }
  };

  const open = (tab: Omit<FakeTab, "id">) => {
    tabs.set(world.nextTabId, { ...tab, id: world.nextTabId });
    world.nextTabId += 1;
  };

  return {
    world,
    kill,
    boot,
    deliver,
    message,
    fireAlarm,
    installed,
    reload,
    update,
    restart,
    land,
    open,
  };
};

export const flush = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
