#!/usr/bin/env node
/**
 * Records short interaction flow videos (MP4/WebM) on the Web app across Desktop (1440x900)
 * and Mobile (390x844) using Playwright's built-in video recording.
 *
 * Usage:
 *   node scripts/screenshots/capture-web-videos.mjs --out screenshots-web --base-url http://localhost:5191 --videos all
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { resolveVideos } from './resolve-screens.mjs';

function arg(name, fallback = '') {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const outDir = resolve(arg('--out', 'screenshots-out/web'));
const baseURL = arg('--base-url', process.env.E2E_BASE_URL ?? 'http://localhost:5191').replace(/\/$/, '');
const flows = resolveVideos(arg('--videos', process.env.CAPTURE_VIDEOS ?? 'all'));

if (flows.length === 0) {
  console.log('No video flows requested; skipping Web video capture.');
  process.exit(0);
}

const systemChrome = process.env.CI
  ? undefined
  : [
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ].find((p) => existsSync(p));

const viewportArg = arg('--viewports', process.env.CAPTURE_VIEWPORTS ?? '');
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 390, height: 844 },
].filter((vp) => !viewportArg || viewportArg.split(/[,\s]+/).includes(vp.name));

function hasFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function settle(page, extraMs = 450) {
  await page
    .waitForFunction(
      () => {
        if (document.querySelectorAll('.boot').length > 0) return false;
        const main = document.querySelector('#root main');
        return !!main && (main.textContent?.trim().length ?? 0) > 0;
      },
      { timeout: 20_000 },
    )
    .catch(() => {});
  await page.waitForTimeout(extraMs);
}

async function signInDemo(page) {
  await page.goto(`${baseURL}/demo`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  await page.waitForURL((u) => !u.pathname.startsWith('/demo'), { timeout: 20_000 });
  await settle(page, 600);
  const demoMeta = await page.evaluate(async () => {
    const me = await fetch('/api/me').then((r) => r.json()).catch(() => ({ vaults: [] }));
    const vaults = Array.isArray(me?.vaults) ? me.vaults : [];
    const personal = vaults.find((v) => v.name === 'Personal' && v.lock !== 'pin') ?? vaults.find((v) => v.lock !== 'pin');
    const shared = vaults.find((v) => v.name === 'Family' && v.lock !== 'pin') ?? vaults.find((v) => (v.members ?? 1) > 1 && v.lock !== 'pin') ?? personal;
    const locked = vaults.find((v) => v.name === 'Diary' && v.lock === 'pin') ?? vaults.find((v) => v.lock === 'pin');
    return {
      personalVaultId: personal?.id ?? null,
      sharedVaultId: shared?.id ?? null,
      lockedVaultId: locked?.id ?? null,
    };
  });
  return demoMeta;
}

async function waitForSyncIdle(page) {
  await page.waitForFunction(
    () => !!document.querySelector('.sync-badge.is-synced') && document.querySelectorAll('.bubble').length >= 3,
    { timeout: 35_000 },
  );
  // Give the feed a brief moment to settle after initial sync before recording.
  await page.waitForTimeout(1200);
}

async function waitForStableFeed(page) {
  await page.waitForFunction(
    () => !!document.querySelector('.sync-badge.is-synced') && document.querySelectorAll('.bubble').length >= 3,
    { timeout: 25_000 },
  );
  await page.waitForTimeout(600);
}

async function pickPlainBubble(page, offsetFromEnd = 1) {
  const plainBubbles = page.locator('.bubble:not(:has(.voice)):not(:has(img)):not(:has(.file-chip))');
  const plainCount = await plainBubbles.count();
  const list = plainCount >= offsetFromEnd ? plainBubbles : page.locator('.bubble');
  const target = offsetFromEnd === 1 ? list.last() : list.nth(-offsetFromEnd);
  await target.scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForTimeout(300);
  return target;
}

async function openContextMenu(page, offsetFromEnd = 1) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const bubble = await pickPlainBubble(page, offsetFromEnd);
    await bubble.click({ button: 'right', position: { x: 24, y: 18 } });
    try {
      await page.waitForSelector('.context-menu[aria-label="Entry"]', { state: 'visible', timeout: 4_000 });
      return bubble;
    } catch {
      await page.waitForTimeout(600);
    }
  }
  await page.waitForSelector('.context-menu[aria-label="Entry"]', { state: 'visible', timeout: 6_000 });
  return pickPlainBubble(page, offsetFromEnd);
}

/** Clicks a menu item inside a position:fixed context menu without triggering scroll-to-close. */
async function clickMenuItem(page, name, offsetFromEnd = 1) {
  const loc = page.getByRole('menuitem', { name }).first();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await loc.waitFor({ state: 'visible', timeout: 4_000 });
      await loc.dispatchEvent('click', undefined, { timeout: 4_000 });
      return;
    } catch {
      await openContextMenu(page, offsetFromEnd);
    }
  }
  await loc.waitFor({ state: 'visible', timeout: 4_000 });
  await loc.dispatchEvent('click', undefined, { timeout: 4_000 });
}

