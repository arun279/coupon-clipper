import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures.ts";

const WARM_UP_RUNS = 10;
const MEASURED_RUNS = 20;
const HEAP_SLACK_BYTES = 32 * 1024;

test.use({ setup: { coupons: 3, onCard: 0, clipMs: 20, listMs: 0, signedIn: true } });

const pageHeap = async (page: Page) => {
  const session = await page.context().newCDPSession(page);
  await session.send("HeapProfiler.collectGarbage");
  const { usedSize } = await session.send("Runtime.getHeapUsage");
  await session.detach();
  return usedSize;
};

test("runs leave no tabs, alarms or heap growth behind", async ({ extension, kroger }) => {
  const popup = await extension.popup();
  let runs = 0;
  const run = async () => {
    runs += 1;
    kroger.card.clear();
    await expect
      .poll(() =>
        popup.evaluate(() => {
          const button = document.querySelector<HTMLElement>("[data-action=start]");
          button?.click();
          return button !== null;
        }),
      )
      .toBe(true);
    await expect
      .poll(() => kroger.hits.filter(({ url }) => url.searchParams.get("page.size") === "1").length)
      .toBe(runs);
    await expect
      .poll(() => popup.evaluate(() => document.querySelector("#view h1")?.textContent))
      .toBe("3 coupons clipped");
    await expect.poll(() => extension.krogerTabs().length).toBe(0);
  };
  for (let index = 0; index < WARM_UP_RUNS; index += 1) {
    await run();
  }
  const pages = extension.context.pages().length;
  const workerBefore = await extension.workerHeap();
  const popupBefore = await pageHeap(popup);
  for (let index = 0; index < MEASURED_RUNS; index += 1) {
    await run();
  }
  const workerAfter = await extension.workerHeap();
  const popupAfter = await pageHeap(popup);
  test.info().annotations.push({
    type: "heap",
    description: JSON.stringify({ workerBefore, workerAfter, popupBefore, popupAfter }),
  });
  expect(extension.context.pages().length).toBe(pages);
  expect(await extension.alarms()).toEqual([]);
  expect(workerAfter - workerBefore).toBeLessThan(HEAP_SLACK_BYTES);
  expect(popupAfter - popupBefore).toBeLessThan(HEAP_SLACK_BYTES);
});
