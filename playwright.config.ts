import { defineConfig, devices } from '@playwright/test';
import { e2ePorts, localOrigin } from './scripts/e2e-ports.mjs';

// One local app server. --local disables remote bindings; the closed-loopback
// ZET override also prevents a local test run from becoming a live collector.
// Concurrent runs use different E2E_PORT values AND separate worktrees so they
// do not share the build output or .wrangler state. The retired short-session
// server has no active consumers.
// A prestarted local server may be used with E2E_NO_WEBSERVER=1 and E2E_APP_URL.
const PORTS = e2ePorts();
const APP_URL = process.env.E2E_APP_URL ?? localOrigin(PORTS.app);
const MANAGED_SERVERS = !process.env.E2E_NO_WEBSERVER;
const ZET_RT_URL = process.env.E2E_ZET_RT_URL ?? 'http://127.0.0.1:9/gtfs-rt-protobuf';

export default defineConfig({
  testDir: './e2e',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: APP_URL,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    locale: 'hr-HR',
    timezoneId: 'Europe/Zagreb',
    // SW-owned requests bypass page.route. The PWA suite opts in and routes on
    // the browser context; other specs exercise deterministic page fixtures.
    serviceWorkers: 'block',
  },
  // Chromium covers the desk and explicit responsive scenarios; mobile adds
  // real touch/mobile metrics for the phone gates. Accept remains separate.
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: ['**/mobile.spec.ts', 'e2e/accept/**'],
    },
    {
      name: 'mobile',
      use: { ...devices['Pixel 7'] },
      testMatch: ['**/mobile.spec.ts', '**/schema.spec.ts'],
      testIgnore: ['e2e/accept/**'],
    },
    {
      name: 'accept',
      use: { ...devices['Desktop Chrome'] },
      testMatch: ['e2e/accept/**/*.spec.ts'],
      timeout: 300_000,
    },
  ],
  webServer: MANAGED_SERVERS
    ? [{
        command: `npm run build && npm run dev -- --local --port ${PORTS.app} --inspector-port ${PORTS.appInspector} --var APP_ENV:test --var DEPLOYMENT_MODE:live --var HISTORY_CANONICAL_FROM:1970-01-01 --var ZET_RT_URL:${ZET_RT_URL}`,
        url: `${APP_URL}/api/health`,
        timeout: 240_000,
        reuseExistingServer: !process.env.CI,
        stdout: 'pipe',
        stderr: 'pipe',
      }]
    : undefined,
});
