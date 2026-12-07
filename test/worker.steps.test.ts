import { describe, expect, it, vi } from "vitest";
import { newMark } from "../src/marks.ts";
import { parseAnswer } from "../src/messages.ts";
import { parseState, type Stored } from "../src/state.ts";
import { createWorker } from "../src/worker.ts";
import { type Call, createWorld, flush, type Kroger } from "./fake-chrome.ts";
import { contextReply, listReply, requestKind } from "./kroger-replies.ts";
import { clipReply } from "./replies.ts";

vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

const KROGER = "https://www.kroger.com";

const kroger: Kroger = {
  signedIn: true,
  reply: (request) => {
    switch (requestKind(request)) {
      case "context":
        return contextReply;
      case "list":
      case "totals":
        return listReply([], false, 0);
      case "clip":
        return clipReply("success");
    }
  },
};

const begin = (sweep: readonly string[] = []) => {
  const rejected = new Set<string>();
  const fake = createWorld(kroger, (api) => rejected.has(api));
  const { world } = fake;
  const delivered: string[] = [];
  world.stored.state = { schema: 1, run: null, last: null, sweep: [...sweep] } satisfies Stored;
  for (const mark of sweep) {
    fake.open({
      url: `${KROGER}/savings/cl/coupons/#${mark}`,
      status: "complete",
      active: false,
      frozen: false,
      windowId: 1,
      user: false,
    });
  }

  const press = (type: "clip" | "hello") => {
    fake.boot(createWorker);
    const kinds: unknown[] = [];
    fake.message(type === "clip" ? { type, windowId: 1 } : { type }, (answer) => {
      kinds.push(parseAnswer(answer)?.kind);
    });
    return kinds;
  };

  const deliver = async (call: Call) => {
    fake.land();
    delivered.push(call.api);
    fake.deliver(world.pending.indexOf(call));
    await flush();
  };

  const drain = async (held: (call: Call) => boolean = () => false) => {
    for (let call = world.pending.find((pending) => !held(pending)); call !== undefined; ) {
      await deliver(call);
      call = world.pending.find((pending) => !held(pending));
    }
  };

  const alarm = async (held?: (call: Call) => boolean) => {
    expect(world.alarms.has("watchdog")).toBe(true);
    fake.boot(createWorker);
    fake.fireAlarm();
    await flush();
    await drain(held);
  };

  const pendingCall = (name: string, detail?: unknown) => {
    const found = world.pending.find(
      (pending) => pending.api === name && (detail === undefined || pending.detail === detail),
    );
    if (found === undefined) {
      throw new Error(`no pending ${name}`);
    }
    return found;
  };

  const ourTabs = () => [...world.tabs.values()].filter(({ user }) => !user);

  const sweepsEverything = async () => {
    await alarm();
    expect(ourTabs()).toEqual([]);
    expect([...world.alarms]).toEqual([]);
  };
  const stored = () => parseState(world.stored.state);

  fake.boot(createWorker);
  return {
    fake,
    world,
    rejected,
    delivered,
    press,
    deliver,
    drain,
    alarm,
    pendingCall,
    ourTabs,
    sweepsEverything,
    stored,
  };
};

const callsTo = (name: string) => (call: Call) => call.api === name;

