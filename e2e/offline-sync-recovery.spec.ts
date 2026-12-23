import { expect, test, type Page } from '@playwright/test';
import { latestSeq, signInDemo, watchPageErrors } from './helpers';

async function waitForSyncIdle(page: Page) {
  await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 45_000 });
}

test('offline sync recovery: offline create, edit, and trash persist in IndexedDB and converge cleanly on reconnect with zero duplicates', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();

  let offlineWindow = false;
  const guardA = watchPageErrors(pageA, {
    allowConsole: (text) =>
      offlineWindow &&
      (text.includes('ERR_INTERNET_DISCONNECTED') || text.includes('Failed to fetch') || text.includes('Failed to load resource')),
  });
  const guardB = watchPageErrors(pageB);

  const stamp = Date.now().toString(36);
  const spaceName = `E2E Offline ${stamp}`;
  const editBase = `e2e-off-edit-${stamp}`;
  const editSuffix = `updated-offline-${stamp}`;
  const trashBase = `e2e-off-trash-${stamp}`;
  const createdOffline = `e2e-off-new-${stamp}`;
  let vaultId: string | null = null;

  try {
    await signInDemo(pageA, 'demo');
    await signInDemo(pageB, 'demo');
    const since = await latestSeq(pageA);

    // 1. Create a dedicated temporary space via API so both sessions test in isolation.
    vaultId = await pageA.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      return ((await res.json()) as { id: string }).id;
    }, spaceName);

    await Promise.all([
      pageA.goto(`/journal?vault=${encodeURIComponent(vaultId)}`),
      pageB.goto(`/journal?vault=${encodeURIComponent(vaultId)}`),
    ]);
    await waitForSyncIdle(pageA);
    await waitForSyncIdle(pageB);

    // 2. Seed two online entries on Device A and confirm both arrive on Device B before going offline.
    const composerA = pageA.locator('.composer .ProseMirror').first();
    await expect(composerA).toBeVisible();
    for (const text of [editBase, trashBase]) {
      await composerA.click();
      await pageA.keyboard.type(text);
      await pageA.keyboard.press('Enter');
      await expect(pageA.getByRole('article').filter({ hasText: text }).first()).toBeVisible({ timeout: 10_000 });
      await expect(composerA).toHaveText('', { timeout: 10_000 });
    }
    await waitForSyncIdle(pageA);
    await expect(pageB.getByRole('article').filter({ hasText: editBase }).first()).toBeVisible({ timeout: 15_000 });
    await expect(pageB.getByRole('article').filter({ hasText: trashBase }).first()).toBeVisible({ timeout: 15_000 });

    // Warm the lazy EntrySheet module while online (Vite dev has no precached Service Worker; production PWA precaches it via Workbox).
    await pageA.getByRole('article').filter({ hasText: editBase }).first().dblclick();
    const warmSheet = pageA.getByRole('dialog', { name: 'Note' });
    await expect(warmSheet).toBeVisible({ timeout: 10_000 });
    await warmSheet.getByRole('button', { name: 'Done' }).click();
    await expect(warmSheet).toHaveCount(0);

    // 3. Take Device A offline and perform create + edit + trash locally.
    offlineWindow = true;
    await ctxA.setOffline(true);

    // 3a. Create a new note offline.
    await composerA.click();
    await pageA.keyboard.type(createdOffline);
    await pageA.keyboard.press('Enter');
    await expect(pageA.getByRole('article').filter({ hasText: createdOffline })).toHaveCount(1);

    // 3b. Edit `editBase` offline in EntrySheet.
    const editBubbleA = pageA.getByRole('article').filter({ hasText: editBase }).first();
    await editBubbleA.dblclick();
    const sheetA = pageA.getByRole('dialog', { name: 'Note' });
    await expect(sheetA).toBeVisible({ timeout: 10_000 });
    await sheetA.locator('.ProseMirror').first().click();
    await pageA.keyboard.press('End');
    await pageA.keyboard.type(` ${editSuffix}`);
    await sheetA.getByRole('button', { name: 'Done' }).click();
    await expect(sheetA).toHaveCount(0);
    await expect(editBubbleA).toContainText(editSuffix);

    // 3c. Trash `trashBase` offline via EntrySheet → More options → Move to Trash.
    const trashBubbleA = pageA.getByRole('article').filter({ hasText: trashBase }).first();
    await trashBubbleA.dblclick();
    await expect(sheetA).toBeVisible({ timeout: 10_000 });
    await sheetA.getByRole('button', { name: 'More options' }).click();
    await sheetA.getByRole('menuitem', { name: 'Move to Trash' }).click();
    await expect(sheetA).toHaveCount(0);
    await expect(pageA.getByRole('article').filter({ hasText: trashBase })).toHaveCount(0);

    // 4. While STILL offline, verify durability in IndexedDB (dirty queue + persisted cards)
    //    AND verify all 3 mutations survive unmounting/remounting JournalPage across SPA navigation.
    const idbCheck = await pageA.evaluate(
      async ({ vid, created, edited, trashed }) => {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open('notes-app:user:u-demo');
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        try {
          const tx = db.transaction(['cards', 'dirty'], 'readonly');
          const allCards = await new Promise<{ id: string; vault_id: string; deleted: boolean; payload: string }[]>((res, rej) => {
            const r = tx.objectStore('cards').getAll();
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
          });
          const dirtyKeys = await new Promise<string[]>((res, rej) => {
            const r = tx.objectStore('dirty').getAllKeys();
            r.onsuccess = () => res(r.result as string[]);
            r.onerror = () => rej(r.error);
          });
          const inVault = allCards.filter((c) => c.vault_id === vid);
          return {
            dirtyCount: dirtyKeys.length,
            hasCreated: inVault.some((c) => !c.deleted && c.payload.includes(created)),
            hasEdited: inVault.some((c) => !c.deleted && c.payload.includes(edited)),
            hasTrashed: inVault.some((c) => c.deleted && c.payload.includes(trashed)),
          };
        } finally {
          db.close();
        }
      },
      { vid: vaultId, created: createdOffline, edited: editSuffix, trashed: trashBase },
    );
    expect(idbCheck).toEqual({
      dirtyCount: expect.any(Number),
      hasCreated: true,
      hasEdited: true,
      hasTrashed: true,
    });
    expect(idbCheck.dirtyCount).toBeGreaterThanOrEqual(3);

    // Switch away to Personal and back while still offline so React unmounts/remounts the space stream.
    await pageA.locator('aside a[href="/journal?vault=vault-u-demo"]').click();
    await pageA.waitForURL((u) => u.searchParams.get('vault') === 'vault-u-demo', { timeout: 10_000 });
    await pageA.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId)}"]`).click();
    await pageA.waitForURL((u) => u.searchParams.get('vault') === vaultId, { timeout: 10_000 });
    await expect(pageA.getByRole('article').filter({ hasText: createdOffline })).toHaveCount(1);
    await expect(pageA.getByRole('article').filter({ hasText: editSuffix })).toHaveCount(1);
    await expect(pageA.getByRole('article').filter({ hasText: trashBase })).toHaveCount(0);

    // 5. Reconnect Device A and verify clean sync convergence with zero stuck "Not synced" state or waiting marks.
    await ctxA.setOffline(false);
    await pageA.evaluate(() => window.dispatchEvent(new Event('online')));
    await waitForSyncIdle(pageA);
    offlineWindow = false;
    await expect(pageA.locator('.sync-badge.is-trouble')).toHaveCount(0);
    await expect(pageA.locator('.sync-mark')).toHaveCount(0);

    // 6. Verify Device B converges cleanly via live sync with exact 1-to-1 entries and zero duplicates.
    await expect(pageB.getByRole('article').filter({ hasText: createdOffline })).toHaveCount(1, { timeout: 15_000 });
    await expect(pageB.getByRole('article').filter({ hasText: editSuffix })).toHaveCount(1, { timeout: 15_000 });
    await expect(pageB.getByRole('article').filter({ hasText: trashBase })).toHaveCount(0, { timeout: 15_000 });

    // Confirm server state matches 1-to-1 with zero duplicate cards in the vault (pulling from `since` with no silent truncation).
    const serverState = await pageB.evaluate(
      async ({ after, vid, created, edited, trashed }) => {
        let cursor = after;
        let more = false;
        const byId = new Map<string, { vault_id: string; deleted: boolean; payload: string }>();
        for (let i = 0; i < 60; i++) {
          const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
            records: { id: string; vault_id: string; deleted: boolean; payload: string }[];
            next: number;
            more: boolean;
          };
          for (const r of pull.records) if (r.vault_id === vid) byId.set(r.id, r);
          cursor = pull.next;
          more = pull.more;
          if (!pull.more) break;
        }
        const recs = [...byId.values()];
        return {
          truncated: more,
          createdMatches: recs.filter((r) => !r.deleted && r.payload.includes(created)).length,
          editedMatches: recs.filter((r) => !r.deleted && r.payload.includes(edited)).length,
          liveTrashedMatches: recs.filter((r) => !r.deleted && r.payload.includes(trashed)).length,
          deletedTrashedMatches: recs.filter((r) => r.deleted && r.payload.includes(trashed)).length,
        };
      },
      { after: since, vid: vaultId, created: createdOffline, edited: editSuffix, trashed: trashBase },
    );
    expect(serverState).toEqual({
      truncated: false,
      createdMatches: 1,
      editedMatches: 1,
      liveTrashedMatches: 0,
      deletedTrashedMatches: 1,
    });

    guardA.assertClean();
    guardB.assertClean();
  } finally {
    await ctxA.setOffline(false).catch(() => undefined);
    await ctxA.close().catch(() => undefined);
    if (vaultId) {
      await pageB.request.delete(`/api/vaults/${encodeURIComponent(vaultId)}`).catch(() => undefined);
    }
    await ctxB.close().catch(() => undefined);
  }
});
