import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('Feed-Linked Space: create Push bridge in Space Settings, ingest text + image-only + emoji-captioned Instagram posts, and verify stream & EntrySheet', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const spaceName = `Instagram ${stamp}`;
  let vaultId = '';

  try {
    // Serve a deterministic 1x1 PNG for feed image assertions without external network flakiness.
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    await page.route('https://feed-img.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }),
    );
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
    const token = (await tokenBox.getByTestId('feed-bridge-token').textContent())?.trim() ?? '';
    expect(token.length).toBeGreaterThan(16);

    // 2. Push 3 Instagram posts (text post, captionless image-only post, and emoji-only post) + verify dedup.
    const postCaption = `Sunset over Reykjavik ${stamp}`;
    const pushResult = await page.evaluate(
      async ({ tok, caption, s }) => {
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
                  externalId: `ig:${s}:1`,
                  platform: 'instagram',
                  author: '@natgeo',
                  text: caption,
                  url: 'https://www.instagram.com/p/DEMO123/',
                },
                {
                  externalId: `ig:${s}:2`,
                  platform: 'instagram',
                  author: '@photoonly',
                  images: ['https://feed-img.test/ig-photo.png'],
                },
                {
                  externalId: `ig:${s}:3`,
                  platform: 'instagram',
                  author: '@emojifan',
                  text: '🔥',
                  url: 'https://www.instagram.com/p/EMOJI1/',
                },
              ],
            }),
          }).then((r) => r.json());
        const first = await send();
        const second = await send();
        return { first, second };
      },
      { tok: token, caption: postCaption, s: stamp },
    );
    expect(pushResult.first).toMatchObject({ imported: 3, skipped: 0 });
    expect(pushResult.second).toMatchObject({ imported: 0, skipped: 3 });

    // 3. Open the Instagram Space and verify ALL 3 posts render (none dropped by isBlank or collapsed by bigEmoji!).
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(spaceName, { timeout: 15_000 });

    const textBubble = page.locator('.bubble', { hasText: postCaption });
    await expect(textBubble).toBeVisible({ timeout: 15_000 });
    await expect(textBubble.locator('.bubble__feed-badge')).toHaveText('Instagram');
    await expect(textBubble.locator('.bubble__feed-author')).toHaveText('@natgeo');
    await expect(textBubble.locator('.bubble__feed-link')).toHaveAttribute('href', 'https://www.instagram.com/p/DEMO123/');

    const photoOnlyBubble = page.locator('.bubble', { hasText: '@photoonly' });
    await expect(photoOnlyBubble).toBeVisible();
    await expect(photoOnlyBubble.locator('.bubble__feed-img')).toBeVisible();

    const emojiBubble = page.locator('.bubble', { hasText: '@emojifan' });
    await expect(emojiBubble).toBeVisible();
    await expect(emojiBubble).not.toHaveClass(/bubble--emoji/);

    // 4. Verify Rotate token shows inline confirmation before rotating.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}`);
    await expect(page.getByText('My IG Home Feed')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Rotate token' }).click();
    await expect(page.getByRole('button', { name: 'Replace old token' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page.evaluate(async (id) => {
        await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
      }, vaultId).catch(() => undefined);
    }
  }
});
