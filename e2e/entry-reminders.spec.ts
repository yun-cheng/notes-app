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
    const schedMsg = `Scheduled release note https://example.com/${stamp}`;
    const editedSchedMsg = `Edited scheduled note https://example.com/${stamp}`;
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

    // 4. Turn an already-sent entry into a future scheduled entry via right-click -> Schedule for later….
    await firstBubble.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Schedule for later…' }).click();
    const laterDialog = page.getByRole('dialog', { name: 'Schedule for later' });
    await expect(laterDialog).toBeVisible();
    await laterDialog.getByRole('button', { name: /In 3 hours/ }).click();
    await expect(laterDialog).toHaveCount(0);
    // Original sent bubble leaves the normal stream; scheduled+reminder count rises to 3.
    await expect(page.locator('.bubble', { hasText: firstMsg })).toHaveCount(0);
    const threeChip = page.locator('.filter-bar').getByRole('switch', { name: /Scheduled & reminders \(3\)/ });
    await expect(threeChip).toBeVisible();
    await expect(threeChip).toHaveText('3');

    // 5. Unified view: FilterBar chip renders BOTH reminded entries AND real scheduled <EntryBubble>s; Contains filter works!
    await threeChip.click();
    await page.waitForURL((u) => u.searchParams.get('reminder') === '1');
    await expect(page.locator('.bubble', { hasText: sendRemMsg }).locator('.bubble__rem-btn')).toBeVisible();
    const schedBubble = page.locator('.bubble--scheduled', { hasText: schedMsg });
    await expect(schedBubble).toBeVisible();
    await expect(page.locator('.bubble--scheduled', { hasText: firstMsg })).toBeVisible();

    // FilterBar Contains chip stays enabled inside Reminders view and filters BOTH scheduled & reminded entries!
    const containsChip = page.locator('.filter-bar').getByRole('button', { name: 'What it holds' });
    await expect(containsChip).toBeVisible();
    await containsChip.click();
    await page.getByRole('menuitemradio', { name: 'Links', exact: true }).click();
    await expect(schedBubble).toBeVisible();
    await expect(page.locator('.bubble', { hasText: sendRemMsg })).toHaveCount(0);
    await expect(page.locator('.bubble--scheduled', { hasText: firstMsg })).toHaveCount(0);
    // Clear Contains filter back to Anything.
    await page.locator('.filter-bar').getByRole('button', { name: /What it holds: With links/ }).click();
    await page.getByRole('menuitemradio', { name: 'Anything' }).click();
    await expect(page.locator('.bubble', { hasText: sendRemMsg })).toBeVisible();

    // Double-click scheduled EntryBubble text (just like normal bubbles) -> opens full Edit scheduled entry sheet -> edit & Save!
    await schedBubble.dblclick({ position: { x: 20, y: 14 } });
    const editSheet = page.getByRole('dialog', { name: 'Edit scheduled entry' });
    await expect(editSheet).toBeVisible();
    // Nested Reschedule dialog inside Edit sheet: Escape closes ONLY the Reschedule dialog, keeping Edit sheet open!
    await editSheet.getByRole('button', { name: /^Sends / }).click();
    const nestedResched = page.getByRole('dialog', { name: 'Reschedule message' });
    await expect(nestedResched).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(nestedResched).toHaveCount(0);
    await expect(editSheet).toBeVisible();
    const sheetProse = editSheet.locator('.ProseMirror');
    await sheetProse.click();
    await page.keyboard.press('ControlOrMeta+a');
    await sheetProse.fill(editedSchedMsg);
    await editSheet.getByRole('button', { name: 'Save' }).click();
    await expect(editSheet).toHaveCount(0);
    const editedBubble = page.locator('.bubble--scheduled', { hasText: editedSchedMsg });
    await expect(editedBubble).toBeVisible();

    // Right-click scheduled EntryBubble text -> opens real ContextMenu -> Reschedule… -> opens Reschedule message dialog.
    await editedBubble.click({ button: 'right', position: { x: 20, y: 14 } });
    await page.getByRole('menuitem', { name: 'Reschedule…' }).click();
    const reschedDialog = page.getByRole('dialog', { name: 'Reschedule message' });
    await expect(reschedDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(reschedDialog).toHaveCount(0);

    // Send now publishes the edited scheduled bubble; toggling the FilterBar chip off returns to normal stream showing it.
    await editedBubble.getByRole('button', { name: 'Send now' }).click();
    const twoChip = page.locator('.filter-bar').getByRole('switch', { name: /Scheduled & reminders \(2\)/ });
    await expect(twoChip).toBeVisible();
    await twoChip.click();
    await page.waitForURL((u) => !u.searchParams.get('reminder'));
    await expect(page.locator('.bubble', { hasText: editedSchedMsg })).toBeVisible({ timeout: 15_000 });

    // 6. Global /reminders page lists the active reminder and remaining scheduled entry cleanly.
    await page.goto('/reminders');
    await expect(page.getByRole('heading', { level: 1, name: 'Reminders' })).toBeVisible();
    await expect(page.locator('.sched-row', { hasText: sendRemMsg })).toBeVisible();
    await expect(page.locator('.sched-row', { hasText: firstMsg })).toBeVisible();

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page.evaluate(async (id) => {
        await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
      }, vaultId).catch(() => undefined);
    }
  }
});
