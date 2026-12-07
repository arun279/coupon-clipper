import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "test/browser",
  testMatch: "*.spec.ts",
  timeout: 120_000,
  fullyParallel: true,
  workers: 2,
  reporter: process.env.CI === undefined ? "list" : [["list"], ["github"]],
  projects: [{ name: "fast" }, { name: "throttled", grep: /@throttled/ }],
});
