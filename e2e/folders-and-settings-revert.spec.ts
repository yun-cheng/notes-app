import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('compound: custom sidebar Folder filtering + Settings History audit log & Change back revert', async ({ page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const stamp = Date.now();
  const origName = `E2E FoldSpace ${stamp}`;
  const renamedName = `E2E Renamed ${stamp}`;
  const folderName = `E2E Tab ${stamp}`;
  let vaultId: string | null = null;
  let folderCreated = false;

  try {
    // 1. Create a temporary space and wait for it to sync to the server.
    await page.goto('/vaults/new');
    await page.getByLabel('Space name').fill(origName);
    await page.getByRole('button', { name: 'Create space' }).click();
    await expect(page.getByText(`Created “${origName}”`)).toBeVisible();

    await expect
      .poll(
        async () => {
          vaultId = await page.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, origName);
          return vaultId;
        },
        { timeout: 15_000 },
      )
      .toBeTruthy();

    // 2. Create a custom sidebar Folder in /folders/new containing ONLY this space.
    await page.goto('/folders/new');
    await page.getByLabel('Folder name').fill(folderName);
    await page.getByLabel('Search spaces').fill(origName);
    const spaceCheck = page.getByRole('main').getByLabel(origName);
    await expect(spaceCheck).toBeVisible();
    await spaceCheck.check();
    await page.getByRole('button', { name: 'Add folder' }).click();
    folderCreated = true;

    // 3. Click the new folder tab in the sidebar and verify it filters to ONLY our space.
    const folderTab = page.getByRole('tab', { name: folderName });
    await expect(folderTab).toBeVisible({ timeout: 15_000 });
    await folderTab.click();
    await expect(page.locator('aside').getByText(origName)).toBeVisible();
    await expect(page.locator('aside').getByText('Quick notes')).toHaveCount(0);

    // Switch back to All tab before continuing.
    await page.getByRole('tab', { name: 'All' }).click();

    // 4. Rename the space via Space settings → General and verify the rename syncs to the server.
    await page.goto(`/vault/${encodeURIComponent(vaultId!)}/general`);
    await page.getByRole('button', { name: 'Rename' }).click();
    const nameInput = page.getByLabel('Space name');
    await nameInput.fill(renamedName);
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await expect
      .poll(
        async () =>
          page.evaluate(async (vid) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.id === vid)?.name ?? '';
          }, vaultId!),
        { timeout: 15_000 },
      )
      .toBe(renamedName);

    // 5. Open Settings History for this space and click "Change back" to revert the rename!
    await page.goto(`/history?settings=1&vault=${encodeURIComponent(vaultId!)}`);
    const renameEntry = page.locator('.settings-change', { hasText: renamedName }).first();
    await expect(renameEntry).toBeVisible({ timeout: 15_000 });
    await renameEntry.getByRole('button', { name: 'Change back' }).click();

    await expect
      .poll(
        async () =>
          page.evaluate(async (vid) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.id === vid)?.name ?? '';
          }, vaultId!),
        { timeout: 15_000 },
      )
      .toBe(origName);

    // 5b. Direct URL to a locked space's Settings History must show the PIN unlock gate, never leaking diffs.
    const lockedId = await page.evaluate(async () => {
      const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; lock: string; hidden?: boolean; withheld?: boolean }[] };
      return me.vaults.find((v) => v.lock === 'pin' && !v.hidden && !v.withheld)?.id ?? null;
    });
    expect(lockedId).toBeTruthy();
    await page.goto(`/history?settings=1&vault=${encodeURIComponent(lockedId!)}`);
    await expect(page.locator('.pin-input').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.settings-change')).toHaveCount(0);

    // 6. Delete the temporary folder cleanly through the UI.
    await page.goto('/folders');
    await page.getByRole('main').getByText(folderName).click();
    await page.getByRole('button', { name: 'Delete folder' }).click();
    await expect(page.getByRole('tab', { name: folderName })).toHaveCount(0, { timeout: 15_000 });
    folderCreated = false;

    guard.assertClean();
  } finally {
    if (folderCreated) {
      // Remove any leaked folder via real GET /api/shared + PUT /api/chat-folders so failures never leave stray tabs.
      await page
        .evaluate(async (name) => {
          const res = await fetch('/api/shared');
          if (!res.ok) return;
          const { folders } = (await res.json()) as { folders?: { id: string; name: string; vaultIds: string[] }[] };
          const next = (folders ?? []).filter((f) => f.name !== name);
          if (next.length !== (folders ?? []).length) {
            await fetch('/api/chat-folders', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ folders: next }),
            });
          }
        }, folderName)
        .catch(() => undefined);
    }
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});
