import { expect, test } from '@playwright/test';
import { latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: shared E2EE space key exchange (Demo invites Sam -> Sam sets own PIN -> Demo lets Sam in -> bidirectional E2EE -> remove Sam)', async ({
  browser,
}) => {
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  let vaultId: string | null = null;
  let samRemoved = false;
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage, {
    allowHttp: (url, status) => samRemoved && status === 404 && !!vaultId && url.includes(`/api/vaults/${vaultId}/`),
    allowConsole: (text) => samRemoved && text.includes('404 (Not Found)'),
  });

  const stamp = Date.now();
  const vaultName = `E2E Shared E2EE ${stamp}`;
  const demoSecret = `e2e-demo-secret-${stamp}`;
  const samSecret = `e2e-sam-secret-${stamp}`;
  const demoPin = '5151';
  const samPin = '6262';

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');

    // 1. Demo creates a new end-to-end encrypted space and accepts its recovery key.
    await demoPage.goto('/vaults/new');
    await demoPage.getByLabel('Space name').fill(vaultName);
    await demoPage.getByRole('radio', { name: /End-to-End Encrypted/ }).check();
    await demoPage.getByLabel('PIN', { exact: true }).fill(demoPin);
    await demoPage.getByRole('button', { name: 'Create space' }).click();

    const recoveryDialog = demoPage.getByRole('alertdialog', { name: 'Your recovery key' });
    await expect(recoveryDialog).toBeVisible({ timeout: 15_000 });
    await recoveryDialog.getByLabel("I've saved my recovery key").check();
    await recoveryDialog.getByRole('button', { name: 'Done' }).click();
    await expect(recoveryDialog).toHaveCount(0);

    await expect
      .poll(
        async () => {
          vaultId = await demoPage.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, vaultName);
          return vaultId;
        },
        { timeout: 15_000, message: 'new encrypted vault should sync to server' },
      )
      .toBeTruthy();

    // 2. Demo writes a secret note while unlocked and verifies server stores e1: ciphertext only.
    const since = await latestSeq(demoPage);
    await demoPage.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId!)}"]`).click();
    const demoComposer = demoPage.locator('.ProseMirror').first();
    await expect(demoComposer).toBeVisible();
    await demoComposer.click();
    await demoPage.keyboard.type(demoSecret);
    await demoPage.keyboard.press('Enter');
    await expect(demoPage.locator('.bubble__lines', { hasText: demoSecret })).toBeVisible();

    await expect
      .poll(
        async () =>
          demoPage.evaluate(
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
            { after: since, vid: vaultId!, needle: demoSecret },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // 3. Demo shares the encrypted space with Sam (editor) via Space settings UI (accepting first-share confirm dialog).
    await demoPage.getByRole('button', { name: `More in ${vaultName}` }).click();
    await demoPage.getByRole('menuitemradio', { name: 'Space settings' }).click();
    await demoPage.getByRole('link', { name: /People & sharing/ }).click();
    await demoPage.getByRole('button', { name: 'Share with someone' }).click();
    await demoPage.getByLabel('Email address to share with').fill('sam@demo.test');
    demoPage.once('dialog', (d) => d.accept());
    await demoPage.getByRole('button', { name: 'Share', exact: true }).click();
    await expect(demoPage.getByText(/sam@demo\.test/)).toBeVisible({ timeout: 15_000 });

    // 4. Sam opens the space, sets Sam's own PIN (6262), and requests the sealed vault key.
    await samPage.goto(`/journal?vault=${encodeURIComponent(vaultId!)}`);
    await expect(samPage.getByText(`Set your own PIN to see ${vaultName}`)).toBeVisible({ timeout: 15_000 });
    await samPage.getByLabel(`New PIN for ${vaultName}`).fill(samPin);
    await samPage.getByRole('button', { name: 'Set PIN and ask' }).click();
    await expect(samPage.getByText(`Waiting to be let in to ${vaultName}`)).toBeVisible({ timeout: 15_000 });

    // 5. Demo refreshes Space settings, unlocks with Demo's PIN, sees Sam's request, and clicks "Let in" to seal the vault key for Sam.
    await demoPage.reload();
    const demoVaultPin = demoPage.locator('.pin-input');
    await expect(demoVaultPin).toBeVisible({ timeout: 15_000 });
    await demoVaultPin.fill(demoPin);
    await demoVaultPin.press('Enter');

    await expect(demoPage.getByText(/Asked for its key/)).toBeVisible({ timeout: 15_000 });
    const pinForLetIn = demoPage.getByLabel(`Your PIN for ${vaultName}`);
    if ((await pinForLetIn.count()) > 0) await pinForLetIn.fill(demoPin);
    await demoPage.getByRole('button', { name: 'Let in' }).click();
    await expect(demoPage.getByRole('button', { name: 'Let in' })).toHaveCount(0, { timeout: 15_000 });

    // 6. Sam reloads the space, unlocks with Sam's own PIN (6262), reads Demo's secret, and replies with Sam's own secret.
    await samPage.goto(`/journal?vault=${encodeURIComponent(vaultId!)}`);
    const samPinInput = samPage.locator('.pin-input');
    await expect(samPinInput).toBeVisible({ timeout: 15_000 });
    await samPinInput.fill(samPin);
    await samPinInput.press('Enter');

    await expect(samPage.locator('.bubble__lines', { hasText: demoSecret })).toBeVisible({ timeout: 15_000 });

    const samSince = await latestSeq(samPage);
    const samComposer = samPage.locator('.ProseMirror').first();
    await expect(samComposer).toBeVisible();
    await samComposer.click();
    await samPage.keyboard.type(samSecret);
    await samPage.keyboard.press('Enter');
    await expect(samPage.locator('.bubble__lines', { hasText: samSecret })).toBeVisible();

    // Verify Sam's message is also stored purely as e1: ciphertext on the server.
    await expect
      .poll(
        async () =>
          samPage.evaluate(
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
            { after: samSince, vid: vaultId!, needle: samSecret },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // 7. Demo navigates back to the space (still unlocked from step 5) and reads Sam's encrypted reply.
    await demoPage.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId!)}"]`).click();
    await expect(demoPage.locator('.bubble__lines', { hasText: samSecret })).toBeVisible({ timeout: 20_000 });

    // 8. Demo removes Sam from the encrypted space and verifies Sam loses server access.
    await demoPage.getByRole('button', { name: `More in ${vaultName}` }).click();
    await demoPage.getByRole('menuitemradio', { name: 'Space settings' }).click();
    await demoPage.getByRole('link', { name: /People & sharing/ }).click();
    samRemoved = true;
    await demoPage.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(demoPage.getByText(/sam@demo\.test/)).toHaveCount(0, { timeout: 15_000 });

    const samStillHasVault = await samPage.evaluate(async (vid) => {
      const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string }[] };
      return me.vaults.some((v) => v.id === vid);
    }, vaultId!);
    expect(samStillHasVault).toBe(false);

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    await samCtx.close().catch(() => undefined);
    if (vaultId) {
      await demoPage
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
    await demoCtx.close().catch(() => undefined);
  }
});
