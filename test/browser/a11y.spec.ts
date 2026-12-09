import { AxeBuilder } from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { launchExtension } from "./harness.ts";

const MARK = "cc-11111111-1111-4111-8111-111111111111";

interface ViewFixture {
  readonly name: string;
  readonly expectedHeading: string | RegExp;
  readonly stored: unknown;
  readonly mode?: "offline" | "needs-access" | "already" | "no-answer";
}

const makeFixtures = (now: number): readonly ViewFixture[] => {
  const baseRun = {
    mark: MARK,
    startedAt: now - 30_000,
    clipAt: now - 10_000,
    stop: false,
    outcome: null,
    progress: {
      total: 100,
      done: 40,
      clipped: 35,
      cardTotal: null,
      boostSkipped: 0,
    },
  };
  const makeLast = (
    outcome: string,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    outcome,
    endedAt: now - 60_000,
    total: 50,
    done: 20,
    clipped: 18,
    cardTotal: null,
    boostSkipped: 0,
    retryAt: null,
    seen: true,
    ...overrides,
  });

  return [
    {
      name: "ready",
      expectedHeading: "Clip all your Kroger coupons",
      stored: { schema: 1, run: null, last: null, sweep: [], resweep: [] },
    },
    {
      name: "checking",
      expectedHeading: "Checking your coupons",
      stored: {
        schema: 1,
        run: { ...baseRun, progress: null },
        last: null,
        sweep: [],
        resweep: [],
      },
    },
    {
      name: "running",
      expectedHeading: "Clipping your coupons",
      stored: { schema: 1, run: baseRun, last: null, sweep: [], resweep: [] },
    },
    {
      name: "already",
      expectedHeading: "Already clipping",
      stored: { schema: 1, run: baseRun, last: null, sweep: [], resweep: [] },
      mode: "already",
    },
    {
      name: "stopping",
      expectedHeading: "Stopping",
      stored: {
        schema: 1,
        run: { ...baseRun, stop: true },
        last: null,
        sweep: [],
        resweep: [],
      },
    },
    {
      name: "stopped",
      expectedHeading: "Stopped",
      stored: { schema: 1, run: null, last: makeLast("stopped"), sweep: [], resweep: [] },
    },
    {
      name: "done",
      expectedHeading: "47 coupons clipped",
      stored: {
        schema: 1,
        run: null,
        last: makeLast("done", {
          total: 47,
          done: 47,
          clipped: 47,
          cardTotal: 318.45,
          boostSkipped: 4,
        }),
        sweep: [],
        resweep: [],
      },
    },
    {
      name: "nothing-new",
      expectedHeading: "Nothing new to clip",
      stored: {
        schema: 1,
        run: null,
        last: makeLast("nothingToClip", {
          total: 0,
          done: 0,
          clipped: 0,
          cardTotal: 120.5,
          boostSkipped: 2,
        }),
        sweep: [],
        resweep: [],
      },
    },
    {
      name: "card-full",
      expectedHeading: "Your card is full",
      stored: { schema: 1, run: null, last: makeLast("cardFull"), sweep: [], resweep: [] },
    },
    {
      name: "signed-out",
      expectedHeading: "Sign in to Kroger",
      stored: { schema: 1, run: null, last: makeLast("needsSignIn"), sweep: [], resweep: [] },
    },
    {
      name: "refused",
      expectedHeading: "Kroger paused clipping",
      stored: {
        schema: 1,
        run: null,
        last: makeLast("blocked", { retryAt: now + 600_000 }),
        sweep: [],
        resweep: [],
      },
    },
    {
      name: "offline",
      expectedHeading: "You're offline",
      stored: { schema: 1, run: null, last: null, sweep: [], resweep: [] },
      mode: "offline",
    },
    {
      name: "needs-access",
      expectedHeading: "Allow Coupon Clipper on kroger.com",
      stored: { schema: 1, run: null, last: null, sweep: [], resweep: [] },
      mode: "needs-access",
    },
    {
      name: "tab-closed",
      expectedHeading: "The Kroger tab was closed",
      stored: { schema: 1, run: null, last: makeLast("tabClosed"), sweep: [], resweep: [] },
    },
    {
      name: "needs-update",
      expectedHeading: "Coupon Clipper needs an update",
      stored: { schema: 1, run: null, last: makeLast("outdated"), sweep: [], resweep: [] },
    },
    {
      name: "error",
      expectedHeading: "Clipping stopped before it finished",
      stored: { schema: 1, run: null, last: makeLast("interrupted"), sweep: [], resweep: [] },
    },
  ];
};

