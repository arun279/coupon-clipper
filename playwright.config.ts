import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "test/browser",
  fullyParallel: false,
  forbidOnly: true,
  failOnFlakyTests: true,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [["list"], ["json", { outputFile: "reports/browser/playwright.json" }]],
  projects: [
    {
      name: "real-throttling",
    },
  ],
});
