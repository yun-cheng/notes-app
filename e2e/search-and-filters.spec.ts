import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: full-text search finds new entry and navigates cleanly through tags and todo status filters', async ({ page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const stamp = Date.now();
  const marker = `e2equery${stamp}`;
  const since = await latestSeq(page);

  try {
    // 1. Create a uniquely named note in Personal.
    await page.goto('/journal?vault=vault-u-demo');
    const composer = page.locator('.ProseMirror').first();
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type(`Searchable note ${marker}`);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: marker })).toBeVisible();

    // 2. Search for it on /search and open it from the search results.
    await page.goto('/search');
    const searchInput = page.getByLabel('Search');
    await expect(searchInput).toBeVisible();
    await searchInput.fill(marker);

    const hit = page.getByRole('main').getByText(marker).first();
    await expect(hit).toBeVisible({ timeout: 15_000 });
    await hit.click();
    await expect(page.getByRole('dialog')).toBeVisible();

    // 3. Verify Tags page and a tag-filtered journal stream load cleanly.
    await page.goto('/tags');
    await expect(page.locator('.boot')).toHaveCount(0);
    const firstTagLink = page.locator('main a[href*="/journal?tag="], main a[href*="/tag/"]').first();
    if ((await firstTagLink.count()) > 0) {
      await firstTagLink.click();
      await expect(page.locator('.boot')).toHaveCount(0);
    }

    // 4. Verify todo status filter views render cleanly with zero console/HTTP errors.
    for (const status of ['today', 'open', 'done']) {
      await page.goto(`/journal?status=${status}`);
      await expect(page.locator('.boot')).toHaveCount(0);
      await expect(page.locator('.ProseMirror').first()).toBeVisible();
    }
    guard.assertClean();
  } finally {
    await cleanupDemoCardsContaining(page, marker, since).catch(() => undefined);
  }
});