describe("worker, step by step", () => {
  it("ends as tab closed when the user closes the run's tab while it waits for the page", async () => {
    const steps = begin();
    steps.press("clip");
    await steps.drain(callsTo("tabs.get"));
    const [tab] = steps.ourTabs();
    steps.world.tabs.delete(tab?.id ?? 0);
    await steps.drain();
    expect(steps.stored().last?.outcome).toBe("tabClosed");
  });

  it("keeps a mark whose tab failed to close and clears it at the first firing that closes it", async () => {
    const mark = newMark();
    const steps = begin([mark]);
    await steps.drain();
    steps.rejected.add("tabs.remove");
    await steps.alarm();
    expect(steps.stored().sweep).toEqual([mark]);
    expect(steps.ourTabs()).toHaveLength(1);
    steps.rejected.clear();
    await steps.sweepsEverything();
    expect(steps.stored().sweep).toEqual([]);
  });

  it("answers a second press during the first run's start with joined, and starts one run", async () => {
    const steps = begin();
    const first = steps.press("clip");
    const second = steps.press("clip");
    await steps.drain();
    expect(first).toEqual(["started"]);
    expect(second).toEqual(["joined"]);
    const marks = steps.world.writes.flatMap((write) => parseState(write).run?.mark ?? []);
    expect(new Set(marks).size).toBe(1);
  });

  it("starts a new run for a press that arrives while the last one is being written off", async () => {
    const steps = begin();
    steps.press("clip");
    await steps.drain(
      (call) => call.api === "storage.set" && parseState(call.detail).last !== null,
    );
    const second = steps.press("clip");
    await steps.drain();
    expect(second).toEqual(["started"]);
    expect(steps.stored().last?.outcome).toBe("nothingToClip");
  });

  it("lets a press go ahead once the watchdog gives up on a run that never got recorded", async () => {
    const steps = begin();
    steps.press("clip");
    await steps.drain(callsTo("alarms.create"));
    const second = steps.press("clip");
    for (let firing = 0; firing < 3; firing += 1) {
      await steps.alarm(callsTo("alarms.create"));
    }
    await steps.drain();
    expect(second).toEqual(["started"]);
    expect(steps.world.errors).toEqual([]);
    expect(steps.stored().last?.outcome).toBe("nothingToClip");
  });

  it("keeps a pending sweep and queues nothing new when it gives up on an unrecorded run", async () => {
    const old = newMark();
    const steps = begin([old]);
    await steps.drain();
    steps.rejected.add("tabs.remove");
    steps.press("clip");
    await steps.drain(callsTo("alarms.create"));
    for (let firing = 0; firing < 3; firing += 1) {
      await steps.alarm(callsTo("alarms.create"));
    }
    expect(steps.world.alarms.has("watchdog")).toBe(true);
    steps.rejected.clear();
    await steps.drain();
    expect(steps.stored().sweep).toEqual([old]);
    await steps.sweepsEverything();
  });

  it("sweeps a tab that opens after the watchdog gave up on its run, and then goes quiet", async () => {
    const steps = begin();
    steps.press("clip");
    await steps.drain(callsTo("tabs.create"));
    for (let firing = 0; firing < 4; firing += 1) {
      await steps.alarm(callsTo("tabs.create"));
    }
    expect(steps.stored().sweep).toEqual([]);
    expect([...steps.world.alarms]).toEqual([]);
    await steps.deliver(steps.pendingCall("tabs.create"));
    const queued = steps.pendingCall("storage.set");
    await steps.drain((call) => call === queued);
    expect(steps.world.alarms.has("watchdog")).toBe(true);
    await steps.alarm((call) => call === queued);
    await steps.drain();
    expect(steps.ourTabs()).toEqual([]);
    expect(steps.stored().sweep).toEqual([]);
    expect([...steps.world.alarms]).toEqual([]);
    expect(steps.delivered).not.toContain("tabs.update");
  });

  it("keeps the watchdog while a run is live, even after a sweep empties the list", async () => {
    const steps = begin([newMark()]);
    await steps.drain();
    steps.press("clip");
    await steps.drain(callsTo("tabs.create"));
    await steps.alarm(callsTo("tabs.create"));
    expect(steps.stored().sweep).toEqual([]);
    expect(steps.world.alarms.has("watchdog")).toBe(true);
  });

  it("keeps a mark a run adds while a sweep is closing other tabs", async () => {
    const old = newMark();
    const steps = begin([old]);
    await steps.drain();
    const [oldTab] = steps.ourTabs();
    steps.press("clip");
    await steps.drain(callsTo("tabs.remove"));
    await steps.alarm(callsTo("tabs.remove"));
    const runTab = steps.ourTabs().find(({ id }) => id !== oldTab?.id);
    const closingRun = steps.pendingCall("tabs.remove", runTab?.id);
    const closingOld = steps.pendingCall("tabs.remove", oldTab?.id);
    steps.rejected.add("tabs.remove");
    await steps.deliver(closingRun);
    await steps.drain((call) => call === closingOld);
    steps.rejected.clear();
    await steps.drain();
    const { sweep } = steps.stored();
    expect(sweep).toHaveLength(1);
    expect(sweep).not.toContain(old);
    await steps.sweepsEverything();
  });
});
