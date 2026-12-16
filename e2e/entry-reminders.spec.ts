import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('Telegram-style entry reminders and scheduled messages: Remind menu, bubble badge, Schedule send, Send now, and /reminders', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const spaceName = `Reminders ${stamp}`;
  let vaultId = '';

  try {
    await signInDemo(page);

    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      const data = (await res.json()) as { id: string };
      return data.id;
    }, spaceName);

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(spaceName, { timeout: 15_000 });

    const composer = page.locator('.composer__prose');
    await expect(composer).toBeVisible();

    // 1. Send a normal entry and set a reminder via right-click -> Remind….
    const firstMsg = `Follow up with designer ${stamp}`;
    await composer.click();
    await composer.fill(firstMsg);
    await composer.press('ControlOrMeta+Enter');
    const firstBubble = page.locator('.bubble', { hasText: firstMsg });
    await expect(firstBubble).toBeVisible();

    await firstBubble.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Remind…' }).click();
    await expect(page.getByRole('button', { name: /In 1 hour/ })).toBeVisible();
    await page.getByRole('button', { name: /In 1 hour/ }).click();

    // Subtle bell badge appears inside BubbleMeta; clicking opens Snooze / Change time / Clear popover.
    const remBtn = firstBubble.locator('.bubble__rem-btn');
    await expect(remBtn).toBeVisible();
    await remBtn.click();
    const remMenu = page.locator('.bubble__rem-menu');
    await expect(remMenu).toContainText('Only for you');
    await expect(remMenu.getByRole('button', { name: 'Snooze 15 min' })).toBeVisible();
    await remMenu.getByRole('button', { name: 'Clear reminder' }).click();
    await expect(remBtn).toHaveCount(0);

    // 2. Right-click Send button -> Schedule message… -> appears in composer schedule drawer -> Send now publishes it!
    const schedMsg = `Scheduled release note ${stamp}`;
    await composer.click();
    await composer.fill(schedMsg);
    const sendBtn = page.locator('.composer__send');
    await expect(sendBtn).toBeVisible();
    await sendBtn.click({ button: 'right' });
    await page.getByRole('button', { name: 'Schedule message…' }).click();
    await page.locator('.composer__send-menu').getByRole('button', { name: /In 3 hours/ }).click();

    // Message is NOT in the stream yet; the Scheduled chip appears in the FilterBar (not the input box).
    await expect(page.locator('.bubble', { hasText: schedMsg })).toHaveCount(0);
    await expect(page.locator('.composer__sched-btn')).toHaveCount(0);
    const schedChip = page.locator('.filter-bar').getByRole('switch', { name: /Scheduled · 1/ });
    await expect(schedChip).toBeVisible();

    // Click the FilterBar chip -> switches journal to Type: Scheduled inline -> click "Send now" -> publishes straight into the chat stream.
    await schedChip.click();
    await page.waitForURL((u) => u.searchParams.get('scheduled') === '1');
    const schedList = page.locator('.sched-stream');
    await expect(schedList).toBeVisible();
    await expect(schedList).toContainText(schedMsg);
    await schedList.getByRole('button', { name: 'Send now' }).click();
    await page.locator('.filter-bar').getByRole('link', { name: 'Clear all' }).click();
    await expect(page.locator('.bubble', { hasText: schedMsg })).toBeVisible({ timeout: 15_000 });

    // 3. Send & set reminder… via composer right-click Send menu -> sends immediately, attaches reminder badge, and shows Reminders chip in FilterBar.
    const sendRemMsg = `Pay invoice ${stamp}`;
    await composer.click();
    await composer.fill(sendRemMsg);
    await sendBtn.click({ button: 'right' });
    await page.getByRole('button', { name: 'Send & set reminder…' }).click();
    await page.locator('.composer__send-menu').getByRole('button', { name: /In 20 minutes/ }).click();
    const sendRemBubble = page.locator('.bubble', { hasText: sendRemMsg });
    await expect(sendRemBubble).toBeVisible();
    await expect(sendRemBubble.locator('.bubble__rem-btn')).toBeVisible({ timeout: 10_000 });
    const remChip = page.locator('.filter-bar').getByRole('switch', { name: /Reminders · 1/ });
    await expect(remChip).toBeVisible();
    await remChip.click();
    await page.waitForURL((u) => u.searchParams.get('reminder') === '1');
    await expect(page.locator('.sched-stream')).toContainText(sendRemMsg);

    // 4. Global /reminders page lists the active reminder and renders cleanly.
    await page.goto('/reminders');
    await expect(page.getByRole('heading', { level: 1, name: 'Reminders' })).toBeVisible();
    await expect(page.locator('.sched-row', { hasText: sendRemMsg })).toBeVisible();

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page.evaluate(async (id) => {
        await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
      }, vaultId).catch(() => undefined);
    }
  }
});
