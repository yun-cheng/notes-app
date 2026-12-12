#!/usr/bin/env node
/**
 * Captures every canonical screen in `scripts/screenshots/screens.json` on the Web app
 * across Desktop (1440x900), Tablet (840x1180), and Mobile (390x844), in both Light and Dark themes.
 *
 * Requires the local API + seeded demo DB + Vite web server running (see `.github/workflows/screenshots.yml`).
 * Usage: node scripts/screenshots/capture-web.mjs --out /tmp/screenshots-web [--base-url http://localhost:5191]
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';

function arg(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const outDir = resolve(arg('--out', 'screenshots-out/web'));
const baseURL = arg('--base-url', process.env.E2E_BASE_URL ?? 'http://localhost:5191').replace(/\/$/, '');

const systemChrome = process.env.CI
  ? undefined
  : [
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].find((p) => existsSync(p));

const VIEWPORTS = [
  { name: 'desktop', width: 1440, height: 900, deviceScaleFactor: 2 },
  { name: 'tablet', width: 840, height: 1180, deviceScaleFactor: 2 },
  { name: 'mobile', width: 390, height: 844, deviceScaleFactor: 2 },
];

const THEMES = ['light', 'dark'];

async function settle(page, extraMs = 450) {
  await page.waitForFunction(() => document.querySelectorAll('.boot').length === 0, { timeout: 15_000 }).catch(() => {});
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
  await page.waitForTimeout(extraMs);
}

async function capturePage(page, variantDir, screenId, path, extraMs = 450) {
  await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  await settle(page, extraMs);
  await page.screenshot({ path: join(variantDir, `${screenId}.png`), animations: 'disabled' });
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({
    ...(systemChrome ? { executablePath: systemChrome } : {}),
  });

  try {
    // 1. Capture unauthenticated sign-in screen across all viewports & themes.
    for (const vp of VIEWPORTS) {
      for (const theme of THEMES) {
        const variantDir = join(outDir, `web-${vp.name}-${theme}`);
        mkdirSync(variantDir, { recursive: true });
        const ctx = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.deviceScaleFactor,
          colorScheme: theme,
        });
        const page = await ctx.newPage();
        await capturePage(page, variantDir, 'sign-in', '/journal', 500);
        await ctx.close();
      }
    }

    // 2. Capture all signed-in screens using the local demo account.
    for (const vp of VIEWPORTS) {
      for (const theme of THEMES) {
        const variant = `web-${vp.name}-${theme}`;
        const variantDir = join(outDir, variant);
        mkdirSync(variantDir, { recursive: true });
        console.log(`Capturing ${variant}...`);

        const ctx = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          deviceScaleFactor: vp.deviceScaleFactor,
          colorScheme: theme,
        });
        const page = await ctx.newPage();

        // Sign into the seeded local demo account.
        await page.goto(`${baseURL}/demo`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        await page.waitForURL((u) => !u.pathname.startsWith('/demo'), { timeout: 20_000 });
        await settle(page, 900);

        // Discover one unlocked note ID (for entry-sheet) and one PIN-locked vault ID (for locked-space).
        const { sampleCardId, lockedVaultId } = await page.evaluate(async () => {
          const vaultsRes = await fetch('/api/vaults').then((r) => r.json()).catch(() => ({ vaults: [] }));
          const vaults = Array.isArray(vaultsRes) ? vaultsRes : vaultsRes.vaults ?? [];
          const locked = vaults.find((v) => v.lock === 'pin');
          const lockedIds = new Set(vaults.filter((v) => v.lock === 'pin').map((v) => v.id));

          const pull = await fetch('/api/sync/pull?since=0').then((r) => r.json()).catch(() => ({ records: [] }));
          const records = pull.records ?? [];
          const candidate = records.find((r) => {
            if (r.deleted || lockedIds.has(r.vault_id)) return false;
            try {
              const p = JSON.parse(r.payload);
              return (p.type === 'note' || p.type === 'todo') && !p.archived && !p.template && p.title;
            } catch {
              return false;
            }
          });
          return { sampleCardId: candidate?.id ?? null, lockedVaultId: locked?.id ?? null };
        });

        const routes = [
          ['journal', '/journal', 600],
          ['board', '/journal?board=state', 600],
          ['calendar', '/calendar', 500],
          ['timeline', '/timeline', 500],
          ['photos', '/photos', 700],
          ['links', '/links', 500],
          ['files', '/files', 500],
          ['map', '/map', 1600],
          ['spaces', '/vaults', 500],
          ['tags', '/tags', 500],
          ['search', '/search', 500],
          ['trash', '/trash', 500],
          ['history', '/history', 500],
          ['settings', '/settings', 500],
        ];

        for (const [id, route, delayMs] of routes) {
          await capturePage(page, variantDir, id, route, delayMs);
        }

        if (sampleCardId) {
          await capturePage(page, variantDir, 'entry-sheet', `/journal/${sampleCardId}`, 600);
        }
        if (lockedVaultId) {
          await capturePage(page, variantDir, 'locked-space', `/journal?vault=${lockedVaultId}`, 600);
        }

        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(`Web screenshots written to ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
