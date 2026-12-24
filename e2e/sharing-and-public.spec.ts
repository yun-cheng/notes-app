import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('compound: public link renders read-only for anonymous visitor and 404s after revocation + comment lifecycle', async ({ browser, page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  // Pick an unencrypted non-deleted card in a shared space so Comments are shown in the UI.
  const target = await page.evaluate(async () => {
    const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; members?: number; encryption?: unknown; lock?: string; withheld?: boolean }[] };
    const sharedVaultIds = new Set(me.vaults.filter((v) => (v.members ?? 1) > 1 && !v.encryption && v.lock !== 'pin' && !v.withheld).map((v) => v.id));
    const pull = (await (await fetch('/api/sync/pull?since=0')).json()) as {
      records: { id: string; vault_id: string; deleted: boolean; payload: string }[];
    };
    const card = pull.records.find((r) => !r.deleted && sharedVaultIds.has(r.vault_id) && !r.payload.startsWith('e1:') && r.payload.includes('"type":"note"'));
    if (!card) throw new Error('No shared plaintext demo note found');
    const parsed = JSON.parse(card.payload) as { title?: string };
    const linkRes = await fetch(`/api/cards/${encodeURIComponent(card.id)}/links`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expires_in_days: 1 }),
    });
    const linkJson = (await linkRes.json()) as { links: { token: string }[] };
    return { id: card.id, title: parsed.title ?? '', token: linkJson.links.at(-1)!.token };
  });

  const commentText = `E2E comment ${Date.now()}`;
  let linkRevoked = false;
  let commentDeleted = false;

  try {
    // 1. Open the card in the authenticated app and post, resolve, and delete a comment via the UI.
    await page.goto(`/journal/${encodeURIComponent(target.id)}`);
    const commentBox = page.locator('.comments textarea');
    await expect(commentBox).toBeVisible();
    await commentBox.fill(commentText);
    await page.locator('.comment-form button[type="submit"]').click();
    await expect(page.locator('.comment', { hasText: commentText })).toBeVisible();

    const commentArticle = page.locator('.comment', { hasText: commentText });
    await commentArticle.getByRole('button', { name: /resolve/i }).click();
    await expect(commentArticle).toHaveCount(0);
    await page.locator('.comments').getByRole('button', { name: /resolved/i }).click();
    await expect(commentArticle).toBeVisible();
    await commentArticle.getByRole('button', { name: /delete/i }).click();
    await expect(commentArticle).toHaveCount(0);
    commentDeleted = true;

    // 2. Open the public link in a fresh unauthenticated context (no cookies).
    const anonContext = await browser.newContext();
    const anonPage = await anonContext.newPage();
    let allow404 = false;
    const anonGuard = watchPageErrors(anonPage, {
      allowHttp: (url, status) => allow404 && status === 404 && url.includes(`/api/public/${target.token}`),
      allowConsole: (text) => allow404 && text.includes('404 (Not Found)'),
    });
    try {
      const publicResp = await anonPage.request.get(`/api/public/${target.token}`);
      expect(publicResp.status()).toBe(200);
      expect(publicResp.headers()['cache-control'] ?? '').toContain('no-store');

      await anonPage.goto(`/s/${target.token}`);
      await expect(anonPage.getByText(/Shared read only\./)).toBeVisible();

      // 3. Revoke the public link and verify anonymous access now fails cleanly.
      const delStatus = await page.evaluate(
        async ({ id, token }) => (await fetch(`/api/cards/${encodeURIComponent(id)}/links/${encodeURIComponent(token)}`, { method: 'DELETE' })).status,
        target,
      );
      expect(delStatus).toBe(200);
      linkRevoked = true;

      allow404 = true;
      await anonPage.reload();
      await expect(anonPage.getByText(/Shared read only\./)).toHaveCount(0);
      await expect(anonPage.getByText(/expired|turned off|not found|couldn/i)).toBeVisible();
      anonGuard.assertClean();
    } finally {
      await anonContext.close().catch(() => undefined);
    }

    guard.assertClean();
  } finally {
    if (!linkRevoked) {
      await page
        .evaluate(
          ({ id, token }) => fetch(`/api/cards/${encodeURIComponent(id)}/links/${encodeURIComponent(token)}`, { method: 'DELETE' }),
          target,
        )
        .catch(() => undefined);
    }
    if (!commentDeleted) {
      await page
        .evaluate(
          async ({ id, needle }) => {
            const res = await fetch(`/api/cards/${encodeURIComponent(id)}/comments`);
            if (!res.ok) return;
            const { comments } = (await res.json()) as { comments?: { id: string; body?: string }[] };
            for (const c of comments ?? []) {
              if (c.body?.includes(needle)) {
                await fetch(`/api/cards/${encodeURIComponent(id)}/comments/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
              }
            }
          },
          { id: target.id, needle: commentText },
        )
        .catch(() => undefined);
    }
  }
});
