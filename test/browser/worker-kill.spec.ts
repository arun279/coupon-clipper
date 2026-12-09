import { expect, test } from "@playwright/test";
import { at } from "../../src/shape.ts";
import { makeCoupons } from "./fake-kroger.ts";
import { deferred, expectCleanIdle, launchExtension, startGatedRun } from "./harness.ts";

test.describe("CDP service-worker termination and W-1 recovery", () => {
  test("recovers cleanly when the MV3 service worker is terminated mid-run over CDP", async () => {
    const { session, popup, releaseClips } = await startGatedRun(6);
    try {
      await expect(popup.locator("h1")).toHaveText("Clipping your coupons", { timeout: 10_000 });

      await session.stopServiceWorker();
      releaseClips();

      const reopened = await session.openPopup();
      await expect(reopened.locator("h1")).toHaveText("Clipping stopped before it finished", {
        timeout: 10_000,
      });
      await expectCleanIdle(session, reopened, 1);
    } finally {
      releaseClips();
      await session.close();
    }
  });

  test("preserves refusal outcome when the service worker stops immediately after blocked write-ahead (W-1)", async () => {
    const secondGate = deferred();
    let startedCount = 0;

    const session = await launchExtension({
      coupons: makeCoupons(4),
      clipStatus: "blocked",
      retryAfter: "60",
      onClipStart: () => {
        startedCount += 1;
        if (startedCount >= 2) {
          session.kroger.scenario.clipGate = secondGate.promise;
        }
      },
    });

    try {
      const popup = await session.openPopup();
      await popup.getByRole("button", { name: "Clip all coupons" }).click();

      await expect
        .poll(
          async () => {
            const snap = await session.readSnapshot(popup);
            return at(snap.rawState, "run", "outcome", "outcome") ?? null;
          },
          { timeout: 10_000 },
        )
        .toBe("blocked");

      await session.stopServiceWorker();
      secondGate.resolve();

      const reopened = await session.openPopup();
      await expect(reopened.locator("h1")).toHaveText("Kroger paused clipping", {
        timeout: 10_000,
      });
      await expect(reopened.getByRole("button", { name: "Try again" })).toBeDisabled();
      await expectCleanIdle(session, reopened, 1);
    } finally {
      secondGate.resolve();
      await session.close();
    }
  });
});
