import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests: the built site in a real browser, against the golden data
 * (testdata/site/) and canned answers for every outside service, so nothing
 * here depends on the network or on the day the tests run. See e2e/fixtures.ts.
 */
const PORT = 4173;
const CI = !!process.env.CI;

export default defineConfig({
  testDir: "e2e",
  fullyParallel: true,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  workers: CI ? 2 : undefined,
  reporter: CI ? [["list"], ["html", { open: "never" }], ["github"]] : [["list"], ["html", { open: "never" }]],
  timeout: 30_000,
  expect: { timeout: 10_000 },
  use: {
    baseURL: `http://localhost:${PORT}/`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    timezoneId: "America/New_York",
    locale: "en-US",
    // MapLibre needs WebGL; headless Chromium provides it in software.
    launchOptions: { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] },
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 800 } } },
    // The phone layout: a bottom sheet over the map instead of a side panel.
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    // The production build, as GitHub Pages serves it. CI builds first and sets E2E_SKIP_BUILD.
    command: `${process.env.E2E_SKIP_BUILD ? "" : "npx vite build && "}npx vite preview --port ${PORT} --strictPort`,
    port: PORT,
    reuseExistingServer: !CI,
    timeout: 180_000,
  },
});
