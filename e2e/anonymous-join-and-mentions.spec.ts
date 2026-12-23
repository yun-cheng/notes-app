import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('anonymous join via invite link with persistent alias and @mentions', async ({ browser }) => {
  const demoCtx = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  const stamp = Date.now().toString(36);
  const marker = `e2e-anon-${stamp}`;
  let sinceDemo = 0;
  let vaultId: string | null = null;

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');
    sinceDemo = await latestSeq(demoPage);

    // 1. Demo creates a space and generates an invite link with "Allow joining anonymously" enabled.
    const spaceName = `Anon Space ${stamp}`;
    vaultId = await demoPage.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      return ((await res.json()) as { id: string }).id;
    }, spaceName);

    await demoPage.goto(`/vault/${encodeURIComponent(vaultId)}/people`);
    await expect(demoPage.getByRole('heading', { name: 'Invite links' })).toBeVisible({ timeout: 10_000 });
    await demoPage.getByRole('button', { name: 'Create invite link' }).click();
    await demoPage.getByLabel('Allow joining anonymously (with an alias)').check();
    await demoPage.getByRole('button', { name: 'Create', exact: true }).click();
    await expect(demoPage.locator('.toast', { hasText: 'Invite link created' })).toBeVisible({ timeout: 5_000 });
    await expect(demoPage.getByText('Anonymous allowed')).toBeVisible();
    const inviteUrl = await demoPage.evaluate(() => navigator.clipboard.readText());
    expect(inviteUrl).toContain('/join/');

    // 2. Sam opens the invite link, sees the alias picker, verifies email-shaped aliases are blocked, chooses "Silver Fox", and joins.
    await samPage.goto(inviteUrl);
    await expect(samPage.getByRole('heading', { name: spaceName })).toBeVisible({ timeout: 10_000 });
    const aliasInput = samPage.getByLabel('Your alias in this space');
    await expect(aliasInput).toBeVisible();
    await aliasInput.fill('sam@demo.test');
    await expect(samPage.getByRole('button', { name: new RegExp(`Join “${spaceName}”`) })).toBeDisabled();
    await aliasInput.fill('Silver Fox');
    await samPage.getByRole('button', { name: 'Join as Silver Fox' }).click();

    // Sam lands in the space and sees the anonymous posting banner.
    await expect(samPage.locator('.composer__alias')).toContainText('Posting anonymously as Silver Fox', { timeout: 15_000 });

    // 3. Sam posts a message anonymously; Demo sees "Silver Fox" (never Sam's real name or email).
    const samNote = `${marker} hello from incognito`;
    const samComposer = samPage.locator('.composer__prose');
    await samComposer.click();
    await samComposer.fill(samNote);
    await samComposer.press('Enter');
    await expect(samPage.locator('.bubble', { hasText: samNote }).first()).toBeVisible({ timeout: 10_000 });

    // Demo checks Space settings → People: sees "Silver Fox" as Anonymous with no email.
    await demoPage.reload();
    await expect(demoPage.getByText('Silver Fox')).toBeVisible({ timeout: 10_000 });
    await expect(demoPage.getByText('sam@demo.test')).toHaveCount(0);

    // 4. Demo opens the space, sees Silver Fox's message, and @mentions @SilverFox using autocomplete.
    await demoPage.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(demoPage.locator('.bubble', { hasText: samNote }).first()).toBeVisible({ timeout: 10_000 });
    await expect(demoPage.locator('.bubble__sender-name', { hasText: 'Silver Fox' }).first()).toBeVisible();

    const demoComposer = demoPage.locator('.composer__prose');
    await demoComposer.click();
    await demoComposer.pressSequentially(`${marker} hey @Sil`);
    const mentionOption = demoPage.getByRole('option', { name: /Silver Fox/ });
    await expect(mentionOption).toBeVisible({ timeout: 5_000 });
    await mentionOption.click();
    await demoComposer.pressSequentially('welcome aboard!');
    await demoComposer.press('Enter');

    // Both Demo and Sam see the styled `@SilverFox` mention chip (and highlighted `is-me` for Sam).
    const demoMention = demoPage.locator('.bubble__mention', { hasText: '@SilverFox' }).first();
    await expect(demoMention).toBeVisible({ timeout: 10_000 });

    const samMention = samPage.locator('.bubble__mention.is-me', { hasText: '@SilverFox' }).first();
    await expect(samMention).toBeVisible({ timeout: 15_000 });

    // 5. Verify `@today` due date still works cleanly alongside @mentions in the same space.
    const todoText = `${marker} review notes`;
    await demoComposer.click();
    await demoComposer.pressSequentially(`[] ${todoText} @today `);
    await demoComposer.press('Enter');
    const todoBubble = demoPage.locator('.bubble--todo', { hasText: todoText }).first();
    await expect(todoBubble).toBeVisible({ timeout: 10_000 });
    await expect(todoBubble).toContainText('Due today');

    // 6. Sam leaves the space; verify the audit log never leaks Sam's real identity or email after departure.
    // Navigate Sam to a non-space route (`/settings`, NOT `/journal` which redirects back to the last-visited space on desktop)
    // and wait for it to settle so background presence/events/read/members polls for `vaultId` stop cleanly before DELETE.
    await samPage.goto('/settings');
    await samPage.waitForURL((u) => u.pathname === '/settings', { timeout: 10_000 });
    await expect(samPage.locator('.page__head h1', { hasText: 'Settings' })).toBeVisible({ timeout: 10_000 });
    const samMe = await samPage.evaluate(async () => (await (await fetch('/api/me')).json()) as { user: { id: string; email: string } });
    const leaveStatus = await samPage.evaluate(
      async ({ id, uid }) => (await fetch(`/api/vaults/${encodeURIComponent(id)}/members/${encodeURIComponent(uid)}`, { method: 'DELETE' })).status,
      { id: vaultId, uid: samMe.user.id },
    );
    expect(leaveStatus).toBe(200);
    const eventsText = await demoPage.evaluate(
      async (id) => JSON.stringify(await (await fetch(`/api/vaults/${encodeURIComponent(id)}/events`)).json()),
      vaultId,
    );
    expect(eventsText).not.toContain(samMe.user.id);
    expect(eventsText).not.toContain(samMe.user.email);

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
