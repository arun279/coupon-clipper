import { mkdirSync, writeFileSync } from "node:fs";
import { BROWSER_HEAP_GROWTH_LIMIT, WORST_CASE_STATE_LIMIT } from "../../scripts/thresholds.ts";
import { makeCoupons } from "./fake-kroger.ts";
import { expect, expectCleanIdle, test } from "./harness.ts";

const WARMUP_RUNS = 10;
const MEASURED_RUNS = 20;
const COUPONS_PER_RUN = 40;

test.describe("post-warmup resource leak and heap-growth verification", () => {
  test("releases all tabs, alarms, and bounded storage/JS heap across 20 measured runs", async ({
    ext,
  }) => {
    const session = await ext.launch({
      coupons: makeCoupons(COUPONS_PER_RUN),
      clipDelayMs: 0,
      listSavingsTotal: 20.0,
      cardSavingsTotal: 25.0,
    });
    const popup = await session.openPopup();
    await expect(popup.locator("h1")).toHaveText("Clip all your Kroger coupons");

    let initialWorkerTargetId = "";
    let baselineWorkerHeap = 0;
    let baselinePopupHeap = 0;
    let maxStorageBytes = 0;

    const totalRuns = WARMUP_RUNS + MEASURED_RUNS;
    for (let i = 1; i <= totalRuns; i += 1) {
      session.kroger.resetRunStats();
      const buttonName = i === 1 ? "Clip all coupons" : "Check for new coupons";
      await popup.getByRole("button", { name: buttonName }).click();
      await expect
        .poll(() => session.kroger.stats().clipCalls, { timeout: 10_000 })
        .toBe(COUPONS_PER_RUN);
      await expect(popup.locator("h1")).toHaveText(`${String(COUPONS_PER_RUN)} coupons clipped`, {
        timeout: 10_000,
      });
      await expectCleanIdle(session, popup);

      const snap = await session.readSnapshot(popup);
      if (snap.storageBytes > maxStorageBytes) {
        maxStorageBytes = snap.storageBytes;
      }
      expect(snap.storageBytes).toBeLessThan(WORST_CASE_STATE_LIMIT);

      if (i === WARMUP_RUNS) {
        initialWorkerTargetId = await session.workerTargetId();
        baselineWorkerHeap = await session.measureWorkerHeap();
        baselinePopupHeap = await session.measurePageHeap(popup);
      }
    }

    const finalWorkerTargetId = await session.workerTargetId();
    const finalWorkerHeap = await session.measureWorkerHeap();
    const finalPopupHeap = await session.measurePageHeap(popup);
    const workerGrowth = finalWorkerHeap - baselineWorkerHeap;
    const popupGrowth = finalPopupHeap - baselinePopupHeap;

    mkdirSync("reports/browser", { recursive: true });
    writeFileSync(
      "reports/browser/footprint.json",
      JSON.stringify({ maxStorageBytes, workerGrowth, popupGrowth }, null, 2),
    );

    expect(finalWorkerTargetId).toBe(initialWorkerTargetId);
    expect(workerGrowth).toBeLessThan(BROWSER_HEAP_GROWTH_LIMIT);
    expect(popupGrowth).toBeLessThan(BROWSER_HEAP_GROWTH_LIMIT);
    expect(session.kroger.strayHosts).toEqual([]);
    expect(session.errors).toEqual([]);
  });
});
