import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: single-card sharing from private Personal space (without sharing space) + live Reactions + revoke', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  const stamp = Date.now();
  const marker = `e2e-single-share-${stamp}`;
  let since = 0;

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');
    since = await latestSeq(demoPage);

    // 1. Demo creates a note in Personal (vault-u-demo, which Sam does NOT belong to).
    //    Wait for cold-boot initial pull of the 10k-card demo DB to finish before pushing, so the new card pushes immediately.
    await demoPage.goto('/journal?vault=vault-u-demo');
    await expect(demoPage.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 45_000 });
    await demoPage.locator('.ProseMirror').first().click();
    await demoPage.keyboard.type(marker);
    await demoPage.keyboard.press('Enter');
    await expect(demoPage.locator('.bubble__lines', { hasText: marker })).toBeVisible();

    let cardId = '';
    await expect
      .poll(
        async () => {
          cardId = await demoPage.evaluate(
            async ({ after, needle }) => {
              let cursor = after;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                const hit = pull.records.find((r) => !r.deleted && r.payload.includes(needle));
                if (hit) return hit.id;
                cursor = pull.next;
                if (!pull.more) break;
              }
              return '';
            },
            { after: since, needle: marker },
          );
          return cardId.length > 0;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // 2. Demo shares ONLY this card with Sam via ShareDialog.
    await demoPage.goto(`/journal/${encodeURIComponent(cardId)}`);
    const sheet = demoPage.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: 'More options' }).click();
    await sheet.getByRole('menuitem', { name: 'Share' }).click();

    const shareDialog = demoPage.getByRole('dialog', { name: /^Share / });
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByLabel('Email address').fill('sam@demo.test');
    await shareDialog.getByLabel('Access for this person').selectOption('edit');
    await shareDialog.getByRole('button', { name: 'Share', exact: true }).click();
    await expect(shareDialog.getByText(/sam@demo\.test/)).toBeVisible({ timeout: 15_000 });

    // 3. Sam confirms Sam still does NOT have Personal space, but DOES receive the single shared card via /api/shared.
    const samAccess = await samPage.evaluate(async (cid) => {
      const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string }[] };
      const shared = (await (await fetch('/api/shared')).json()) as { cards?: { card_id: string }[] };
      return {
        hasPersonal: me.vaults.some((v) => v.id === 'vault-u-demo'),
        hasSharedCard: (shared.cards ?? []).some((s) => s.card_id === cid),
      };
    }, cardId);
    expect(samAccess.hasPersonal).toBe(false);
    expect(samAccess.hasSharedCard).toBe(true);

    await samPage.goto(`/journal/${encodeURIComponent(cardId)}`);
    const samSheet = samPage.getByRole('dialog');
    await expect(samSheet).toBeVisible({ timeout: 15_000 });
    await expect(samSheet).toContainText(marker);

    // Sam adds an emoji reaction on the shared card.
    await samSheet.getByRole('button', { name: 'Add a reaction' }).click();
    const picker = samPage.getByRole('dialog', { name: 'Reactions' });
    await expect(picker).toBeVisible();
    await picker.locator('.emoji-cell').first().click();
    await expect(samSheet.locator('.reaction:not(.reaction--add)')).toHaveCount(1, { timeout: 15_000 });

    // 4. Demo sees Sam's reaction on the card, then revokes the single-card share.
    await demoPage.keyboard.press('Escape'); // close ShareDialog
    await expect(sheet.locator('.reaction:not(.reaction--add)')).toHaveCount(1, { timeout: 15_000 });

    await sheet.getByRole('button', { name: 'More options' }).click();
    await sheet.getByRole('menuitem', { name: 'Share' }).click();
    await expect(shareDialog).toBeVisible();
    await shareDialog.getByRole('button', { name: 'Remove' }).click();
    await expect(shareDialog.getByText(/sam@demo\.test/)).toHaveCount(0, { timeout: 15_000 });

    // Confirm Sam's /api/shared no longer lists the revoked card.
    const samAfterRevoke = await samPage.evaluate(async (cid) => {
      const shared = (await (await fetch('/api/shared')).json()) as { cards?: { card_id: string }[] };
      return (shared.cards ?? []).some((s) => s.card_id === cid);
    }, cardId);
    expect(samAfterRevoke).toBe(false);

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    if (since > 0) await cleanupDemoCardsContaining(demoPage, marker, since).catch(() => undefined);
    await samCtx.close().catch(() => undefined);
    await demoCtx.close().catch(() => undefined);
  }
});
