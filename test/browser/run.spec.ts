import type { Page } from "@playwright/test";
import { expect, test, usual } from "./fixtures.ts";
import type { Harness } from "./harness.ts";
import type { Kroger } from "./kroger.ts";

const PREFERENCES = "/atlas/v1/modality/preferences";
const LIST = "/atlas/v1/savings-coupons/v2/coupons";
const CLIP = "/atlas/v1/savings-coupons/v1/clip-unclip";
const PAGES = ["/signin", "/savings/cl/coupons/", "/coupons.png", "/favicon.ico"];

const apiCalls = (kroger: Kroger) =>
  kroger.hits
    .filter(({ url }) => !PAGES.includes(url.pathname))
    .map(({ url }) =>
      url.pathname === LIST ? `list ${url.searchParams.get("page.size")}` : url.pathname,
    );

const heading = (popup: Page) => popup.locator("#view h1");

const quiet = async (extension: Harness) => {
  await expect.poll(() => extension.krogerTabs().length).toBe(0);
  await expect.poll(() => extension.alarms()).toEqual([]);
};

const clipAll = async (popup: Page) => {
  await expect(heading(popup)).toHaveText("Clip all your Kroger coupons");
  await popup.locator("[data-action=start]").click();
};

const startTimed = async (extension: Harness) => {
  const popup = await extension.popup();
  await clipAll(popup);
  return { popup, pressed: performance.now() };
};

test("clips every coupon within the request budget and closes its tab @throttled", async ({
  extension,
  kroger,
}) => {
  const popup = await extension.popup();
  await clipAll(popup);
  await expect(heading(popup)).toHaveText("5 coupons clipped", { timeout: 60_000 });
  expect(kroger.card.size).toBe(5);
  expect(kroger.hits[0]?.url.pathname).toBe("/signin");
  expect(apiCalls(kroger)).toEqual([
    PREFERENCES,
    "list 1000",
    ...Array.from({ length: 5 }, () => CLIP),
    "list 1",
  ]);
  await quiet(extension);
});

test.describe("with a coupons page that never finishes loading", () => {
  test.use({ setup: { ...usual, pageMs: null } });

  test("starts clipping within 150 ms of landing on the page", async ({ extension, kroger }) => {
    const popup = await extension.popup();
    await clipAll(popup);
    await expect(heading(popup)).toHaveText("5 coupons clipped");
    const landed = kroger.hits.find(({ url }) => url.pathname === "/savings/cl/coupons/");
    const first = kroger.hits.find(({ url }) => url.pathname === PREFERENCES);
    expect((first?.at ?? Number.POSITIVE_INFINITY) - (landed?.at ?? 0)).toBeLessThan(150);
    await quiet(extension);
  });
});

test.describe("with room on the card for only half of a wave", () => {
  test.use({ setup: { ...usual, coupons: 255, onCard: 245 } });

  test("stops at Kroger's card-full reply and counts every clip that landed", async ({
    extension,
    kroger,
  }) => {
    const popup = await extension.popup();
    await clipAll(popup);
    await expect(heading(popup)).toHaveText("Your card is full");
    await expect(popup.locator(".count")).toHaveText("5 of 10 clipped");
    expect(kroger.card.size).toBe(250);
    expect(apiCalls(kroger).filter((call) => call === CLIP)).toHaveLength(10);
    await quiet(extension);
  });
});

test.describe("with everything already on the card", () => {
  test.use({ setup: { ...usual, onCard: 5 } });

  test("finds nothing new in two requests and under five seconds", async ({
    extension,
    kroger,
  }) => {
    const { popup, pressed } = await startTimed(extension);
    await expect(heading(popup)).toHaveText("Nothing new to clip");
    expect(performance.now() - pressed).toBeLessThan(5000);
    expect(apiCalls(kroger)).toEqual([PREFERENCES, "list 1000"]);
    await expect.poll(() => extension.krogerTabs().length).toBe(0);
  });
});

test.describe("signed out", () => {
  test.use({ setup: { ...usual, signedIn: false } });

  test("asks the user to sign in and clips nothing", async ({ extension, kroger }) => {
    const popup = await extension.popup();
    await clipAll(popup);
    await expect(heading(popup)).toHaveText("Sign in to Kroger");
    expect(apiCalls(kroger)).toEqual([]);
    expect(kroger.card.size).toBe(0);
    await quiet(extension);
  });
});

test.describe("with several waves to clip", () => {
  test.use({ setup: { ...usual, coupons: 40 } });

  test("leaves a tab the user opened from history with an old mark when a stopped run is cleaned up", async ({
    extension,
    kroger,
  }) => {
    const old = await extension.context.newPage();
    await old.goto(
      "https://www.kroger.com/savings/cl/coupons/#cc-00000000-0000-4000-8000-000000000000",
    );
    const popup = await extension.popup();
    await clipAll(popup);
    await expect.poll(() => kroger.card.size).toBeGreaterThanOrEqual(1);
    await extension.stopWorker();
    await popup.close();
    const reopened = await extension.popup();
    await expect(heading(reopened)).toHaveText("Clipping stopped before it finished");
    await expect.poll(() => extension.krogerTabs()).toEqual([old]);
  });
});

test.describe("with a full first run of 250 coupons", () => {
  test.use({ setup: { ...usual, coupons: 250 } });

  test("keeps at most 12 clips open and finishes well under 30 seconds", async ({
    extension,
    kroger,
  }) => {
    const { popup, pressed } = await startTimed(extension);
    await expect(heading(popup)).toHaveText("250 coupons clipped", { timeout: 30_000 });
    expect(performance.now() - pressed).toBeLessThan(20_000);
    expect(kroger.clips.mostOpen).toBeLessThanOrEqual(12);
    expect(kroger.card.size).toBe(250);
    await quiet(extension);
  });
});
