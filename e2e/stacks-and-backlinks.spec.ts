import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: wiki-links ([[Title]]) & Backlinks navigation + Stack creation via BatchBar & Take out of stack', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const stamp = Date.now();
  const targetTitle = `E2E Target ${stamp}`;
  const targetBody = `e2e-target-body-${stamp}`;
  const stackA = `e2e-stack-a-${stamp}`;
  const stackB = `e2e-stack-b-${stamp}`;
  const since = await latestSeq(page);

  try {
    // 1. Create Note A in Quick notes and give it an explicit title via EntrySheet.
    await page.goto('/journal?vault=notes-u-demo');
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.type(targetBody);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: targetBody })).toBeVisible();

    let targetId = '';
    await expect
      .poll(
        async () => {
          targetId = await page.evaluate(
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
            { after: since, needle: targetBody },
          );
          return targetId.length > 0;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    await page.goto(`/journal/${encodeURIComponent(targetId)}`);
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible();
    await sheet.getByRole('button', { name: 'More options' }).click();
    await sheet.getByRole('menuitem', { name: 'Add title' }).click();
    const titleBox = sheet.getByLabel('Title');
    await titleBox.fill(targetTitle);
    await titleBox.blur();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);

    // 2. Create Note B in Quick notes, open it in EntrySheet (which provides [[ CardLink autocomplete), insert a link to Note A, then verify Backlinks in Note A.
    await page.goto('/journal?vault=notes-u-demo');
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.type(`e2e-linker-${stamp}`);
    await page.keyboard.press('Enter');
    const linkerBubble = page.getByRole('article').filter({ hasText: `e2e-linker-${stamp}` });
    await expect(linkerBubble).toBeVisible();
    await linkerBubble.dblclick();
    await expect(sheet).toBeVisible();

    const linkerEditor = sheet.locator('.ProseMirror').first();
    await linkerEditor.click();
    await page.keyboard.press('End');
    await page.keyboard.type(` [[${targetTitle}`);
    const linkOption = page.getByRole('option', { name: new RegExp(targetTitle) }).first();
    await expect(linkOption).toBeVisible({ timeout: 10_000 });
    await linkOption.click();
    await expect(linkerEditor).toContainText(targetTitle);
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);

    await page.goto(`/journal/${encodeURIComponent(targetId)}`);
    await expect(sheet).toBeVisible();
    const backlink = sheet.locator('a', { hasText: `e2e-linker-${stamp}` });
    await expect(backlink).toBeVisible({ timeout: 15_000 });
    await backlink.click();
    await expect(sheet.locator('.ProseMirror').first()).toContainText(`e2e-linker-${stamp}`, { timeout: 15_000 });

    // 3. Create two entries in Quick notes, multi-select them, and bundle into a Stack via BatchBar.
    await page.goto('/journal?vault=notes-u-demo');
    for (const text of [stackA, stackB]) {
      await page.locator('.ProseMirror').first().click();
      await page.keyboard.type(text);
      await page.keyboard.press('Enter');
      await expect(page.locator('.bubble__lines', { hasText: text })).toBeVisible();
    }

    await page.locator('.stream__item', { hasText: stackA }).getByRole('article').click({ modifiers: ['ControlOrMeta'] });
    await page.locator('.stream__item', { hasText: stackB }).getByRole('article').click();
    const batchToolbar = page.getByRole('toolbar', { name: 'Change selected entries' });
    await expect(batchToolbar).toContainText('2 selected');
    await batchToolbar.getByRole('button', { name: 'Stack' }).click();

    // 4. Verify the Stack bubble ("Stack" / "2 cards") appears with both entries inside, open its sheet, and take stackA out.
    const stackBubble = page.locator('.bubble--stack').last();
    await expect(stackBubble).toBeVisible({ timeout: 15_000 });
    await expect(stackBubble).toContainText('2 cards');
    await stackBubble.dblclick();

    const stackList = page.locator('section[aria-label="In this stack"]');
    await expect(stackList).toBeVisible({ timeout: 15_000 });
    await expect(stackList).toContainText(stackA);
    await expect(stackList).toContainText(stackB);

    await stackList.locator('a', { hasText: stackA }).click();
    await sheet.getByRole('button', { name: 'More options' }).click();
    await expect(sheet.getByRole('menuitem', { name: 'Take out of the stack' })).toBeVisible({ timeout: 15_000 });
    await sheet.getByRole('menuitem', { name: 'Take out of the stack' }).click();

    await page.goto('/journal?vault=notes-u-demo');
    await expect(page.locator('.bubble__lines', { hasText: stackA })).toBeVisible({ timeout: 15_000 });
  } finally {
    await cleanupDemoCardsContaining(page, targetBody, since).catch(() => {});
    await cleanupDemoCardsContaining(page, `e2e-linker-${stamp}`, since).catch(() => {});
    await cleanupDemoCardsContaining(page, stackA, since).catch(() => {});
    await cleanupDemoCardsContaining(page, stackB, since).catch(() => {});
    await cleanupDemoCardsContaining(page, '"kind":"stack"', since).catch(() => {});
  }

  guard.assertClean();
});
