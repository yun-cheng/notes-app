import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

const systemChrome = process.env.CI
  ? undefined
  : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) =>
      existsSync(p),
    );

/** Runs Playwright against the real minified `dist/` bundle (`vite preview`) and Workbox Service Worker. */
export default defineConfig({
  testDir: './e2e-prod',
  timeout: 60_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_PROD_URL ?? 'http://localhost:5192',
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
      command: 'npx vite preview --port 5192 --strictPort',
      url: 'http://localhost:5192/',
      reuseExistingServer: true,
      timeout: 30_000,
    },
  ],
});
