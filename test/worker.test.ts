import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { Reply, Request } from "../src/kroger.ts";
import { newMark } from "../src/marks.ts";
import { parseAnswer, parseMessage } from "../src/messages.ts";
import { at } from "../src/shape.ts";
import { badge, parseState, type Stored } from "../src/state.ts";
import { createWorker } from "../src/worker.ts";
import { type Draw, draws } from "./draws.ts";
import { type Call, createWorld, flush, type Kroger, POPUP } from "./fake-chrome.ts";
import { contextReply, couponArb, listReply, requestKind } from "./kroger-replies.ts";
import { clipReply } from "./replies.ts";

vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

const crashable = new Set([
  "tabs.create",
  "tabs.update",
  "tabs.get",
  "permissions.contains",
  "scripting.executeScript",
  "sleep",
]);

const KROGER = "https://www.kroger.com";
const ALARM_PERIOD_MS = 30_000;

interface Press {
  type: "hello" | "clip" | "stop";
  generation: number;
  answers: unknown[];
  storedRunAtAnswer: boolean[];
}

const fakeKroger = (draw: Draw) => {
  const coupons = draw(fc.uniqueArray(couponArb, { selector: ({ id }) => id, maxLength: 6 }));
  const card = new Set<string>(
    coupons.filter(({ addedToCard }) => addedToCard).map(({ id }) => id),
  );
  const accepted: string[] = [];
  const cardTotal = () =>
    coupons.filter(({ id }) => card.has(id)).reduce((sum, { savings }) => sum + savings, 0);
  const listed = () => coupons.map((coupon) => ({ ...coupon, addedToCard: card.has(coupon.id) }));
  const clip = (request: Request): Reply => {
    const body: unknown = JSON.parse(request.body ?? "null");
    const id = typeof body === "object" && body !== null && "couponId" in body ? body.couponId : "";
    if (typeof id === "string") {
      card.add(id);
      accepted.push(id);
    }
    return clipReply("success");
  };
  const kroger: Kroger = {
    signedIn: draw(fc.oneof({ weight: 4, arbitrary: fc.constant(true) }, fc.constant(false))),
    reply: (request) => {
      switch (requestKind(request)) {
        case "context":
          return contextReply;
        case "list":
          return listReply(listed(), false, cardTotal());
        case "totals":
          return listReply([], false, cardTotal());
        case "clip":
          return clip(request);
      }
    },
  };
  return { kroger, accepted, cardTotal };
};

const routine = ["deliver", "clip", "land", "hello", "alarm", "visit", "stranger"] as const;
const disruptive = ["stop", "close", "weather", "restart", "update", "hang", "discard"] as const;
type Action = (typeof routine)[number] | (typeof disruptive)[number];

