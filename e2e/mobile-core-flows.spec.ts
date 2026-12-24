import { expect, test, type Page } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

async function waitForSyncIdle(page: Page) {
  await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });
}

test('mobile core flows (390x844): compose, EntrySheet edit/discard/undo, move space, search, back-stack unwind, trash & restore', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const guard = watchPageErrors(page);

  const stamp = Date.now().toString(36);
  const marker = `e2e-mob-${stamp}`;
  const noteText = `${marker} plain note`;
  const todoText = `${marker} follow-up todo`;
  const editedText = `${marker} revised details`;
  let since = 0;

  try {
    await signInDemo(page, 'demo');
    since = await latestSeq(page);

    // 1. Mobile Spaces home renders bottom tabs cleanly with zero layout violations.
    await page.goto('/journal');
    const tablist = page.getByRole('tablist', { name: 'Sidebar sections' });
    await expect(tablist).toBeVisible({ timeout: 15_000 });
    await assertLayoutInvariants(page, 'mobile-core: Spaces home');

    // 2. Open Quick notes and wait for initial sync to finish so sidebar/stream are settled.
    await page.getByRole('link', { name: /Quick notes/i }).first().click();
    await page.waitForURL((u) => u.pathname === '/journal' && u.searchParams.get('vault') === 'notes-u-demo', { timeout: 15_000 });
    await waitForSyncIdle(page);
    await assertLayoutInvariants(page, 'mobile-core: Quick notes stream');

    // 3. Compose both a note (via explicit Save button) and a todo (via TODO prefix + Enter).
    const composer = page.locator('.composer .ProseMirror').first();
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type(noteText);
    await page.locator('.composer__send').click();
    await expect(page.getByRole('article').filter({ hasText: noteText }).first()).toBeVisible({ timeout: 10_000 });
    await expect(composer).toHaveText('', { timeout: 10_000 });

    await composer.click();
    await page.keyboard.type(`TODO ${todoText}`);
    await page.keyboard.press('Enter');
    const todoBubble = page.getByRole('article').filter({ hasText: todoText }).first();
    await expect(todoBubble).toBeVisible({ timeout: 10_000 });
    await expect(composer).toHaveText('', { timeout: 10_000 });

    // 4. Open the todo in EntrySheet, verify mobile sheet layout, edit → Discard → Undo.
    await todoBubble.dblclick();
    const sheet = page.getByRole('dialog', { name: 'Todo' });
    await expect(sheet).toBeVisible({ timeout: 10_000 });
    await assertLayoutInvariants(page, 'mobile-core: EntrySheet open');

    const discardBtn = sheet.getByRole('button', { name: 'Discard' });
    await expect(discardBtn).toHaveCount(0);

    const sheetEditor = sheet.locator('.ProseMirror').first();
    await sheetEditor.click();
    await page.keyboard.type(editedText);
    await expect(discardBtn).toBeVisible();
    await discardBtn.click();
    await expect(sheet).toHaveCount(0);
    await expect(todoBubble).toBeVisible();
    await expect(todoBubble).not.toContainText(editedText);

    // Undo the discard from the toast and verify the edited text comes back.
    const toast = page.locator('.toast', { hasText: 'Discarded changes' });
    await expect(toast).toBeVisible({ timeout: 5_000 });
    await toast.getByRole('button', { name: 'Undo' }).click();
    await expect(todoBubble).toContainText(editedText, { timeout: 10_000 });

    // 5. Reopen EntrySheet and move the todo from Quick notes to Personal (`vault-u-demo`).
    await todoBubble.dblclick();
    await expect(sheet).toBeVisible({ timeout: 10_000 });
    const spaceSelect = sheet.getByLabel('Space');
    await expect(spaceSelect).toBeVisible();
    await spaceSelect.selectOption('vault-u-demo');
    await sheet.getByRole('button', { name: 'Done' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByRole('article').filter({ hasText: todoText })).toHaveCount(0);

    // 6. Navigate back to Spaces home with browser Back, then open Personal.
    await page.goBack();
    await expect(tablist).toBeVisible({ timeout: 10_000 });
    await page.getByRole('link', { name: /Personal/i }).first().click();
    await page.waitForURL((u) => u.pathname === '/journal' && u.searchParams.get('vault') === 'vault-u-demo', { timeout: 15_000 });
    const movedBubble = page.getByRole('article').filter({ hasText: todoText }).first();
    await expect(movedBubble).toBeVisible({ timeout: 10_000 });
    await expect(movedBubble).toContainText(editedText);

    // 7. Mobile in-page Search + BackStack unwinding:
    //    Confirm Personal has multiple entries first, then verify Search actually filters down to 1 match,
    //    Back closes search first (staying in Personal), then Back closes an open space menu (still in Personal).
    await expect.poll(() => page.getByRole('article').count(), { timeout: 10_000 }).toBeGreaterThan(1);
    const searchBtn = page.getByRole('button', { name: 'Search Personal' });
    await expect(searchBtn).toBeVisible();
    await searchBtn.click();
    const searchInput = page.getByRole('searchbox');
    await expect(searchInput).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => !!(window.history.state as { usr?: { overlay?: boolean } } | null)?.usr?.overlay), { timeout: 5_000 })
      .toBe(true);
    await searchInput.fill(marker);
    await expect(page.getByRole('article')).toHaveCount(1);
    await expect(movedBubble).toBeVisible();

    await page.goBack();
    await expect(searchInput).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('vault')).toBe('vault-u-demo');

    // Open space overflow menu on mobile and verify browser Back closes ONLY the menu.
    await page.getByRole('button', { name: 'More in Personal' }).click();
    const trashMenuItem = page.getByRole('menuitemradio', { name: 'Trash' });
    await expect(trashMenuItem).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => !!(window.history.state as { usr?: { overlay?: boolean } } | null)?.usr?.overlay), { timeout: 5_000 })
      .toBe(true);
    await page.goBack();
    await expect(trashMenuItem).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('vault')).toBe('vault-u-demo');

    // 8. Trash the todo from EntrySheet's More options menu (verifies overlay unwind + clean sheet close on mobile).
    await movedBubble.dblclick();
    await expect(sheet).toBeVisible({ timeout: 10_000 });
    await sheet.getByRole('button', { name: 'More options' }).click();
    await sheet.getByRole('menuitem', { name: 'Move to Trash' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByRole('article').filter({ hasText: todoText })).toHaveCount(0);

    // 9. Navigate to Personal's Trash via space menu, restore the todo, and verify it returns to Personal.
    await page.getByRole('button', { name: 'More in Personal' }).click();
    await page.getByRole('menuitemradio', { name: 'Trash' }).click();
    await page.waitForURL((u) => u.pathname === '/trash', { timeout: 10_000 });
    const trashedRow = page.getByRole('article').filter({ hasText: todoText }).first();
    await expect(trashedRow).toBeVisible({ timeout: 10_000 });
    await trashedRow.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Restore' }).click();
    await expect(page.getByRole('article').filter({ hasText: todoText })).toHaveCount(0);
    await expect(page.locator('.toast', { hasText: 'Restored' })).toBeVisible({ timeout: 10_000 });

    await page.goBack();
    await page.waitForURL((u) => u.pathname === '/journal' && u.searchParams.get('vault') === 'vault-u-demo', { timeout: 10_000 });
    await expect(page.getByRole('article').filter({ hasText: todoText }).first()).toBeVisible({ timeout: 10_000 });

    // Wait for sync to finish pushing the restore (`.is-synced`, not `.is-sending`) and confirm persistence across reload.
    await waitForSyncIdle(page);
    await page.reload();
    await expect(page.getByRole('article').filter({ hasText: todoText }).first()).toBeVisible({ timeout: 15_000 });

    guard.assertClean();
  } finally {
    await page.goto('/journal?vault=notes-u-demo').catch(() => undefined);
    await cleanupDemoCardsContaining(page, marker, since).catch(() => undefined);
    await ctx.close().catch(() => undefined);
  }
});
