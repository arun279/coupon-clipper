import type { Page } from "@playwright/test";
import { expect, test, usual } from "./fixtures.ts";

const heading = (popup: Page) => popup.locator("#view h1");

test("a run whose worker stops right after the outcome write still ends as done @throttled", async ({
  extension,
  kroger,
}) => {
  const popup = await extension.popup();
  await expect(heading(popup)).toHaveText("Clip all your Kroger coupons");
  const paused = extension.pauseWorkerWhen('items.state?.run?.outcome?.outcome === "done"');
  await popup.locator("[data-action=start]").click();
  await paused;
  await extension.stopWorker();
  await popup.close();
  expect(kroger.card.size).toBe(5);
  const reopened = await extension.popup();
  await expect(heading(reopened)).toHaveText("5 coupons clipped");
  await expect.poll(() => extension.krogerTabs().length).toBe(0);
});

test.describe("with several waves to clip", () => {
  const COUPONS = 40;
  test.use({ setup: { ...usual, coupons: COUPONS } });

  test("a run whose worker is stopped mid-run ends by itself and the rest can be clipped @throttled", async ({
    extension,
    kroger,
  }) => {
    const popup = await extension.popup();
    await popup.locator("[data-action=start]").click();
    await expect.poll(() => kroger.card.size).toBeGreaterThanOrEqual(2);
    await extension.stopWorker();
    await popup.close();
    await expect.poll(() => extension.krogerTabs().length, { timeout: 90_000 }).toBe(0);
    await expect.poll(() => extension.alarms()).toEqual([]);
    const reopened = await extension.popup();
    await expect(heading(reopened)).toHaveText("Clipping stopped before it finished");
    const before = kroger.card.size;
    await reopened.locator("[data-action=start]").click();
    await expect(heading(reopened)).toHaveText(
      `${String(COUPONS - before)} ${COUPONS - before === 1 ? "coupon" : "coupons"} clipped`,
      { timeout: 60_000 },
    );
    expect(kroger.card.size).toBe(COUPONS);
  });
});