const createSimulation = (draw: Draw) => {
  const { kroger, accepted, cardTotal } = fakeKroger(draw);
  const odds = draw(fc.constantFrom(0, 15, 200));
  const settings = { calm: false };
  const rejected = new Set<string>();
  const rejects = (api: string) => {
    const rejecting =
      !settings.calm &&
      odds > 0 &&
      api !== "storage.set" &&
      draw(fc.integer({ min: 0, max: odds })) === 0;
    if (rejecting) {
      rejected.add(api);
    }
    return rejecting;
  };
  const fake = createWorld(kroger, rejects);
  const { world } = fake;
  const presses: Press[] = [];
  const hung = new Set<Call | undefined>();
  const armedWhileIdle: Stored[] = [];
  const counts = { strangersAnswered: 0, strandedRuns: 0 };

  const boot = () => {
    fake.boot(createWorker);
  };

  const deliver = (always: boolean) => {
    const ready = world.pending.filter((pending) => !hung.has(pending));
    const chosen = always
      ? ready[draw(fc.nat({ max: Math.max(0, ready.length - 1) }))]
      : draw(fc.constantFrom(undefined, ...ready));
    if (chosen !== undefined) {
      fake.deliver(world.pending.indexOf(chosen));
    }
    return chosen !== undefined;
  };

  const press = (type: Press["type"]) => {
    boot();
    const sent: Press = { type, generation: world.generation, answers: [], storedRunAtAnswer: [] };
    presses.push(sent);
    const payload = type === "clip" ? { type, windowId: draw(fc.constantFrom(1, 2, 3)) } : { type };
    fake.message(payload, (answer) => {
      sent.answers.push(answer);
      sent.storedRunAtAnswer.push(parseState(world.stored.state).run !== null);
    });
  };

  const stranger = () => {
    boot();
    const payload = draw(fc.oneof(fc.anything(), fc.constant({ type: "clip", windowId: 1 })));
    const sender = draw(
      fc.constantFrom(POPUP, { ...POPUP, url: `${KROGER}/` }, { id: "other", url: POPUP.url }, {}),
    );
    const foreign = sender !== POPUP || parseMessage(payload) === undefined;
    const listened = fake.message(
      payload,
      () => {
        counts.strangersAnswered += foreign ? 1 : 0;
      },
      sender,
    );
    counts.strangersAnswered += listened && foreign ? 1 : 0;
  };

  const visit = () => {
    const ours = [...world.tabs.values()].filter(({ user }) => !user);
    const copied = draw(fc.constantFrom(undefined, ...ours));
    const elsewhere = draw(
      fc.constantFrom(
        `${KROGER}/savings/cl/coupons/`,
        `${KROGER}/savings/cl/coupons/#${newMark()}`,
      ),
    );
    fake.open({
      url: copied?.url ?? elsewhere,
      status: "complete",
      active: copied !== undefined,
      frozen: false,
      windowId: 1,
      user: true,
    });
  };

  const land = () => {
    for (const tab of world.tabs.values()) {
      const target = URL.parse(tab.url ?? "")?.searchParams.get("redirectUrl");
      if (tab.status === "loading" && target !== null && target !== undefined) {
        tab.url = kroger.signedIn ? `${KROGER}${target}` : undefined;
      } else {
        tab.status = "complete";
      }
    }
  };

  const discard = (scriptedOnly: boolean) => {
    const unkept = [...world.tabs.values()].filter(
      ({ status, active, keep, scripted }) =>
        status === "complete" && !active && keep !== true && (scripted === true || !scriptedOnly),
    );
    const tab = draw(fc.constantFrom(undefined, ...unkept));
    if (tab !== undefined) {
      tab.discarded = true;
    }
  };

  const alarm = () => {
    if (world.alarms.has("watchdog")) {
      world.now += ALARM_PERIOD_MS;
      boot();
      fake.fireAlarm();
    }
  };

  const noteIdle = () => {
    const state = parseState(world.stored.state);
    const idle = world.hasRead && world.pending.length === 0;
    if (idle && world.alarms.size > 0 && state.run === null && state.sweep.length === 0) {
      armedWhileIdle.push(state);
    }
  };

  const actions: Record<Action, () => void> = {
    deliver: () => {
      deliver(false);
    },
    clip: () => {
      press("clip");
    },
    stop: () => {
      press("stop");
    },
    hello: () => {
      press("hello");
    },
    land,
    alarm,
    visit,
    stranger,
    hang: () => {
      hung.add(
        draw(fc.constantFrom(undefined, ...world.pending.filter(({ api }) => crashable.has(api)))),
      );
    },
    close: () => {
      world.tabs.delete(draw(fc.constantFrom(...world.tabs.keys(), 0)));
    },
    restart: () => {
      fake.restart();
    },
    update: () => {
      fake.update(createWorker);
    },
    discard: () => {
      discard(false);
    },
    weather: () => {
      world.online = draw(fc.boolean());
      world.access = draw(fc.boolean());
      kroger.signedIn = draw(fc.boolean());
      world.windows.delete(draw(fc.constantFrom(1, 2)));
    },
  };

  const settle = async () => {
    for (let round = 0; round < 2000; round += 1) {
      land();
      if (draw(fc.nat({ max: 20 })) === 0) {
        discard(true);
      }
      if (!deliver(true)) {
        if (!world.alarms.has("watchdog")) {
          return;
        }
        alarm();
      }
      await flush();
      noteIdle();
    }
  };

  const calmDown = async () => {
    settings.calm = true;
    world.online = true;
    await settle();
    if (parseState(world.stored.state).run !== null && !world.alarms.has("watchdog")) {
      counts.strandedRuns += 1;
      boot();
      await settle();
    }
  };

  const runOnce = async () => {
    const before = accepted.length;
    press("clip");
    await flush();
    await settle();
    return {
      press: presses.at(-1),
      result: parseState(world.stored.state).last,
      accepted: accepted.length - before,
    };
  };

  const welcome = () => {
    world.access = true;
    kroger.signedIn = true;
    world.windows.add(1);
  };

  const clipTwice = async () => {
    welcome();
    const first = await runOnce();
    const second = await runOnce();
    return { first, second, cardTotal: cardTotal() };
  };

  const isClipCall = ({ api, detail }: Call) =>
    api === "scripting.executeScript" &&
    String(at(detail, "request", "path")).includes("clip-unclip");

  const stopMidway = async () => {
    welcome();
    press("clip");
    await flush();
    const steps = draw(fc.nat({ max: 40 }));
    for (let step = 0; step < steps; step += 1) {
      land();
      deliver(true);
      await flush();
    }
    const live = parseState(world.stored.state).run !== null;
    press("stop");
    await flush();
    const atStop = {
      accepted: accepted.length,
      inFlight: world.pending.filter(isClipCall).length,
      record: parseState(world.stored.state).run,
    };
    await settle();
    return { live, stop: presses.at(-1), ...atStop, after: accepted.length };
  };

  const showResult = async () => {
    welcome();
    await runOnce();
    press("hello");
    await flush();
    await settle();
    return parseState(world.stored.state).last;
  };

  return {
    fake,
    world,
    presses,
    accepted,
    hung,
    armedWhileIdle,
    counts,
    rejected,
    actions,
    boot,
    deliver,
    land,
    alarm,
    noteIdle,
    calmDown,
    clipTwice,
    stopMidway,
    showResult,
  };
};

