import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: multi-page note + inline checklist + ||spoiler|| + link preview unfurl with E2EE no-unfurl guard', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now();
  const marker = `e2e-rich-${stamp}`;
  const spoilerSecret = `secret-${stamp}`;
  const page2Text = `page-two-answer-${stamp}`;
  const publicUrl = `https://example.com/public-preview-${stamp}`;
  const secretUrl = `https://example.com/encrypted-secret-${stamp}`;
  const encVaultName = `E2E Unfurl Enc ${stamp}`;

  const unfurledUrls: string[] = [];
  await page.route('**/api/unfurl', async (route) => {
    const body = route.request().postDataJSON() as { url?: string } | null;
    const url = body?.url ?? '';
    unfurledUrls.push(url);
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        url,
        title: `Preview Title ${stamp}`,
        description: `Preview Description ${stamp}`,
        site: 'Example',
      }),
    });
  });

  await signInDemo(page, 'demo');
  const since = await latestSeq(page);
  let encVaultId: string | null = null;

  try {
    // 1. Write a note containing a public link in Quick notes and confirm /api/unfurl fires and renders a preview card.
    await page.goto('/journal?vault=notes-u-demo');
    const composer = page.locator('.composer .ProseMirror');
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type(`${marker} ${publicUrl}`);
    await page.keyboard.press('Enter');

    const bubble = page.getByRole('article').filter({ hasText: marker }).first();
    await expect(bubble).toBeVisible({ timeout: 15_000 });

    await expect.poll(() => unfurledUrls.includes(publicUrl), { timeout: 15_000 }).toBe(true);
    await expect(page.locator('.link-card', { hasText: `Preview Title ${stamp}` })).toBeVisible({ timeout: 15_000 });

    // 2. Open the note in EntrySheet, add a ||spoiler||, an inline checklist (tick 1 of 2), and Page 2.
    await bubble.dblclick();
    const sheet = page.getByRole('dialog', { name: 'Note' });
    await expect(sheet).toBeVisible();

    const editor = sheet.locator('.ProseMirror').first();
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type(`||${spoilerSecret}||`);
    await expect(sheet.locator('.hidden-text')).toHaveCount(1, { timeout: 10_000 });
    await page.keyboard.press('Enter');
    await page.keyboard.type('[ ] first item');
    await page.keyboard.press('Enter');
    await page.keyboard.type('second item');

    // Tick the first checklist item inside the editor.
    const checkInputs = sheet.locator('ul[data-type="taskList"] input[type="checkbox"]');
    await expect(checkInputs).toHaveCount(2, { timeout: 10_000 });
    await checkInputs.first().click();

    // Add a second page and write content on Page 2.
    await sheet.getByRole('button', { name: 'More options' }).click();
    await sheet.getByRole('menuitem', { name: 'Add a page' }).click();
    const page2Editor = sheet.locator('.ProseMirror').first();
    await page2Editor.click();
    await page.keyboard.type(page2Text);

    // Wait for the update (including pages + checklist + spoiler) to sync to the server.
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ after, needle }) => {
              let cursor = after;
              for (let i = 0; i < 30; i++) {
                const res = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { payload: string }[];
                  next: number;
                  more: boolean;
                };
                if (res.records.some((r) => r.payload.includes(needle))) return true;
                cursor = res.next;
                if (!res.more) break;
              }
              return false;
            },
            { after: since, needle: page2Text },
          ),
        { timeout: 20_000, message: 'Page 2 content should sync to server' },
      )
      .toBe(true);

    // Close EntrySheet and verify spoiler reveal, checklist progress, and multi-page flipping in the bubble.
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);

    const spoiler = bubble.locator('.hidden-text');
    await expect(spoiler).toBeVisible();
    await expect(spoiler).not.toHaveClass(/is-shown/);
    await spoiler.click();
    await expect(spoiler).toHaveClass(/is-shown/);
    await expect(spoiler).toContainText(spoilerSecret);

    await expect(bubble).toContainText('1/2');
    await bubble.getByRole('button', { name: 'Next page' }).click();
    const page2Bubble = page.getByRole('article').filter({ hasText: page2Text }).first();
    await expect(page2Bubble).toBeVisible();
    await expect(page2Bubble).toContainText('2/2');

    // Reload and verify spoiler, checklist progress, and Page 2 all survive cleanly.
    await page.reload();
    const reloadedBubble = page.getByRole('article').filter({ hasText: marker }).first();
    await expect(reloadedBubble).toBeVisible({ timeout: 15_000 });
    await expect(reloadedBubble.locator('.hidden-text')).not.toHaveClass(/is-shown/);
    await expect(reloadedBubble).toContainText('1/2');
    await reloadedBubble.getByRole('button', { name: 'Next page' }).click();
    await expect(page.getByRole('article').filter({ hasText: page2Text }).first()).toBeVisible();

    // 3. E2EE privacy guard: URLs inside an encrypted space must NEVER call /api/unfurl.
    await page.goto('/vaults/new');
    await page.getByLabel('Space name').fill(encVaultName);
    await page.getByRole('radio', { name: /End-to-End Encrypted/ }).check();
    await page.getByLabel('PIN', { exact: true }).fill('2468');
    await page.getByRole('button', { name: 'Create space' }).click();

    const recoveryDialog = page.getByRole('alertdialog', { name: 'Your recovery key' });
    await expect(recoveryDialog).toBeVisible({ timeout: 15_000 });
    await recoveryDialog.getByLabel("I've saved my recovery key").check();
    await recoveryDialog.getByRole('button', { name: 'Done' }).click();
    await expect(recoveryDialog).toHaveCount(0);

    await expect
      .poll(
        async () => {
          encVaultId = await page.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, encVaultName);
          return encVaultId;
        },
        { timeout: 15_000 },
      )
      .toBeTruthy();

    // Navigate via SPA click so the unlocked vault key stays in memory.
    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(encVaultId!)}"]`).click();
    const encComposer = page.locator('.composer .ProseMirror');
    await expect(encComposer).toBeVisible({ timeout: 15_000 });
    await encComposer.click();
    await page.keyboard.type(`Encrypted note ${secretUrl}`);
    await page.keyboard.press('Enter');

    await expect(page.getByRole('article').filter({ hasText: secretUrl })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });
    expect(unfurledUrls).not.toContain(secretUrl);

    // Even a previously cached public URL pasted into an encrypted space must NOT render a cached rich preview.
    await encComposer.click();
    await page.keyboard.type(`Cached link in enc ${publicUrl}`);
    await page.keyboard.press('Enter');
    const encCachedBubble = page.getByRole('article').filter({ hasText: 'Cached link in enc' }).first();
    await expect(encCachedBubble).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });
    await expect(encCachedBubble.locator('.link-card--rich')).toHaveCount(0);
    await expect(encCachedBubble).not.toContainText(`Preview Title ${stamp}`);
    expect(unfurledUrls).not.toContain(secretUrl);

    guard.assertClean();
  } finally {
    await cleanupDemoCardsContaining(page, marker, since).catch(() => undefined);
    if (encVaultId) {
      await page
        .evaluate(async (id) => {
          await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, encVaultId)
        .catch(() => undefined);
    }
  }
});