/**
 * Runs a single demo flow and returns the number of seconds of initial setup/navigation
 * to trim from the start of the recording so the final MP4 opens directly on the live UI.
 */
async function runFlow(page, flowId, demoMeta, flowStartMs) {
  const { personalVaultId, sharedVaultId, lockedVaultId } = demoMeta;
  const vaultParam = encodeURIComponent(personalVaultId);
  const markReady = () => Math.max(0.4, (Date.now() - flowStartMs) / 1000 - 0.35);

  if (flowId === 'flow-context-menu') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForStableFeed(page);
    const trimSec = markReady();
    await openContextMenu(page, 1);
    await page.waitForTimeout(850);
    if (!(await page.getByRole('menuitem', { name: 'More…' }).first().isVisible().catch(() => false))) {
      await openContextMenu(page, 1);
    }
    await clickMenuItem(page, 'More…');
    await page.waitForTimeout(950);
    const backBtn = page.locator('button[aria-label="Back to the menu"]').first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.dispatchEvent('click').catch(() => {});
    }
    await page.waitForTimeout(750);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    return trimSec;
  }

  if (flowId === 'flow-compose-send') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.composer__prose', { state: 'visible', timeout: 15_000 });
    await waitForStableFeed(page);
    const trimSec = markReady();
    const composer = page.locator('.composer__prose').first();
    await composer.click();
    await page.waitForTimeout(300);
    await composer.pressSequentially('Quick weekend packing checklist', { delay: 45 });
    await page.waitForTimeout(600);
    await composer.press('Enter');
    await page.waitForTimeout(1100);
    return trimSec;
  }

  if (flowId === 'flow-search-filter') {
    await page.goto(`${baseURL}/search`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.search-box__input', { state: 'visible', timeout: 15_000 });
    await settle(page, 600);
    const trimSec = markReady();
    const input = page.locator('.search-box__input').first();
    await input.click();
    await input.pressSequentially('plan', { delay: 90 });
    await page.waitForSelector('.search-filters', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(800);
    for (const label of ['Notes', 'Todos', 'Archived']) {
      const chip = page.locator('.search-filters button', { hasText: label }).first();
      if (await chip.isVisible().catch(() => false)) {
        await chip.click();
        await page.waitForTimeout(750);
      }
    }
    return trimSec;
  }

  if (flowId === 'flow-multi-select') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForStableFeed(page);
    const trimSec = markReady();
    await openContextMenu(page, 1);
    await page.waitForTimeout(500);
    if (!(await page.getByRole('menuitem', { name: 'Select' }).first().isVisible().catch(() => false))) {
      await openContextMenu(page, 1);
    }
    await clickMenuItem(page, 'Select');
    await page.waitForTimeout(550);
    const b2 = await pickPlainBubble(page, 2);
    await b2.click({ position: { x: 16, y: 16 }, force: true });
    await page.waitForTimeout(800);
    const archiveBtn = page.locator('button[aria-label="Archive"]').first();
    if (await archiveBtn.isVisible().catch(() => false)) {
      await archiveBtn.click();
      await page.waitForTimeout(700);
      const undoBtn = page.locator('.toast button', { hasText: 'Undo' }).first();
      if (await undoBtn.isVisible().catch(() => false)) {
        await undoBtn.click();
        await page.waitForTimeout(700);
      }
    } else {
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
    }
    return trimSec;
  }

  if (flowId === 'flow-board-drag') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}&board=state`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await settle(page, 1000);
    const trimSec = markReady();
    const cols = page.locator('.board__column');
    const card = page.locator('.board__card').first();
    if ((await cols.count()) >= 2 && (await card.isVisible().catch(() => false))) {
      await card.hover().catch(() => {});
      await page.waitForTimeout(500);
      await card.dragTo(cols.nth(1)).catch(() => {});
      await page.waitForTimeout(900);
    } else {
      await page.waitForTimeout(900);
    }
    return trimSec;
  }

  if (flowId === 'flow-editor-rich') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForStableFeed(page);
    const trimSec = markReady();
    const b = await pickPlainBubble(page, 1);
    await b.click({ position: { x: 16, y: 16 } });
    await page.waitForSelector('.note-sheet', { state: 'visible', timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(600);
    await page.locator('button[aria-label="Formatting"]').first().click().catch(() => {});
    await page.waitForTimeout(900);
    await page.locator('button[aria-label="Tags"]').first().click().catch(() => {});
    await page.waitForTimeout(800);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    return trimSec;
  }

  if (flowId === 'flow-wiki-links') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.composer__prose', { state: 'visible', timeout: 15_000 });
    await waitForStableFeed(page);
    const trimSec = markReady();
    const composer = page.locator('.composer__prose').first();
    await composer.click();
    await page.waitForTimeout(300);
    await composer.pressSequentially('Related to [[plan', { delay: 65 });
    await page.waitForTimeout(900);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(900);
    return trimSec;
  }

  if (flowId === 'flow-photo-viewer') {
    await page.goto(`${baseURL}/photos`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.photo-tile__open', { state: 'visible', timeout: 15_000 });
    await settle(page, 800);
    const trimSec = markReady();
    await page.locator('.photo-tile__open').first().click();
    await page.waitForTimeout(900);
    await page.locator('button[aria-label="Details"]').first().click().catch(() => {});
    await page.waitForTimeout(1000);
    await page.locator('button[aria-label="Details"]').first().click().catch(() => {});
    await page.waitForTimeout(400);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(800);
    return trimSec;
  }

  if (flowId === 'flow-space-switcher') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForStableFeed(page);
    const trimSec = markReady();
    await page.waitForTimeout(500);
    if (sharedVaultId) {
      await page.goto(`${baseURL}/journal?vault=${encodeURIComponent(sharedVaultId)}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await settle(page, 900);
    }
    if (lockedVaultId) {
      await page.goto(`${baseURL}/journal?vault=${encodeURIComponent(lockedVaultId)}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await settle(page, 900);
    }
    return trimSec;
  }

  if (flowId === 'flow-reactions-translate') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForStableFeed(page);
    const trimSec = markReady();
    const bubble = await pickPlainBubble(page, 1);
    await bubble.hover().catch(() => {});
    await page.waitForTimeout(200);
    const reactBtn = bubble.locator('button[aria-label="Add a reaction"]').first();
    const fallbackBtn = page.locator('button[aria-label="Add a reaction"]').last();
    if (await reactBtn.count()) {
      await reactBtn.click({ force: true });
    } else {
      await fallbackBtn.scrollIntoViewIfNeeded().catch(() => {});
      await fallbackBtn.click({ force: true }).catch(() => {});
    }
    await page.waitForSelector('.reaction-menu', { state: 'visible', timeout: 5_000 }).catch(() => {});
    await page.waitForTimeout(800);
    const cell = page.locator('.reaction-menu .emoji-cell').first();
    if (await cell.isVisible().catch(() => false)) {
      await cell.click();
      await page.waitForTimeout(900);
    }
    return trimSec;
  }

  if (flowId === 'flow-reply-forward') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForStableFeed(page);
    const trimSec = markReady();
    await openContextMenu(page, 1);
    await page.waitForTimeout(500);
    if (!(await page.getByRole('menuitem', { name: 'Reply' }).first().isVisible().catch(() => false))) {
      await openContextMenu(page, 1);
    }
    await clickMenuItem(page, 'Reply');
    await page.waitForTimeout(850);
    await openContextMenu(page, 1);
    await clickMenuItem(page, 'Forward to…');
    await page.waitForTimeout(950);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    return trimSec;
  }
  return 0.6;
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const canTranscode = hasFfmpeg();
  const browser = await chromium.launch({
    ...(systemChrome ? { executablePath: systemChrome } : {}),
  });

  const workTmp = join(tmpdir(), `notes-web-videos-${Date.now()}`);
  mkdirSync(workTmp, { recursive: true });

  try {
    for (const vp of VIEWPORTS) {
      const variantDir = join(outDir, `web-${vp.name}-light`);
      mkdirSync(variantDir, { recursive: true });
      const recDir = join(workTmp, vp.name);
      mkdirSync(recDir, { recursive: true });

      // Reuse one BrowserContext per viewport so all 11 flows share the already-synced IndexedDB.
      // Playwright records a separate video file for each `ctx.newPage()` when `page.close()` runs.
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        colorScheme: 'light',
        recordVideo: { dir: recDir, size: { width: vp.width, height: vp.height } },
      });

      const warmupPage = await ctx.newPage();
      const warmupVideo = warmupPage.video();
      const demoMeta = await signInDemo(warmupPage);
      if (!demoMeta.personalVaultId) throw new Error('Could not discover Personal demo vault for video capture');
      await warmupPage.goto(`${baseURL}/journal?vault=${encodeURIComponent(demoMeta.personalVaultId)}`, {
        waitUntil: 'domcontentloaded',
        timeout: 25_000,
      });
      await waitForSyncIdle(warmupPage);
      await warmupPage.close();
      const warmupRaw = await warmupVideo?.path().catch(() => null);
      if (warmupRaw && existsSync(warmupRaw)) rmSync(warmupRaw, { force: true });

      for (const flowId of flows) {
        console.log(`Recording web-${vp.name}-light/${flowId}...`);
        const flowStartMs = Date.now();
        const page = await ctx.newPage();
        const video = page.video();
        const trimSec = await runFlow(page, flowId, demoMeta, flowStartMs);
        await page.close();
        const rawPath = await video?.path();
        if (rawPath && existsSync(rawPath)) {
          if (canTranscode) {
            const mp4Out = join(variantDir, `${flowId}.mp4`);
            // Trim initial navigation frames and encode compact web-ready H.264 MP4.
            execFileSync(
              'ffmpeg',
              [
                '-y',
                '-ss', trimSec.toFixed(2),
                '-i', rawPath,
                '-vf', 'fps=20,scale=trunc(iw/2)*2:trunc(ih/2)*2',
                '-c:v', 'libx264',
                '-preset', 'veryfast',
                '-crf', '28',
                '-pix_fmt', 'yuv420p',
                '-movflags', '+faststart',
                '-an',
                mp4Out,
              ],
              { stdio: 'ignore' },
            );
          } else {
            copyFileSync(rawPath, join(variantDir, `${flowId}.webm`));
          }
          rmSync(rawPath, { force: true });
        }
      }
      await ctx.close();
    }
  } finally {
    rmSync(workTmp, { recursive: true, force: true });
    await browser.close();
  }
  console.log(`Web flow videos written to ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
