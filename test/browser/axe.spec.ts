import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { OUTCOMES, type Result } from "../../src/state.ts";
import { expect, test } from "./fixtures.ts";

const SCHEMES = ["light", "dark"] as const;

const accessible = async (popup: Page, view: string) => {
  for (const colorScheme of SCHEMES) {
    await popup.emulateMedia({ colorScheme });
    const { violations } = await new AxeBuilder({ page: popup }).analyze();
    expect(
      violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) })),
      `${view} in ${colorScheme}`,
    ).toEqual([]);
  }
};

const heading = (popup: Page) => popup.locator("#view h1");

test.describe("live views", () => {
  test.use({ setup: { coupons: 2, onCard: 0, clipMs: 4000, listMs: 3000, signedIn: true } });

  test("every view shown during a run passes axe in light and dark", async ({ extension }) => {
    const popup = await extension.popup();
    await expect(heading(popup)).toHaveText("Clip all your Kroger coupons");
    await accessible(popup, "ready");
    await popup.locator("[data-action=start]").click();
    await expect(heading(popup)).toHaveText("Checking your coupons");
    await accessible(popup, "checking");
    await expect(heading(popup)).toHaveText("Clipping your coupons", { timeout: 10_000 });
    await accessible(popup, "running");
    await popup.locator("[data-action=stop]").click();
    await expect(heading(popup)).toHaveText("Stopping");
    await accessible(popup, "stopping");
    await expect(heading(popup)).toHaveText("Stopped", { timeout: 10_000 });
    await extension.context.setOffline(true);
    await popup.reload();
    await expect(heading(popup)).toHaveText("You're offline");
    await accessible(popup, "offline");
    await extension.context.setOffline(false);
    await popup.addInitScript(() => {
      chrome.permissions.contains = () => Promise.resolve(false);
    });
    await popup.reload();
    await expect(heading(popup)).toHaveText("Allow Coupon Clipper on kroger.com");
    await accessible(popup, "needs-access");
  });
});

const resultOf = (outcome: Result["outcome"], clipped: number): Result => ({
  total: 5,
  done: clipped,
  clipped,
  cardTotal: 12.5,
  boostSkipped: 1,
  outcome,
  endedAt: Date.now() - 60_000,
  retryAt: outcome === "blocked" ? Date.now() + 1_800_000 : null,
  seen: false,
});

test("every outcome view passes axe in light and dark", async ({ extension }) => {
  const popup = await extension.popup();
  for (const outcome of OUTCOMES) {
    for (const clipped of [0, 2]) {
      const state = { schema: 1, run: null, last: resultOf(outcome, clipped), sweep: [] };
      await popup.evaluate((stored) => chrome.storage.local.set({ state: stored }), state);
      await extension.stopWorker();
      await popup.reload();
      await expect(popup.locator("#status")).not.toBeEmpty();
      await accessible(popup, `${outcome} with ${String(clipped)} clipped`);
    }
  }
});
