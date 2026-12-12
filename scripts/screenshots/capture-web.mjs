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

async function capturePage(
  page,
  vp,
  variantDir,
  screenId,
  path,
  extraMs = 450,
  waitForSelector = null,
  fullPage = false,
) {
  await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  if (waitForSelector) {
    await page.waitForSelector(waitForSelector, { state: 'visible', timeout: 15_000 });
  }
  await settle(page, extraMs);
  if (fullPage) {
    const contentHeight = await page.evaluate(() => {
      const docH = Math.max(
        document.documentElement.scrollHeight,
        document.body?.scrollHeight || 0,
      );
      let maxInner = 0;
      for (const el of document.querySelectorAll('.main, .page')) {
        const rect = el.getBoundingClientRect();
        maxInner = Math.max(maxInner, Math.ceil(rect.top + el.scrollHeight + 48));
      }
      return Math.max(docH, maxInner);
    });
    const targetHeight = Math.min(Math.max(vp.height, contentHeight), 4800);
    if (targetHeight > vp.height + 16) {
      await page.setViewportSize({ width: vp.width, height: targetHeight });
      await settle(page, 250);
    }
    await page.screenshot({ path: join(variantDir, `${screenId}.png`), animations: 'disabled' });
    if (targetHeight > vp.height + 16) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
    }
  } else {
    await page.screenshot({ path: join(variantDir, `${screenId}.png`), animations: 'disabled' });
  }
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
        await capturePage(page, vp, variantDir, 'sign-in', '/journal', 500);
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
        // [id, route, delayMs, selector, fullPage]
        const routes = [
          ['journal', `/journal?vault=${vaultParam}`, 700, null, false],
          ['board', `/journal?vault=${vaultParam}&board=state`, 600, null, false],
          ['today', '/today', 500, null, false],
          ['upcoming', '/upcoming', 500, null, false],
          ['calendar', '/calendar', 500, null, false],
          ['timeline', '/timeline', 500, null, false],
          ['photos', '/photos', 900, null, false],
          ['links', '/links', 500, null, false],
          ['files', '/files', 500, null, false],
          ['map', '/map', 1600, null, false],
          ['spaces', '/vaults', 500, null, true],
          ['space-settings', `/vault/${vaultParam}`, 600, null, true],
          ['tags', '/tags', 500, null, true],
          ['search', '/search', 500, null, false],
          ['archive', '/archive', 500, null, false],
          ['templates', '/templates', 500, null, false],
          ['trash', '/trash', 500, null, false],
          ['history', '/history', 500, null, false],
          ['settings', '/settings', 500, null, true],
          ['settings-account', '/settings/account', 600, null, true],
          ['settings-notifications', '/settings/notifications', 600, null, true],
          ['settings-appearance', '/settings/appearance', 600, null, true],
          ['settings-writing', '/settings/writing', 600, null, true],
          ['settings-privacy', '/settings/privacy', 800, null, true],
          ['settings-data', '/settings/data', 800, null, true],
          ['settings-feedback', '/feedback', 600, null, true],
        ];

        for (const [id, route, delayMs, selector, fullPage] of routes) {
          await capturePage(page, vp, variantDir, id, route, delayMs, selector, fullPage);
        }

        await capturePage(
          page,
          vp,
          variantDir,
          'entry-sheet',
          `/journal/${encodeURIComponent(sampleCardId)}`,
          700,
          '.note-sheet',
          false,
        );
        await capturePage(
          page,
          vp,
          variantDir,
          'locked-space',
          `/journal?vault=${encodeURIComponent(lockedVaultId)}`,
          600,
          null,
          false,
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
