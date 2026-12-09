import { at } from "../../src/shape.ts";
import { makeCoupons } from "./fake-kroger.ts";
import {
  expect,
  expectCleanIdle,
  OLD_MARK_URL,
  startGatedRun,
  test,
  USER_KROGER_URL,
} from "./harness.ts";

test.describe("CDP service-worker termination and W-1 recovery", () => {
  test("recovers on CDP worker kill and sweeps only the dead run tab without touching user or old-mark tabs", async ({
    ext,
  }) => {
    const { session, popup, releaseClips } = await startGatedRun(ext, 6, {
      preOpenUrls: [USER_KROGER_URL, OLD_MARK_URL],
    });
    await expect(popup.locator("h1")).toHaveText("Clipping your coupons", { timeout: 10_000 });

    await session.stopServiceWorker();
    releaseClips();

    const reopened = await session.openPopup();
    await expect(reopened.locator("h1")).toHaveText("Clipping stopped before it finished", {
      timeout: 10_000,
    });
    await expectCleanIdle(session, reopened, 1, [USER_KROGER_URL, OLD_MARK_URL]);
  });

  test("preserves refusal outcome when the service worker stops immediately after blocked write-ahead (W-1)", async ({
    ext,
  }) => {
    const secondGate = Promise.withResolvers<void>();
    let startedCount = 0;

    const session = await ext.launch({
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
  });
});