const simulate = async (draw: Draw) => {
  const simulation = createSimulation(draw);
  const { fake, actions } = simulation;
  const killOdds = draw(fc.constantFrom(0, 0, 100, 1000));
  const steps = draw(fc.integer({ min: 0, max: 150 }));
  const killAt = draw(fc.option(fc.integer({ min: 0, max: steps }), { nil: -1 }));
  const choices = fc.oneof(
    { weight: 30, arbitrary: fc.constant<Action>("deliver") },
    { weight: 3, arbitrary: fc.constant<Action>("clip") },
    { weight: 2, arbitrary: fc.constant<Action>("land") },
    ...routine.slice(3).map((name) => ({ weight: 1, arbitrary: fc.constant<Action>(name) })),
    ...draw(fc.subarray([...disruptive])).map((name) => ({
      weight: 1,
      arbitrary: fc.constant<Action>(name),
    })),
  );
  const killNow = (step: number) =>
    step === killAt || (killOdds > 0 && draw(fc.integer({ min: 0, max: killOdds })) === 0);

  simulation.boot();
  fake.installed("install");
  await flush();
  for (let step = 0; step < steps; step += 1) {
    actions[draw(choices)]();
    await flush();
    simulation.noteIdle();
    if (killNow(step)) {
      fake.kill();
    }
  }

  await simulation.calmDown();
  return simulation;
};

type Simulation = Awaited<ReturnType<typeof simulate>>;

const simulations = async (check: (simulation: Simulation) => Promise<void> | void) => {
  await fc.assert(
    fc.asyncProperty(draws, async (draw) => {
      await check(await simulate(draw));
    }),
    { endOnFailure: true },
  );
};

const runsOf = (writes: readonly unknown[]) =>
  writes.map((write) => parseState(write).run?.mark ?? null);

const settled = (writes: readonly unknown[]) =>
  writes.flatMap((write, index) => {
    const before = index === 0 ? null : parseState(writes[index - 1]);
    const after = parseState(write);
    return before !== null && before.run !== null && after.run === null && after.last !== null
      ? [after.last]
      : [];
  });

const finalState = ({ world }: Simulation): Stored => parseState(world.stored.state);

const answerKinds = { hello: ["state"], stop: ["ok"], clip: ["started", "joined"] };

