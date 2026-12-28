import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('chat avatars, space icons, online status, typing indicator, read receipts, and reciprocal privacy', async ({ browser }) => {
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  const stamp = Date.now().toString(36);
  const marker = `e2e-presence-${stamp}`;
  let sinceDemo = 0;
  let vaultId: string | null = null;

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');
    sinceDemo = await latestSeq(demoPage);

    // Ensure clean baseline privacy & avatar state before starting.
    await samPage.evaluate(() =>
      fetch('/api/account/privacy', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ shareOnline: true, shareRead: true }),
      }),
    );

    // 1. Demo creates a shared space and adds Sam.
    const spaceName = `Presence Room ${stamp}`;
    vaultId = await demoPage.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      const created = (await res.json()) as { id: string };
      const add = await fetch(`/api/vaults/${encodeURIComponent(created.id)}/members`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'sam@demo.test', role: 'editor' }),
      });
      if (!add.ok) throw new Error(`add member failed: ${add.status}`);
      return created.id;
    }, spaceName);

    // 2. Demo sets a custom profile emoji icon in Settings → Account and sync.
    await demoPage.goto('/settings/account');
    await demoPage.getByRole('button', { name: 'Use 🦊 as profile icon' }).click();
    await expect(demoPage.locator('.toast', { hasText: 'Profile icon updated' })).toBeVisible({ timeout: 5_000 });
    await expect(demoPage.locator('.avatar-picker .avatar--emoji', { hasText: '🦊' })).toBeVisible();

    // 3. Demo sets a custom space icon in Space settings → General.
    await demoPage.goto(`/vault/${encodeURIComponent(vaultId)}/general`);
    await expect(demoPage.getByRole('group', { name: 'Space icon choices' })).toBeVisible({ timeout: 10_000 });
    await demoPage.getByRole('group', { name: 'Space icon choices' }).getByRole('button', { name: '🎉' }).click();
    await expect(demoPage.locator('.toast', { hasText: 'Space icon updated' })).toBeVisible({ timeout: 5_000 });

    // 4. Demo opens the space and sees the space icon; Sam opens the space so Sam is online.
    await demoPage.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(demoPage.locator('.page__title-avatar', { hasText: '🎉' })).toBeVisible({ timeout: 10_000 });

    await samPage.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(samPage.locator('.composer__prose')).toBeVisible({ timeout: 10_000 });

    // Demo sees Sam "Online" in the header.
    await expect(demoPage.locator('.page__presence--online', { hasText: 'Online' })).toBeVisible({ timeout: 10_000 });

    // 5. Sam types in the composer → Demo sees "Sam is typing…".
    const samComposer = samPage.locator('.composer__prose');
    await samComposer.click();
    await samComposer.pressSequentially('thinking about lunch');
    await expect(demoPage.locator('.composer__typing', { hasText: 'Sam is typing…' })).toBeVisible({ timeout: 10_000 });

    // Sam clears and navigates away to Privacy settings so Sam won't immediately read Demo's next message.
    await samComposer.fill('');
    await samPage.goto('/settings/privacy');
    await expect(samPage.getByLabel(/Share online status/)).toBeVisible({ timeout: 10_000 });

    // 6. Demo sends a message → starts with single check ("Sent").
    const msg = `${marker} did you see this?`;
    const demoComposer = demoPage.locator('.composer__prose');
    await demoComposer.click();
    await demoComposer.fill(msg);
    await demoComposer.press('Enter');
    const demoBubble = demoPage.locator('.bubble', { hasText: msg }).first();
    await expect(demoBubble).toBeVisible({ timeout: 10_000 });
    await expect(demoBubble.locator('.read-mark[aria-label="Sent"]')).toBeVisible({ timeout: 10_000 });
    await expect(demoBubble.locator('.read-mark--seen')).toHaveCount(0);

    // 7. Sam opens the space and reads the message → Demo's bubble upgrades to ✓✓ ("Seen by Sam").
    await samPage.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(samPage.locator('.bubble', { hasText: msg }).first()).toBeVisible({ timeout: 15_000 });
    await expect(demoBubble.locator('.read-mark--seen[aria-label="Seen by Sam"]')).toBeVisible({ timeout: 10_000 });

    // Right-clicking Demo's bubble also shows "Seen by Sam" in the context menu.
    await demoBubble.click({ button: 'right' });
    await expect(demoPage.locator('.context-menu__seen', { hasText: 'Seen by Sam' })).toBeVisible({ timeout: 5_000 });
    await demoPage.keyboard.press('Escape');

    // 8. Sam disables Share online status & Share read status → reciprocal hiding takes effect for Demo.
    await samPage.goto('/settings/privacy');
    await samPage.getByLabel(/Share online status/).uncheck();
    await samPage.getByLabel(/Share read status/).uncheck();
    await expect(samPage.getByLabel(/Share online status/)).not.toBeChecked();
    await expect(samPage.getByLabel(/Share read status/)).not.toBeChecked();

    // Demo's header falls back from "Online" to "2 members" and Demo's bubble drops "Seen by Sam".
    await expect(demoPage.locator('.page__presence', { hasText: '2 members' })).toBeVisible({ timeout: 10_000 });
    // Beside the sidebar the title is narrow: the line goes under the name rather than being cut to "…".
    const before = demoPage.viewportSize()!;
    await demoPage.setViewportSize({ width: 900, height: before.height });
    const past = await demoPage.locator('.page__presence').evaluate((el) => el.getBoundingClientRect().right - el.closest('h1')!.getBoundingClientRect().right);
    expect(past).toBeLessThanOrEqual(0);
    await demoPage.setViewportSize(before);
    await expect(demoBubble.locator('.read-mark--seen')).toHaveCount(0, { timeout: 10_000 });

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    await demoPage
      .evaluate(() =>
        fetch('/api/account/avatar', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ avatar: null }),
        }),
      )
      .catch(() => undefined);
    await samPage
      .evaluate(() =>
        fetch('/api/account/privacy', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ shareOnline: true, shareRead: true }),
        }),
      )
      .catch(() => undefined);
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
