import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('desktop: timed AI session from the space ⋯ menu shows a header countdown pill, and Revoke now removes it', async ({ page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const vaultName = `E2E Temp AI ${Date.now()}`;
  let vaultId: string | null = null;
  const tempAccess = (id: string) =>
    page.evaluate(async (vid) => {
      const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; ai_temp_access?: string }[] };
      return me.vaults.find((v) => v.id === vid)?.ai_temp_access ?? null;
    }, id);

  try {
    await page.goto('/vaults/new');
    await page.getByLabel('Space name').fill(vaultName);
    await page.getByRole('button', { name: 'Create space' }).click();
    await expect(page.getByText(`Created “${vaultName}”`)).toBeVisible();

    await expect
      .poll(
        async () => {
          vaultId = await page.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, vaultName);
          return !!vaultId;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // Permanent AI access off, whatever the account default, so a timed session adds access here.
    expect(
      await page.evaluate(
        async (id) => (await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ai_access: 'off' }) })).status,
        vaultId!,
      ),
    ).toBe(200);

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId!)}`);
    const moreBtn = page.getByRole('button', { name: `More in ${vaultName}` }).first();
    await expect(moreBtn).toBeVisible({ timeout: 15_000 });
    const pill = page.getByRole('button', { name: /^Temporary AI access/ });
    await expect(pill).toHaveCount(0);

    // 1. Start a 5-minute session from the space's ⋯ menu.
    await moreBtn.click();
    await page.getByRole('menuitem', { name: 'Allow AI for 5 min' }).click();
    await expect(page.getByText('Temporary AI access (Read and write) opened for 5 min')).toBeVisible();

    // 2. The header pill counts down, and the server has the session.
    await expect(pill).toBeVisible({ timeout: 15_000 });
    await expect(pill).toHaveAccessibleName('Temporary AI access (Read and write)');
    await expect(pill).toContainText(/AI [0-5]:\d\d/);
    expect(await tempAccess(vaultId!)).toBe('write');

    // 2b. Extending by +5 min updates the countdown beyond 5 minutes.
    await pill.click();
    await page.getByRole('menuitem', { name: '+5 min' }).click();
    await expect(page.getByText('Added 5 min to temporary AI access')).toBeVisible();
    await expect(pill).toContainText(/AI (?:[5-9]|10):\d\d/, { timeout: 15_000 });

    // 3. Revoke it from the pill's menu: the pill goes, and so does the server's session.
    await pill.click();
    await page.getByRole('menuitem', { name: 'Revoke now' }).click();
    await expect(page.getByText('Temporary AI access revoked')).toBeVisible();
    await expect(pill).toHaveCount(0, { timeout: 15_000 });
    await expect.poll(() => tempAccess(vaultId!), { timeout: 15_000 }).toBeNull();

    // 4. The ⋯ menu offers a new session again.
    await page.getByRole('button', { name: `More in ${vaultName}` }).first().click();
    await expect(page.getByRole('menuitem', { name: 'Allow AI for 5 min' })).toBeVisible();
    await page.keyboard.press('Escape');

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (id) => {
          await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => {});
    }
  }
});
