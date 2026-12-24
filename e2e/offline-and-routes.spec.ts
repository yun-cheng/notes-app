import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: offline create converges on reconnect + primary routes render cleanly', async ({ context, page }) => {
  let offline = false;
  const guard = watchPageErrors(page, { allowConsole: (text) => offline && text.includes('ERR_INTERNET_DISCONNECTED') });
  const marker = `E2E-offline-${Date.now()}`;
  let since = 0;

  try {
    await signInDemo(page);
    since = await latestSeq(page);
    await page.goto('/journal?vault=vault-u-demo');
    await expect(page.locator('.ProseMirror').first()).toBeVisible();

    // Go offline, create an entry locally, verify immediate IndexedDB rendering.
    offline = true;
    await context.setOffline(true);
    const editor = page.locator('.ProseMirror').first();
    await editor.click();
    await editor.fill(marker);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: marker })).toBeVisible();

    // Come back online and keep `offline = true` until queued offline fetches finish syncing cleanly.
    await context.setOffline(false);
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ needle, after }) => {
              const pull = (await (await fetch(`/api/sync/pull?since=${after}`)).json()) as { records: { deleted: boolean; payload: string }[] };
              return pull.records.some((r) => !r.deleted && r.payload.includes(needle));
            },
            { needle: marker, after: since },
          ),
        { timeout: 10_000 },
      )
      .toBe(true);
    offline = false;

    // Navigate key primary routes and verify Settings IA and segmented Spaces | Folders hub.
    await page.goto('/photos');
    await expect(page.locator('.boot')).toHaveCount(0);
    await expect(page.locator('body')).not.toBeEmpty();

    await page.goto('/settings');
    await expect(page.locator('.boot')).toHaveCount(0);
    const appVersion = page.locator('section').filter({ has: page.getByRole('heading', { name: 'App version', exact: true }) });
    await expect(appVersion).toBeVisible();
    await expect(appVersion.getByText(/^Notes \S+/)).toBeVisible();
    await appVersion.getByRole('button', { name: 'Check for updates' }).click();
    // This suite runs against the Vite dev server (no service worker), so the check explains how dev builds update.
    await expect(appVersion.getByRole('status')).toHaveText(/Development build/);
    await expect(page.getByRole('link', { name: /Delete account/ })).toHaveCount(0);
    await page.getByRole('link', { name: /Account and sync/ }).click();
    await expect(page.getByRole('link', { name: /Delete account/ })).toBeVisible();
    await page.getByRole('link', { name: /Delete account/ }).click();
    await expect(page).toHaveURL(/\/settings\/delete$/);

    await page.goto('/vaults');
    await expect(page.locator('.boot')).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('link', { name: 'New space' })).toBeVisible();
    await page.getByRole('button', { name: 'Folders' }).click();
    await expect(page).toHaveURL(/\/vaults\?tab=folders$/);
    await expect(page.getByRole('link', { name: 'New folder' })).toBeVisible();

    guard.assertClean();
  } finally {
    await context.setOffline(false).catch(() => undefined);
    await page.goto('/journal?vault=vault-u-demo').catch(() => undefined);
    await cleanupDemoCardsContaining(page, marker, since).catch(() => undefined);
  }
});
