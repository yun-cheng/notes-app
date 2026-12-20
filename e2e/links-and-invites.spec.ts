import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('invite links for shared spaces and Copy direct link to an entry', async ({ browser }) => {
  const demoCtx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage, {
    // Expected 410 when visiting a revoked invite link at the end of the test.
    allowHttp: (url, status) => url.includes('/api/join/') && status === 410,
    allowConsole: (text) => text.includes('410'),
  });

  const stamp = Date.now().toString(36);
  const marker = `e2e-invite-${stamp}`;
  let sinceDemo = 0;
  let vaultId: string | null = null;

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');
    sinceDemo = await latestSeq(demoPage);

    // 1. Demo creates a new space and posts a note in it.
    const spaceName = `Invite Space ${stamp}`;
    vaultId = await demoPage.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      return ((await res.json()) as { id: string }).id;
    }, spaceName);

    await demoPage.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(demoPage.locator('.boot')).toHaveCount(0);

    const noteText = `${marker} welcome note`;
    const composer = demoPage.locator('.composer__prose');
    await expect(composer).toBeVisible();
    await composer.click();
    await composer.fill(noteText);
    await composer.press('Enter');
    const bubble = demoPage.locator('.bubble', { hasText: noteText }).first();
    await expect(bubble).toBeVisible({ timeout: 10_000 });

    // 2. Copy direct link to entry via right-click menu (More…) and open it directly.
    await bubble.click({ button: 'right' });
    await demoPage.getByRole('menuitem', { name: 'More…' }).click();
    await demoPage.getByRole('menuitem', { name: 'Copy link' }).click();
    await expect(demoPage.locator('.toast', { hasText: 'Copied link' })).toBeVisible({ timeout: 5_000 });
    const copiedEntryUrl = await demoPage.evaluate(() => navigator.clipboard.readText());
    expect(copiedEntryUrl).toContain('/journal/');

    await demoPage.goto(copiedEntryUrl);
    const sheet = demoPage.getByRole('dialog');
    await expect(sheet).toBeVisible({ timeout: 10_000 });
    await expect(sheet).toContainText(noteText);
    await sheet.getByRole('button', { name: 'More options' }).click();
    await expect(sheet.getByRole('menuitem', { name: 'Copy link' })).toBeVisible();
    await demoPage.keyboard.press('Escape');
    await expect(sheet.getByRole('menuitem', { name: 'Copy link' })).toBeHidden();
    await expect
      .poll(() => demoPage.evaluate(() => !(window.history.state as { usr?: { overlay?: boolean } } | null)?.usr?.overlay))
      .toBe(true);

    // 3. Demo opens Space settings → People and creates a 1-person invite link.
    await demoPage.goto(`/vault/${encodeURIComponent(vaultId)}/people`);
    await expect(demoPage.getByRole('heading', { name: 'Invite links' })).toBeVisible({ timeout: 10_000 });
    await demoPage.getByRole('button', { name: 'Create invite link' }).click();
    await demoPage.getByLabel('Invite link limit').selectOption('1');
    await demoPage.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(demoPage.locator('.toast', { hasText: 'Invite link created' })).toBeVisible({ timeout: 5_000 });
    const inviteUrl = await demoPage.evaluate(() => navigator.clipboard.readText());
    expect(inviteUrl).toContain('/join/');

    // 4. Sam opens the invite link, sees the preview, joins, and lands inside the shared space.
    await samPage.goto(inviteUrl);
    await expect(samPage.getByRole('heading', { name: spaceName })).toBeVisible({ timeout: 10_000 });
    await expect(samPage.getByText('1 spot left')).toBeVisible();
    await samPage.getByRole('button', { name: `Join “${spaceName}”` }).click();
    await expect(samPage.locator('.bubble', { hasText: noteText }).first()).toBeVisible({ timeout: 15_000 });

    // 5. Sam can also open the direct entry link now that Sam is a member.
    await samPage.goto(copiedEntryUrl);
    await expect(samPage.getByRole('dialog')).toContainText(noteText, { timeout: 10_000 });

    // 6. Demo creates a second link, revokes it, and Sam sees the revoked message.
    await demoPage.getByRole('button', { name: 'Create invite link' }).click();
    await demoPage.getByLabel('Invite link limit').selectOption('');
    await demoPage.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(demoPage.getByRole('button', { name: 'Revoke' }).first()).toBeVisible({ timeout: 10_000 });
    await demoPage.getByRole('button', { name: 'Copy link' }).first().click();
    const revokedUrl = await demoPage.evaluate(() => navigator.clipboard.readText());
    await demoPage.getByRole('button', { name: 'Revoke' }).first().click();
    await expect(demoPage.locator('.toast', { hasText: 'Invite link revoked' })).toBeVisible({ timeout: 5_000 });

    await samPage.goto(revokedUrl);
    await expect(samPage.getByText('This invite link has been revoked')).toBeVisible({ timeout: 10_000 });

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    await cleanupDemoCardsContaining(demoPage, marker, sinceDemo).catch(() => undefined);
    if (vaultId) {
      await demoPage
        .evaluate((id) => fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' }), vaultId)
        .catch(() => undefined);
    }
    await demoCtx.close();
    await samCtx.close();
  }
});
