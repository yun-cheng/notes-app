import { expect, test } from '@playwright/test';
import { latestSeq, signInDemo, watchPageErrors } from './helpers';

// Minimal valid 4×4 red PNG with white border (base64) for testing photo-to-sticker cutout.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAFklEQVR42mP8z8DwnwEJMDIyMDDgEgAAN3oE/cI3u2cAAAAASUVORK5CYII=',
  'base64',
);

test('workflow: sticker picker + photo-to-sticker maker + favorites + resend', async ({ page }) => {
  const guard = watchPageErrors(page);
  // Local dev/CI has no Google Drive OAuth secrets configured; stub attachment storage cleanly in memory.
  const uploaded = new Map<string, { body: Buffer; contentType: string }>();
  await page.route('**/api/attachments/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const id = decodeURIComponent(url.pathname.replace(/^\/api\/attachments\//, '').split('/')[0]);
    if (req.method() === 'PUT') {
      const buf = req.postDataBuffer() ?? Buffer.alloc(0);
      uploaded.set(id, { body: buf, contentType: req.headers()['content-type'] || 'application/octet-stream' });
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    } else if (req.method() === 'GET' && url.pathname.endsWith('/link')) {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ url: null }) });
    } else if (req.method() === 'GET' && uploaded.has(id)) {
      const hit = uploaded.get(id)!;
      await route.fulfill({ status: 200, contentType: hit.contentType, body: hit.body });
    } else if (req.method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    } else {
      await route.continue();
    }
  });
  await signInDemo(page, 'demo');
  const since = await latestSeq(page);
  const createdIds: string[] = [];

  try {
    // 1. Settings -> Stickers: verify opt-in Telegram stickers toggle persists across reload, and make a custom sticker.
    await page.goto('/settings/stickers');
    const tgScope = page.getByRole('group', { name: 'Use Telegram stickers in all spaces' });
    await expect(tgScope.getByRole('button', { name: 'Linked chats only' })).toHaveAttribute('aria-pressed', 'true');
    await tgScope.getByRole('button', { name: 'All spaces' }).click();
    await expect(tgScope.getByRole('button', { name: 'All spaces' })).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(page.getByRole('group', { name: 'Use Telegram stickers in all spaces' }).getByRole('button', { name: 'All spaces' })).toHaveAttribute('aria-pressed', 'true');
    // Reset back to Linked chats only so non-Telegram assertions below stay clean.
    await page.getByRole('group', { name: 'Use Telegram stickers in all spaces' }).getByRole('button', { name: 'Linked chats only' }).click();
    await expect(page.getByRole('group', { name: 'Use Telegram stickers in all spaces' }).getByRole('button', { name: 'Linked chats only' })).toHaveAttribute('aria-pressed', 'true');

    await page.getByRole('button', { name: 'Make a sticker' }).click();
    const maker = page.getByRole('dialog', { name: 'Make a sticker' });
    await expect(maker).toBeVisible();

    await maker.locator('input[type="file"]').setInputFiles({
      name: 'test-sticker.png',
      mimeType: 'image/png',
      buffer: TINY_PNG,
    });
    await expect(maker.getByLabel('Sticker preview')).toBeVisible();
    await maker.getByPlaceholder('Optional text on sticker…').fill('HI!');
    await maker.getByLabel('Emoji tag').fill('🚀');
    await maker.getByLabel('Search label').fill('blast off');
    await maker.getByRole('button', { name: 'Save sticker' }).click();

    await expect(maker).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('.stickers-settings__tile')).toHaveCount(1, { timeout: 10_000 });

    // 2. Open unified Emoji & Stickers tray in a non-Telegram space: verify no Make button, z-index above ScrollJump, and no background scroll leak.
    await page.goto('/journal?vault=notes-u-demo');
    const stickerBtn = page.getByRole('button', { name: 'Stickers' });
    await expect(stickerBtn).toBeVisible();
    // Wait for stream entries to hydrate (so initial auto-scroll to bottom finishes), add scroll room, then scroll up so ScrollJump appears.
    await expect(page.getByRole('article').first()).toBeVisible({ timeout: 10_000 });
    await page.evaluate(async () => {
      const filler = document.createElement('div');
      filler.dataset.testPageFiller = '1';
      filler.style.height = '2400px';
      filler.style.flexShrink = '0';
      document.querySelector('.stream')?.prepend(filler);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      window.scrollTo({ top: 300, behavior: 'instant' });
      window.dispatchEvent(new Event('scroll'));
    });
    const scrollJump = page.getByRole('button', { name: 'Scroll to bottom' });
    await expect(scrollJump).toBeVisible({ timeout: 5_000 });

    const beforeOpen = await page.evaluate(() => ({
      scrollY: window.scrollY,
      dockHeight: document.querySelector('.journal-dock')?.getBoundingClientRect().height ?? 0,
      firstArticleTop: document.querySelector('[role="article"]')?.getBoundingClientRect().top ?? 0,
    }));

    await stickerBtn.click();
    const picker = page.getByRole('dialog', { name: /Sticker picker|Emoji picker/ });
    await expect(picker).toBeVisible();

    // Opening the sticker dialog must float above the composer without pushing entries up or growing the dock.
    const afterOpen = await page.evaluate(() => ({
      scrollY: window.scrollY,
      dockHeight: document.querySelector('.journal-dock')?.getBoundingClientRect().height ?? 0,
      firstArticleTop: document.querySelector('[role="article"]')?.getBoundingClientRect().top ?? 0,
    }));
    expect(Math.abs(afterOpen.dockHeight - beforeOpen.dockHeight)).toBeLessThan(1);
    expect(Math.abs(afterOpen.firstArticleTop - beforeOpen.firstArticleTop)).toBeLessThan(1);
    expect(afterOpen.scrollY).toBe(beforeOpen.scrollY);

    // Verify z-index: the sticker dialog sits cleanly on top of the Scroll to bottom button.
    const stacking = await page.evaluate(() => {
      const dialog = document.querySelector('.sticker-picker') as HTMLElement | null;
      const jump = document.querySelector('.scroll-jump') as HTMLElement | null;
      if (!dialog || !jump) return null;
      const dRect = dialog.getBoundingClientRect();
      const jRect = jump.getBoundingClientRect();
      const hit = document.elementFromPoint(jRect.left + jRect.width / 2, jRect.top + jRect.height / 2);
      const overlaps =
        jRect.right > dRect.left && jRect.left < dRect.right && jRect.bottom > dRect.top && jRect.top < dRect.bottom;
      return {
        dialogZ: Number(getComputedStyle(dialog).zIndex) || 0,
        jumpZ: Number(getComputedStyle(jump).zIndex) || 0,
        overlaps,
        hitInsideDialog: !!hit && dialog.contains(hit),
      };
    });
    expect(stacking).not.toBeNull();
    expect(stacking!.dialogZ).toBeGreaterThan(stacking!.jumpZ);
    if (stacking!.overlaps) expect(stacking!.hitInsideDialog).toBe(true);

    // Verify wheel scrolling inside Emoji body (including past top/bottom limits) and on the mode bar does NOT scroll the background page.
    await picker.getByRole('tab', { name: 'Emoji', exact: true }).click();
    // Clean by default: no exposed search input until the Search icon is tapped.
    await expect(picker.locator('input')).toHaveCount(0);
    const emojiBody = picker.locator('.emoji-picker__body');
    const beforeScrollY = await page.evaluate(() => window.scrollY);
    expect(beforeScrollY).toBeGreaterThan(0);

    const emojiBox = await emojiBody.boundingBox();
    expect(emojiBox).not.toBeNull();
    await page.mouse.move(emojiBox!.x + emojiBox!.width / 2, emojiBox!.y + emojiBox!.height / 2);
    // Scroll up while already at top (scrollTop === 0): background must not move.
    await page.mouse.wheel(0, -400);
    expect(await page.evaluate(() => window.scrollY)).toBe(beforeScrollY);
    // Scroll down inside the emoji grid: grid scrolls, background must not move.
    await page.mouse.wheel(0, 240);
    await expect.poll(() => emojiBody.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect(await page.evaluate(() => window.scrollY)).toBe(beforeScrollY);
    // Scroll way past the bottom of the emoji grid: background must still not move.
    await emojiBody.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.mouse.wheel(0, 600);
    expect(await page.evaluate(() => window.scrollY)).toBe(beforeScrollY);

    // Wheel over the non-scrollable mode bar must not scroll the background page either.
    const modeBarBox = await picker.locator('.sticker-picker__mode-bar').boundingBox();
    expect(modeBarBox).not.toBeNull();
    await page.mouse.move(modeBarBox!.x + modeBarBox!.width / 2, modeBarBox!.y + modeBarBox!.height / 2);
    await page.mouse.wheel(0, 500);
    expect(await page.evaluate(() => window.scrollY)).toBe(beforeScrollY);

    // Test Emoji search (opened on demand via magnifying glass) + insert + :shortcode autocomplete inline in composer.
    await picker.getByRole('button', { name: 'Search emoji' }).click();
    await picker.getByLabel('Search emoji').fill('rocket');
    await picker.locator('.emoji-picker__cell', { hasText: '🚀' }).first().click();
    await picker.getByRole('button', { name: 'Close emoji search' }).click();
    const composer = page.locator('.composer__prose');
    await expect(composer).toContainText('🚀');
    await composer.click();
    await composer.type(' :fire');
    const emojiSuggest = page.getByRole('listbox', { name: 'Emoji' });
    await expect(emojiSuggest).toBeVisible({ timeout: 5_000 });
    await composer.press('Enter');
    await expect(composer).toContainText('🔥');
    await composer.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');

    // Switch to Stickers tab: zero exposed inputs at rest, no Make button, only Favorites & Recent tabs (never Telegram packs),
    // and wheel scrolling over a short/non-overflowing sticker grid does not scroll the background page.
    await picker.getByRole('tab', { name: 'Stickers', exact: true }).click();
    await expect(picker.locator('input')).toHaveCount(0);
    await expect(picker.getByRole('tab', { name: 'Favorites' })).toBeVisible();
    await expect(picker.getByRole('tab', { name: 'Recent' })).toBeVisible();
    await expect(picker.getByRole('button', { name: 'Make', exact: true })).toHaveCount(0);
    await expect(picker.getByText('Telegram packs stay in linked Telegram chats')).toHaveCount(0);

    const stickerBodyBox = await picker.locator('.sticker-picker__body').boundingBox();
    expect(stickerBodyBox).not.toBeNull();
    await page.mouse.move(stickerBodyBox!.x + stickerBodyBox!.width / 2, stickerBodyBox!.y + stickerBodyBox!.height / 2);
    await page.mouse.wheel(0, 500);
    expect(await page.evaluate(() => window.scrollY)).toBe(beforeScrollY);
    await page.evaluate(() => document.querySelector('[data-test-page-filler]')?.remove());

    // 3. Open search via Search icon -> search across tabs by custom label AND by English emoji keyword ("rocket"), then send once.
    await picker.getByRole('button', { name: 'Search stickers' }).click();
    const search = picker.getByLabel('Search stickers');
    await search.fill('blast');
    await expect(picker.locator('.sticker-tile__btn').first()).toBeVisible({ timeout: 10_000 });
    await search.fill('rocket');
    const favTile = picker.locator('.sticker-tile__btn').first();
    await expect(favTile).toBeVisible({ timeout: 10_000 });

    // Send once first so Recent is populated as well.
    const stickersBeforeSend = await page.locator('.bubble--sticker').count();
    await favTile.click();
    await expect(picker).toBeHidden({ timeout: 15_000 });
    await expect
      .poll(() => page.locator('.bubble--sticker').count(), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(stickersBeforeSend + 1);

    // Re-open picker -> open Organize sticker sheet (zero exposed inputs until user picks Label or New collection).
    await stickerBtn.click();
    await expect(picker).toBeVisible();
    await picker.locator('.sticker-tile__tag').first().click();
    const sheet = picker.getByRole('region', { name: 'Organize sticker' });
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('input')).toHaveCount(0);

    // Edit the custom label via the Label row.
    await sheet.getByRole('button', { name: /Label|Add label/ }).click();
    const labelInput = sheet.getByLabel('Sticker label');
    await expect(labelInput).toBeVisible();
    await labelInput.fill('ship it');
    await sheet.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(labelInput).toBeHidden();

    // Create a custom collection via "+ New collection…".
    await sheet.getByRole('button', { name: 'New collection…' }).click();
    await sheet.getByLabel('New collection name').fill('Launch');
    await sheet.getByRole('button', { name: 'Add', exact: true }).click();
    const launchRow = sheet.getByRole('button', { name: 'Launch', exact: true });
    await expect(launchRow).toHaveAttribute('aria-pressed', 'true');
    await sheet.getByRole('button', { name: 'Close sticker options' }).click();
    await expect(sheet).toBeHidden();

    // Custom collection tab appears in the tab bar, shows the sticker, supports rename, and is searchable by name.
    const launchTab = picker.getByRole('tab', { name: 'Launch' });
    await expect(launchTab).toBeVisible();
    await launchTab.click();
    await expect(picker.locator('.sticker-tile__btn').first()).toBeVisible({ timeout: 10_000 });
    await picker.getByRole('button', { name: 'Rename', exact: true }).click();
    const renameInput = picker.getByLabel('Collection name');
    await renameInput.fill('Rockets');
    await picker.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(picker.getByRole('tab', { name: 'Rockets' })).toBeVisible();

    await picker.getByRole('button', { name: 'Search stickers' }).click();
    await search.fill('rockets');
    await expect(picker.locator('.sticker-tile__btn').first()).toBeVisible({ timeout: 10_000 });
    await search.fill('ship it');
    await expect(picker.locator('.sticker-tile__btn').first()).toBeVisible({ timeout: 10_000 });

    // Quick emoji chip toggles filter cleanly inside search view, then close search back to tabs.
    const fireChip = picker.getByRole('button', { name: 'Filter by 🔥' });
    await fireChip.click();
    await expect(fireChip).toHaveAttribute('aria-pressed', 'true');
    await fireChip.click();
    await expect(fireChip).toHaveAttribute('aria-pressed', 'false');
    await picker.getByRole('button', { name: 'Close sticker search' }).click();

    // Clean up custom collection via Delete button.
    await picker.getByRole('tab', { name: 'Rockets' }).click();
    await picker.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(picker.getByRole('tab', { name: 'Rockets' })).toHaveCount(0);

    // Switching tabs resets the picker's scroll position to top. Record Recent count before resending the same sticker.
    await picker.getByRole('tab', { name: 'Recent' }).click();
    const recentCountBeforeResend = await picker.locator('.sticker-tile__btn').count();
    expect(recentCountBeforeResend).toBeGreaterThanOrEqual(1);
    const body = picker.locator('.sticker-picker__body');
    await body.evaluate((el) => {
      // Force overflow briefly so we can verify switching tabs resets scrollTop to 0.
      const spacer = document.createElement('div');
      spacer.dataset.testSpacer = '1';
      spacer.style.height = '1200px';
      el.appendChild(spacer);
      el.scrollTop = 400;
    });
    expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await picker.getByRole('tab', { name: 'Favorites' }).click();
    expect(await body.evaluate((el) => el.scrollTop)).toBe(0);
    await body.evaluate((el) => el.querySelector('[data-test-spacer]')?.remove());

    // Search by updated custom label and click to resend.
    const stickersBeforeResend = await page.locator('.bubble--sticker').count();
    await picker.getByRole('button', { name: 'Search stickers' }).click();
    await search.fill('ship it');
    await picker.locator('.sticker-tile__btn').first().click();
    await expect(picker).toBeHidden({ timeout: 15_000 });
    await expect
      .poll(() => page.locator('.bubble--sticker').count(), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(stickersBeforeResend + 1);

    // Verify Recent sticker history deduplicates the sticker we sent twice (never increases on resend).
    await stickerBtn.click();
    await expect(picker).toBeVisible();
    await picker.getByRole('tab', { name: 'Recent' }).click();
    await expect(picker.locator('.sticker-tile__btn').first()).toBeVisible({ timeout: 5_000 });
    expect(await picker.locator('.sticker-tile__btn').count()).toBeLessThanOrEqual(recentCountBeforeResend);
    await page.keyboard.press('Escape');

    // 4. Right-click the newly sent sticker -> quick-add to a new custom collection from chat stream, then verify reordering + favorites toggle.
    const latestSticker = page.locator('.bubble--sticker').last();
    await latestSticker.click({ button: 'right' });
    const menu = page.getByRole('menu', { name: 'Entry' });
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Add to sticker collection…' }).click();
    const colMenu = page.getByRole('menu', { name: 'Sticker collections' });
    await expect(colMenu).toBeVisible();
    await expect(colMenu.locator('input')).toHaveCount(0);
    await colMenu.getByRole('menuitem', { name: 'New collection…' }).click();
    const fromChatName = `From Chat ${Date.now().toString(36).slice(-4)}`;
    const secondName = `Second ${Date.now().toString(36).slice(-4)}`;
    await colMenu.getByLabel('New sticker collection name').fill(fromChatName);
    await colMenu.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.locator('.toast', { hasText: `Added to new collection “${fromChatName}”` })).toBeVisible({ timeout: 5_000 });
    await page.keyboard.press('Escape');

    // Re-open Sticker Picker: custom collection tab exists, add a second collection, reorder them, then clean up.
    await stickerBtn.click();
    await expect(picker.getByRole('tab', { name: fromChatName })).toBeVisible();
    await picker.getByRole('tab', { name: fromChatName }).click();
    await picker.locator('.sticker-tile__tag').first().click();
    const sheet2 = picker.getByRole('region', { name: 'Organize sticker' });
    await sheet2.getByRole('button', { name: 'New collection…' }).click();
    await sheet2.getByLabel('New collection name').fill(secondName);
    await sheet2.getByRole('button', { name: 'Add', exact: true }).click();
    await sheet2.getByRole('button', { name: 'Close sticker options' }).click();

    await picker.getByRole('tab', { name: secondName }).click();
    await picker.getByRole('button', { name: 'Move collection left' }).click();
    const tabNames = await picker.locator('.sticker-picker__tabs [role="tab"]').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    expect(tabNames.indexOf(secondName)).toBeLessThan(tabNames.indexOf(fromChatName));

    // Clean up both test collections and verify synced sticker metadata reaches /api/drafts.
    await picker.getByRole('button', { name: 'Delete', exact: true }).click();
    await picker.getByRole('tab', { name: fromChatName }).click();
    await picker.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.keyboard.press('Escape');

    // Remove the sticker from Favorites via context menu.
    await latestSticker.click({ button: 'right' });
    const menu2 = page.getByRole('menu', { name: 'Entry' });
    await expect(menu2).toBeVisible();
    const favItem = menu2.getByRole('menuitemcheckbox', { name: /Favorite sticker|Save to favorite stickers/ });
    await expect(favItem).toBeVisible();
    await favItem.click();

    // Verify sticker metadata synced to the server via /api/drafts (`kind: 'stickers'`).
    await expect
      .poll(
        async () =>
          page.evaluate(async () => {
            const res = await fetch('/api/drafts');
            const data = (await res.json()) as { drafts: { kind: string; key: string }[] };
            return data.drafts.some((d) => d.kind === 'stickers');
          }),
        { timeout: 10_000 },
      )
      .toBe(true);

    // Collect synced card IDs created during this test so we verify at least 2 stickers synced cleanly.
    await expect
      .poll(
        async () => {
          const ids = await page.evaluate(async (s) => {
            const res = await fetch(`/api/sync/pull?since=${s}`);
            const data = (await res.json()) as { records: { id: string; deleted: boolean }[] };
            return data.records.filter((r) => !r.deleted).map((r) => r.id);
          }, since);
          createdIds.splice(0, createdIds.length, ...ids);
          return createdIds.length >= 2;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    guard.assertClean();
  } finally {
    // Always clean up any sticker cards created after `since` (scrubbing mocked photo nodes so /trash never 404s)
    // and clear server-synced `kind: 'stickers'` drafts so retries start from a pristine demo state.
    await page
      .evaluate(async (s) => {
        if (s > 0) {
          let cursor = s;
          const toClean: { id: string; vault_id: string; seq: number; updated_at: number }[] = [];
          for (let i = 0; i < 40; i++) {
            const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
              records: { id: string; vault_id: string; payload: string; seq: number; updated_at: number; deleted: boolean }[];
              next: number;
              more: boolean;
            };
            for (const r of pull.records) {
              if (!r.deleted) toClean.push({ id: r.id, vault_id: r.vault_id, seq: r.seq, updated_at: r.updated_at });
            }
            cursor = pull.next;
            if (!pull.more) break;
          }
          if (toClean.length) {
            const now = Date.now();
            await fetch('/api/sync/push', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                records: toClean.map((r) => ({
                  id: r.id,
                  vault_id: r.vault_id,
                  updated_at: Math.max(now, r.updated_at + 1000),
                  deleted: true,
                  seq: r.seq,
                  payload: JSON.stringify({ type: 'note', title: '', content: { type: 'doc', content: [{ type: 'paragraph' }] }, tags: [], createdAt: now }),
                })),
              }),
            });
          }
        }
        const draftsRes = await fetch('/api/drafts');
        if (draftsRes.ok) {
          const { drafts } = (await draftsRes.json()) as { drafts?: { kind: string; key: string }[] };
          const stickerDrafts = (drafts ?? []).filter((d) => d.kind === 'stickers');
          if (stickerDrafts.length) {
            await fetch('/api/drafts', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ drafts: stickerDrafts.map((d) => ({ kind: d.kind, key: d.key, value: null })) }),
            });
          }
        }
      }, since)
      .catch(() => undefined);
  }
});
