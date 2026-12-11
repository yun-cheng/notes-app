import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: create note, cross-tab BroadcastChannel sync, and StrictMode reload persistence', async ({ context, page }) => {
  const guard1 = watchPageErrors(page);
  const marker = `E2E-core-${Date.now()}`;
  let since = 0;

  try {
    await signInDemo(page);
    since = await latestSeq(page);
    await page.goto('/journal?vault=vault-u-demo');

    // Open a second tab on the same account to verify real BroadcastChannel / live sync.
    const tab2 = await context.newPage();
    const guard2 = watchPageErrors(tab2);
    await tab2.goto('/journal?vault=vault-u-demo');
    await expect(tab2.locator('.ProseMirror')).toBeVisible();

    // Compose and send a new note in Tab 1.
    const editor = page.locator('.ProseMirror').first();
    await editor.click();
    await editor.fill(marker);
    await page.keyboard.press('Enter');

    await expect(page.locator('.bubble__lines', { hasText: marker })).toBeVisible();
    await expect(tab2.locator('.bubble__lines', { hasText: marker })).toBeVisible();

    // Reload Tab 1 to exercise React <StrictMode> unmount/remount + DexieStore reopen + server sync.
    await page.reload();
    await expect(page.locator('.boot')).toHaveCount(0);
    await expect(page.locator('.bubble__lines', { hasText: marker })).toBeVisible();

    await tab2.close();
    guard2.assertClean();
  } finally {
    await cleanupDemoCardsContaining(page, marker, since).catch(() => undefined);
  }
  guard1.assertClean();
});
