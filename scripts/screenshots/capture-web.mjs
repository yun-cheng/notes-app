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
  await page
    .waitForFunction(
      () => Array.from(document.images).every((img) => img.complete),
      { timeout: 8_000 },
    )
    .catch(() => {});
  await page.waitForTimeout(extraMs);
}

async function capturePage(page, variantDir, screenId, path, extraMs = 450, waitForSelector = null) {
  await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  if (waitForSelector) {
    await page.waitForSelector(waitForSelector, { state: 'visible', timeout: 15_000 });
  }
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

        // Discover canonical demo vaults and note ID from `/api/me` + `/api/sync/pull`
        // so Web, Android Fast JVM, and Android Emulator all capture the exact same space & entry.
        const { personalVaultId, lockedVaultId, sampleCardId } = await page.evaluate(async () => {
          const me = await fetch('/api/me').then((r) => r.json()).catch(() => ({ vaults: [] }));
          const vaults = Array.isArray(me?.vaults) ? me.vaults : [];
          const personal =
            vaults.find((v) => v.name === 'Personal' && v.lock !== 'pin') ??
            vaults.find((v) => v.lock !== 'pin');
          const locked =
            vaults.find((v) => v.name === 'Diary' && v.lock === 'pin') ??
            vaults.find((v) => v.lock === 'pin');
          const lockedIds = new Set(vaults.filter((v) => v.lock === 'pin').map((v) => v.id));

          const pull = await fetch('/api/sync/pull?since=0').then((r) => r.json()).catch(() => ({ records: [] }));
          const records = pull.records ?? [];
          const preferred = records.find((r) => r.id === 'demo-note-launch' && !r.deleted);
          const fallback = records.find((r) => {
            if (r.deleted || lockedIds.has(r.vault_id)) return false;
            if (personal && r.vault_id !== personal.id) return false;
            try {
              const p = JSON.parse(r.payload);
              return (p.type === 'note' || p.type === 'todo') && !p.archived && !p.template && p.title;
            } catch {
              return false;
            }
          });
          return {
            personalVaultId: personal?.id ?? null,
            lockedVaultId: locked?.id ?? null,
            sampleCardId: preferred?.id ?? fallback?.id ?? null,
          };
        });

        if (!personalVaultId) throw new Error('Could not find unlocked Personal demo vault from /api/me');
        if (!lockedVaultId) throw new Error('Could not find PIN-locked Diary demo vault from /api/me');
        if (!sampleCardId) throw new Error('Could not find sample demo card from /api/sync/pull');

        const vaultParam = encodeURIComponent(personalVaultId);
        const routes = [
          ['journal', `/journal?vault=${vaultParam}`, 700, null],
          ['board', `/journal?vault=${vaultParam}&board=state`, 600, null],
          ['calendar', '/calendar', 500, null],
          ['timeline', '/timeline', 500, null],
          ['photos', '/photos', 900, null],
          ['links', '/links', 500, null],
          ['files', '/files', 500, null],
          ['map', '/map', 1600, null],
          ['spaces', '/vaults', 500, null],
          ['tags', '/tags', 500, null],
          ['search', '/search', 500, null],
          ['trash', '/trash', 500, null],
          ['history', '/history', 500, null],
          ['settings', '/settings', 500, null],
        ];

        for (const [id, route, delayMs, selector] of routes) {
          await capturePage(page, variantDir, id, route, delayMs, selector);
        }

        await capturePage(
          page,
          variantDir,
          'entry-sheet',
          `/journal/${encodeURIComponent(sampleCardId)}`,
          700,
          '.note-sheet',
        );
        await capturePage(
          page,
          variantDir,
          'locked-space',
          `/journal?vault=${encodeURIComponent(lockedVaultId)}`,
          600,
          null,
        );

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
