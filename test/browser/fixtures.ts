import { test as base, expect } from "@playwright/test";
import { type Harness, launch } from "./harness.ts";
import { createKroger, type Kroger, type KrogerSetup } from "./kroger.ts";

export const usual: KrogerSetup = {
  coupons: 5,
  onCard: 0,
  clipMs: 530,
  listMs: 0,
  pageMs: 0,
  signedIn: true,
};

export const test = base.extend<{ setup: KrogerSetup; kroger: Kroger; extension: Harness }>({
  setup: [usual, { option: true }],
  kroger: async ({ setup }, use) => {
    await use(createKroger(setup));
  },
  extension: async ({ kroger }, use, testInfo) => {
    const harness = await launch(kroger, {
      throttled: testInfo.project.name === "throttled",
      headed: process.env.HEADED === "1",
    });
    await use(harness);
    await harness.close();
    expect(harness.errors).toEqual([]);
    expect(kroger.strangers).toEqual([]);
  },
});

export { expect };
