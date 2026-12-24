#!/usr/bin/env node
/**
 * Records short interaction flow videos (MP4/WebM) on the Web app across Desktop (1280x800)
 * and Mobile (390x844) using Playwright's built-in video recording.
 *
 * Usage:
 *   node scripts/screenshots/capture-web-videos.mjs --out screenshots-web --base-url http://localhost:5191 --videos all
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { resolveVideos } from './resolve-screens.mjs';
import {
  arg,
  clickMenuItem,
  openContextMenu,
  openReactionsPicker,
  pickPlainBubble,
  settle,
  signInDemo,
  systemChrome,
  waitForSyncedFeed,
} from './web-helpers.mjs';

const outDir = resolve(arg('--out', 'screenshots-out/web'));
const baseURL = arg('--base-url', process.env.E2E_BASE_URL ?? 'http://localhost:5191').replace(/\/$/, '');
const flows = resolveVideos(arg('--videos', process.env.CAPTURE_VIDEOS ?? 'all'));

if (flows.length === 0) {
  console.log('No video flows requested; skipping Web video capture.');
  process.exit(0);
}

const viewportArg = arg('--viewports', process.env.CAPTURE_VIEWPORTS ?? '');
const requestedViewports = viewportArg
  ? new Set(
      viewportArg
        .split(/[,\s]+/)
        .map((v) => v.trim().toLowerCase())
        .filter(Boolean),
    )
  : null;
const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 390, height: 844 },
].filter((vp) => !requestedViewports || requestedViewports.has(vp.name));

if (VIEWPORTS.length === 0) {
  throw new Error(`No matching viewports for --viewports="${viewportArg}" (valid: desktop, mobile)`);
}

function hasFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Computes how many seconds of initial page-load/sync footage to trim from the start of a clip,
 * preserving 0.35s of settled lead-in (minimum 0.4s trim) so videos open cleanly on live UI.
 */
function trimSecondsSince(flowStartMs) {
  return Math.max(0.4, (Date.now() - flowStartMs) / 1000 - 0.35);
}

