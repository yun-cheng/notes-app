import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: backup download round-trip restore + Markdown file import sync cleanly to server', async ({ page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const stamp = Date.now();
  const origMarker = `e2e-backup-orig-${stamp}`;
  const restoredMarker = `e2e-backup-restored-${stamp}`;
  const mdTitle = `E2E Markdown Import ${stamp}`;
  const mdBody = `e2e-md-body-${stamp}`;
  const since = await latestSeq(page);

  try {
    // 1. Create a unique note in Quick notes and wait for it to sync.
    await page.goto('/journal?vault=notes-u-demo');
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.type(origMarker);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: origMarker })).toBeVisible();

    // 2. Download a full JSON backup from Settings -> Data and verify our new note is inside it.
    await page.goto('/settings/data');
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download backup' }).click();
    const download = await downloadPromise;
    const path = await download.path();
    expect(path).toBeTruthy();

    const backup = JSON.parse(readFileSync(path!, 'utf-8')) as {
      format: string;
      version: number;
      exportedAt: string;
      vaults: { id: string; name: string }[];
      cards: { id: string; vaultId: string; content?: unknown; [k: string]: unknown }[];
    };
    expect(backup.format).toBe('notes-app-backup');
    expect(backup.version).toBe(1);

    const exportedCard = backup.cards.find((c) => JSON.stringify(c).includes(origMarker));
    expect(exportedCard, 'downloaded backup must include newly created note').toBeTruthy();
    // Privacy hygiene: vault secrets must never be present in downloaded backups.
    for (const v of backup.vaults as Record<string, unknown>[]) {
      expect(v.pin ?? null).toBeNull();
      expect(v).not.toHaveProperty('encryption');
      expect(v).not.toHaveProperty('my_alias_id');
    }

    // 2b. Verify malformed backup JSON ("null") is rejected gracefully with an inline error.
    const backupInput = page.locator('input[type="file"][accept*="json"]');
    await backupInput.setInputFiles({
      name: `corrupt-${stamp}.json`,
      mimeType: 'application/json',
      buffer: Buffer.from('null', 'utf-8'),
    });
    await expect(page.getByText(/not a backup/i)).toBeVisible({ timeout: 10_000 });

    // 3. Build a backup JSON with duplicate card IDs (older + newer copy) and restore it via UI (newest wins).
    const quickNotesVault = backup.vaults.find((v) => v.id === 'notes-u-demo');
    expect(quickNotesVault).toBeTruthy();
    const sharedId = randomUUID();
    const olderDupCard = JSON.parse(JSON.stringify(exportedCard!).replaceAll(origMarker, `${restoredMarker}-stale`)) as {
      id: string;
      updatedAt: number;
    };
    olderDupCard.id = sharedId;
    olderDupCard.updatedAt = Math.max(1, (olderDupCard.updatedAt ?? stamp) - 10_000);
    const clonedCard = JSON.parse(JSON.stringify(exportedCard!).replaceAll(origMarker, restoredMarker)) as {
      id: string;
      updatedAt: number;
    };
    clonedCard.id = sharedId;
    clonedCard.updatedAt = (olderDupCard.updatedAt ?? stamp) + 20_000;
    const trimmedBackup = {
      format: backup.format,
      version: backup.version,
      exportedAt: backup.exportedAt,
      vaults: [quickNotesVault],
      cards: [olderDupCard, clonedCard],
    };

    await backupInput.setInputFiles({
      name: `restore-${stamp}.json`,
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(trimmedBackup), 'utf-8'),
    });
    await expect(page.getByText(/Restored: 1 added/)).toBeVisible({ timeout: 15_000 });

    // 4. Import a Markdown file via the unified Notes & journals modal and verify the imported count.
    await page.getByRole('button', { name: /Notes & journals/i }).click();
    const dialog = page.getByRole('dialog', { name: /Import notes & journals/i });
    await expect(dialog).toBeVisible();
    const mdInput = dialog.locator('input[type="file"][accept*=".md"]');
    await mdInput.setInputFiles({
      name: `e2e-import-${stamp}.md`,
      mimeType: 'text/markdown',
      buffer: Buffer.from(`# ${mdTitle}\n\n${mdBody}\n`, 'utf-8'),
    });
    await dialog.getByRole('button', { name: /Import 1 note/i }).click();
    await expect(dialog.getByText(/Imported 1 entry/)).toBeVisible({ timeout: 15_000 });
    await dialog.getByRole('button', { name: /^Done$/ }).click();
    await expect(dialog).toBeHidden();
    await expect
      .poll(() => page.evaluate(() => !(window.history.state as { usr?: { overlay?: boolean } } | null)?.usr?.overlay))
      .toBe(true);

    // 5. Verify both the restored backup card and the imported Markdown card appear in UI and sync to the server.
    await page.goto('/journal?vault=notes-u-demo');
    await expect(page.locator('.bubble__lines', { hasText: restoredMarker })).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ after, rNeedle, mNeedle }) => {
              let cursor = after;
              let foundRestored = false;
              let foundMd = false;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                for (const r of pull.records) {
                  if (r.deleted) continue;
                  if (r.payload.includes(rNeedle)) foundRestored = true;
                  if (r.payload.includes(mNeedle)) foundMd = true;
                }
                cursor = pull.next;
                if (!pull.more) break;
              }
              return foundRestored && foundMd;
            },
            { after: since, rNeedle: restoredMarker, mNeedle: mdBody },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);
  } finally {
    await cleanupDemoCardsContaining(page, origMarker, since).catch(() => {});
    await cleanupDemoCardsContaining(page, restoredMarker, since).catch(() => {});
    await cleanupDemoCardsContaining(page, mdBody, since).catch(() => {});
  }

  guard.assertClean();
});
