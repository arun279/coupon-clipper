import { mkdirSync, writeFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { BROWSER_HEAP_GROWTH_LIMIT, WORST_CASE_STATE_LIMIT } from "../../scripts/thresholds.ts";
import { makeCoupons } from "./fake-kroger.ts";
import { idleCounts, launchExtension } from "./harness.ts";

const RUNS = 20;

test.describe("20-run resource leak and heap-slope verification", () => {
  test("releases all tabs, alarms, and bounded storage/JS heap across 20 consecutive runs", async () => {
    const session = await launchExtension({
      coupons: makeCoupons(5),
      clipDelayMs: 0,
      cardSavingsTotal: 25.0,
    });
    try {
      const popup = await session.openPopup();
      const renderStart = Date.now();
      await expect(popup.locator("h1")).toHaveText("Clip all your Kroger coupons");
      const firstRenderMs = Date.now() - renderStart;

      let baselineWorkerHeap = 0;
      let baselinePopupHeap = 0;
      let maxStorageBytes = 0;

      for (let i = 1; i <= RUNS; i += 1) {
        session.kroger.resetCounts();
        const buttonName = i === 1 ? "Clip all coupons" : "Check for new coupons";
        await popup.getByRole("button", { name: buttonName }).click();
        await expect.poll(() => session.kroger.stats().clipCalls, { timeout: 10_000 }).toBe(5);
        await expect(popup.locator("h1")).toHaveText("5 coupons clipped", { timeout: 10_000 });
        await expect.poll(() => idleCounts(session, popup)).toEqual({ krogerTabs: 0, alarms: 0 });

        const snap = await session.readSnapshot(popup);
        if (snap.storageBytes > maxStorageBytes) {
          maxStorageBytes = snap.storageBytes;
        }
        expect(snap.storageBytes).toBeLessThan(WORST_CASE_STATE_LIMIT);

        if (i === 1) {
          baselineWorkerHeap = await session.measureWorkerHeap();
          baselinePopupHeap = await session.measurePageHeap(popup);
        }
      }

      const finalWorkerHeap = await session.measureWorkerHeap();
      const finalPopupHeap = await session.measurePageHeap(popup);
      const workerGrowth = finalWorkerHeap - baselineWorkerHeap;
      const popupGrowth = finalPopupHeap - baselinePopupHeap;

      expect(workerGrowth).toBeLessThan(BROWSER_HEAP_GROWTH_LIMIT);
      expect(popupGrowth).toBeLessThan(BROWSER_HEAP_GROWTH_LIMIT);
      expect(session.kroger.strayHosts).toEqual([]);
      expect(session.errors).toEqual([]);

      mkdirSync("reports/browser", { recursive: true });
      writeFileSync(
        "reports/browser/footprint.json",
        JSON.stringify(
          {
            runs: RUNS,
            firstRenderMs,
            maxStorageBytes,
            baselineWorkerHeap,
            finalWorkerHeap,
            workerGrowth,
            baselinePopupHeap,
            finalPopupHeap,
            popupGrowth,
          },
          null,
          2,
        ),
      );
    } finally {
      await session.close();
    }
  });
});
