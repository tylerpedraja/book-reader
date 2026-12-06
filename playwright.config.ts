import { defineConfig, devices } from "@playwright/test";

// WebKit is the engine inside iPhone Safari, so these runs catch most Safari-only bugs.
export default defineConfig({
  testDir: "tests",
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: "http://localhost:5180",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "iphone", use: { ...devices["iPhone 15"] } },
    // iPhone Duo opened out (estimated size): two pages side by side + chat drawer
    { name: "duo-open", use: { browserName: "webkit", viewport: { width: 951, height: 669 }, hasTouch: true, isMobile: true } },
  ],
  webServer: [
    { command: "node scripts/mock-api.mjs", port: 8787, reuseExistingServer: true },
    { command: "npm run dev:mock", port: 5180, reuseExistingServer: true },
  ],
});
