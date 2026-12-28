#!/usr/bin/env node
/**
 * Captures every canonical screen in `scripts/screenshots/screens.json` on the Web app
 * across Desktop (1440x900), Tablet (840x1180), and Mobile (390x844), in both Light and Dark themes.
 *
 * Requires the local API + seeded demo DB + Vite web server running (see `.github/workflows/screenshots.yml`).
 * Usage: node scripts/screenshots/capture-web.mjs --out /tmp/screenshots-web [--base-url http://localhost:5191]
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { resolveScreens } from './resolve-screens.mjs';
import { buildDemoFeedPayload } from './seed-screenshot-extras.mjs';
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

const __dirname = dirname(fileURLToPath(import.meta.url));
const catalog = JSON.parse(readFileSync(join(__dirname, 'screens.json'), 'utf8'));
const catalogScreenIds = new Set(catalog.screens.map((s) => s.id));

const outDir = resolve(arg('--out', 'screenshots-out/web'));
const baseURL = arg('--base-url', process.env.E2E_BASE_URL ?? 'http://localhost:5191').replace(/\/$/, '');
const screenList = resolveScreens(arg('--screens', process.env.CAPTURE_SCREENS ?? ''));
const wanted = screenList.length > 0 ? new Set(screenList) : null;
// Pre-wired handlers only run on full captures once their IDs are unlocked in `screens.json`,
// and run immediately whenever requested via `--screens` after catalog registration.
const want = (id) => (wanted ? wanted.has(id) : catalogScreenIds.has(id));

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
  { name: 'desktop', width: 1440, height: 900, deviceScaleFactor: 2 },
  { name: 'tablet', width: 840, height: 1180, deviceScaleFactor: 2 },
  { name: 'mobile', width: 390, height: 844, deviceScaleFactor: 2 },
].filter((vp) => !requestedViewports || requestedViewports.has(vp.name));

if (VIEWPORTS.length === 0) {
  throw new Error(`No matching viewports for --viewports="${viewportArg}" (valid: desktop, tablet, mobile)`);
}

const THEMES = ['light', 'dark'];

async function capturePage(page, vp, variantDir, screenId, path, { extraMs = 450, waitForSelector = null, waitTimeout = 15_000, fullPage = false } = {}) {
  await page.goto(`${baseURL}${path}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  if (waitForSelector) {
    await page.waitForSelector(waitForSelector, { state: 'visible', timeout: waitTimeout });
  }
  await settle(page, extraMs, { waitForImages: true });
  if (fullPage) {
    const contentHeight = await page.evaluate(() => {
      const docH = Math.max(
        document.documentElement.scrollHeight,
        document.body?.scrollHeight || 0,
      );
      let maxInner = 0;
      for (const el of document.querySelectorAll('.main, .page, .feed-post-page')) {
        const rect = el.getBoundingClientRect();
        maxInner = Math.max(maxInner, Math.ceil(rect.top + el.scrollHeight + 48));
      }
      return Math.max(docH, maxInner);
    });
    const targetHeight = Math.min(Math.max(vp.height, contentHeight), 4800);
    if (targetHeight > vp.height + 16) {
      await page.setViewportSize({ width: vp.width, height: targetHeight });
      await settle(page, 250, { waitForImages: true });
    }
    await page.screenshot({ path: join(variantDir, `${screenId}.png`), animations: 'disabled' });
    if (targetHeight > vp.height + 16) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
    }
  } else {
    await page.screenshot({ path: join(variantDir, `${screenId}.png`), animations: 'disabled' });
  }
}

async function captureJournalFeatures(page, variantDir, vaultParam) {
  const journalFeatureIds = [
    'feature-context-menu',
    'feature-context-menu-more',
    'feature-space-menu',
    'feature-multi-select',
    'feature-reply-composer',
    'feature-reactions',
    'feature-tag-picker',
    'feature-date-picker',
    'feature-forward-picker',
    'feature-share-dialog',
    'feature-place-picker',
    'feature-sticker-picker',
    'feature-composer-add',
    'feature-command-palette',
  ];
  if (!journalFeatureIds.some(want)) return;

  await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
  await waitForSyncedFeed(page, { timeoutMs: 25_000, settleMs: 600 });

  const captureFromMenu = async (id, menuItems, { waitSelector = null, waitMs = 300 } = {}) => {
    if (!want(id)) return;
    const expectedSelector = waitSelector ?? '.context-menu[aria-label="Entry"]';
    for (let attempt = 0; attempt < 3; attempt++) {
      await openContextMenu(page, 1);
      try {
        for (const item of menuItems) {
          await clickMenuItem(page, item, 1, { reopenContextMenu: false });
          await page.waitForTimeout(200);
        }
        await page.waitForSelector(expectedSelector, { state: 'visible', timeout: 5_000 });
        await page.waitForTimeout(waitMs);
        // Re-check visibility after waitMs so a trailing scroll cannot leave a blank menu screenshot.
        await page.waitForSelector(expectedSelector, { state: 'visible', timeout: 1_500 });
        break;
      } catch (err) {
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(350);
        if (attempt === 2) throw err;
      }
    }
    await page.screenshot({ path: join(variantDir, `${id}.png`), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  };

  await captureFromMenu('feature-context-menu', [], { waitMs: 250 });
  await captureFromMenu('feature-context-menu-more', ['More…'], {
    waitSelector: '.context-menu[aria-label="More"]',
    waitMs: 250,
  });

  if (want('feature-space-menu')) {
    await page.locator('button[aria-label^="More in "]').first().click();
    await page.waitForSelector('.pick-menu, .pick-sheet', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(variantDir, 'feature-space-menu.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  }

  if (want('feature-multi-select')) {
    await openContextMenu(page, 1);
    await clickMenuItem(page, 'Select', 1);
    await page.waitForSelector('.batch', { state: 'visible', timeout: 6_000 });
    const b2 = await pickPlainBubble(page, 2);
    // Use `force: true` because on narrow phones the fixed bottom BatchBar can overlap lower bubbles.
    await b2.click({ position: { x: 24, y: 18 }, force: true });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(variantDir, 'feature-multi-select.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  }

  if (want('feature-reply-composer')) {
    await openContextMenu(page, 1);
    await clickMenuItem(page, 'Reply', 1);
    await page.waitForSelector('button[aria-label="Cancel reply"]', {
      state: 'visible',
      timeout: 6_000,
    });
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(variantDir, 'feature-reply-composer.png'), animations: 'disabled' });
    await page.locator('button[aria-label="Cancel reply"]').first().click();
    await page.waitForTimeout(200);
  }

  if (want('feature-date-picker')) {
    await page.locator('button.filter-chip__open[aria-label^="Date"]').first().click();
    await page.waitForSelector('.dialog, [role="dialog"]', { state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(variantDir, 'feature-date-picker.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  }

  if (want('feature-reactions')) {
    await openReactionsPicker(page, 1);
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(variantDir, 'feature-reactions.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }

  await captureFromMenu('feature-tag-picker', ['Tags…'], {
    waitSelector: '.context-menu[aria-label="Tags"]',
    waitMs: 250,
  });
  await captureFromMenu('feature-forward-picker', ['Forward to…'], {
    waitSelector: '.context-menu[aria-label="Forward to"]',
    waitMs: 250,
  });
  await captureFromMenu('feature-share-dialog', ['More…', 'Share…'], {
    waitSelector: '.dialog, [role="dialog"]',
    waitMs: 300,
  });
  await captureFromMenu('feature-place-picker', ['More…', /location…/i], {
    waitSelector: '.dialog, [role="dialog"]',
    waitMs: 900,
  });

  if (want('feature-sticker-picker')) {
    await page.locator('button[aria-label="Emoji & stickers"]').first().click();
    await page.waitForSelector('.sticker-picker, .emoji-picker', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(variantDir, 'feature-sticker-picker.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(250);
  }

  if (want('feature-composer-add')) {
    await page.locator('.composer button[aria-label="Add"]').first().click();
    await page.waitForSelector('.style-menu, .pick-sheet, [role="menu"]', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(variantDir, 'feature-composer-add.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
  }

  if (want('feature-command-palette')) {
    await page.keyboard.press('Control+k');
    await page.waitForSelector('.palette[role="dialog"][aria-label="Commands"]', { state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(variantDir, 'feature-command-palette.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page
      .waitForSelector('.palette[role="dialog"][aria-label="Commands"]', { state: 'detached', timeout: 5_000 })
      .catch(() => {});
    await page.waitForTimeout(200);
  }
}

async function captureOtherFeatures(page, vp, variantDir, { vaultParam, sharedVaultId, sampleCardId }) {
  if (want('feature-due-date-picker')) {
    await page.goto(`${baseURL}/journal?vault=${vaultParam}&type=todo`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await waitForSyncedFeed(page, { timeoutMs: 20_000, settleMs: 600 });
    const todos = page.locator('.bubble');
    const todoCount = await todos.count();
    // Pick the second-to-last todo so the wide Due Date popover stays comfortably inside the viewport,
    // and offset the right-click past x=60 so it lands on the title rather than the left checkbox.
    const todoBubble = todos.nth(Math.max(0, todoCount - 2));
    for (let attempt = 0; attempt < 3; attempt++) {
      await todoBubble.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      const box = await todoBubble.boundingBox();
      const pos = box
        ? {
            x: Math.min(Math.max(60, Math.floor(box.width / 2)), Math.max(24, Math.floor(box.width - 12))),
            y: Math.min(20, Math.max(8, Math.floor(box.height / 2))),
          }
        : { x: 80, y: 18 };
      await todoBubble.click({ button: 'right', position: pos });
      try {
        await page.waitForSelector('.context-menu[aria-label="Entry"]', { state: 'visible', timeout: 4_000 });
        await page.getByRole('menuitem', { name: 'Due date…' }).first().dispatchEvent('click', undefined, { timeout: 4_000 });
        await page.waitForSelector('.context-menu[aria-label="Due date"], .due-sheet[aria-label="Due date"]', { state: 'visible', timeout: 4_000 });
        break;
      } catch (err) {
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(400);
        if (attempt === 2) throw err;
      }
    }
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(variantDir, 'feature-due-date-picker.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    await page
      .waitForSelector('.context-menu[aria-label="Due date"], .due-sheet[aria-label="Due date"]', {
        state: 'detached',
        timeout: 5_000,
      })
      .catch(() => {});
  }

  if (want('feature-media-viewer') || want('feature-photo-info') || want('feature-photo-editor')) {
    await page.goto(`${baseURL}/photos`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.photo-tile__open', { state: 'visible', timeout: 15_000 });
    await settle(page, 600, { waitForImages: true });
    // Prefer an image tile (not a video) so `Edit photo` is always available in the viewer.
    const photoTiles = page.locator('.photo-tile__open[aria-label^="Photo "]');
    const tile = (await photoTiles.count()) > 0 ? photoTiles.first() : page.locator('.photo-tile__open').first();
    await tile.click();
    await page.waitForSelector('button[aria-label="Details"]', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(450);
    if (want('feature-media-viewer')) {
      await page.screenshot({ path: join(variantDir, 'feature-media-viewer.png'), animations: 'disabled' });
    }
    if (want('feature-photo-info')) {
      await page.locator('button[aria-label="Details"]').first().click();
      await page.waitForSelector('.viewer__info', { state: 'visible', timeout: 8_000 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(variantDir, 'feature-photo-info.png'), animations: 'disabled' });
      await page.locator('button[aria-label="Details"]').first().click();
      await page.waitForTimeout(200);
    }
    if (want('feature-photo-editor')) {
      await page.locator('button[aria-label="Edit photo"]').first().click();
      await page.waitForSelector('.photo-editor .photo-editor__canvas', { state: 'visible', timeout: 10_000 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(variantDir, 'feature-photo-editor.png'), animations: 'disabled' });
      await page.keyboard.press('Escape');
      await page.waitForSelector('.photo-editor', { state: 'detached', timeout: 5_000 }).catch(() => {});
    }
    await page.keyboard.press('Escape');
    await page.waitForSelector('.viewer', { state: 'detached', timeout: 5_000 }).catch(() => {});
  }

  if (want('feature-shared-space')) {
    if (!sharedVaultId) throw new Error('Could not find shared demo space (Family) for feature-shared-space');
    await capturePage(page, vp, variantDir, 'feature-shared-space', `/journal?vault=${encodeURIComponent(sharedVaultId)}`, { extraMs: 650 });
  }

  if (want('feature-editor-formatting')) {
    await page.goto(`${baseURL}/journal/${encodeURIComponent(sampleCardId)}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.note-sheet', { state: 'visible', timeout: 15_000 });
    await settle(page, 500, { waitForImages: true });
    const fmtBtn = page.locator('button[aria-label="Formatting"]').first();
    await fmtBtn.click();
    await page.waitForSelector('button[aria-label="Formatting"][aria-pressed="true"]', { state: 'visible', timeout: 6_000 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: join(variantDir, 'feature-editor-formatting.png'), animations: 'disabled' });
  }

  if (want('feature-entry-history')) {
    await capturePage(page, vp, variantDir, 'feature-entry-history', `/card/${encodeURIComponent(sampleCardId)}/history`, { extraMs: 550 });
  }

  if (want('feature-sticker-maker')) {
    await page.goto(`${baseURL}/settings/stickers`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    const makeBtn = page.locator('button', { hasText: 'Make a sticker' }).first();
    await makeBtn.waitFor({ state: 'visible', timeout: 15_000 });
    await settle(page, 400);
    await makeBtn.click();
    await page.waitForSelector('[role="dialog"][aria-label="Make a sticker"]', { state: 'visible', timeout: 8_000 });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(variantDir, 'feature-sticker-maker.png'), animations: 'disabled' });
    await page.keyboard.press('Escape');
    // Wait for StickerMaker's `useBackToClose` history.back() transition before navigating away.
    await page.waitForTimeout(350);
  }

  if (want('feature-settings-history')) {
    await capturePage(page, vp, variantDir, 'feature-settings-history', '/history?settings=1&across=1', {
      extraMs: 450,
      waitForSelector: '.settings-changes',
    });
  }

  if (want('feature-search-results')) {
    await page.goto(`${baseURL}/search`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.waitForSelector('.search-box__input', { state: 'visible', timeout: 15_000 });
    await settle(page, 350);
    await page.locator('.search-box__input').fill('plan');
    await page.waitForSelector('.search-filters', { state: 'visible', timeout: 10_000 });
    await page.waitForTimeout(350);
    await page.screenshot({ path: join(variantDir, 'feature-search-results.png'), animations: 'disabled' });
  }
}

const DEMO_LURL_IMAGE = readFileSync(resolve(__dirname, '../demoPhotos/coast-lighthouse.jpg'));

let cachedPreseededFeed = undefined;

async function captureFeedScreens(page, vp, variantDir) {
  const feedIds = ['feed-space', 'feed-all-hub', 'feed-post-detail', 'feed-algorithm'];
  if (!feedIds.some(want)) return;

  const { pttComments, items: demoFeedItems, taste: demoFeedTaste } = buildDemoFeedPayload(Date.now());

  const handleResolveShortMedia = async (route) => {
    const reqBody = route.request().postDataJSON?.() ?? {};
    const pass = Array.isArray(reqBody.candidatePasswords) && reqBody.candidatePasswords[0] ? reqBody.candidatePasswords[0] : '1221';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'ok',
        url: reqBody.url ?? 'https://lurl.cc/Demo01',
        host: 'lurl.cc',
        images: ['https://img.lurl.cc/demo-card.jpg'],
        unlockedWith: pass,
        title: 'Distributed Cache Architecture Diagram',
        description: 'Edge caching & async pipeline whiteboard sketch',
      }),
    });
  };
  const handleLurlImage = async (route) => {
    await route.fulfill({ status: 200, contentType: 'image/jpeg', body: DEMO_LURL_IMAGE });
  };
  const handlePttComments = async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ comments: pttComments, pushScore: 102, pushLabel: '爆', cached: true }),
    });
  };
  const digestRoutePattern = /\/api\/feeds\/digest(?:\?.*)?$/;
  const handleDigestAiAvailable = async (route) => {
    try {
      const res = await route.fetch();
      const json = await res.json().catch(() => null);
      if (!json || typeof json !== 'object') return await route.fulfill({ response: res });
      return await route.fulfill({
        response: res,
        contentType: 'application/json',
        body: JSON.stringify({ ...json, aiAvailable: true }),
      });
    } catch {
      return await route.abort().catch(() => undefined);
    }
  };

  await page.route('**/api/feeds/resolve-short-media', handleResolveShortMedia);
  await page.route('https://img.lurl.cc/**', handleLurlImage);
  await page.route('**/api/feeds/ptt/comments*', handlePttComments);
  await page.route(digestRoutePattern, handleDigestAiAvailable);

  let feedVaultId = null;
  let createdFeedVault = false;
  try {
    if (cachedPreseededFeed === undefined) {
      cachedPreseededFeed = await page.evaluate(async () => {
        const me = await fetch('/api/me').then((r) => r.json()).catch(() => ({ vaults: [] }));
        const vaults = Array.isArray(me?.vaults) ? me.vaults : [];
        const feedVault = vaults.find((v) => v.name === 'Taiwan Feeds' && v.chat?.feed?.enabled);
        if (!feedVault) return null;
        let pttCardId = null;
        let dcardCardId = null;
        let since = 0;
        for (let pageIdx = 0; pageIdx < 500 && (!pttCardId || !dcardCardId); pageIdx++) {
          const pull = await fetch(`/api/sync/pull?since=${since}`).then((r) => r.json()).catch(() => null);
          const records = Array.isArray(pull?.records) ? pull.records : [];
          for (const r of records) {
            if (r.deleted || r.vault_id !== feedVault.id || typeof r.payload !== 'string' || r.payload.startsWith('e1:')) continue;
            try {
              const p = JSON.parse(r.payload);
              if (p.feed?.platform === 'ptt' && !pttCardId && !p.title?.startsWith('Re:')) pttCardId = r.id;
              if (p.feed?.platform === 'dcard' && p.feed?.dcardForum === 'tech_job' && !dcardCardId) dcardCardId = r.id;
            } catch {
              // Ignore malformed payloads.
            }
          }
          if (!pull?.more || typeof pull.next !== 'number' || pull.next <= since) break;
          since = pull.next;
        }
        if (!pttCardId || !dcardCardId) return null;
        return { vaultId: feedVault.id, pttCardId, dcardCardId };
      });
    }
    const existing = cachedPreseededFeed;

    let seeded;
    if (existing) {
      feedVaultId = existing.vaultId;
      seeded = { pttCardId: existing.pttCardId, dcardCardId: existing.dcardCardId };
    } else {
      createdFeedVault = true;
      feedVaultId = await page.evaluate(async () => {
        const vRes = await fetch('/api/vaults', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            name: 'Taiwan Feeds',
            chat: {
              feed: {
                enabled: true,
                defaultMode: 'for-you',
                retentionDays: 14,
                dcardBoards: ['tech_job', 'relationship'],
                sensitiveSources: ['dcard:relationship'],
              },
            },
          }),
        });
        if (!vRes.ok) throw new Error(`Create feed vault failed: ${vRes.status}`);
        const vault = await vRes.json();
        return vault.id;
      });

      seeded = await page.evaluate(async ({ vaultId, items, taste }) => {
        const fRes = await fetch(`/api/vaults/${encodeURIComponent(vaultId)}/feeds`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PTT & Dcard Demo Bridge' }),
        });
        if (!fRes.ok) throw new Error(`Create feed bridge failed: ${fRes.status}`);
        const { token } = await fRes.json();

        const pRes = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ items }),
        });
        if (!pRes.ok) throw new Error(`Push feed items failed: ${pRes.status}`);
        const pushed = await pRes.json();
        const pttCardId = pushed.cardIds?.[0] ?? null;
        const dcardCardId = pushed.cardIds?.[1] ?? null;

        // Seed active Like & Save bookmark on the Dcard story so `feed-space` showcases the Saved filter chip and filled Like/Save states.
        if (dcardCardId) {
          const voteRes = await fetch('/api/feeds/feedback', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cardId: dcardCardId, signal: 'vote_up' }),
          });
          if (!voteRes.ok) throw new Error(`Seed Like feedback failed: ${voteRes.status}`);
          const saveRes = await fetch('/api/feeds/feedback', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ cardId: dcardCardId, signal: 'save' }),
          });
          if (!saveRes.ok) throw new Error(`Seed Save feedback failed: ${saveRes.status}`);
        }

        const tasteRes = await fetch('/api/feeds/taste', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(taste),
        });
        if (!tasteRes.ok) throw new Error(`Seed feed taste failed: ${tasteRes.status}`);

        return { pttCardId, dcardCardId };
      }, { vaultId: feedVaultId, items: demoFeedItems, taste: demoFeedTaste });
    }

    // Which posts are read follows the account, so one opened for an earlier theme or viewport is unread again first.
    await page.evaluate(async (cardIds) => {
      const now = Date.now();
      const res = await fetch('/api/feeds/reads', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ now, reads: cardIds.map((cardId) => ({ cardId, at: now, read: false })) }),
      });
      if (!res.ok) throw new Error(`Mark feed posts unread failed: ${res.status}`);
    }, [seeded.pttCardId, seeded.dcardCardId].filter(Boolean));

    // Capture `feed-space` and `feed-all-hub` before opening any post detail so both sample posts remain unread in For You,
    // waiting for hydrated Like/Save active state when seeded so the Saved chip & filled heart/bookmark always render.
    if (want('feed-space')) {
      await capturePage(page, vp, variantDir, 'feed-space', `/journal?vault=${encodeURIComponent(feedVaultId)}`, {
        extraMs: 600,
        waitForSelector: seeded.dcardCardId ? '.newsroom-card button[aria-pressed="true"]' : '.newsroom-card',
        waitTimeout: 25_000,
      });
    }

    if (want('feed-all-hub')) {
      await capturePage(page, vp, variantDir, 'feed-all-hub', '/journal?feeds=1', {
        extraMs: 600,
        waitForSelector: seeded.dcardCardId ? '.newsroom-card button[aria-pressed="true"]' : '.newsroom-card',
        waitTimeout: 25_000,
      });
    }

    if (want('feed-post-detail') && seeded.pttCardId) {
      await capturePage(page, vp, variantDir, 'feed-post-detail', `/journal/${encodeURIComponent(seeded.pttCardId)}`, {
        extraMs: 500,
        waitForSelector: '.short-media-card.is-unlocked .short-media-card__img',
        waitTimeout: 25_000,
        fullPage: true,
      });
    }

    if (want('feed-algorithm')) {
      await capturePage(page, vp, variantDir, 'feed-algorithm', '/settings/feeds', {
        extraMs: 600,
        waitForSelector: '.newsroom-board-ai button[aria-pressed="true"]:not([disabled])',
        waitTimeout: 25_000,
        fullPage: true,
      });
    }
  } finally {
    await page.unroute('**/api/feeds/resolve-short-media', handleResolveShortMedia).catch(() => {});
    await page.unroute('https://img.lurl.cc/**', handleLurlImage).catch(() => {});
    await page.unroute('**/api/feeds/ptt/comments*', handlePttComments).catch(() => {});
    await page.unroute(digestRoutePattern, handleDigestAiAvailable).catch(() => {});
    if (feedVaultId && createdFeedVault) {
      await page.evaluate(async (vid) => {
        await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' }).catch(() => {});
        await fetch('/api/feeds/taste', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            interestPrompt: '',
            serendipity: 0.2,
            sourceWeights: {},
            labelWeights: {},
            kindWeights: {},
            autoDigest: false,
            autoDigestSources: [],
            autoSummarizePosts: false,
            autoSummarizePostSources: [],
            autoSummarizeComments: false,
            autoSummarizeSources: [],
            morningBriefingHour: null,
            morningBriefingPush: false,
            resetLearned: true,
          }),
        }).catch(() => {});
      }, feedVaultId).catch(() => {});
    }
  }
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({
    ...(systemChrome ? { executablePath: systemChrome } : {}),
  });

  try {
    if (want('sign-in')) {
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
          await capturePage(page, vp, variantDir, 'sign-in', '/journal', { extraMs: 500 });
          await ctx.close();
        }
      }
    }

    const needSignedIn = !wanted || [...wanted].some((id) => id !== 'sign-in');
    for (const vp of needSignedIn ? VIEWPORTS : []) {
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

        const { personalVaultId, sharedVaultId, lockedVaultId, sampleCardId } = await signInDemo(page, baseURL);
        if (!personalVaultId) throw new Error('Could not find unlocked Personal demo vault from /api/me');
        if (!lockedVaultId) throw new Error('Could not find PIN-locked Diary demo vault from /api/me');
        if (!sampleCardId) throw new Error('Could not find sample demo card from /api/sync/pull');

        const vaultParam = encodeURIComponent(personalVaultId);
        // Hydrate IndexedDB fully before capturing any route so mobile/tablet `journal.png` never snaps mid-sync.
        await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
        await waitForSyncedFeed(page, { timeoutMs: 35_000, settleMs: 300 });
        if (want('journal')) {
          await settle(page, 200, { waitForImages: true });
          await page.screenshot({ path: join(variantDir, 'journal.png'), animations: 'disabled' });
        }

        const routes = [
          { id: 'board', path: `/journal?vault=${vaultParam}&board=state`, extraMs: 600 },
          { id: 'today', path: '/today', extraMs: 500 },
          { id: 'upcoming', path: '/upcoming', extraMs: 500 },
          { id: 'reminders', path: '/reminders', extraMs: 550, waitForSelector: '.sched-list', fullPage: true },
          { id: 'calendar', path: '/calendar', extraMs: 500 },
          { id: 'timeline', path: '/timeline', extraMs: 500 },
          { id: 'photos', path: '/photos', extraMs: 900 },
          { id: 'links', path: '/links', extraMs: 500 },
          { id: 'files', path: '/files', extraMs: 500 },
          { id: 'map', path: '/map', extraMs: 1600 },
          { id: 'spaces', path: '/vaults', extraMs: 500, fullPage: true },
          { id: 'new-space', path: '/vaults/new', extraMs: 500, waitForSelector: '.new-space', fullPage: true },
          { id: 'space-settings', path: `/vault/${vaultParam}`, extraMs: 600, fullPage: true },
          { id: 'space-settings-general', path: `/vault/${vaultParam}/general`, extraMs: 600, waitForSelector: '.page__head h1', fullPage: true },
          { id: 'space-settings-people', path: `/vault/${vaultParam}/people`, extraMs: 600, waitForSelector: '.page__head h1', fullPage: true },
          { id: 'space-settings-privacy', path: `/vault/${vaultParam}/privacy`, extraMs: 700, waitForSelector: '.page__head h1', fullPage: true },
          { id: 'space-settings-preferences', path: `/vault/${vaultParam}/preferences`, extraMs: 600, waitForSelector: '.page__head h1', fullPage: true },
          { id: 'tags', path: '/tags', extraMs: 500, fullPage: true },
          { id: 'search', path: '/search', extraMs: 500 },
          { id: 'archive', path: '/archive', extraMs: 500 },
          { id: 'templates', path: '/templates', extraMs: 500 },
          { id: 'trash', path: '/trash', extraMs: 500 },
          { id: 'history', path: '/history', extraMs: 500 },
          { id: 'settings', path: '/settings', extraMs: 500, fullPage: true },
          { id: 'settings-account', path: '/settings/account', extraMs: 600, fullPage: true },
          { id: 'settings-features', path: '/settings/features', extraMs: 600, waitForSelector: '.page__head h1', fullPage: true },
          { id: 'settings-notifications', path: '/settings/notifications', extraMs: 600, fullPage: true },
          { id: 'settings-appearance', path: '/settings/appearance', extraMs: 600, fullPage: true },
          { id: 'settings-writing', path: '/settings/writing', extraMs: 600, fullPage: true },
          { id: 'settings-stickers', path: '/settings/stickers', extraMs: 600, fullPage: true },
          { id: 'settings-privacy', path: '/settings/privacy', extraMs: 800, fullPage: true },
          { id: 'settings-data', path: '/settings/data', extraMs: 800, fullPage: true },
          { id: 'settings-feedback', path: '/feedback', extraMs: 600, fullPage: true },
        ];

        for (const { id, path, extraMs, waitForSelector, fullPage } of routes) {
          if (!want(id)) continue;
          await capturePage(page, vp, variantDir, id, path, { extraMs, waitForSelector, fullPage });
        }

        if (want('entry-sheet')) {
          await capturePage(page, vp, variantDir, 'entry-sheet', `/journal/${encodeURIComponent(sampleCardId)}`, {
            extraMs: 700,
            waitForSelector: '.note-sheet',
          });
        }

        if (want('locked-space')) {
          await capturePage(page, vp, variantDir, 'locked-space', `/journal?vault=${encodeURIComponent(lockedVaultId)}`, {
            extraMs: 600,
            waitForSelector: '.locked-vault',
          });
        }

        if (want('disguised-locked-space')) {
          const disguisedVaultId = await page.evaluate(async () => {
            const me = await fetch('/api/me').then((r) => r.json()).catch(() => ({ vaults: [] }));
            const vaults = Array.isArray(me?.vaults) ? me.vaults : [];
            return vaults.find((v) => v.locked_display?.style === 'disguise')?.id ?? null;
          });
          if (!disguisedVaultId) {
            throw new Error(
              'Could not find disguised PIN-locked demo vault from /api/me (run scripts/screenshots/seed-screenshot-extras.mjs first)',
            );
          }
          await capturePage(page, vp, variantDir, 'disguised-locked-space', `/journal?vault=${encodeURIComponent(disguisedVaultId)}`, {
            extraMs: 600,
            waitForSelector: '.locked-vault',
          });
        }

        await captureJournalFeatures(page, variantDir, vaultParam);
        await captureOtherFeatures(page, vp, variantDir, { vaultParam, sharedVaultId, sampleCardId });
        await captureFeedScreens(page, vp, variantDir);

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
