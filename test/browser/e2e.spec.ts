import { expect, test } from "@playwright/test";
import { makeCoupons } from "./fake-kroger.ts";
import { expectCleanIdle, launchExtension, startGatedRun } from "./harness.ts";

test.describe("built MV3 extension end-to-end flows", () => {
  test("clips 20 coupons in parallel within request/host budgets, reconciles Kroger totals, and goes quiet when idle", async () => {
    const coupons = [
      ...makeCoupons(20),
      { id: "already-1", addedToCard: true, canBeAddedToCard: true, specialSavings: [] },
      {
        id: "boost-1",
        addedToCard: false,
        canBeAddedToCard: true,
        specialSavings: [{ name: "BME" }],
      },
    ];
    const session = await launchExtension({
      coupons,
      clipDelayMs: 120,
      initialClippedCount: 5,
      cardSavingsTotal: 1318.45,
    });
    try {
      expect(session.launchArgs).not.toContain("--enable-automation");
      expect(session.launchArgs).not.toContain("--disable-background-timer-throttling");
      expect(session.launchArgs).not.toContain("--disable-renderer-backgrounding");

      const popup = await session.openPopup();
      await expect(popup.locator("h1")).toHaveText("Clip all your Kroger coupons");
      await popup.getByRole("button", { name: "Clip all coupons" }).click();
      await expect(popup.locator("h1")).toHaveText("20 coupons clipped", { timeout: 15_000 });
      await expect(popup.locator(".total .vh")).toHaveText("$1,318.45");
      await expect(popup.locator('[data-slot="dollars"]')).toHaveText("1,318");
      await expect(popup.locator('[data-slot="cents"]')).toHaveText("45");
      await expect(
        popup.getByText("Skipped 1 coupon that only Boost members can use."),
      ).toBeVisible();

      const stats = session.kroger.stats();
      expect({
        prefCalls: stats.prefCalls,
        listCalls: stats.listCalls,
        clipCalls: stats.clipCalls,
        totalsCalls: stats.totalsCalls,
      }).toEqual({ prefCalls: 1, listCalls: 1, clipCalls: 20, totalsCalls: 1 });
      expect(stats.peakInFlightClips).toBeGreaterThanOrEqual(8);
      expect(stats.peakInFlightClips).toBeLessThanOrEqual(16);

      await expectCleanIdle(session, popup);
      const finalSnap = await session.readSnapshot(popup);
      expect(finalSnap.storageBytes).toBeLessThan(1000);
    } finally {
      await session.close();
    }
  });

  test("handles nothing-new within 3 API requests and 5 seconds without opening stray tabs or alarms", async () => {
    const session = await launchExtension({
      coupons: [],
      initialClippedCount: 42,
      cardSavingsTotal: 99.5,
    });
    try {
      const popup = await session.openPopup();
      const started = Date.now();
      await popup.getByRole("button", { name: "Clip all coupons" }).click();
      await expect(popup.locator("h1")).toHaveText("Nothing new to clip", { timeout: 5_000 });
      expect(Date.now() - started).toBeLessThan(5_000);

      const { prefCalls, listCalls, clipCalls, totalsCalls } = session.kroger.stats();
      expect({ prefCalls, listCalls, clipCalls, totalsCalls }).toEqual({
        prefCalls: 1,
        listCalls: 1,
        clipCalls: 0,
        totalsCalls: 0,
      });
      expect(prefCalls + listCalls + clipCalls + totalsCalls).toBeLessThanOrEqual(3);
      await expectCleanIdle(session, popup);
    } finally {
      await session.close();
    }
  });

  test("shows refusal lock on HTTP 429, auto-enables Try again when Retry-After expires, and never closes user tabs", async () => {
    const session = await launchExtension({
      coupons: makeCoupons(3),
      clipStatus: "blocked",
      retryAfter: "2",
    });
    try {
      const userKrogerTab = await session.context.newPage();
      await userKrogerTab.goto("https://www.kroger.com/savings/cl/coupons/");
      const oldMarkTab = await session.context.newPage();
      await oldMarkTab.goto(
        "https://www.kroger.com/savings/cl/coupons/#cc-00000000-0000-4000-8000-000000000000",
      );

      const popup = await session.openPopup();
      await popup.getByRole("button", { name: "Clip all coupons" }).click();
      await expect(popup.locator("h1")).toHaveText("Kroger paused clipping", { timeout: 10_000 });
      const retryBtn = popup.getByRole("button", { name: "Try again" });
      await expect(retryBtn).toBeDisabled();
      await expect(retryBtn).toBeEnabled({ timeout: 5_000 });

      const snap = await session.readSnapshot(popup);
      expect(snap.tabUrls).toContain("https://www.kroger.com/savings/cl/coupons/");
      expect(snap.tabUrls).toContain(
        "https://www.kroger.com/savings/cl/coupons/#cc-00000000-0000-4000-8000-000000000000",
      );
      expect(snap.alarmNames).toEqual([]);
      expect(session.kroger.strayHosts).toEqual([]);
      expect(session.errors).toEqual([]);
    } finally {
      await session.close();
    }
  });

  test("stops on API drift before clipping and handles signed-out + Stop mid-run cleanly", async () => {
    const session = await launchExtension({
      malformedList: true,
    });
    try {
      const popup = await session.openPopup();
      const startBtn = popup.getByRole("button", { name: "Clip all coupons" });
      await startBtn.click();
      await expect(popup.locator("h1")).toHaveText("Coupon Clipper needs an update", {
        timeout: 10_000,
      });
      expect(session.kroger.stats().clipCalls).toBe(0);

      session.kroger.scenario.malformedList = false;
      session.kroger.scenario.signedIn = false;
      await popup.evaluate(async () => {
        await chrome.storage.local.remove("state");
      });
      await expect(startBtn).toBeVisible();
      await startBtn.click();
      await expect(popup.locator("h1")).toHaveText("Sign in to Kroger", { timeout: 10_000 });

      session.kroger.scenario.signedIn = true;
      session.kroger.scenario.coupons = makeCoupons(20);
      session.kroger.scenario.clipDelayMs = 250;
      await startBtn.click();
      const stopBtn = popup.getByRole("button", { name: "Stop" });
      await expect(stopBtn).toBeVisible({ timeout: 10_000 });
      await stopBtn.click();
      await expect(popup.locator("h1")).toHaveText("Stopped", { timeout: 10_000 });

      await expectCleanIdle(session, popup);
    } finally {
      await session.close();
    }
  });

  test("handles tab-closed mid-run and card-full 422 cleanly without leaking tabs or alarms", async () => {
    const { session, popup, releaseClips } = await startGatedRun(6);
    try {
      await popup.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        for (const tab of tabs) {
          if (tab.id !== undefined && (tab.url ?? "").startsWith("https://www.kroger.com/")) {
            await chrome.tabs.remove(tab.id);
          }
        }
      });
      releaseClips();

      await expect(popup.locator("h1")).toHaveText("The Kroger tab was closed", {
        timeout: 10_000,
      });

      session.kroger.scenario.clipGate = null;
      session.kroger.scenario.clipStatus = "cardFull";
      await popup.getByRole("button", { name: "Clip all coupons" }).click();
      await expect(popup.locator("h1")).toHaveText("Your card is full", { timeout: 10_000 });

      await expectCleanIdle(session, popup);
    } finally {
      releaseClips();
      await session.close();
    }
  });
});
