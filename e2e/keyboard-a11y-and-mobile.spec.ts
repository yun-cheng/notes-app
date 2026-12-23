import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: keyboard-only modal focus traps & nested Escape stack + 375px mobile viewport smoke flow', async ({
  browser,
}) => {
  const stamp = Date.now();
  const marker = `e2e-a11y-${stamp}`;

  // --- Part 1: Desktop keyboard navigation, focus traps, aria-modal, and nested Escape stack ---
  const deskCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await deskCtx.newPage();
  const deskGuard = watchPageErrors(page);

  await signInDemo(page, 'demo');
  const since = await latestSeq(page);

  try {
    await page.goto('/journal?vault=notes-u-demo');
    const composer = page.locator('.composer .ProseMirror');
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type(marker);
    await page.keyboard.press('Enter');

    const bubble = page.getByRole('article').filter({ hasText: marker }).first();
    await expect(bubble).toBeVisible({ timeout: 15_000 });

    // Wait for sync so ShareDialog can fetch card shares cleanly.
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ after, needle }) => {
              let cursor = after;
              for (let i = 0; i < 30; i++) {
                const res = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { payload: string }[];
                  next: number;
                  more: boolean;
                };
                if (res.records.some((r) => r.payload.includes(needle))) return true;
                cursor = res.next;
                if (!res.more) break;
              }
              return false;
            },
            { after: since, needle: marker },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // 1. Focus the bubble outside the composer and open ShortcutsDialog via `?`.
    await bubble.focus();
    await page.keyboard.press('?');
    const shortcuts = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    await expect(shortcuts).toBeVisible();
    await expect(shortcuts).toHaveAttribute('aria-modal', 'true');

    // Tabbing multiple times must stay trapped inside ShortcutsDialog.
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Tab');
      const inside = await shortcuts.evaluate((el) => el.contains(document.activeElement));
      expect(inside, `Tab #${i + 1} should remain trapped inside ShortcutsDialog`).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(shortcuts).toHaveCount(0);

    // 2. Open CommandPalette via Ctrl+K, verify aria-modal, and Escape closes cleanly.
    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: 'Commands' });
    await expect(palette).toBeVisible();
    await expect(palette).toHaveAttribute('aria-modal', 'true');
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);

    // 3. Open EntrySheet via double-click, verify focus trap, then open nested ShareDialog and test Escape stack.
    await bubble.dblclick();
    const sheet = page.getByRole('dialog', { name: 'Note' });
    await expect(sheet).toBeVisible();
    await expect(sheet).toHaveAttribute('aria-modal', 'true');

    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('Tab');
      const inside = await sheet.evaluate((el) => el.contains(document.activeElement));
      expect(inside, `Tab #${i + 1} should remain trapped inside EntrySheet`).toBe(true);
    }

    // Open ShareDialog nested over EntrySheet.
    await sheet.getByRole('button', { name: 'More options' }).click();
    await sheet.getByRole('menuitem', { name: 'Share' }).click();
    const shareDialog = page.getByRole('dialog', { name: /Share/i });
    await expect(shareDialog).toBeVisible();
    await expect(shareDialog).toHaveAttribute('aria-modal', 'true');

    // Tab stays trapped in the topmost dialog (ShareDialog).
    await page.keyboard.press('Tab');
    expect(await shareDialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);

    // First Escape closes ONLY ShareDialog, leaving EntrySheet open!
    await page.keyboard.press('Escape');
    await expect(shareDialog).toHaveCount(0);
    await expect(sheet).toBeVisible();

    // Second Escape closes EntrySheet.
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);

    // --- Part 2: 375x812 Mobile viewport UX & overflow smoke check ---
    const mobileCtx = await browser.newContext({ viewport: { width: 375, height: 812 } });
    const mobilePage = await mobileCtx.newPage();
    const mobileGuard = watchPageErrors(mobilePage);

    try {
      await signInDemo(mobilePage, 'demo');
      await mobilePage.goto('/journal');

      // On narrow mobile viewports, bare /journal renders Spaces home with bottom tabs.
      const tablist = mobilePage.getByRole('tablist', { name: 'Sidebar sections' });
      await expect(tablist).toBeVisible({ timeout: 15_000 });
      await expect(tablist.getByRole('tab', { name: /Spaces/i })).toBeVisible();
      await expect(tablist.getByRole('tab', { name: /More/i })).toBeVisible();
      await expect(tablist.getByRole('tab', { name: /Account/i })).toBeVisible();

      // Verify zero horizontal overflow on Spaces home.
      const homeOverflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(homeOverflow, 'mobile Spaces home should not horizontally overflow').toBeLessThanOrEqual(1);

      // Open Quick notes on mobile and verify composer + note rendering without overflow.
      await mobilePage.getByRole('link', { name: /Quick notes/i }).first().click();
      await mobilePage.waitForURL((u) => u.searchParams.get('vault') === 'notes-u-demo', { timeout: 15_000 });
      await expect(mobilePage.getByRole('article').filter({ hasText: marker }).first()).toBeVisible({ timeout: 15_000 });

      const spaceOverflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(spaceOverflow, 'mobile space stream should not horizontally overflow').toBeLessThanOrEqual(1);

      // Context menu with focused input must stay open on height-only resize (Android soft keyboard), then close on width change.
      const mobileBubble = mobilePage.getByRole('article').filter({ hasText: marker }).first();
      await mobileBubble.click({ button: 'right' });
      const entryMenu = mobilePage.getByRole('menu', { name: 'Entry' });
      await expect(entryMenu).toBeVisible();
      await entryMenu.getByRole('menuitem', { name: /^Tags/ }).click();
      const ctxMenu = mobilePage.getByRole('menu', { name: 'Tags' });
      await expect(ctxMenu).toBeVisible();
      const tagInput = ctxMenu.locator('input').first();
      await expect(tagInput).toBeVisible();
      await tagInput.focus();
      await mobilePage.setViewportSize({ width: 375, height: 480 });
      await expect(ctxMenu).toBeVisible();
      await mobilePage.setViewportSize({ width: 410, height: 480 });
      await expect(ctxMenu).toBeHidden();
      mobileGuard.assertClean();
    } finally {
      await mobileCtx.close().catch(() => undefined);
    }
    deskGuard.assertClean();
  } finally {
    await cleanupDemoCardsContaining(page, marker, since).catch(() => undefined);
    await deskCtx.close().catch(() => undefined);
  }
});