const FLOW_HANDLERS = {
  async 'flow-context-menu'(page, { vaultParam }, flowStartMs) {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForSyncedFeed(page);
    const trimSec = trimSecondsSince(flowStartMs);
    await openContextMenu(page, 1);
    await page.waitForTimeout(850);
    await clickMenuItem(page, 'More…', 1, { verifySelector: '.context-menu[aria-label="More"]' });
    await page.waitForTimeout(950);
    const backBtn = page.locator('button[aria-label="Back to the menu"]').first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.dispatchEvent('click', undefined, { timeout: 2_000 }).catch(() => {});
    }
    await page.waitForTimeout(750);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    return trimSec;
  },

  async 'flow-compose-send'(page, { vaultParam }, flowStartMs) {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.composer__prose', { state: 'visible', timeout: 15_000 });
    await waitForSyncedFeed(page);
    const trimSec = trimSecondsSince(flowStartMs);
    const composer = page.locator('.composer__prose').first();
    await composer.click();
    await page.waitForTimeout(300);
    await composer.pressSequentially('Quick weekend packing checklist', { delay: 45 });
    await page.waitForTimeout(600);
    await composer.press('Enter');
    await page.waitForTimeout(1100);
    return trimSec;
  },

  async 'flow-search-filter'(page, _meta, flowStartMs) {
    await page.goto(`${baseURL}/search`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.search-box__input', { state: 'visible', timeout: 15_000 });
    await settle(page, 600);
    const trimSec = trimSecondsSince(flowStartMs);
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
  },

  async 'flow-multi-select'(page, { vaultParam }, flowStartMs) {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForSyncedFeed(page);
    const trimSec = trimSecondsSince(flowStartMs);
    await openContextMenu(page, 1);
    await page.waitForTimeout(500);
    await clickMenuItem(page, 'Select', 1);
    await page.waitForTimeout(550);
    const b2 = await pickPlainBubble(page, 2);
    await b2.click({ position: { x: 24, y: 18 }, force: true });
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
  },

  async 'flow-board-drag'(page, { vaultParam }, flowStartMs) {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}&board=state`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.board__column', { state: 'visible', timeout: 15_000 });
    await settle(page, 850);
    const trimSec = trimSecondsSince(flowStartMs);
    const cols = page.locator('.board__column');
    const sourceCol = cols.nth(0);
    const targetCol = cols.nth(1);
    const card = sourceCol.locator('.board__card').first();
    if ((await cols.count()) >= 2 && (await card.isVisible().catch(() => false))) {
      // Hover and drag via pointer on desktop; on narrow viewports where column 2 sits off-screen,
      // scroll column 2 into view so the flow visibly showcases both status columns.
      const targetBox = await targetCol.boundingBox();
      const vpSize = page.viewportSize();
      if (targetBox && vpSize && targetBox.x + targetBox.width / 2 < vpSize.width) {
        const grip = card.locator('.board__grip').first();
        const dragHandle = (await grip.isVisible().catch(() => false)) ? grip : card;
        await card.hover();
        await page.waitForTimeout(450);
        await dragHandle.dragTo(targetCol, { targetPosition: { x: 40, y: 60 } }).catch(() => {});
        await page.waitForTimeout(900);
      } else {
        await page.waitForTimeout(600);
        await targetCol.scrollIntoViewIfNeeded().catch(() => {});
        await page.waitForTimeout(1000);
      }
    } else {
      await page.waitForTimeout(900);
    }
    return trimSec;
  },

  async 'flow-editor-rich'(page, { vaultParam }, flowStartMs) {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForSyncedFeed(page);
    const trimSec = trimSecondsSince(flowStartMs);
    const b = await pickPlainBubble(page, 1, { excludeTodo: true });
    const box = await b.boundingBox();
    // On Web, double-clicking a bubble (or ContextMenu -> Edit) opens the full note sheet.
    await b.dblclick(box ? { position: { x: Math.floor(box.width / 2), y: Math.floor(box.height / 2) } } : undefined);
    await page.waitForSelector('.note-sheet', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(600);
    await page.locator('button[aria-label="Formatting"]').first().click();
    await page.waitForTimeout(900);
    await page.locator('button[aria-label="Tags"]').first().click();
    await page.waitForTimeout(800);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    return trimSec;
  },

  async 'flow-wiki-links'(page, { sampleCardId }, flowStartMs) {
    // Wiki-link (`[[`) autocomplete lives in the full note editor (`.note-sheet`), not `.composer__prose`.
    await page.goto(`${baseURL}/journal/${encodeURIComponent(sampleCardId)}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.note-sheet .ProseMirror', { state: 'visible', timeout: 15_000 });
    await settle(page, 600);
    const trimSec = trimSecondsSince(flowStartMs);
    const editor = page.locator('.note-sheet .ProseMirror').first();
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(250);
    await editor.pressSequentially('Related to [[plan', { delay: 65 });
    await page.waitForTimeout(950);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(950);
    // Close without saving so the demo note stays clean across desktop & mobile passes.
    await page
      .locator('.note-sheet button', { hasText: 'Discard' })
      .first()
      .click({ timeout: 3_000 })
      .catch(() => page.keyboard.press('Escape'));
    await page.waitForTimeout(300);
    return trimSec;
  },

  async 'flow-photo-viewer'(page, _meta, flowStartMs) {
    await page.goto(`${baseURL}/photos`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.photo-tile__open', { state: 'visible', timeout: 15_000 });
    await settle(page, 800, { waitForImages: true });
    const trimSec = trimSecondsSince(flowStartMs);
    const photoTiles = page.locator('.photo-tile__open[aria-label^="Photo "]');
    const tile = (await photoTiles.count()) > 0 ? photoTiles.first() : page.locator('.photo-tile__open').first();
    await tile.click();
    await page.waitForSelector('button[aria-label="Details"]', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(800);
    await page.locator('button[aria-label="Details"]').first().click();
    await page.waitForSelector('.viewer__info', { state: 'visible', timeout: 6_000 });
    await page.waitForTimeout(1000);
    await page.locator('button[aria-label="Details"]').first().click();
    await page.waitForTimeout(400);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(800);
    return trimSec;
  },

  async 'flow-space-switcher'(page, { vaultParam, sharedVaultId, lockedVaultId }, flowStartMs) {
    if (!sharedVaultId) throw new Error('Could not find shared demo space (Family) for flow-space-switcher');
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForSyncedFeed(page);
    const trimSec = trimSecondsSince(flowStartMs);
    await page.waitForTimeout(500);
    await page.goto(`${baseURL}/journal?vault=${encodeURIComponent(sharedVaultId)}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await settle(page, 900);
    if (lockedVaultId) {
      await page.goto(`${baseURL}/journal?vault=${encodeURIComponent(lockedVaultId)}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
      await settle(page, 900);
    }
    return trimSec;
  },

  async 'flow-reactions-translate'(page, { vaultParam }, flowStartMs) {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForSyncedFeed(page);
    const trimSec = trimSecondsSince(flowStartMs);
    await openReactionsPicker(page, 1);
    await page.waitForTimeout(800);
    // Pick an emoji not yet reacted by this account so Desktop and Mobile both visibly add a reaction.
    const unpicked = page.locator('.reaction-menu .emoji-cell:not(.is-mine)').first();
    const cell = (await unpicked.count()) > 0 ? unpicked : page.locator('.reaction-menu .emoji-cell').first();
    await cell.click();
    await page.waitForTimeout(900);
    return trimSec;
  },

  async 'flow-reply-forward'(page, { vaultParam }, flowStartMs) {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForSyncedFeed(page);
    const trimSec = trimSecondsSince(flowStartMs);
    await openContextMenu(page, 1);
    await page.waitForTimeout(500);
    await clickMenuItem(page, 'Reply', 1);
    await page.waitForTimeout(850);
    await openContextMenu(page, 1);
    await clickMenuItem(page, 'Forward to…', 1, { verifySelector: '.context-menu[aria-label="Forward to"]' });
    await page.waitForTimeout(950);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    return trimSec;
  },
};

async function runFlow(page, flowId, demoMeta, flowStartMs) {
  const handler = FLOW_HANDLERS[flowId];
  if (!handler) throw new Error(`Unknown Web video flow: ${flowId}`);
  return handler(page, { ...demoMeta, vaultParam: encodeURIComponent(demoMeta.personalVaultId) }, flowStartMs);
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const canTranscode = hasFfmpeg();
  const browser = await chromium.launch({
    ...(systemChrome ? { executablePath: systemChrome } : {}),
  });

  const workTmp = mkdtempSync(join(tmpdir(), 'notes-web-videos-'));

  try {
    for (const vp of VIEWPORTS) {
      const variantDir = join(outDir, `web-${vp.name}-light`);
      mkdirSync(variantDir, { recursive: true });
      const recDir = join(workTmp, vp.name);
      mkdirSync(recDir, { recursive: true });

      // Reuse one BrowserContext per viewport so all flows share the already-synced IndexedDB.
      // Playwright records a separate video file for each `ctx.newPage()` when `page.close()` runs.
      const ctx = await browser.newContext({
        viewport: { width: vp.width, height: vp.height },
        colorScheme: 'light',
        recordVideo: { dir: recDir, size: { width: vp.width, height: vp.height } },
      });

      const warmupPage = await ctx.newPage();
      const warmupVideo = warmupPage.video();
      const demoMeta = await signInDemo(warmupPage, baseURL);
      if (!demoMeta.personalVaultId) throw new Error('Could not discover Personal demo vault for video capture');
      if (!demoMeta.sampleCardId) throw new Error('Could not discover sample demo card for video capture');
      await warmupPage.goto(`${baseURL}/journal?vault=${encodeURIComponent(demoMeta.personalVaultId)}`, {
        waitUntil: 'domcontentloaded',
        timeout: 25_000,
      });
      await waitForSyncedFeed(warmupPage, { timeoutMs: 35_000, settleMs: 1200 });
      await warmupPage.close();
      const warmupRaw = await warmupVideo?.path().catch(() => null);
      if (warmupRaw && existsSync(warmupRaw)) rmSync(warmupRaw, { force: true });

      for (const flowId of flows) {
        console.log(`Recording web-${vp.name}-light/${flowId}...`);
        const page = await ctx.newPage();
        const flowStartMs = Date.now();
        const video = page.video();
        const trimSec = await runFlow(page, flowId, demoMeta, flowStartMs);
        await page.close();
        const rawPath = await video?.path();
        if (!rawPath || !existsSync(rawPath)) {
          throw new Error(`Playwright did not produce a raw recording for web-${vp.name}-light/${flowId}`);
        }
        if (canTranscode) {
          const mp4Out = join(variantDir, `${flowId}.mp4`);
          execFileSync(
            'ffmpeg',
            [
              '-y',
              '-loglevel', 'error',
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
            // Pipe stderr so a failed encode's thrown error carries ffmpeg's message.
            { stdio: ['ignore', 'ignore', 'pipe'] },
          );
          if (!existsSync(mp4Out) || statSync(mp4Out).size < 1024) {
            throw new Error(`Transcoded video is missing or empty for web-${vp.name}-light/${flowId}`);
          }
        } else {
          copyFileSync(rawPath, join(variantDir, `${flowId}.webm`));
        }
        rmSync(rawPath, { force: true });
      }
      await ctx.close();
    }
  } finally {
    // Close the browser first so in-flight recordings finalize before their temp dir is removed.
    await browser.close();
    rmSync(workTmp, { recursive: true, force: true });
  }
  console.log(`Web flow videos written to ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
