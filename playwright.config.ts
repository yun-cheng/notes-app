import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

const systemChrome = process.env.CI
  ? undefined
  : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) =>
      existsSync(p),
    );

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:5191',
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
    ...(systemChrome ? { launchOptions: { executablePath: systemChrome } } : {}),
  },
  webServer: [
    {
      command: 'npm run dev:api -- --local',
      url: 'http://localhost:8788/api/config',
      reuseExistingServer: true,
      timeout: 30_000,
    },
    {
      command: 'npm run dev',
      url: 'http://localhost:5191',
      reuseExistingServer: true,
      timeout: 30_000,
    },
  ],
});
