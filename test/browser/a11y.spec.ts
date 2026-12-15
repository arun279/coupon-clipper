import { readFileSync } from "node:fs";
import { AxeBuilder } from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { parse } from "parse5";
import { at } from "../../src/shape.ts";
import { type ActionPopupMetrics, expect, test } from "./harness.ts";

const MARK = "cc-11111111-1111-4111-8111-111111111111";

interface ViewFixture {
  readonly name: string;
  readonly expectedHeading: string | RegExp;
  readonly stored: unknown;
  readonly mode?: "offline" | "needs-access" | "already";
}

const templateViewOf = (node: unknown): string | undefined => {
  if (at(node, "nodeName") !== "template") {
    return undefined;
  }
  const attrs = at(node, "attrs");
  if (!Array.isArray(attrs)) {
    return undefined;
  }
  for (const attr of attrs) {
    const val = at(attr, "value");
    if (at(attr, "name") === "id" && typeof val === "string" && val.startsWith("state-")) {
      return val.slice("state-".length);
    }
  }
  return undefined;
};

const discoverTemplateViews = (): string[] => {
  const doc = parse(readFileSync("dist/popup.html", "utf8"));
  const views: string[] = [];
  const walk = (node: unknown) => {
    const view = templateViewOf(node);
    if (view !== undefined) {
      views.push(view);
    }
    const children = at(node, "childNodes");
    if (Array.isArray(children)) {
      for (const child of children) {
        walk(child);
      }
    }
  };
  walk(doc);
  return views.sort();
};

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

const requireFixture = (
  fixtures: readonly ViewFixture[],
  mode: NonNullable<ViewFixture["mode"]>,
): ViewFixture => {
  const found = fixtures.find((f) => f.mode === mode);
  if (found === undefined) {
    throw new Error(`Missing a11y fixture for mode ${mode}`);
  }
  return found;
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

const assertActionPopupGeometry = (metrics: ActionPopupMetrics, name: string) => {
  expect(metrics.innerWidth, `toolbar popup width in ${name}`).toBe(360);
  expect(metrics.clientWidth, `toolbar popup scrollbar width in ${name}`).toBe(360);
  expect(metrics.scrollWidth, `toolbar popup horizontal overflow in ${name}`).toBeLessThanOrEqual(
    metrics.clientWidth,
  );
  expect(metrics.innerHeight, `toolbar popup height floor in ${name}`).toBeGreaterThan(150);
  expect(metrics.innerHeight, `toolbar popup height cap in ${name}`).toBeLessThan(600);
  expect(metrics.scrollHeight, `toolbar popup vertical overflow in ${name}`).toBeLessThanOrEqual(
    metrics.clientHeight,
  );
};

test.describe("axe accessibility across every popup template view in light and dark schemes", () => {
  test("passes axe-core scans for all discovered template views in both schemes with zero overflow", async ({
    ext,
  }) => {
    const session = await ext.launch();
    const templateViews = discoverTemplateViews();
    const fixtures = makeFixtures(Date.now());
    expect(fixtures.map((f) => f.name).sort()).toEqual(templateViews);

    let scans = 0;
    const scanBoth = async (page: Page, fixture: ViewFixture) => {
      await scanView(page, "light", fixture);
      await scanView(page, "dark", fixture);
      scans += 2;
    };

    const basePopup = await session.openPopup();
    for (const fixture of fixtures.filter((f) => f.mode === undefined)) {
      await basePopup.evaluate(async (state) => {
        await chrome.storage.local.set({ state });
      }, fixture.stored);
      await scanBoth(basePopup, fixture);
    }

    const offlineFixture = requireFixture(fixtures, "offline");
    await session.context.setOffline(true);
    const offlinePage = await session.openPopup();
    await scanBoth(offlinePage, offlineFixture);
    await offlinePage.close();
    await session.context.setOffline(false);

    const accessFixture = requireFixture(fixtures, "needs-access");
    const accessPage = await session.context.newPage();
    await accessPage.setViewportSize({ width: 360, height: 600 });
    await accessPage.addInitScript(() => {
      chrome.permissions.contains = async () => false;
    });
    await accessPage.goto(`chrome-extension://${session.extensionId}/popup.html`);
    await scanBoth(accessPage, accessFixture);
    await accessPage.close();

    const alreadyFixture = requireFixture(fixtures, "already");
    await basePopup.evaluate(
      async (state) => {
        await chrome.storage.local.set({ state });
      },
      { schema: 1, run: null, last: null, sweep: [], resweep: [] },
    );
    const alreadyPage = await session.context.newPage();
    await alreadyPage.setViewportSize({ width: 360, height: 600 });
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
    await scanBoth(alreadyPage, alreadyFixture);
    await alreadyPage.close();

    expect(scans).toBe(templateViews.length * 2);
    expect(session.errors).toEqual([]);
  });

  test("auto-sizes the real toolbar action popup to 360px with zero overflow across storage and offline views", async ({
    ext,
  }) => {
    const session = await ext.launch();
    const fixtures = makeFixtures(Date.now());
    const storageFixtures = fixtures.filter((f) => f.mode === undefined);

    const bubble = await session.openActionPopup();
    try {
      for (const fixture of storageFixtures) {
        await bubble.setState(fixture.stored);
        const metrics = await bubble.waitForHeading(fixture.expectedHeading);
        assertActionPopupGeometry(metrics, fixture.name);
      }

      const offlineFixture = requireFixture(fixtures, "offline");
      await bubble.setOffline(true);
      try {
        await bubble.setState(offlineFixture.stored);
        const metrics = await bubble.waitForHeading(offlineFixture.expectedHeading);
        assertActionPopupGeometry(metrics, offlineFixture.name);
      } finally {
        await bubble.setOffline(false);
      }
    } finally {
      await bubble.close();
    }

    expect(session.errors).toEqual([]);
  });
});
