import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { toWindowId } from "../brands.ts";
import { FakeChrome, POPUP_URL } from "./fake-chrome.ts";

const WIN = toWindowId(1);

type SimCommand =
  | { readonly kind: "clip" }
  | { readonly kind: "stop" }
  | { readonly kind: "hello" }
  | { readonly kind: "advance"; readonly ms: number }
  | { readonly kind: "catchUpAlarm" }
  | { readonly kind: "killWorker" }
  | { readonly kind: "closeExtTab" }
  | { readonly kind: "storageFault" }
  | { readonly kind: "setMode"; readonly mode: FakeChrome["kroger"]["clipMode"] };

const commandArb: fc.Arbitrary<SimCommand> = fc.oneof(
  fc.constant<SimCommand>({ kind: "clip" }),
  fc.constant<SimCommand>({ kind: "stop" }),
  fc.constant<SimCommand>({ kind: "hello" }),
  fc.constantFrom(50, 500, 30_000).map((ms): SimCommand => ({ kind: "advance", ms })),
  fc.constant<SimCommand>({ kind: "catchUpAlarm" }),
  fc.constant<SimCommand>({ kind: "killWorker" }),
  fc.constant<SimCommand>({ kind: "closeExtTab" }),
  fc.constant<SimCommand>({ kind: "storageFault" }),
  fc
    .constantFrom<FakeChrome["kroger"]["clipMode"]>(
      "ok",
      "alreadyClipped",
      "unavailable",
      "refused",
      "cardFull",
      "blocked",
      "failing",
      "signedOut",
      "outdated",
    )
    .map((mode): SimCommand => ({ kind: "setMode", mode })),
);

const runCommand = async (sim: FakeChrome, cmd: SimCommand) => {
  switch (cmd.kind) {
    case "clip":
      void sim.worker.onMessage({ type: "clip", windowId: WIN }, POPUP_URL);
      await sim.flushMicrotasks();
      break;
    case "stop":
      await sim.worker.onMessage({ type: "stop" }, POPUP_URL);
      await sim.flushMicrotasks();
      break;
    case "hello":
      await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
      await sim.flushMicrotasks();
      break;
    case "advance":
      await sim.advance(cmd.ms);
      break;
    case "catchUpAlarm":
      sim.advanceClock(1_000);
      await sim.fireAlarmNow();
      break;
    case "killWorker":
      sim.killWorker();
      break;
    case "closeExtTab": {
      const extTab = [...sim.tabs.values()].find((t) => t.owner === "extension");
      if (extTab !== undefined) {
        sim.userCloseTab(extTab.id);
      }
      await sim.flushMicrotasks();
      break;
    }
    case "storageFault":
      sim.faults.failStorageSets = 1;
      break;
    case "setMode":
      sim.kroger.clipMode = cmd.mode;
      break;
  }
  sim.assertInvariants();
};

describe("deterministic simulation testing (DST)", () => {
  it("preserves all safety invariants and settles cleanly across random orderings of kills, faults, alarms, and Kroger modes", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(commandArb, { minLength: 1, maxLength: 18 }), async (commands) => {
        const sim = new FakeChrome(2);
        sim.kroger.clipDelayMs = 20;
        const userTab = sim.addUserTab("https://www.kroger.com/savings/cl/coupons/", true);
        await sim.worker.startup();

        for (const cmd of commands) {
          await runCommand(sim, cmd);
        }

        sim.faults.failStorageSets = 0;
        sim.faults.failStorageGets = 0;
        sim.kroger.clipMode = "ok";
        await sim.advance(180_000);
        await sim.worker.onMessage({ type: "hello" }, POPUP_URL);
        await sim.advance(90_000);

        sim.assertInvariants();
        expect(sim.tabs.has(userTab)).toBe(true);
        expect(sim.readStored().run).toBeNull();
        expect(sim.readStored().sweep).toEqual([]);
        expect(sim.readStored().resweep).toEqual([]);
        expect(sim.alarms.size).toBe(0);
        expect(sim.listenerCount).toBe(0);
        expect([...sim.tabs.values()].filter((t) => t.owner === "extension")).toEqual([]);
      }),
      { numRuns: 100 },
    );
  });

  it("leaks zero tabs, alarms, or listeners across 20 sequential runs", async () => {
    const sim = new FakeChrome(4);
    const userTab = sim.addUserTab("https://www.kroger.com/savings/cl/coupons/", true);
    for (let i = 0; i < 20; i += 1) {
      expect(await sim.sendMessage({ type: "clip", windowId: WIN }, POPUP_URL)).toEqual({
        started: true,
      });
      await sim.advance(300);
      expect(sim.readStored().run).toBeNull();
      expect(sim.readStored().last?.outcome).toBe("done");
    }
    expect([...sim.tabs.keys()]).toEqual([userTab]);
    expect(sim.alarms.size).toBe(0);
    expect(sim.listenerCount).toBe(0);
    sim.assertInvariants();
  });
});
