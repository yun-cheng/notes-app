import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('compound: PIN-locked space hides entries until unlocked with demo PIN 1234', async ({ page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  // Find a PIN-locked vault on the demo account (demo's PIN is 1234 per AGENTS.md).
  const lockedVault = await page.evaluate(async () => {
    const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string; lock: string; withheld?: boolean }[] };
    return me.vaults.find((v) => v.lock === 'pin' && !v.withheld) ?? null;
  });
  expect(lockedVault).not.toBeNull();

  await page.goto(`/journal?vault=${encodeURIComponent(lockedVault!.id)}`);
  const pinInput = page.locator('.pin-input').first();
  await expect(pinInput).toBeVisible();

  await pinInput.fill('1234');
  await pinInput.press('Enter');

  // Once unlocked, the PIN prompt disappears and the composer/stream is accessible.
  await expect(pinInput).toHaveCount(0);
  await expect(page.locator('.ProseMirror').first()).toBeVisible();

  guard.assertClean();
});
