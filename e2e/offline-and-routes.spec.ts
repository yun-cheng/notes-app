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

    // Come back online and verify the offline note syncs to the server.
    await context.setOffline(false);
    offline = false;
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

    // Navigate key primary routes and verify zero boot/console/HTTP errors.
    for (const path of ['/photos', '/settings', '/vaults']) {
      await page.goto(path);
      await expect(page.locator('.boot')).toHaveCount(0);
      await expect(page.locator('body')).not.toBeEmpty();
    }
  } finally {
    await context.setOffline(false);
    await page.goto('/journal?vault=vault-u-demo').catch(() => undefined);
    await cleanupDemoCardsContaining(page, marker, since).catch(() => undefined);
  }
  guard.assertClean();
});