const scanView = async (page: Page, scheme: "light" | "dark", fixture: ViewFixture) => {
  await page.emulateMedia({ colorScheme: scheme });
  await expect(page.locator("h1")).toHaveText(fixture.expectedHeading, { timeout: 5_000 });
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth,
  );
  expect(overflow, `horizontal overflow in ${fixture.name} (${scheme})`).toBe(false);
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.passes.length, `axe passes in ${fixture.name} (${scheme})`).toBeGreaterThan(0);
  expect(
    axe.violations,
    `axe violations in ${fixture.name} (${scheme}): ${JSON.stringify(axe.violations)}`,
  ).toEqual([]);
};

test.describe("axe accessibility across all 16 popup views in light and dark schemes", () => {
  test("passes 32 axe-core scans (16 views x light/dark) with zero violations and zero overflow", async () => {
    const session = await launchExtension();
    try {
      const now = Date.now();
      const fixtures = makeFixtures(now);
      expect(fixtures).toHaveLength(16);

      const basePopup = await session.openPopup();
      const storedFixtures = fixtures.filter((f) => f.mode === undefined);
      for (const fixture of storedFixtures) {
        await basePopup.evaluate(async (state) => {
          await chrome.storage.local.set({ state });
        }, fixture.stored);
        await scanView(basePopup, "light", fixture);
        await scanView(basePopup, "dark", fixture);
      }

      const offlineFixture = fixtures.find((f) => f.mode === "offline");
      if (offlineFixture !== undefined) {
        await session.context.setOffline(true);
        const offlinePage = await session.openPopup();
        await scanView(offlinePage, "light", offlineFixture);
        await scanView(offlinePage, "dark", offlineFixture);
        await offlinePage.close();
        await session.context.setOffline(false);
      }

      const accessFixture = fixtures.find((f) => f.mode === "needs-access");
      if (accessFixture !== undefined) {
        const accessPage = await session.context.newPage();
        await accessPage.setViewportSize({ width: 340, height: 600 });
        await accessPage.addInitScript(() => {
          chrome.permissions.contains = async () => false;
        });
        await accessPage.goto(`chrome-extension://${session.extensionId}/popup.html`);
        await scanView(accessPage, "light", accessFixture);
        await scanView(accessPage, "dark", accessFixture);
        await accessPage.close();
      }

      const alreadyFixture = fixtures.find((f) => f.mode === "already");
      if (alreadyFixture !== undefined) {
        await basePopup.evaluate(
          async (state) => {
            await chrome.storage.local.set({ state });
          },
          { schema: 1, run: null, last: null, sweep: [], resweep: [] },
        );
        const alreadyPage = await session.context.newPage();
        await alreadyPage.setViewportSize({ width: 340, height: 600 });
        await alreadyPage.addInitScript((activeState) => {
          chrome.runtime.sendMessage = async (msg: unknown) => {
            if (typeof msg === "object" && msg !== null && "type" in msg && msg.type === "clip") {
              await chrome.storage.local.set({ state: activeState });
              return { joined: true };
            }
            return { state: { schema: 1, run: null, last: null, sweep: [], resweep: [] } };
          };
        }, alreadyFixture.stored);
        await alreadyPage.goto(`chrome-extension://${session.extensionId}/popup.html`);
        await alreadyPage.getByRole("button", { name: "Clip all coupons" }).click();
        await scanView(alreadyPage, "light", alreadyFixture);
        await scanView(alreadyPage, "dark", alreadyFixture);
        await alreadyPage.close();
      }

      expect(session.errors).toEqual([]);
    } finally {
      await session.close();
    }
  });
});
