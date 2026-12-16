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
    const remindDialog = page.getByRole('dialog', { name: 'Remind me' });
    await expect(remindDialog).toBeVisible();
    await remindDialog.getByRole('button', { name: /In 1 hour/ }).click();
    await expect(remindDialog).toHaveCount(0);

    // Subtle bell badge appears inside BubbleMeta; clicking opens Snooze / Change time / Clear popover.
    const remBtn = firstBubble.locator('.bubble__rem-btn');
    await expect(remBtn).toBeVisible();
    await remBtn.click();
    const remMenu = page.locator('.bubble__rem-menu');
    await expect(remMenu).toContainText('Only for you');
    await expect(remMenu.getByRole('button', { name: 'Snooze 15 min' })).toBeVisible();
    // Clicking Change time… opens the Edit reminder modal dialog.
    await remMenu.getByRole('button', { name: 'Change time…' }).click();
    const editRemDialog = page.getByRole('dialog', { name: 'Edit reminder' });
    await expect(editRemDialog).toBeVisible();
    await editRemDialog.getByRole('button', { name: /In 3 hours/ }).click();
    await expect(editRemDialog).toHaveCount(0);
    // Clear via popover.
    await remBtn.click();
    await page.locator('.bubble__rem-menu').getByRole('button', { name: 'Clear reminder' }).click();
    await expect(remBtn).toHaveCount(0);

    // 2. Right-click Send button -> Schedule message… -> opens ReminderDialog -> appears as compact icon+count chip in FilterBar.
    const schedMsg = `Scheduled release note ${stamp}`;
    await composer.click();
    await composer.fill(schedMsg);
    const sendBtn = page.locator('.composer__send');
    await expect(sendBtn).toBeVisible();
    await sendBtn.click({ button: 'right' });
    await page.getByRole('button', { name: 'Schedule message…' }).click();
    const schedDialog = page.getByRole('dialog', { name: 'Schedule message' });
    await expect(schedDialog).toBeVisible();
    await schedDialog.getByRole('button', { name: /In 3 hours/ }).click();
    await expect(schedDialog).toHaveCount(0);

    // Message is NOT in the stream yet; compact icon+count chip ("1", no text) appears in FilterBar (not in composer).
    await expect(page.locator('.bubble', { hasText: schedMsg })).toHaveCount(0);
    await expect(page.locator('.composer__sched-btn')).toHaveCount(0);
    const schedChip = page.locator('.filter-bar').getByRole('switch', { name: /Scheduled & reminders \(1\)/ });
    await expect(schedChip).toBeVisible();
    await expect(schedChip).toHaveText('1');

    // 3. Send & set reminder… via composer right-click Send menu -> opens ReminderDialog -> sends & attaches badge.
    const sendRemMsg = `Pay invoice ${stamp}`;
    await composer.click();
    await composer.fill(sendRemMsg);
    await sendBtn.click({ button: 'right' });
    await page.getByRole('button', { name: 'Send & set reminder…' }).click();
    const sendRemDialog = page.getByRole('dialog', { name: 'Send & set reminder' });
    await expect(sendRemDialog).toBeVisible();
    await sendRemDialog.getByRole('button', { name: /In 20 minutes/ }).click();
    const sendRemBubble = page.locator('.bubble', { hasText: sendRemMsg });
    await expect(sendRemBubble).toBeVisible();
    await expect(sendRemBubble.locator('.bubble__rem-btn')).toBeVisible({ timeout: 10_000 });

    // 4. Unified view: FilterBar chip now shows "2" (1 scheduled + 1 reminded); clicking renders BOTH in native bubble style!
    const bothChip = page.locator('.filter-bar').getByRole('switch', { name: /Scheduled & reminders \(2\)/ });
    await expect(bothChip).toBeVisible();
    await expect(bothChip).toHaveText('2');
    await bothChip.click();
    await page.waitForURL((u) => u.searchParams.get('reminder') === '1');
    // Real reminded EntryBubble with bell badge + dashed scheduled bubble appear together.
    await expect(page.locator('.bubble', { hasText: sendRemMsg }).locator('.bubble__rem-btn')).toBeVisible();
    const schedBubble = page.locator('.bubble--scheduled', { hasText: schedMsg });
    await expect(schedBubble).toBeVisible();
    // Reschedule button opens Reschedule message dialog and Escape dismisses it cleanly.
    await schedBubble.getByRole('button', { name: 'Reschedule' }).click();
    const reschedDialog = page.getByRole('dialog', { name: 'Reschedule message' });
    await expect(reschedDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(reschedDialog).toHaveCount(0);
    // Send now publishes the scheduled bubble; toggling the FilterBar chip off returns to normal stream showing it.
    await schedBubble.getByRole('button', { name: 'Send now' }).click();
    const oneChip = page.locator('.filter-bar').getByRole('switch', { name: /Scheduled & reminders \(1\)/ });
    await expect(oneChip).toBeVisible();
    await oneChip.click();
    await page.waitForURL((u) => !u.searchParams.get('reminder'));
    await expect(page.locator('.bubble', { hasText: schedMsg })).toBeVisible({ timeout: 15_000 });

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
