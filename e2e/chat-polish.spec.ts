import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('chat-room polish: Mark as unread, Unread divider, Reply to selection, and Forward to…', async ({ browser }) => {
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  const stamp = Date.now().toString(36);
  const marker = `e2e-polish-${stamp}`;
  let sinceDemo = 0;
  let sharedVaultId: string | null = null;
  let destVaultId: string | null = null;

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');
    sinceDemo = await latestSeq(demoPage);

    // 1. Create a shared space between Demo and Sam + a second personal destination space via API.
    const sharedName = `Polish Shared ${stamp}`;
    const destName = `Polish Dest ${stamp}`;
    const created = await demoPage.evaluate(
      async ({ sName, dName }) => {
        const mk = async (name: string) => {
          const res = await fetch('/api/vaults', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name }),
          });
          if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
          return (await res.json()) as { id: string };
        };
        const s = await mk(sName);
        const d = await mk(dName);
        const add = await fetch(`/api/vaults/${encodeURIComponent(s.id)}/members`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'sam@demo.test', role: 'editor' }),
        });
        if (!add.ok) throw new Error(`add member failed: ${add.status}`);
        return { sharedId: s.id, destId: d.id };
      },
      { sName: sharedName, dName: destName },
    );
    sharedVaultId = created.sharedId;
    destVaultId = created.destId;

    // Reload both sessions so they have the new spaces in their local Dexie stores.
    await Promise.all([
      demoPage.goto(`/journal?vault=${encodeURIComponent(destVaultId)}`),
      samPage.goto(`/journal?vault=${encodeURIComponent(sharedVaultId)}`),
    ]);
    await expect(demoPage.locator('.boot')).toHaveCount(0);
    await expect(samPage.locator('.boot')).toHaveCount(0);
    // Wait until initial pull finishes so background sync batches don't re-sort the sidebar mid-context-menu.
    await expect(demoPage.locator('.sync-badge[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });
    await expect(samPage.locator('.sync-badge[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });

    // 2. Mark as unread + Mark as read via sidebar space context menu on the personal dest space.
    const destRow = demoPage.locator('.nav-chat', { hasText: destName }).first();
    await expect(destRow).toBeVisible({ timeout: 10_000 });
    await destRow.scrollIntoViewIfNeeded();
    await demoPage.waitForTimeout(150);
    await destRow.click({ button: 'right' });
    await demoPage.getByRole('menuitem', { name: 'Mark as unread' }).click();
    await expect(destRow.locator('.nav-item__badge')).toHaveText('1');
    await expect
      .poll(() => demoPage.evaluate(() => !(window.history.state as { usr?: { overlay?: boolean } } | null)?.usr?.overlay))
      .toBe(true);

    await destRow.click({ button: 'right' });
    await demoPage.getByRole('menuitem', { name: 'Mark as read' }).click();
    await expect(destRow.locator('.nav-item__badge')).toHaveCount(0);

    // 3. Sam sends a multi-word message in the shared space while Demo stays in destName.
    const samMsg = `${marker} alpha beta gamma delta`;
    const samComposer = samPage.locator('.composer__prose');
    await expect(samComposer).toBeVisible();
    await samComposer.click();
    await samComposer.fill(samMsg);
    await samComposer.press('Enter');
    await expect(samPage.locator('.bubble', { hasText: samMsg }).first()).toBeVisible({ timeout: 10_000 });

    // Demo sees unread badge on shared space in sidebar, clicks it, and sees the "1 unread message" divider.
    const sharedRow = demoPage.locator('.nav-chat', { hasText: sharedName }).first();
    await expect(sharedRow.locator('.nav-item__badge')).toHaveText('1', { timeout: 15_000 });
    await sharedRow.click();

    const unreadDivider = demoPage.locator('.stream__unread');
    await expect(unreadDivider).toHaveText('1 unread message', { timeout: 10_000 });
    await expect(sharedRow.locator('.nav-item__badge')).toHaveCount(0);

    // 4. Reply to highlighted text selection ("beta gamma") in Sam's bubble.
    const samBubble = demoPage.locator('.bubble', { hasText: samMsg }).first();
    await expect(samBubble).toBeVisible();
    const selPoint = await samBubble.evaluate((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Text | null = null;
      while ((node = walker.nextNode() as Text | null)) {
        const idx = node.textContent?.indexOf('beta gamma') ?? -1;
        if (idx >= 0) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + 'beta gamma'.length);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          const rect = range.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        }
      }
      throw new Error('Could not find text node containing "beta gamma"');
    });
    await demoPage.mouse.click(selPoint.x, selPoint.y, { button: 'right' });
    await demoPage.getByRole('menuitem', { name: 'Reply to selection' }).click();

    await expect(demoPage.locator('.composer__reply-preview')).toHaveText('“beta gamma”');
    const demoReply = `${marker} agreed on that part`;
    const demoComposer = demoPage.locator('.composer__prose');
    await demoComposer.fill(demoReply);
    await demoComposer.press('Enter');

    // Sending clears the unread divider and renders the quoted snippet in the reply bubble.
    await expect(unreadDivider).toHaveCount(0);
    const replyBubble = demoPage.locator('.bubble', { hasText: demoReply }).first();
    await expect(replyBubble).toBeVisible({ timeout: 10_000 });
    await expect(replyBubble.locator('.bubble__reply-text')).toHaveText('“beta gamma”');

    // 5. Quick "Forward to…" Sam's message into destName space, verifying `Forwarded from …` attribution.
    await demoPage.evaluate(() => window.getSelection()?.removeAllRanges());
    await samBubble.click({ button: 'right' });
    await demoPage.getByRole('menuitem', { name: 'Forward to…' }).click();
    await demoPage.getByRole('menuitem', { name: destName }).click();

    const toast = demoPage.locator('.toast', { hasText: `Forwarded to “${destName}”` });
    await expect(toast).toBeVisible({ timeout: 10_000 });
    await toast.getByRole('button', { name: 'Open' }).click();

    const forwardedBubble = demoPage.locator('.bubble', { hasText: samMsg }).first();
    await expect(forwardedBubble).toBeVisible({ timeout: 10_000 });
    await expect(forwardedBubble.locator('.bubble__forwarded')).toContainText('Forwarded from');

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    await cleanupDemoCardsContaining(demoPage, marker, sinceDemo).catch(() => undefined);
    for (const vid of [sharedVaultId, destVaultId]) {
      if (!vid) continue;
      await demoPage
        .evaluate((id) => fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' }), vid)
        .catch(() => undefined);
    }
    await demoCtx.close();
    await samCtx.close();
  }
});
