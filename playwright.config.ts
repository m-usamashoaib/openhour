import { defineConfig } from "@playwright/test";
import { APP_URL } from "./e2e/settings";

export default defineConfig({
  testDir: "./e2e",
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  workers: 4,
  forbidOnly: !!process.env.CI,
  reporter: [["list"]],
  // Runs the production build against a throwaway PostgreSQL and a stand-in for Stripe.
  webServer: {
    command: "npx tsx e2e/server.ts",
    url: APP_URL,
    timeout: 120_000,
    reuseExistingServer: false,
    stdout: "pipe",
    stderr: "pipe",
  },
  globalTeardown: "./e2e/teardown.ts",
  use: {
    baseURL: APP_URL,
    // Uses the browser that's already installed, so there's nothing to download.
    channel: process.env.E2E_BROWSER ?? (process.platform === "win32" ? "msedge" : "chrome"),
    timezoneId: "Asia/Karachi",
    locale: "en-US",
    trace: "retain-on-failure",
  },
});
