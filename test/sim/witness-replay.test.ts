import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  missingWitnessOutcomes,
  parseWitnesses,
  type TlcWitness,
  type WitnessEnv,
} from "../../scripts/trace-format.ts";
import { ALARM_NAME } from "../../src/worker.ts";
import { toWindowId } from "../brands.ts";
import { createGate, FakeChrome, POPUP_URL } from "./fake-chrome.ts";

const WIN = toWindowId(1);

const MILESTONE_ACTIONS = new Set([
  "DriverRecord",
  "DriverOpen",
  "DriverKeep",
  "DriverAccess",
  "DriverContext",
  "DriverList",
  "DriverLaunchClip",
  "DriverReceiveClip",
  "DriverTotals",
  "DriverDecide",
  "DriverSettle",
  "ReconcileArm",
  "AlarmSweepAdvance",
]);

const applyEnv = (sim: FakeChrome, env: WitnessEnv) => {
  sim.online = env.online;
  if (env.session === "out") {
    sim.faults.signInOutcome = "login";
  }
  if (env.kroger === "full") {
    sim.kroger.clipMode = "cardFull";
  } else if (env.kroger === "refusing") {
    sim.faults.signInOutcome = "otherKroger";
    sim.kroger.clipMode = "blocked";
  } else if (env.kroger === "failing") {
    sim.kroger.prefMode = "failing";
    sim.kroger.clipMode = "failing";
  } else if (env.kroger === "changed") {
    sim.kroger.prefMode = "outdated";
    sim.kroger.clipMode = "outdated";
  } else if (env.kroger === "noStore") {
    sim.kroger.prefMode = "empty";
  }
};

const replayWitness = async (witness: TlcWitness): Promise<FakeChrome> => {
  const sim = new FakeChrome(1);
  sim.kroger.coupons = Array.from({ length: witness.coupons }, (_, i) => ({
    id: `w${String(i + 1)}`,
    addedToCard: false,
    canBeAddedToCard: true,
    specialSavings: [],
  }));
  sim.kroger.mutateCouponsOnClip = true;
  sim.kroger.clipDelayMs = 20;

  const actions = witness.steps.map((s) => s.action);
  const stopBeforeOpen =
    actions.includes("PressStop") && actions.indexOf("PressStop") < actions.indexOf("DriverOpen");
  const closeBeforeKeep =
    actions.includes("UserClosesTab") &&
    actions.indexOf("UserClosesTab") < actions.indexOf("DriverKeep");
  const killAfterRecord =
    actions.includes("KillWorker") &&
    actions.indexOf("KillWorker") > actions.indexOf("DriverRecord");

  for (const step of witness.steps) {
    applyEnv(sim, step.env);
  }

  await sim.worker.startup();

  if (stopBeforeOpen) {
    const tabGate = createGate();
    sim.faults.tabCreateGate = tabGate.promise;
    await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await sim.sendMessage({ type: "stop" }, POPUP_URL);
    tabGate.release();
    await sim.advance(300);
    return sim;
  }

  if (closeBeforeKeep) {
    sim.faults.dropTabOnNextUpdate = true;
    await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await sim.advance(300);
    return sim;
  }

  if (killAfterRecord) {
    const tabGate = createGate();
    sim.faults.tabCreateGate = tabGate.promise;
    await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    sim.killWorker();
    await sim.advance(90_000);
    return sim;
  }

  const clipTriggers = actions.filter((a) => a === "RetryPress" || a === "PressClip").length;
  for (let i = 0; i < clipTriggers; i += 1) {
    await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL);
    await sim.advance(400);
  }
  return sim;
};

describe("Model -> Code TLC witness replay", () => {
  const raw: unknown = JSON.parse(readFileSync("test/fixtures/tlc-witnesses.json", "utf8"));
  const witnesses = parseWitnesses(raw);

  it("covers all 11 Clipper.tla outcomes with valid TLC witness fixtures", () => {
    expect(witnesses).toBeDefined();
    expect(missingWitnessOutcomes(witnesses ?? [])).toEqual([]);
  });

  for (const witness of witnesses ?? []) {
    it(`replays TLC witness ${witness.name} (${witness.outcome}) against real worker + run`, async () => {
      const sim = await replayWitness(witness);
      sim.assertInvariants();
      const expected = witness.steps[witness.steps.length - 1];
      const stored = sim.readStored();
      const retryLocked =
        stored.last?.outcome === "blocked" &&
        stored.last.retryAt !== null &&
        stored.last.retryAt > sim.now;
      expect(stored.run !== null).toBe(expected?.storedActive);
      expect(stored.run?.stop === true).toBe(expected?.storedStop);
      expect(stored.last?.outcome ?? "none").toBe(expected?.lastOutcome);
      expect(stored.sweep.length > 0).toBe(expected?.sweepNonEmpty);
      expect(stored.resweep.length > 0).toBe(expected?.resweepNonEmpty);
      expect(sim.alarms.has(ALARM_NAME)).toBe(expected?.alarmArmed);
      expect(retryLocked).toBe(expected?.retryLocked);

      const expectedMilestones = [
        ...new Set(witness.steps.map((s) => s.action).filter((a) => MILESTONE_ACTIONS.has(a))),
      ];
      for (const milestone of expectedMilestones) {
        expect(sim.trace).toContain(milestone);
      }
    });
  }
});
