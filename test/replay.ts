import type { Reply, Request } from "../src/kroger.ts";
import { newMark, signinUrl } from "../src/marks.ts";
import { at, isObject } from "../src/shape.ts";
import { parseState } from "../src/state.ts";
import { createWorker } from "../src/worker.ts";
import { type Call, createWorld, type FakeTab, flush, type Kroger } from "./fake-chrome.ts";
import { contextReply, listReply, requestKind } from "./kroger-replies.ts";
import { clipReply, json } from "./replies.ts";

export type State = Record<string, unknown>;

export interface Step {
  action: string;
  changes: State;
}

type Flow = "rp" | "ap" | "d" | "auto" | "crashed";
type Press = "hello" | "clip" | "stop";

interface ModelTab {
  loc: string;
  mark: string;
  owner: string;
  active: boolean;
  frozen: boolean;
}

const KROGER = "https://www.kroger.com";
const DEADLINE_JUMP_MS = 60_000;
const ALWAYS_AUTO = new Set(["action.setBadgeText", "action.setBadgeBackgroundColor", "sleep"]);
const LIVE = new Set([
  ...["arm", "record", "open", "keep", "poll", "access", "context", "list"],
  ...["progress", "clip", "totals", "decide", "close", "settle", "clear"],
]);
const ANSWERS: Record<string, Press> = {
  state: "hello",
  started: "clip",
  joined: "clip",
  ok: "stop",
};

const broken = (message: string): never => {
  throw new Error(message);
};

const text = (value: unknown): string =>
  typeof value === "string" ? value : broken(`expected text, got ${JSON.stringify(value)}`);

const flag = (value: unknown): boolean =>
  typeof value === "boolean" ? value : broken(`expected a flag, got ${JSON.stringify(value)}`);

const count = (value: unknown): number =>
  typeof value === "number" ? value : broken(`expected a number, got ${JSON.stringify(value)}`);

const items = (value: unknown): unknown[] =>
  Array.isArray(value) ? value : broken(`expected a list, got ${JSON.stringify(value)}`);

const modelTab = (state: State, slot: number): ModelTab => {
  const tab = at(state, "tab", String(slot - 1));
  return {
    loc: text(at(tab, "loc")),
    mark: text(at(tab, "mark")),
    owner: text(at(tab, "owner")),
    active: flag(at(tab, "active")),
    frozen: flag(at(tab, "frozen")),
  };
};

const slotsOf = (state: State) => items(state.tab).map((_, index) => index + 1);

const page = (loc: string, mark: string): Pick<FakeTab, "url" | "status"> => {
  switch (loc) {
    case "signin":
      return { url: signinUrl(mark), status: "loading" };
    case "refused":
      return { url: signinUrl(mark), status: "complete" };
    case "connect":
      return { url: `${KROGER}/connect-auth`, status: "loading" };
    case "coupons":
      return { url: `${KROGER}/savings/cl/coupons/#${mark}`, status: "complete" };
    default:
      return { url: undefined, status: "complete" };
  }
};

const coupons = (left: number) =>
  Array.from({ length: left }, (_, index) => ({
    id: String(101 + index),
    addedToCard: false,
    canBeAddedToCard: true,
    specialSavings: [],
    savings: 1,
  }));

const halted = (state: State): Reply | "signedOut" | null => {
  if (state.kroger === "refusing") {
    return json(403, {});
  }
  if (state.session !== "in") {
    return "signedOut";
  }
  if (state.kroger === "failing") {
    return json(500, {});
  }
  return state.kroger === "changed" ? json(200, { data: { modalityPreferences: {} } }) : null;
};

const goodReply = (state: State, request: Request): Reply => {
  switch (requestKind(request)) {
    case "context":
      return state.kroger === "noStore"
        ? json(200, { data: { modalityPreferences: null } })
        : contextReply;
    case "list":
      return listReply(coupons(count(state.left)), false, 10);
    case "totals":
      return listReply([], false, 10);
    case "clip":
      return clipReply("success");
  }
};

const flightReply = (flight: string): Reply | "signedOut" => {
  switch (flight) {
    case "clipped":
      return clipReply("success");
    case "signedOut":
      return "signedOut";
    case "blocked":
      return json(403, {});
    case "failing":
      return json(500, {});
    case "full":
      return json(422, { errors: { code: "TooManyCouponsOnCard" } });
    default:
      return json(200, { data: { modalityPreferences: {} } });
  }
};

