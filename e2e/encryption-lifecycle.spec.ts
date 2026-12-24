import { expect, test } from '@playwright/test';
import { latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: encrypted space lifecycle (create, recovery key, E2EE wire check, lock/unlock, decrypt, delete)', async ({ page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const stamp = Date.now();
  const vaultName = `E2E Vault ${stamp}`;
  const secretMarker = `e2e-secret-${stamp}`;
  const pin = '4242';
  let vaultId: string | null = null;

  try {
    // 1. Create a new end-to-end encrypted space via the UI.
    await page.goto('/vaults/new');
    await page.getByLabel('Space name').fill(vaultName);
    await page.getByRole('radio', { name: /End-to-End Encrypted/ }).check();
    await page.getByLabel('PIN', { exact: true }).fill(pin);
    await page.getByRole('button', { name: 'Create space' }).click();

    // 2. Recovery key dialog must appear with a non-empty key before continuing.
    const recoveryDialog = page.getByRole('alertdialog', { name: 'Your recovery key' });
    await expect(recoveryDialog).toBeVisible({ timeout: 15_000 });
    const recoveryText = (await recoveryDialog.locator('.recovery-key').innerText()).trim();
    expect(recoveryText.length).toBeGreaterThan(10);
    await recoveryDialog.getByLabel("I've saved my recovery key").check();
    await recoveryDialog.getByRole('button', { name: 'Done' }).click();
    await expect(recoveryDialog).toHaveCount(0);

    // Wait for the newly created encrypted vault to sync to the server and resolve its ID.
    await expect
      .poll(
        async () => {
          vaultId = await page.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, vaultName);
          return vaultId;
        },
        { timeout: 15_000, message: 'newly created encrypted vault should sync to server' },
      )
      .toBeTruthy();

    // 3. Open the newly created encrypted space via SPA navigation (keeping its unlocked key in memory),
    // write a secret note, and verify the server only ever stores e1: ciphertext.
    const since = await latestSeq(page);
    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId!)}"]`).click();
    const composer = page.locator('.ProseMirror').first();
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type(secretMarker);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: secretMarker })).toBeVisible();

    let cardId = '';
    await expect
      .poll(
        async () => {
          const rec = await page.evaluate(
            async ({ after, vid }) => {
              let cursor = after;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; vault_id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                const hit = pull.records.find((r) => !r.deleted && r.vault_id === vid);
                if (hit) return hit;
                cursor = pull.next;
                if (!pull.more) break;
              }
              return null;
            },
            { after: since, vid: vaultId! },
          );
          if (rec) {
            cardId = rec.id;
            expect(rec.payload.startsWith('e1:'), 'encrypted space payload must be e1: ciphertext').toBe(true);
            expect(rec.payload, 'plaintext must never leak to server').not.toContain(secretMarker);
            return true;
          }
          return false;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // 4. Open space settings via SPA navigation, click Lock now, then verify the secret note is hidden behind the PIN prompt.
    await page.getByRole('button', { name: `More in ${vaultName}` }).click();
    await page.getByRole('menuitemradio', { name: 'Space settings' }).click();
    await page.getByRole('button', { name: 'Lock now' }).click();

    const spaceLink = page.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId!)}"]`);
    await spaceLink.click();
    await page.waitForURL((u) => u.pathname === '/journal');
    // Wait for React Router's startTransition to commit the journal route (otherwise .pin-input still matches
    // the unmounting /vault/:id LockedVault and gets reset mid-submit when JournalPage mounts).
    await expect(spaceLink).toHaveAttribute('aria-current', 'page');
    const pinInput = page.locator('.pin-input');
    await expect(pinInput).toBeVisible();
    await expect(page.locator('.bubble__lines', { hasText: secretMarker })).toHaveCount(0);

    // Unlock with the PIN and verify the secret note is decrypted and visible again.
    await pinInput.fill(pin);
    await pinInput.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: secretMarker })).toBeVisible({ timeout: 15_000 });

    // 5. Open space settings while unlocked, stop encrypting (providing a PIN to keep locking it), and verify the server record is rewritten as plaintext.
    await page.getByRole('button', { name: `More in ${vaultName}` }).click();
    await page.getByRole('menuitemradio', { name: 'Space settings' }).click();
    await page.getByRole('link', { name: /Privacy & AI/ }).click();
    await page.getByRole('button', { name: 'Stop encrypting…' }).click();
    await page.getByLabel('PIN to keep locking this space').fill(pin);
    await page.getByRole('button', { name: 'Stop encrypting', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Encrypt this space' })).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ after, cid, needle }) => {
              let cursor = after;
              let latest: { payload: string } | null = null;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                for (const r of pull.records) if (r.id === cid && !r.deleted) latest = r;
                cursor = pull.next;
                if (!pull.more) break;
              }
              return !!latest && !latest.payload.startsWith('e1:') && latest.payload.includes(needle);
            },
            { after: since, cid: cardId, needle: secretMarker },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // 6. Delete the temporary space cleanly through the Danger Zone UI in General settings (via SPA navigation so the PIN-locked space stays unlocked).
    await page.getByRole('button', { name: 'Back' }).click();
    await page.getByRole('link', { name: /General/ }).click();
    await page.getByRole('button', { name: `Delete ${vaultName}…` }).click();
    const deleteDialog = page.getByRole('alertdialog');
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole('button', { name: 'Delete for good' }).click();
    await page.waitForURL((u) => u.pathname === '/vaults/spaces', { timeout: 15_000 });
    vaultId = null;

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});
