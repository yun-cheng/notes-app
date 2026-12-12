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
    } else {
      await route.continue();
    }
  });
  await signInDemo(page, 'demo');
  const since = await latestSeq(page);
  const createdIds: string[] = [];

  try {
    await page.goto('/journal?vault=notes-u-demo');
    const stickerBtn = page.getByRole('button', { name: 'Stickers' });
    await expect(stickerBtn).toBeVisible();

    // 1. Open unified Emoji & Stickers tray in a non-Telegram space: test Emoji mode + search + insert + switching back to Stickers.
    await stickerBtn.click();
    const picker = page.getByRole('dialog', { name: /Sticker picker|Emoji picker/ });
    await expect(picker).toBeVisible();
    await picker.getByRole('tab', { name: 'Emoji', exact: true }).click();
    await expect(picker.getByLabel('Search emoji')).toBeVisible();
    await picker.getByLabel('Search emoji').fill('rocket');
    await picker.locator('.emoji-picker__cell', { hasText: '🚀' }).first().click();
    const composer = page.locator('.composer__prose');
    await expect(composer).toContainText('🚀');
    // Test :shortcode emoji autocomplete inline in the composer, then clear before sending stickers.
    await composer.click();
    await composer.type(' :fire');
    const emojiSuggest = page.getByRole('listbox', { name: 'Emoji' });
    await expect(emojiSuggest).toBeVisible({ timeout: 5_000 });
    await composer.press('Enter');
    await expect(composer).toContainText('🔥');
    await composer.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');

    // Switch to Stickers tab (only Favorites & Recent tabs appear, never Telegram packs).
    await picker.getByRole('tab', { name: 'Stickers', exact: true }).click();
    await expect(picker.getByRole('tab', { name: 'Favorites' })).toBeVisible();
    await expect(picker.getByRole('tab', { name: 'Recent' })).toBeVisible();
    await expect(picker.getByText('Telegram packs stay in linked Telegram chats')).toHaveCount(0);

    // 2. Open Make a sticker modal, feed an image, customize caption & emoji, and send.
    await picker.getByRole('button', { name: 'Make', exact: true }).click();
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
    await maker.getByRole('button', { name: 'Send sticker' }).click();

    await expect(maker).toBeHidden({ timeout: 15_000 });
    await expect(picker).toBeHidden({ timeout: 15_000 });
    const stickersBeforeResend = await page.locator('.bubble--sticker').count();
    expect(stickersBeforeResend).toBeGreaterThanOrEqual(1);

    // 3. Re-open Sticker Picker -> search across tabs by custom label AND by English emoji keyword ("rocket"), plus quick mood filter.
    await stickerBtn.click();
    await expect(picker).toBeVisible();
    const search = picker.getByLabel('Search stickers');
    await search.fill('blast');
    await expect(picker.locator('.sticker-tile__btn').first()).toBeVisible({ timeout: 10_000 });
    await search.fill('rocket');
    const favTile = picker.locator('.sticker-tile__btn').first();
    await expect(favTile).toBeVisible({ timeout: 10_000 });

    // Edit the custom label AND create a custom collection tab inline via the sticker manage panel.
    await picker.locator('.sticker-tile__tag').first().click();
    const labelInput = picker.getByLabel('Sticker label');
    await expect(labelInput).toBeVisible();
    await labelInput.fill('ship it');
    await picker.getByLabel('New collection name').fill('Launch');
    await picker.getByRole('button', { name: 'Add', exact: true }).click();
    const launchChip = picker.getByRole('button', { name: 'Launch', exact: true });
    await expect(launchChip).toHaveAttribute('aria-pressed', 'true');
    await picker.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(labelInput).toBeHidden();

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

    await search.fill('rockets');
    await expect(picker.locator('.sticker-tile__btn').first()).toBeVisible({ timeout: 10_000 });
    await search.fill('ship it');
    await expect(picker.locator('.sticker-tile__btn').first()).toBeVisible({ timeout: 10_000 });

    // Clean up custom collection via Delete button.
    await picker.getByRole('tab', { name: 'Rockets' }).click();
    await picker.getByRole('button', { name: 'Delete', exact: true }).click();
    await expect(picker.getByRole('tab', { name: 'Rockets' })).toHaveCount(0);

    // Quick emoji chip toggles filter cleanly, and switching tabs resets the picker's scroll position to top.
    const fireChip = picker.getByRole('button', { name: 'Filter by 🔥' });
    await fireChip.click();
    await expect(fireChip).toHaveAttribute('aria-pressed', 'true');
    await fireChip.click();
    await expect(fireChip).toHaveAttribute('aria-pressed', 'false');

    await picker.getByRole('tab', { name: 'Recent' }).click();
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
    await search.fill('ship it');
    await picker.locator('.sticker-tile__btn').first().click();
    await expect(picker).toBeHidden({ timeout: 15_000 });
    await expect(page.locator('.bubble--sticker')).toHaveCount(stickersBeforeResend + 1, { timeout: 15_000 });

    // 4. Right-click the newly sent sticker -> quick-add to a new custom collection from chat stream, then verify reordering + favorites toggle.
    const latestSticker = page.locator('.bubble--sticker').last();
    await latestSticker.click({ button: 'right' });
    const menu = page.getByRole('menu', { name: 'Entry' });
    await expect(menu).toBeVisible();
    await menu.getByRole('menuitem', { name: 'Add to sticker collection…' }).click();
    const colMenu = page.getByRole('menu', { name: 'Sticker collections' });
    await expect(colMenu).toBeVisible();
    await colMenu.getByLabel('New sticker collection name').fill('From Chat');
    await colMenu.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.locator('.toast', { hasText: 'Added to new collection “From Chat”' })).toBeVisible({ timeout: 5_000 });
    await page.keyboard.press('Escape');

    // Re-open Sticker Picker: "From Chat" collection tab exists, add a second collection "Second", reorder them, then clean up.
    await stickerBtn.click();
    await expect(picker.getByRole('tab', { name: 'From Chat' })).toBeVisible();
    await picker.getByRole('tab', { name: 'From Chat' }).click();
    await picker.locator('.sticker-tile__tag').first().click();
    await picker.getByLabel('New collection name').fill('Second');
    await picker.getByRole('button', { name: 'Add', exact: true }).click();
    await picker.getByRole('button', { name: 'Close sticker options' }).click();

    await picker.getByRole('tab', { name: 'Second' }).click();
    await picker.getByRole('button', { name: 'Move collection left' }).click();
    const tabNames = await picker.locator('.sticker-picker__tabs [role="tab"]').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
    expect(tabNames.indexOf('Second')).toBeLessThan(tabNames.indexOf('From Chat'));

    // Clean up both test collections and verify synced sticker metadata reaches /api/drafts.
    await picker.getByRole('button', { name: 'Delete', exact: true }).click();
    await picker.getByRole('tab', { name: 'From Chat' }).click();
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

    // Collect synced card IDs created during this test so we can clean them up cleanly.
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
  } finally {
    if (createdIds.length) {
      await page
        .evaluate(
          async ({ ids, s }) => {
            const pull = (await (await fetch(`/api/sync/pull?since=${s}`)).json()) as {
              records: { id: string; vault_id: string; payload: string; seq: number }[];
            };
            const byId = new Map(pull.records.map((r) => [r.id, r]));
            const records = ids
              .map((id) => byId.get(id))
              .filter((r): r is NonNullable<typeof r> => !!r)
              .map((r) => ({ id: r.id, vault_id: r.vault_id, updated_at: Date.now(), deleted: true, seq: r.seq, payload: r.payload }));
            if (records.length) {
              await fetch('/api/sync/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ records }) });
            }
          },
          { ids: createdIds, s: since },
        )
        .catch(() => {});
    }
  }

  guard.assertClean();
});
