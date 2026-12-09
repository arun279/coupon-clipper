import type { NamedTrace } from "../../scripts/trace-format.ts";
import { toWindowId } from "../brands.ts";
import { FakeChrome, POPUP_URL } from "./fake-chrome.ts";
import { traceOf } from "./trace-scenarios.ts";

const WIN = toWindowId(1);
const DST_SEEDS = [101, 202, 303, 404, 505, 606, 707, 808] as const;

const createRng = (seed: number) => {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const pick = <T>(rng: () => number, items: readonly T[]): T => {
  const index = Math.floor(rng() * items.length);
  const chosen = items[index];
  if (chosen === undefined) {
    throw new Error("empty pick list");
  }
  return chosen;
};

const setupSeededSim = (rng: () => number): FakeChrome => {
  const maxInFlight = rng() < 0.5 ? 1 : 2;
  const couponCount = 1 + Math.floor(rng() * 4);
  const sim = new FakeChrome(maxInFlight);
  sim.kroger.coupons = Array.from({ length: couponCount }, (_, i) => ({
    id: `d${String(i + 1)}`,
    addedToCard: false,
    canBeAddedToCard: true,
    specialSavings: [],
  }));
  sim.kroger.clipDelayMs = 40;
  sim.kroger.retryAfter = "60";
  return sim;
};

const clearFaultsAndRecover = async (sim: FakeChrome) => {
  if (!sim.online) {
    sim.online = true;
    sim.recordEvent("GoOnline");
  }
  if (
    sim.kroger.clipMode !== "ok" ||
    sim.kroger.prefMode !== "ok" ||
    sim.kroger.listMode !== "ok"
  ) {
    sim.kroger.clipMode = "ok";
    sim.kroger.prefMode = "ok";
    sim.kroger.listMode = "ok";
    sim.faults.signInOutcome = "coupons";
    sim.recordEvent("KrogerRecovers");
  }
  if (sim.session !== "in") {
    sim.session = "in";
    sim.recordEvent("UserSignsIn");
  }
  sim.faults.failStorageSets = 0;
  sim.faults.failTabRemoves = 0;
  sim.faults.failTabCreates = 0;
  sim.faults.failTabQueries = 0;
  await sim.advance(120_000);
  if (sim.readStored().last?.outcome === "blocked") {
    sim.advanceClock(65_000);
    sim.recordEvent("RetryLockExpires");
  }
};

const injectEnvironmentFault = (
  sim: FakeChrome,
  rng: () => number,
  action: "storageSetFail" | "tabRemoveFail" | "krogerMode" | "closeExtTab" | "offline",
  budget: { faults: number },
) => {
  if (budget.faults <= 0) {
    return;
  }
  if (action === "storageSetFail") {
    budget.faults -= 1;
    sim.faults.failStorageSets = 1;
  } else if (action === "tabRemoveFail") {
    budget.faults -= 1;
    sim.faults.failTabRemoves = 1;
  } else if (
    action === "krogerMode" &&
    sim.kroger.clipMode === "ok" &&
    sim.readStored().run !== null
  ) {
    budget.faults -= 1;
    sim.kroger.clipMode = pick(rng, ["cardFull", "failing", "outdated", "blocked"] as const);
    sim.recordEvent("KrogerChanges");
  } else if (action === "closeExtTab") {
    const ext = [...sim.tabs.values()].find((t) => t.owner === "extension");
    if (ext !== undefined) {
      budget.faults -= 1;
      sim.userCloseTab(ext.id);
    }
  } else if (action === "offline" && sim.online) {
    budget.faults -= 1;
    sim.goOffline();
  }
};

const injectMidRunFault = async (
  sim: FakeChrome,
  rng: () => number,
  budget: { kills: number; faults: number; stopped: boolean },
) => {
  const action = pick(rng, [
    "stop",
    "kill",
    "storageSetFail",
    "tabRemoveFail",
    "krogerMode",
    "closeExtTab",
    "offline",
  ] as const);
  if (action === "stop") {
    if (!budget.stopped && sim.readStored().run !== null) {
      budget.stopped = true;
      sim.recordEvent("PressStop");
      await sim.sendMessage({ type: "stop" }, POPUP_URL);
    }
  } else if (action === "kill") {
    if (budget.kills > 0) {
      budget.kills -= 1;
      sim.killWorker();
      sim.recordEvent("PopupClose");
      sim.recordEvent("PopupOpen");
      await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
    }
  } else {
    injectEnvironmentFault(sim, rng, action, budget);
  }
};

const runSeededDstTrace = async (seed: number): Promise<NamedTrace> => {
  const rng = createRng(seed);
  const sim = setupSeededSim(rng);
  const budget = { kills: 1, faults: 4, stopped: false };
  if (rng() < 0.3 && budget.faults > 0) {
    budget.faults -= 1;
    sim.faults.failStorageGets = 1;
  }
  await sim.worker.startup();
  if (sim.alarms.size > 0) {
    await sim.advance(35_000);
  }
  sim.recordEvent("PopupOpen");
  await sim.sendMessage({ type: "hello" }, POPUP_URL);

  if (rng() < 0.25 && budget.faults > 0) {
    budget.faults -= 1;
    sim.faults.failAlarmCreates = 1;
    sim.recordEvent("PressClip");
    await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL);
  }

  if (rng() < 0.25 && budget.faults > 0) {
    budget.faults -= 1;
    sim.faults.failTabCreates = 2;
  }

  sim.recordEvent("PressClip");
  await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL);
  await sim.advance(55 + Math.floor(rng() * 80));
  await injectMidRunFault(sim, rng, budget);
  await sim.advance(40 + Math.floor(rng() * 60));
  await injectMidRunFault(sim, rng, budget);
  await clearFaultsAndRecover(sim);
  return traceOf(`dst_seed_${String(seed)}`, sim);
};

export const collectDstTraces = async (): Promise<readonly NamedTrace[]> => {
  const traces: NamedTrace[] = [];
  for (const seed of DST_SEEDS) {
    traces.push(await runSeededDstTrace(seed));
  }
  return traces;
};
