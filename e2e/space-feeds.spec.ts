import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('Feed-Linked Space: create Push bridge in Space Settings, ingest Instagram post, and render attribution header in stream', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const spaceName = `Instagram ${stamp}`;
  let vaultId = '';

  try {
    await signInDemo(page);

    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      const data = (await res.json()) as { id: string };
      return data.id;
    }, spaceName);

    // 1. Open Space Settings -> Feed sources -> create an Instagram Push bridge.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('heading', { name: 'Feed sources' })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('tab', { name: 'Push bridge token' }).click();
    await page.getByLabel('Feed label').fill('My IG Home Feed');
    await page.getByLabel('Platform').selectOption('instagram');
    await page.getByRole('button', { name: 'Create bridge' }).click();

    const tokenBox = page.getByRole('region', { name: 'Bridge token' });
    await expect(tokenBox).toBeVisible();
    const token = (await tokenBox.locator('code').first().textContent())?.trim() ?? '';
    expect(token.length).toBeGreaterThan(16);

    // 2. Push an Instagram post via POST /api/feeds/push (as instagrapi / twikit would) and verify deduplication.
    const postCaption = `Sunset over Reykjavik ${stamp}`;
    const pushResult = await page.evaluate(
      async ({ tok, caption, id }) => {
        const send = () =>
          fetch('/api/feeds/push', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${tok}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              items: [
                {
                  externalId: id,
                  platform: 'instagram',
                  author: '@natgeo',
                  text: caption,
                  url: 'https://www.instagram.com/p/DEMO123/',
                },
              ],
            }),
          }).then((r) => r.json());
        const first = await send();
        const second = await send();
        return { first, second };
      },
      { tok: token, caption: postCaption, id: `ig:${stamp}` },
    );
    expect(pushResult.first).toMatchObject({ imported: 1, skipped: 0 });
    expect(pushResult.second).toMatchObject({ imported: 0, skipped: 1 });

    // 3. Open the Instagram Space and verify the post renders with platform pill, author handle, link, and caption.
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(spaceName, { timeout: 15_000 });
    const bubble = page.locator('.bubble', { hasText: postCaption });
    await expect(bubble).toBeVisible({ timeout: 15_000 });
    await expect(bubble.locator('.bubble__feed-badge')).toHaveText('Instagram');
    await expect(bubble.locator('.bubble__feed-author')).toHaveText('@natgeo');
    await expect(bubble.locator('.bubble__feed-link')).toHaveAttribute('href', 'https://www.instagram.com/p/DEMO123/');

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page.evaluate(async (id) => {
        await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
      }, vaultId).catch(() => undefined);
    }
  }
});
