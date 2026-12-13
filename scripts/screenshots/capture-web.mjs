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
import { resolveScreens } from './resolve-screens.mjs';

function arg(name, fallback) {
  const idx = process.argv.indexOf(name);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const outDir = resolve(arg('--out', 'screenshots-out/web'));
const baseURL = arg('--base-url', process.env.E2E_BASE_URL ?? 'http://localhost:5191').replace(/\/$/, '');
const screenList = resolveScreens(arg('--screens', process.env.CAPTURE_SCREENS ?? ''));
const wanted = screenList.length > 0 ? new Set(screenList) : null;
const want = (id) => !wanted || wanted.has(id);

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
  // Wait for React to actually mount `<main>` (empty `#root` at domcontentloaded has 0 `.boot` nodes too!)
  // and for any boot splash to disappear before taking a screenshot.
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
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
  await page
    .waitForFunction(
      () =>
        Array.from(document.images)
          .filter((img) => img.offsetParent !== null)
          .every((img) => img.complete && img.naturalWidth > 0),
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
          await capturePage(page, vp, variantDir, 'sign-in', '/journal', 500);
          await ctx.close();
        }
      }
    }

    const needSignedIn = !wanted || [...wanted].some((id) => id !== 'sign-in');
    if (!needSignedIn) return;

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
        const { personalVaultId, sharedVaultId, lockedVaultId, sampleCardId } = await page.evaluate(async () => {
          const me = await fetch('/api/me').then((r) => r.json()).catch(() => ({ vaults: [] }));
          const vaults = Array.isArray(me?.vaults) ? me.vaults : [];
          const personal =
            vaults.find((v) => v.name === 'Personal' && v.lock !== 'pin') ??
            vaults.find((v) => v.lock !== 'pin');
          const shared =
            vaults.find((v) => v.name === 'Family' && v.lock !== 'pin') ??
            vaults.find((v) => (v.members ?? 1) > 1 && v.lock !== 'pin') ??
            personal;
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
            sharedVaultId: shared?.id ?? null,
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
          ['settings-stickers', '/settings/stickers', 600, null, true],
          ['settings-privacy', '/settings/privacy', 800, null, true],
          ['settings-data', '/settings/data', 800, null, true],
          ['settings-feedback', '/feedback', 600, null, true],
        ];

        for (const [id, route, delayMs, selector, fullPage] of routes) {
          if (!want(id)) continue;
          await capturePage(page, vp, variantDir, id, route, delayMs, selector, fullPage);
        }

        if (want('entry-sheet')) {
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
        }
        if (want('locked-space')) {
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
        }

        // Feature / interaction screenshots (menus, pickers, active search results).
        const wantJournalFeature =
          want('feature-context-menu') ||
          want('feature-context-menu-more') ||
          want('feature-space-menu') ||
          want('feature-multi-select') ||
          want('feature-reply-composer') ||
          want('feature-reactions') ||
          want('feature-tag-picker') ||
          want('feature-date-picker') ||
          want('feature-forward-picker') ||
          want('feature-share-dialog') ||
          want('feature-place-picker') ||
          want('feature-sticker-picker') ||
          want('feature-composer-add');
        if (wantJournalFeature) {
          await page.goto(`${baseURL}/journal?vault=${vaultParam}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          await page.waitForSelector('.bubble', { state: 'visible', timeout: 15_000 });
          await settle(page, 600);

          const pickPlainBubble = async (offsetFromEnd = 1) => {
            const plainBubbles = page.locator('.bubble:not(:has(.voice)):not(:has(img)):not(:has(.file-chip))');
            const plainCount = await plainBubbles.count();
            const list = plainCount >= offsetFromEnd ? plainBubbles : page.locator('.bubble');
            const target = offsetFromEnd === 1 ? list.last() : list.nth(-offsetFromEnd);
            await target.scrollIntoViewIfNeeded().catch(() => {});
            await page.waitForTimeout(200);
            return target;
          };

          const openContextMenu = async (targetBubble) => {
            for (let attempt = 0; attempt < 3; attempt++) {
              await targetBubble.scrollIntoViewIfNeeded();
              await page.waitForTimeout(200);
              await targetBubble.click({ button: 'right', position: { x: 24, y: 18 } });
              try {
                await page.waitForSelector('.context-menu, [role="menu"]', { state: 'visible', timeout: 4_000 });
                return;
              } catch {
                await page.waitForTimeout(500);
              }
            }
            await page.waitForSelector('.context-menu, [role="menu"]', { state: 'visible', timeout: 6_000 });
          };

          // 1. Entry context menu (right-click a regular note/todo bubble, avoiding voice/photo sub-menus).
          if (want('feature-context-menu')) {
            const targetBubble = await pickPlainBubble(1);
            await openContextMenu(targetBubble);
            await page.waitForTimeout(250);
            await page.screenshot({ path: join(variantDir, 'feature-context-menu.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(250);
          }

          // 1b. Entry context menu → More… submenu.
          if (want('feature-context-menu-more')) {
            const targetBubble = await pickPlainBubble(1);
            await openContextMenu(targetBubble);
            await page.getByRole('menuitem', { name: 'More…' }).click();
            await page.waitForTimeout(250);
            await page.screenshot({ path: join(variantDir, 'feature-context-menu-more.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(250);
          }

          // 2. Space menu (⋯) showing phone Call actions + Archive/Trash/History/Space settings.
          if (want('feature-space-menu')) {
            await page.locator('button[aria-label^="More in "]').first().click();
            await page.waitForSelector('.pick-menu, .pick-sheet', { state: 'visible', timeout: 10_000 });
            await page.waitForTimeout(250);
            await page.screenshot({ path: join(variantDir, 'feature-space-menu.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(250);
          }

          // 2b. Multi-select batch bar (select 2 notes via context menu → Select).
          if (want('feature-multi-select')) {
            const b1 = await pickPlainBubble(1);
            await openContextMenu(b1);
            await page.getByRole('menuitem', { name: 'Select' }).click();
            await page.waitForTimeout(200);
            const b2 = await pickPlainBubble(2);
            await b2.click({ position: { x: 16, y: 16 } });
            await page.waitForTimeout(300);
            await page.screenshot({ path: join(variantDir, 'feature-multi-select.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(250);
          }

          // 2c. Reply composer strip (context menu → Reply).
          if (want('feature-reply-composer')) {
            const b1 = await pickPlainBubble(1);
            await openContextMenu(b1);
            await page.getByRole('menuitem', { name: 'Reply' }).click();
            await page.waitForTimeout(300);
            await page.screenshot({ path: join(variantDir, 'feature-reply-composer.png'), animations: 'disabled' });
            await page.locator('button[aria-label*="Cancel reply"], button[aria-label*="Stop replying"]').first().click().catch(() => {});
            await page.waitForTimeout(200);
          }

          // 2d. Date filter picker.
          if (want('feature-date-picker')) {
            await page.locator('button.filter-chip__open[aria-label^="Date"]').first().click();
            await page.waitForTimeout(300);
            await page.screenshot({ path: join(variantDir, 'feature-date-picker.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(250);
          }

          // 2e. Emoji Reactions Picker on a bubble.
          if (want('feature-reactions')) {
            const targetBubble = await pickPlainBubble(1);
            await targetBubble.hover().catch(() => {});
            await page.waitForTimeout(150);
            const reactBtn = targetBubble.locator('button[aria-label="Add a reaction"]').first();
            const fallbackBtn = page.locator('button[aria-label="Add a reaction"]').last();
            if (await reactBtn.count()) {
              await reactBtn.click({ force: true });
            } else {
              await fallbackBtn.scrollIntoViewIfNeeded().catch(() => {});
              await fallbackBtn.click({ force: true }).catch(() => {});
            }
            await page.waitForSelector('.reaction-menu', { state: 'visible', timeout: 5_000 }).catch(() => {});
            await page.waitForTimeout(300);
            await page.screenshot({ path: join(variantDir, 'feature-reactions.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(200);
          }

          // 2f. Tag Picker on an entry.
          if (want('feature-tag-picker')) {
            const targetBubble = await pickPlainBubble(1);
            await openContextMenu(targetBubble);
            await page.getByRole('menuitem', { name: 'Tags…' }).click();
            await page.waitForTimeout(300);
            await page.screenshot({ path: join(variantDir, 'feature-tag-picker.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(200);
          }

          // 2g. Forward-to-Space Picker.
          if (want('feature-forward-picker')) {
            const targetBubble = await pickPlainBubble(1);
            await openContextMenu(targetBubble);
            await page.getByRole('menuitem', { name: 'Forward to…' }).click();
            await page.waitForTimeout(300);
            await page.screenshot({ path: join(variantDir, 'feature-forward-picker.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(200);
          }

          // 2h. Share & Public Link Dialog.
          if (want('feature-share-dialog')) {
            const targetBubble = await pickPlainBubble(1);
            await openContextMenu(targetBubble);
            await page.getByRole('menuitem', { name: 'More…' }).click();
            await page.waitForTimeout(200);
            await page.getByRole('menuitem', { name: 'Share…' }).click();
            await page.waitForTimeout(350);
            await page.screenshot({ path: join(variantDir, 'feature-share-dialog.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(250);
          }

          // 2i. Place Picker (Map Pin).
          if (want('feature-place-picker')) {
            const targetBubble = await pickPlainBubble(1);
            await openContextMenu(targetBubble);
            await page.getByRole('menuitem', { name: 'More…' }).click();
            await page.waitForTimeout(200);
            await page.getByRole('menuitem', { name: /location…/i }).click();
            await page.waitForTimeout(900);
            await page.screenshot({ path: join(variantDir, 'feature-place-picker.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(250);
          }

          // 3. Emoji & Stickers picker tray above the composer.
          if (want('feature-sticker-picker')) {
            await page.locator('button[aria-label="Emoji & stickers"]').first().click();
            await page.waitForSelector('.sticker-picker, .emoji-picker', { state: 'visible', timeout: 10_000 });
            await page.waitForTimeout(300);
            await page.screenshot({ path: join(variantDir, 'feature-sticker-picker.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(250);
          }

          // 4. Composer Add (+) menu.
          if (want('feature-composer-add')) {
            await page.locator('.composer button[aria-label="Add"]').first().click();
            await page.waitForSelector('.style-menu, .pick-sheet, [role="menu"]', { state: 'visible', timeout: 10_000 });
            await page.waitForTimeout(250);
            await page.screenshot({ path: join(variantDir, 'feature-composer-add.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(200);
          }
        }

        // 4b. Todo Due Date picker (filtered to todos in Personal space).
        if (want('feature-due-date-picker')) {
          await page.goto(`${baseURL}/journal?vault=${vaultParam}&type=todo`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          await page.waitForSelector('.bubble', { state: 'visible', timeout: 15_000 });
          await settle(page, 900);
          const todos = page.locator('.bubble');
          const todoCount = await todos.count();
          const todoBubble = todos.nth(Math.max(0, todoCount - 2));
          for (let attempt = 0; attempt < 3; attempt++) {
            await todoBubble.scrollIntoViewIfNeeded();
            await page.waitForTimeout(350);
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
              await page.getByRole('menuitem', { name: 'Due date…' }).click();
              await page.waitForSelector('.context-menu[aria-label="Due date"]', { state: 'visible', timeout: 4_000 });
              break;
            } catch {
              await page.keyboard.press('Escape').catch(() => {});
              await page.waitForTimeout(450);
            }
          }
          await page.waitForSelector('.context-menu[aria-label="Due date"]', { state: 'visible', timeout: 6_000 });
          await page.waitForTimeout(250);
          await page.screenshot({ path: join(variantDir, 'feature-due-date-picker.png'), animations: 'disabled' });
          await page.keyboard.press('Escape');
          await page.waitForTimeout(300);
        }

        // 4c. Fullscreen Media Viewer, Photo Info/EXIF Drawer, and Non-Destructive Photo Editor.
        const wantPhotoFeature = want('feature-media-viewer') || want('feature-photo-info') || want('feature-photo-editor');
        if (wantPhotoFeature) {
          await page.goto(`${baseURL}/photos`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          await page.waitForSelector('.photo-tile__open', { state: 'visible', timeout: 15_000 });
          await settle(page, 600);
          await page.locator('.photo-tile__open').first().click();
          await page.waitForTimeout(550);
          if (want('feature-media-viewer')) {
            await page.screenshot({ path: join(variantDir, 'feature-media-viewer.png'), animations: 'disabled' });
          }
          if (want('feature-photo-info')) {
            await page.locator('button[aria-label="Details"]').first().click().catch(() => {});
            await page.waitForTimeout(350);
            await page.screenshot({ path: join(variantDir, 'feature-photo-info.png'), animations: 'disabled' });
            await page.locator('button[aria-label="Details"]').first().click().catch(() => {});
            await page.waitForTimeout(200);
          }
          if (want('feature-photo-editor')) {
            await page.locator('button[aria-label="Edit photo"]').first().click().catch(() => {});
            await page.waitForTimeout(550);
            await page.screenshot({ path: join(variantDir, 'feature-photo-editor.png'), animations: 'disabled' });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(200);
          }
          await page.keyboard.press('Escape');
          await page.waitForTimeout(200);
        }

        // 4d. Shared Space & Chat (Family).
        if (want('feature-shared-space') && sharedVaultId) {
          await capturePage(page, vp, variantDir, 'feature-shared-space', `/journal?vault=${encodeURIComponent(sharedVaultId)}`, 650, null, false);
        }

        // 4e. Rich Editor & Formatting toolbar (Aa).
        if (want('feature-editor-formatting')) {
          await page.goto(`${baseURL}/journal/${encodeURIComponent(sampleCardId)}`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          await page.waitForSelector('.note-sheet', { state: 'visible', timeout: 15_000 });
          await settle(page, 500);
          await page.locator('button[aria-label="Formatting"]').first().click().catch(() => {});
          await page.waitForTimeout(300);
          await page.screenshot({ path: join(variantDir, 'feature-editor-formatting.png'), animations: 'disabled' });
        }

        // 4f. Entry Version History.
        if (want('feature-entry-history')) {
          await capturePage(page, vp, variantDir, 'feature-entry-history', `/card/${encodeURIComponent(sampleCardId)}/history`, 550, null, false);
        }

        // 4g. Sticker Maker (Cutout).
        if (want('feature-sticker-maker')) {
          await page.goto(`${baseURL}/settings/stickers`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          await settle(page, 500);
          await page.locator('button', { hasText: 'Make a sticker' }).first().click().catch(() => {});
          await page.waitForTimeout(350);
          await page.screenshot({ path: join(variantDir, 'feature-sticker-maker.png'), animations: 'disabled' });
          await page.keyboard.press('Escape');
          await page.waitForTimeout(350);
        }

        // 4h. Settings & AI Activity History.
        if (want('feature-settings-history')) {
          await capturePage(page, vp, variantDir, 'feature-settings-history', '/history?settings=1&across=1', 650, null, false);
        }

        // 5. Search results with category filter chips & Archived toggle.
        if (want('feature-search-results')) {
          await page.goto(`${baseURL}/search`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
          await page.waitForSelector('.search-box__input', { state: 'visible', timeout: 15_000 });
          await settle(page, 350);
          await page.locator('.search-box__input').fill('plan');
          await page.waitForSelector('.search-filters', { state: 'visible', timeout: 10_000 });
          await page.waitForTimeout(350);
          await page.screenshot({ path: join(variantDir, 'feature-search-results.png'), animations: 'disabled' });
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