const requestOf = (call: Call): Request => {
  const request = at(call.detail, "request");
  const path = at(request, "path");
  return isObject(request) && typeof path === "string"
    ? { path, method: "GET", headers: {}, body: null }
    : broken("executeScript call carries no request");
};

export const createReplay = () => {
  const planned: { reply: Reply } = { reply: json(200, {}) };
  const kroger: Kroger = { signedIn: true, reply: () => planned.reply };
  const fake = createWorld(kroger, () => false);
  const { world } = fake;
  const owners = new Map<Call, Flow>();
  const slots = new Map<number, { id: number; mark: string }>();
  const swept = new Set<string>();
  const inbox: { type: Press; popup: boolean }[] = [];
  const view = { pop: "closed" };
  let clock = world.now;

  const claim = (flow: Flow, autos: readonly string[]) => {
    for (const call of world.pending.filter((pending) => !owners.has(pending))) {
      owners.set(call, ALWAYS_AUTO.has(call.api) || autos.includes(call.api) ? "auto" : flow);
    }
  };

  const settle = async (flow: Flow, autos: readonly string[] = []) => {
    await flush();
    claim(flow, autos);
    const auto = world.pending.find((call) => owners.get(call) === "auto");
    if (auto === undefined) {
      world.now = clock;
      return;
    }
    release(auto);
    await settle(flow, autos);
  };

  const release = (call: Call, error?: Error) => {
    world.pending.splice(world.pending.indexOf(call), 1);
    if (error === undefined) {
      call.deliver();
    } else {
      call.fail(error);
    }
  };

  const waiting = (flow: Flow, api: string) =>
    world.pending.filter((call) => owners.get(call) === flow && call.api === api);

  const one = (flow: Flow, api: string) => {
    const calls = waiting(flow, api);
    const [call] = calls;
    return call !== undefined && calls.length === 1
      ? call
      : broken(
          `expected the worker to wait on one ${api} for ${flow}, found ${String(calls.length)}`,
        );
  };

  const step = async (flow: Flow, api: string, error?: Error, autos: readonly string[] = []) => {
    release(one(flow, api), error);
    await settle(flow, autos);
  };

  const failure = (api: string) => new Error(`${api} failed`);

  const answer = (type: Press) => (value: unknown) => {
    const kind = Object.keys(isObject(value) ? value : {})[0] ?? "";
    if (ANSWERS[kind] === type && view.pop === type) {
      view.pop = "open";
    }
  };

  const dispatch = async (type: Press) => {
    const fromPopup = inbox.findIndex((message) => message.type === type && message.popup);
    const index = fromPopup >= 0 ? fromPopup : inbox.findIndex((message) => message.type === type);
    if (index < 0) {
      broken(`no ${type} press is waiting`);
    }
    inbox.splice(index, 1);
    fake.message(type === "clip" ? { type, windowId: 1 } : { type }, answer(type));
    await settle(type === "clip" ? "d" : "auto", ["storage.set"]);
  };

  const press = (type: Press, popup: boolean) => {
    inbox.push({ type, popup });
    if (popup) {
      view.pop = type;
    }
  };

  const syncTabs = (state: State) => {
    for (const slot of slotsOf(state)) {
      const tab = modelTab(state, slot);
      const entry = slots.get(slot);
      if (tab.loc === "none") {
        if (entry !== undefined) {
          world.tabs.delete(entry.id);
          slots.delete(slot);
        }
        continue;
      }
      const placed = entry ?? { id: world.nextTabId, mark: newMark() };
      if (entry === undefined) {
        world.nextTabId += 1;
        slots.set(slot, placed);
      }
      world.tabs.set(placed.id, {
        id: placed.id,
        ...page(tab.loc, placed.mark),
        active: tab.active,
        frozen: tab.frozen,
        windowId: 1,
        user: tab.owner === "user",
      });
    }
  };

  const lose = () => {
    fake.kill();
    inbox.length = 0;
  };

  const runTab = (state: State) => count(at(state, "d", "tab"));

  const transportFails = (state: State) => {
    const tab = modelTab(state, runTab(state));
    return tab.loc === "none" || tab.frozen || tab.loc !== "coupons" || state.online !== true;
  };

  const answerCall = (call: Call, reply: Reply | "signedOut" | null) => {
    kroger.signedIn = reply !== "signedOut";
    if (reply !== null && reply !== "signedOut") {
      planned.reply = reply;
    }
    release(call, reply === null ? failure("executeScript") : undefined);
    kroger.signedIn = true;
  };

  const exchange = async (reply: Reply | "signedOut" | null) => {
    answerCall(one("d", "scripting.executeScript"), reply);
    await settle("d");
    if (reply === null) {
      await step("d", "tabs.get");
    }
  };

  const read = (pre: State) =>
    exchange(
      transportFails(pre)
        ? null
        : (halted(pre) ?? goodReply(pre, requestOf(one("d", "scripting.executeScript")))),
    );

  const clip = async (pre: State) => {
    const tab = modelTab(pre, runTab(pre));
    const clipped = count(at(pre, "flight", "clipped"));
    const halt = flightReply(text(at(pre, "flight", "halt")));
    const calls = waiting("d", "scripting.executeScript");
    const landed =
      tab.frozen || tab.loc === "none" ? 0 : calls.length - count(at(pre, "flight", "out"));
    calls.forEach((call, index) => {
      answerCall(call, index >= landed ? null : index < clipped ? clipReply("success") : halt);
    });
    await settle("d");
    for (const call of waiting("d", "tabs.get")) {
      release(call);
    }
    await settle("d");
  };

  const spent = (pre: State, post: State) => count(post.faults) > count(pre.faults);

  const open = async (pre: State, post: State) => {
    if (spent(pre, post)) {
      await step("d", "tabs.create", failure("tabs.create"));
      return;
    }
    const before = new Set(world.tabs.keys());
    await step("d", "tabs.create");
    const id = [...world.tabs.keys()].find((key) => !before.has(key)) ?? broken("no tab opened");
    const slot = runTab(post);
    const mark = parseState(world.stored.state).run?.mark ?? broken("opened a tab with no run");
    slots.set(slot, { id, mark });
  };

  const deadline = async () => {
    clock += DEADLINE_JUMP_MS;
    world.now = clock;
    const call = one("d", "tabs.get");
    const tab = world.tabs.get(count(call.detail));
    const status = tab?.status;
    if (tab !== undefined) {
      tab.status = "loading";
    }
    await step("d", "tabs.get");
    if (tab !== undefined && status !== undefined) {
      tab.status = status;
    }
  };

  const unlessSpent = (api: string) => (pre: State, post: State) =>
    step("d", api, spent(pre, post) ? failure(api) : undefined);

  const flowOf = (pre: State, phase: string): Flow => (at(pre, "w", "rp") === phase ? "rp" : "ap");

  const removeAll = async (flow: Flow, error: Error | undefined) => {
    for (const call of waiting(flow, "tabs.remove")) {
      release(call, error);
    }
    await settle(flow);
  };

  const boot = async (pre: State) => {
    fake.boot(createWorker);
    if (pre.start === "install") {
      fake.installed("install");
    }
    await settle("rp", ["alarms.create"]);
  };

  const environment: Record<string, (pre: State, post: State) => void> = {
    Fire: () => undefined,
    PopupOpen: () => {
      press("hello", true);
    },
    PopupClose: () => {
      view.pop = "closed";
    },
    PressClip: () => {
      press("clip", true);
    },
    RetryPress: () => {
      press("clip", true);
    },
    PressOther: () => {
      press("clip", false);
    },
    PressStop: () => {
      press("stop", true);
    },
    NoAnswer: () => {
      view.pop = "noAnswer";
    },
    GoOffline: () => {
      world.online = false;
    },
    GoOnline: () => {
      world.online = true;
    },
    Kill: lose,
    IdleStop: lose,
    ReloadExt: () => {
      fake.reload();
      inbox.length = 0;
      view.pop = "closed";
    },
    DisableExt: () => {
      lose();
      view.pop = "closed";
    },
    BrowserClose: (_, post) => {
      lose();
      view.pop = "closed";
      for (const [slot, entry] of slots) {
        world.tabs.delete(entry.id);
        if (modelTab(post, slot).loc !== "none") {
          slots.set(slot, { ...entry, id: world.nextTabId });
          world.nextTabId += 1;
        }
      }
    },
  };

  const worker: Record<string, (pre: State, post: State) => Promise<void>> = {
    Wake: boot,
    Get: () => step("rp", "storage.get"),
    RArm: () => {
      const [call] = [...waiting("rp", "alarms.create"), ...waiting("rp", "alarms.clear")];
      return call === undefined ? broken("reconcile set no alarm") : step("rp", call.api);
    },
    DeadAwait: (pre) => step(flowOf(pre, "dsettle"), "storage.set"),
    DeadQuery: (pre) => step(flowOf(pre, "dquery"), "tabs.query"),
    DeadRemove: (pre, post) =>
      removeAll(flowOf(pre, "dremove"), spent(pre, post) ? failure("tabs.remove") : undefined),
    OnAlarm: async () => {
      fake.fireAlarm();
      await settle("ap");
    },
    BQuery: async () => {
      await step("ap", "tabs.query");
      for (const mark of parseState(world.stored.state).sweep) {
        swept.add(mark);
      }
    },
    BRemove: (pre, post) => removeAll("ap", spent(pre, post) ? failure("tabs.remove") : undefined),
    AForget: () => step("ap", "storage.set"),
    AClear: () => step("ap", "alarms.clear"),
    HandleHello: () => dispatch("hello"),
    HandleClip: () => dispatch("clip"),
    HandleStop: () => dispatch("stop"),
    DArm: () => step("d", "alarms.create"),
    DRecord: () => step("d", "storage.set"),
    DOpen: open,
    DKeep: unlessSpent("tabs.update"),
    DPoll: unlessSpent("tabs.get"),
    DDeadline: deadline,
    DAccess: unlessSpent("permissions.contains"),
    DContext: read,
    DList: read,
    DTotals: read,
    DClip: clip,
    DProgress: () => step("d", "storage.set"),
    DDecide: () => step("d", "storage.set"),
    DClose: unlessSpent("tabs.remove"),
    DSettle: () => step("d", "storage.set", undefined, ["alarms.clear"]),
    DriverCrash: async () => {
      for (const call of world.pending.filter((pending) => owners.get(pending) === "d")) {
        owners.set(call, "crashed");
      }
      await settle("auto");
    },
  };

  const markCategory = (mark: string, sweep: readonly string[], run: string | undefined) => {
    if (mark === run) {
      return "cur";
    }
    if (sweep.includes(mark)) {
      return swept.has(mark) ? "swp" : "pend";
    }
    return "old";
  };

  const observed = (state: State) => {
    const stored = parseState(world.stored.state);
    const run = stored.run?.mark;
    return {
      run:
        stored.run === null
          ? null
          : { stop: stored.run.stop, out: stored.run.outcome?.outcome ?? "none" },
      last: stored.last?.outcome ?? "none",
      sweep: [...new Set(stored.sweep.map((mark) => (swept.has(mark) ? "swp" : "pend")))].sort(),
      alarm: world.alarms.has("watchdog"),
      pop: view.pop,
      driving: world.pending.some((call) => owners.get(call) === "d"),
      tabs: slotsOf(state).map((slot) => {
        const entry = slots.get(slot);
        const tab = entry === undefined ? undefined : world.tabs.get(entry.id);
        return entry === undefined || tab === undefined
          ? null
          : {
              owner: tab.user ? "user" : "ext",
              mark: markCategory(entry.mark, stored.sweep, run),
              active: tab.active,
              frozen: tab.frozen,
            };
      }),
    };
  };

  const expected = (state: State) => {
    const srun = state.srun;
    const nothingToClose =
      at(state, "w", "ap") === "bremove" && items(at(state, "w", "snap")).length === 0;
    const settledMark = (mark: unknown) => (nothingToClose && mark === "swp" ? "old" : mark);
    return {
      run: at(srun, "on") === true ? { stop: at(srun, "stop"), out: at(srun, "out") } : null,
      last: state.last,
      sweep: items(state.sweep)
        .map(text)
        .filter((mark) => settledMark(mark) !== "old")
        .sort(),
      alarm: state.alarm,
      pop: state.pop,
      driving: LIVE.has(text(at(state, "d", "phase"))),
      tabs: slotsOf(state).map((slot) => {
        const tab = modelTab(state, slot);
        return tab.loc === "none"
          ? null
          : {
              owner: tab.owner,
              mark: settledMark(tab.mark),
              active: tab.active,
              frozen: tab.frozen,
            };
      }),
    };
  };

  const apply = async (action: string, pre: State, post: State) => {
    const handle = worker[action];
    if (handle !== undefined) {
      await handle(pre, post);
      return;
    }
    environment[action]?.(pre, post);
    syncTabs(post);
    await settle("auto");
  };

  return { apply, observed, expected, errors: world.errors };
};
