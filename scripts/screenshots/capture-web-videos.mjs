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

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 390, height: 844 },
];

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
  const personalVaultId = await page.evaluate(async () => {
    const me = await fetch('/api/me').then((r) => r.json()).catch(() => ({ vaults: [] }));
    const vaults = Array.isArray(me?.vaults) ? me.vaults : [];
    return (vaults.find((v) => v.name === 'Personal' && v.lock !== 'pin') ?? vaults.find((v) => v.lock !== 'pin'))?.id ?? null;
  });
  return personalVaultId;
}

async function pickPlainBubble(page, offsetFromEnd = 1) {
  const plainBubbles = page.locator('.bubble:not(:has(.voice)):not(:has(img))');
  const plainCount = await plainBubbles.count();
  const list = plainCount >= offsetFromEnd ? plainBubbles : page.locator('.bubble');
  const count = await list.count();
  const target = list.nth(Math.max(0, count - offsetFromEnd));
  await target.scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  return target;
}

async function runFlow(page, flowId, personalVaultId) {
  const vaultParam = encodeURIComponent(personalVaultId);
  if (flowId === 'flow-context-menu') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.bubble', { state: 'visible', timeout: 15_000 });
    await settle(page, 500);
    const bubble = await pickPlainBubble(page, 1);
    await bubble.click({ button: 'right', position: { x: 16, y: 16 } });
    await page.waitForSelector('.context-menu, [role="menu"]', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(900);
    await page.getByRole('menuitem', { name: 'More…' }).click();
    await page.waitForTimeout(1000);
    await page.locator('button[aria-label="Back to the menu"]').first().click();
    await page.waitForTimeout(800);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    return;
  }

  if (flowId === 'flow-compose-send') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.composer__prose', { state: 'visible', timeout: 15_000 });
    await settle(page, 500);
    const composer = page.locator('.composer__prose').first();
    await composer.click();
    await page.waitForTimeout(300);
    await composer.pressSequentially('Quick weekend packing checklist', { delay: 45 });
    await page.waitForTimeout(600);
    await composer.press('Enter');
    await page.waitForTimeout(1100);
    return;
  }

  if (flowId === 'flow-search-filter') {
    await page.goto(`${baseURL}/search`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.search-box__input', { state: 'visible', timeout: 15_000 });
    await settle(page, 400);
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
    return;
  }

  if (flowId === 'flow-multi-select') {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.bubble', { state: 'visible', timeout: 15_000 });
    await settle(page, 500);
    const b1 = await pickPlainBubble(page, 1);
    await b1.click({ button: 'right', position: { x: 16, y: 16 } });
    await page.waitForSelector('.context-menu, [role="menu"]', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(500);
    await page.getByRole('menuitem', { name: 'Select' }).click();
    await page.waitForTimeout(550);
    const b2 = await pickPlainBubble(page, 2);
    await b2.click({ position: { x: 16, y: 16 } });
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
  }
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const canTranscode = hasFfmpeg();
  const browser = await chromium.launch({
    ...(systemChrome ? { executablePath: systemChrome } : {}),
  });

  // Grab a reusable signed-in storage state once so the video doesn't waste time on /demo login.
  const authCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const authPage = await authCtx.newPage();
  const personalVaultId = await signInDemo(authPage);
  if (!personalVaultId) throw new Error('Could not discover Personal demo vault for video capture');
  const storageState = await authCtx.storageState();
  await authCtx.close();

  const workTmp = join(tmpdir(), `notes-web-videos-${Date.now()}`);
  mkdirSync(workTmp, { recursive: true });

  try {
    for (const vp of VIEWPORTS) {
      const variantDir = join(outDir, `web-${vp.name}-light`);
      mkdirSync(variantDir, { recursive: true });
      for (const flowId of flows) {
        console.log(`Recording web-${vp.name}-light/${flowId}...`);
        const recDir = join(workTmp, `${vp.name}-${flowId}`);
        mkdirSync(recDir, { recursive: true });
        const ctx = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          colorScheme: 'light',
          storageState,
          recordVideo: { dir: recDir, size: { width: vp.width, height: vp.height } },
        });
        const page = await ctx.newPage();
        const video = page.video();
        await runFlow(page, flowId, personalVaultId);
        await ctx.close();
        const rawPath = await video?.path();
        if (rawPath && existsSync(rawPath)) {
          if (canTranscode) {
            const mp4Out = join(variantDir, `${flowId}.mp4`);
            // Trim initial ~0.6s navigation blank and encode compact web-ready H.264 MP4.
            execFileSync(
              'ffmpeg',
              [
                '-y',
                '-ss', '0.6',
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
        }
      }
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
