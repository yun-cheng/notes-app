import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: template creation & instantiation ({date} substitution) + multi-select batch Archive and Unarchive', async ({ page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const stamp = Date.now();
  const tplMarker = `e2e-tpl-${stamp}`;
  const newTplMarker = `e2e-new-tpl-${stamp}`;
  const batchA = `e2e-batch-a-${stamp}`;
  const batchB = `e2e-batch-b-${stamp}`;
  const since = await latestSeq(page);

  try {
    // 0. Open Templates gallery directly and verify "+ New template" creates a template and opens EntrySheet.
    await page.goto('/journal?template=1');
    await expect(page.locator('.template-gallery-wrap')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.template-card').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.composer')).toHaveCount(0);
    await page.getByRole('button', { name: 'New template' }).click();
    const newTplSheet = page.getByRole('dialog');
    await expect(newTplSheet).toBeVisible({ timeout: 15_000 });
    const newTplEditor = newTplSheet.locator('.ProseMirror').first();
    await expect(newTplEditor).toBeVisible();
    await newTplEditor.click();
    await page.keyboard.type(newTplMarker);
    await page.keyboard.press('Escape');
    await expect(newTplSheet).toHaveCount(0);
    await expect(page.locator('.template-card', { hasText: newTplMarker })).toBeVisible({ timeout: 15_000 });

    // 1. Create a note containing `{date}` in Quick notes, save it as a template, and instantiate a fresh entry from it.
    await page.goto('/journal?vault=notes-u-demo');
    const composer = page.locator('.ProseMirror').first();
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type(`${tplMarker} on {date}`);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: tplMarker })).toBeVisible();

    let tplSourceId = '';
    await expect
      .poll(
        async () => {
          tplSourceId = await page.evaluate(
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
            { after: since, needle: tplMarker },
          );
          return tplSourceId.length > 0;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    await page.goto(`/journal/${encodeURIComponent(tplSourceId)}`);
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: 'More options' }).click();
    await sheet.getByRole('menuitem', { name: 'Save as template' }).click();

    // Saving as template displays a toast with "Show" to jump to the Templates view.
    const showTemplates = page.locator('.toast').getByRole('button', { name: 'Show', exact: true });
    await expect(showTemplates).toBeVisible({ timeout: 15_000 });
    await showTemplates.click();

    const tplBubble = page.getByRole('article').filter({ hasText: tplMarker });
    await expect(tplBubble).toBeVisible({ timeout: 15_000 });
    await tplBubble.getByRole('button', { name: 'Use', exact: true }).click();

    // The newly spawned entry opens in a sheet and substitutes `{date}` with an actual formatted date (no literal `{date}`).
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await expect(sheet.locator('.ProseMirror').first()).toContainText(tplMarker, { timeout: 15_000 });
    await expect(sheet.locator('.ProseMirror').first()).not.toContainText('{date}');

    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);

    // 2. Create two entries in Quick notes and batch-select both using the stream's Select buttons.
    await page.goto('/journal?vault=notes-u-demo');
    for (const text of [batchA, batchB]) {
      await page.locator('.ProseMirror').first().click();
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
      await expect(page.locator('.bubble__lines', { hasText: text })).toBeVisible();
    }

    const itemA = page.locator('.stream__item', { hasText: batchA });
    const itemB = page.locator('.stream__item', { hasText: batchB });
    const entryRowA = itemA.locator('[data-entry-id]').first();
    const rowBoxA = await entryRowA.boundingBox();
    expect(rowBoxA).not.toBeNull();
    // Plain single click on empty row space beside a bubble must NOT start selection.
    await page.mouse.click(rowBoxA!.x + rowBoxA!.width - 12, rowBoxA!.y + rowBoxA!.height / 2);
    const batchToolbar = page.getByRole('toolbar', { name: 'Change selected entries' });
    await expect(batchToolbar).toHaveCount(0);

    // Double-clicking empty row space beside a bubble enters selection mode; then clicking another bubble picks it too.
    await page.mouse.dblclick(rowBoxA!.x + rowBoxA!.width - 12, rowBoxA!.y + rowBoxA!.height / 2);
    await expect(batchToolbar).toBeVisible();
    await expect(batchToolbar).toContainText('1 selected');
    await itemB.getByRole('article').click();
    await expect(batchToolbar).toContainText('2 selected');

    // 3. Batch-archive both entries; verify they leave Quick notes.
    await batchToolbar.getByRole('button', { name: 'Archive' }).click();
    await expect(page.locator('.bubble__lines', { hasText: batchA })).toHaveCount(0);
    await expect(page.locator('.bubble__lines', { hasText: batchB })).toHaveCount(0);

    // 4. Open Quick notes' Archive via the More menu, verify both appear, batch-select and Unarchive them.
    await page.getByRole('button', { name: 'More in Quick notes' }).click();
    await page.getByRole('menuitemradio', { name: 'Archive' }).click();
    await expect(page.locator('.bubble__lines', { hasText: batchA })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.bubble__lines', { hasText: batchB })).toBeVisible({ timeout: 15_000 });

    await page.locator('.stream__item', { hasText: batchA }).getByRole('article').click({ modifiers: ['ControlOrMeta'] });
    await page.locator('.stream__item', { hasText: batchB }).getByRole('article').click();
    await expect(batchToolbar).toContainText('2 selected');
    await batchToolbar.getByRole('button', { name: 'Unarchive' }).click();

    await expect(page.locator('.bubble__lines', { hasText: batchA })).toHaveCount(0);
    await expect(page.locator('.bubble__lines', { hasText: batchB })).toHaveCount(0);

    // Verify both entries are back in Quick notes.
    await page.goto('/journal?vault=notes-u-demo');
    await expect(page.locator('.bubble__lines', { hasText: batchA })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.bubble__lines', { hasText: batchB })).toBeVisible({ timeout: 15_000 });
  } finally {
    await cleanupDemoCardsContaining(page, newTplMarker, since).catch(() => {});
    await cleanupDemoCardsContaining(page, tplMarker, since).catch(() => {});
    await cleanupDemoCardsContaining(page, batchA, since).catch(() => {});
    await cleanupDemoCardsContaining(page, batchB, since).catch(() => {});
  }

  guard.assertClean();
});