describe("worker", () => {
  it("never closes a tab the user opened and ignores anything but its own popup's messages", async () => {
    await simulations(({ world, counts }) => {
      expect(world.closedUserTabs).toEqual([]);
      expect(counts.strangersAnswered).toBe(0);
    });
  });

  it("leaves no run, marked tab, alarm or pending call behind, even when killed after any call", async () => {
    await simulations((simulation) => {
      const { world, counts, rejected } = simulation;
      expect(counts.strandedRuns === 0 || rejected.has("alarms.create")).toBe(true);
      expect(world.errors).toEqual([]);
      expect(world.pending.filter((call) => !simulation.hung.has(call))).toEqual([]);
      expect(finalState(simulation).run).toBeNull();
      expect([...world.alarms]).toEqual([]);
      expect(simulation.armedWhileIdle).toEqual([]);
      expect(
        [...world.tabs.values()].filter(({ url, user }) => !user && url !== undefined),
      ).toEqual([]);
    });
  });

  it("writes only readable state, one run at a time, and keeps the badge in step", async () => {
    await simulations((simulation) => {
      const { world } = simulation;
      for (const write of world.writes) {
        expect(parseState(write)).toEqual(write);
      }
      const runs = runsOf(world.writes);
      runs.forEach((mark, index) => {
        const before = runs[index - 1] ?? null;
        expect(mark === null || before === null || before === mark).toBe(true);
      });
      const expected = badge(finalState(simulation));
      expect(world.badge.text).toBe(expected.text);
      if (expected.text !== "") {
        expect(world.badge.color).toBe(expected.color);
      }
    });
  });

  it("never reports more clips than Kroger accepted", async () => {
    await simulations(({ world, accepted }) => {
      const reported = settled(world.writes).reduce((sum, { clipped }) => sum + clipped, 0);
      expect(reported).toBeLessThanOrEqual(accepted.length);
    });
  });

  it("times the time-left estimate from the first progress write, not from the record", async () => {
    await simulations(({ world }) => {
      const firstProgress = new Map<string, number>();
      world.writes.forEach((write, index) => {
        const { run } = parseState(write);
        if (run?.progress != null) {
          const since = firstProgress.get(run.mark) ?? world.issuedAt[index];
          firstProgress.set(run.mark, since ?? Number.NaN);
          expect(run.startedAt).toBe(since);
        }
      });
    });
  });

  it("answers each press at most once, and a clip only once its run is stored", async () => {
    await simulations(({ world, presses }) => {
      for (const sent of presses) {
        const kinds = sent.answers.map((answer) => parseAnswer(answer)?.kind);
        expect(kinds.length).toBeLessThanOrEqual(1);
        expect(answerKinds[sent.type]).toEqual(expect.arrayContaining(kinds));
        if (sent.type === "clip") {
          expect(sent.storedRunAtAnswer).not.toContain(false);
        } else if (sent.generation === world.generation) {
          expect(kinds).toHaveLength(1);
        }
      }
    });
  });

  it("clips every coupon it can once things calm down, and then finds nothing left to clip", async () => {
    await simulations(async (simulation) => {
      const { first, second, cardTotal } = await simulation.clipTwice();
      for (const run of [first, second]) {
        expect(run.press?.answers.map((answer) => parseAnswer(answer)?.kind)).toEqual(["started"]);
      }
      expect(first.result?.outcome).toMatch(/^(done|nothingToClip)$/);
      expect(first.result?.clipped).toBe(first.accepted);
      expect(first.result?.done).toBe(first.result?.total);
      expect(second.result?.outcome).toBe("nothingToClip");
      expect(second.accepted).toBe(0);
      expect(second.result?.cardTotal).toBe(cardTotal);
      expect(simulation.world.alarms.size).toBe(0);
    });
  });

  it("starts no new clip once Stop is answered and marks the stored run stopped", async () => {
    await simulations(async (simulation) => {
      const { live, stop, accepted, inFlight, record, after } = await simulation.stopMidway();
      expect(stop?.answers.map((answer) => parseAnswer(answer)?.kind)).toEqual(["ok"]);
      expect(after - accepted).toBeLessThanOrEqual(inFlight);
      if (live && record !== null) {
        expect(record.stop).toBe(true);
      }
      expect(simulation.world.alarms.size).toBe(0);
    });
  });

  it("marks the last result seen once the popup has asked for it, which clears the badge", async () => {
    await simulations(async (simulation) => {
      const last = await simulation.showResult();
      expect(last?.seen).toBe(true);
      expect(simulation.world.badge.text).toBe("");
    });
  });
});
