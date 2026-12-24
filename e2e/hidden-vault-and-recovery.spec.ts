import { expect, test } from '@playwright/test';
import { latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: hidden encrypted space vanishes when locked, opens via /vaults/hidden, and Forgot PIN recovers with recovery key', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const stamp = Date.now();
  const vaultName = `E2E Hidden ${stamp}`;
  const secretNote = `e2e-hidden-secret-${stamp}`;
  const oldPin = '3131';
  const newPin = '8484';
  let vaultId: string | null = null;

  try {
    // 1. Create an encrypted space and save its recovery key from RecoveryKeyDialog.
    await page.goto('/vaults/new');
    await page.getByLabel('Space name').fill(vaultName);
    await page.getByRole('radio', { name: /End-to-End Encrypted/ }).check();
    await page.getByLabel('PIN', { exact: true }).fill(oldPin);
    await page.getByRole('button', { name: 'Create space' }).click();

    const recoveryDialog = page.getByRole('alertdialog', { name: 'Your recovery key' });
    await expect(recoveryDialog).toBeVisible({ timeout: 15_000 });
    const recoveryKey = (await recoveryDialog.locator('.recovery-key').innerText()).trim();
    expect(recoveryKey.length).toBeGreaterThan(10);
    await recoveryDialog.getByLabel("I've saved my recovery key").check();
    await recoveryDialog.getByRole('button', { name: 'Done' }).click();

    await expect
      .poll(
        async () => {
          vaultId = await page.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, vaultName);
          return vaultId;
        },
        { timeout: 15_000 },
      )
      .toBeTruthy();

    // 2. Write a secret note while unlocked and verify it syncs as e1: ciphertext.
    const since = await latestSeq(page);
    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId!)}"]`).click();
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.type(secretNote);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: secretNote })).toBeVisible();

    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ after, vid, needle }) => {
              let cursor = after;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { vault_id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                const hit = pull.records.find((r) => !r.deleted && r.vault_id === vid);
                if (hit) return hit.payload.startsWith('e1:') && !hit.payload.includes(needle);
                cursor = pull.next;
                if (!pull.more) break;
              }
              return false;
            },
            { after: since, vid: vaultId!, needle: secretNote },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // 3. Mark the space Hidden and lock it -> verify it disappears from both sidebar and /vaults/spaces.
    await page.getByRole('button', { name: `More in ${vaultName}` }).click();
    await page.getByRole('menuitemradio', { name: 'Space settings' }).click();
    await page.getByRole('link', { name: /Privacy & AI/ }).click();
    const hideBox = page.getByLabel('Hide this space until it is unlocked');
    await hideBox.click();
    await expect(hideBox).toBeChecked();
    await page.getByRole('button', { name: 'Lock now' }).click();

    await page.goto('/vaults/spaces');
    await expect(page.getByRole('main').getByText('Personal')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('aside').getByText(vaultName)).toHaveCount(0);
    await expect(page.getByRole('main').getByText(vaultName)).toHaveCount(0);

    // 4. Open it via /vaults/hidden with the original PIN and verify the secret note is readable again.
    await page.goto('/vaults/hidden');
    await page.getByLabel('PIN for a hidden space').fill(oldPin);
    await page.getByLabel('PIN for a hidden space').press('Enter');
    await page.waitForURL((u) => u.pathname === '/vaults/spaces', { timeout: 15_000 });
    await expect(page.getByRole('main').getByText(vaultName)).toBeVisible();

    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId!)}"]`).click();
    await expect(page.locator('.bubble__lines', { hasText: secretNote })).toBeVisible({ timeout: 15_000 });

    // 5. Hard-reload into /vaults/hidden (hidden spaces redirect away when locked so their URL/name never lingers),
    //    then recover with the recovery key to PIN 8484.
    await page.goto('/vaults/hidden');
    await page.getByRole('button', { name: 'Forgot PIN?' }).click();
    await page.getByLabel('Recovery key').fill(recoveryKey);
    await page.getByLabel('New PIN').fill(newPin);
    await page.getByRole('button', { name: 'Unlock and set PIN' }).click();

    // Unlocks immediately with the recovered key; open the space via sidebar and confirm secretNote still decrypts!
    await page.waitForURL((u) => u.pathname === '/vaults/spaces', { timeout: 15_000 });
    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId!)}"]`).click();
    await expect(page.locator('.bubble__lines', { hasText: secretNote })).toBeVisible({ timeout: 15_000 });

    // 6. Lock again, reload, and verify the NEW PIN (8484) unlocks the hidden space cleanly via /vaults/hidden.
    await page.goto('/vaults/hidden');
    await page.getByLabel('PIN for a hidden space').fill(newPin);
    await page.getByLabel('PIN for a hidden space').press('Enter');
    await page.waitForURL((u) => u.pathname === '/vaults/spaces', { timeout: 15_000 });
    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId!)}"]`).click();
    await expect(page.locator('.bubble__lines', { hasText: secretNote })).toBeVisible({ timeout: 15_000 });

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => {});
    }
  }
});
