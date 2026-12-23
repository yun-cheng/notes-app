import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: create todo, edit in EntrySheet, move between spaces, trash, and restore', async ({ page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const stamp = Date.now();
  const marker = `e2e-todo-${stamp}`;
  const editedSuffix = `edited-${stamp}`;
  const since = await latestSeq(page);

  try {
    // 1. Create a todo in Personal via the journal composer (`TODO ` prefix).
    await page.goto('/journal?vault=vault-u-demo');
    const composer = page.locator('.ProseMirror').first();
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type(`TODO ${marker}`);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('article', { name: undefined }).filter({ hasText: marker })).toBeVisible();

    let cardId = '';
    await expect
      .poll(
        async () => {
          const hit = await page.evaluate(
            async ({ after, needle }) => {
              let cursor = after;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; vault_id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                const found = pull.records.find((r) => !r.deleted && r.payload.includes(needle));
                if (found) return found;
                cursor = pull.next;
                if (!pull.more) break;
              }
              return null;
            },
            { after: since, needle: marker },
          );
          if (hit) {
            cardId = hit.id;
            return true;
          }
          return false;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // 2. Open the card in EntrySheet, edit its text, and move it from Personal to Quick notes.
    await page.goto(`/journal/${encodeURIComponent(cardId)}`);
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();

    const sheetEditor = sheet.locator('.ProseMirror').first();
    await expect(sheetEditor).toBeVisible();
    await sheetEditor.click();
    await page.keyboard.type(`Details ${editedSuffix}`);

    // Mark the todo done as well to exercise async IndexedDB-controlled status transitions.
    const doneBox = sheet.getByRole('checkbox', { name: 'Done' });
    await doneBox.click();
    await expect(doneBox).toBeChecked();

    // Move to Quick notes (`notes-u-demo`) via the space selector in the sheet.
    const spaceSelect = sheet.getByLabel('Space');
    await expect(spaceSelect).toBeVisible();
    await spaceSelect.selectOption('notes-u-demo');

    // Wait for the edited text, done status, and space move to reach the server.
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ after, cid, suffix }) => {
              let cursor = after;
              let latest: { vault_id: string; deleted: boolean; payload: string } | null = null;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; vault_id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                for (const r of pull.records) if (r.id === cid) latest = r;
                cursor = pull.next;
                if (!pull.more) break;
              }
              return (
                !!latest &&
                !latest.deleted &&
                latest.vault_id === 'notes-u-demo' &&
                latest.payload.includes(suffix) &&
                latest.payload.includes('"status":"done"')
              );
            },
            { after: since, cid: cardId, suffix: editedSuffix },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // Verify it now appears in Quick notes with the edited text (SPA navigation avoids full reload overhead).
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await page.locator('aside a[href="/journal?vault=notes-u-demo"]').click();
    const movedBubble = page.getByRole('article').filter({ hasText: editedSuffix });
    await expect(movedBubble).toBeVisible();

    // 3. Verify conditional Discard: absent on a clean entry, appears after editing, closes sheet, and keeps original text intact.
    const discardedText = `discarded-${stamp}`;
    await movedBubble.dblclick();
    await expect(sheet).toBeVisible();
    const discardBtn = sheet.getByRole('button', { name: 'Discard' });
    await expect(discardBtn).toHaveCount(0);

    const reopenEditor = sheet.locator('.ProseMirror').first();
    await reopenEditor.click();
    await page.keyboard.type(` ${discardedText}`);
    await expect(discardBtn).toBeVisible();
    await discardBtn.click();
    await expect(sheet).toHaveCount(0);
    await expect(movedBubble).toBeVisible();
    await expect(movedBubble).not.toContainText(discardedText);

    // 4. Re-open the entry via double-click, confirm Discard left no late unmount flush, and move it to Trash.
    await movedBubble.dblclick();
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('.ProseMirror').first()).toContainText(editedSuffix);
    await expect(sheet.locator('.ProseMirror').first()).not.toContainText(discardedText);
    await expect(discardBtn).toHaveCount(0);
    await sheet.getByRole('button', { name: 'More options' }).click();
    await sheet.getByRole('menuitem', { name: 'Move to Trash' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(movedBubble).toHaveCount(0);
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ after, cid }) => {
              let cursor = after;
              let latest: { deleted: boolean } | null = null;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; deleted: boolean }[];
                  next: number;
                  more: boolean;
                };
                for (const r of pull.records) if (r.id === cid) latest = r;
                cursor = pull.next;
                if (!pull.more) break;
              }
              return !!latest && latest.deleted;
            },
            { after: since, cid: cardId },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // 5. Open the trashed card directly and restore it from Trash.
    await page.goto(`/card/${encodeURIComponent(cardId)}`);
    await expect(page.getByText('This card is in the Trash.')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Restore' }).click();
    await expect(page.getByText('This card is in the Trash.')).toHaveCount(0);

    // Restoring opens the entry's sheet back in its space; close the sheet and confirm it is visible in Quick notes.
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(page.getByRole('article').filter({ hasText: editedSuffix })).toBeVisible({ timeout: 15_000 });
    guard.assertClean();
  } finally {
    await cleanupDemoCardsContaining(page, marker, since).catch(() => undefined);
  }
});
