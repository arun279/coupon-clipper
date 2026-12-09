import { WORST_CASE_STATE_LIMIT } from "../../scripts/thresholds.ts";
import { at } from "../../src/shape.ts";
import { makeCoupons } from "./fake-kroger.ts";
import {
  expect,
  expectCleanIdle,
  OLD_MARK_URL,
  startGatedRun,
  test,
  USER_KROGER_URL,
  withDeadline,
} from "./harness.ts";

test.describe("built MV3 extension end-to-end flows", () => {
  test("clips 20 exact eligible coupons at K=16 concurrency, refreshes Kroger totals, and cleans up", async ({
    ext,
  }) => {
    const eligible = makeCoupons(20);
    const clipGate = Promise.withResolvers<void>();
    const waveFull = Promise.withResolvers<void>();
    const session = await ext.launch({
      coupons: [
        ...eligible,
        { id: "already-1", addedToCard: true, canBeAddedToCard: true, specialSavings: [] },
        {
          id: "boost-1",
          addedToCard: false,
          canBeAddedToCard: true,
          specialSavings: [{ name: "BME" }],
        },
      ],
      clipGate: clipGate.promise,
      onClipStart: (inFlight) => {
        if (inFlight >= 16) {
          waveFull.resolve();
        }
      },
      initialClippedCount: 5,
      listSavingsTotal: 250.0,
      cardSavingsTotal: 1318.45,
    });

    const popup = await session.openPopup();
    await expect(popup.locator("h1")).toHaveText("Clip all your Kroger coupons");
    await popup.getByRole("button", { name: "Clip all coupons" }).click();
    await withDeadline(waveFull.promise, 15_000, "waiting for 16 parallel clips");
    await new Promise((r) => {
      setTimeout(r, 150);
    });
    expect(session.kroger.stats().clipCalls).toBe(16);
    clipGate.resolve();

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
      peakInFlightClips: stats.peakInFlightClips,
    }).toEqual({
      prefCalls: 1,
      listCalls: 1,
      clipCalls: 20,
      totalsCalls: 1,
      peakInFlightClips: 16,
    });
    expect([...session.kroger.clippedCouponIds].sort()).toEqual(eligible.map((c) => c.id).sort());

    await expectCleanIdle(session, popup);
    const finalSnap = await session.readSnapshot(popup);
    expect(finalSnap.storageBytes).toBeLessThan(WORST_CASE_STATE_LIMIT);
  });

  test("handles nothing-new with exact 2 API requests in under 5 seconds", async ({ ext }) => {
    const session = await ext.launch({
      coupons: [],
      initialClippedCount: 42,
      listSavingsTotal: 99.5,
      cardSavingsTotal: 99.5,
    });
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
    await expectCleanIdle(session, popup);
  });

  test("enforces Retry-After lock deadline on HTTP 429, closes only its own run tab, and auto-enables on expiry", async ({
    ext,
  }) => {
    const session = await ext.launch({
      coupons: makeCoupons(3),
      clipStatus: "blocked",
      retryAfter: "3",
    });
    const userKrogerTab = await session.context.newPage();
    await userKrogerTab.goto(USER_KROGER_URL);
    const oldMarkTab = await session.context.newPage();
    await oldMarkTab.goto(OLD_MARK_URL);

    const popup = await session.openPopup();
    await popup.getByRole("button", { name: "Clip all coupons" }).click();
    await expect(popup.locator("h1")).toHaveText("Kroger paused clipping", { timeout: 10_000 });

    const retryBtn = popup.getByRole("button", { name: "Try again" });
    await expect(retryBtn).toBeDisabled();

    const snap = await session.readSnapshot(popup);
    const retryAt = at(snap.rawState, "last", "retryAt");
    const blockedAt = session.kroger.lastBlockedAt();
    expect(typeof retryAt).toBe("number");
    expect(typeof blockedAt).toBe("number");
    if (typeof retryAt !== "number" || typeof blockedAt !== "number") {
      throw new Error("Expected numeric retryAt and blockedAt after HTTP 429");
    }
    expect(retryAt - blockedAt).toBeGreaterThanOrEqual(2_950);
    expect(retryAt - blockedAt).toBeLessThanOrEqual(3_500);

    const [, unlockedAt] = await Promise.all([
      expectCleanIdle(session, popup, 0, [USER_KROGER_URL, OLD_MARK_URL]),
      withDeadline(
        popup.evaluate(
          () =>
            new Promise<number>((resolveUnlock, rejectUnlock) => {
              const readButton = () =>
                document.querySelector<HTMLButtonElement>('button[data-action="start"]');
              const initial = readButton();
              if (initial === null || !initial.disabled) {
                rejectUnlock(
                  new Error("Try again button was not disabled before observing unlock"),
                );
                return;
              }
              const observer = new MutationObserver(() => {
                const current = readButton();
                if (current !== null && !current.disabled) {
                  observer.disconnect();
                  resolveUnlock(Date.now());
                }
              });
              observer.observe(document.body, {
                subtree: true,
                childList: true,
                attributes: true,
                attributeFilter: ["disabled"],
              });
            }),
        ),
        6_000,
        "waiting for Try again button unlock",
      ),
    ]);
    expect(unlockedAt).toBeGreaterThanOrEqual(retryAt);
    await expect(retryBtn).toBeEnabled();
  });

  test("halts on API drift before clipping, closes signed-out tab, and stops launching queued clips on Stop", async ({
    ext,
  }) => {
    const session = await ext.launch({ malformedList: true });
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
    await expectCleanIdle(session, popup);

    const clipGate = Promise.withResolvers<void>();
    const waveFull = Promise.withResolvers<void>();
    session.kroger.resetRunStats();
    session.kroger.scenario.signedIn = true;
    session.kroger.scenario.coupons = makeCoupons(20);
    session.kroger.scenario.clipGate = clipGate.promise;
    session.kroger.scenario.onClipStart = (inFlight) => {
      if (inFlight >= 16) {
        waveFull.resolve();
      }
    };

    await startBtn.click();
    await withDeadline(waveFull.promise, 15_000, "waiting for 16 clips before Stop");
    const stopBtn = popup.getByRole("button", { name: "Stop" });
    await expect(stopBtn).toBeVisible({ timeout: 10_000 });
    await stopBtn.click();
    await expect(popup.locator("h1")).toHaveText("Stopping", { timeout: 5_000 });

    clipGate.resolve();
    await expect(popup.locator("h1")).toHaveText("Stopped", { timeout: 10_000 });
    expect(session.kroger.stats().clipCalls).toBe(16);
    await expectCleanIdle(session, popup);
  });

  test("handles tab-closed mid-run and card-full 422 cleanly without leaking tabs or alarms", async ({
    ext,
  }) => {
    const { session, popup, releaseClips } = await startGatedRun(ext, 6);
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
  });
});
