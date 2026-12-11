import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('compound: multi-account sign-in (Demo + Sam) switches cleanly with zero errors', async ({ page }) => {
  const guard = watchPageErrors(page);

  await signInDemo(page, 'demo');
  await page.goto('/settings');
  await expect(page.getByRole('main').getByText('demo@demo.test')).toBeVisible();

  // Sign in as Sam alongside Demo in the same browser context (multi-account session cookie).
  await signInDemo(page, 'sam');
  await page.goto('/settings');
  await expect(page.getByText(/sam/i).first()).toBeVisible();

  // Verify `/api/auth/accounts` lists both accounts cleanly.
  const accounts = await page.evaluate(async () => {
    const res = await fetch('/api/auth/accounts');
    return (await res.json()) as { accounts: { name: string }[] };
  });
  expect(accounts.accounts.length).toBeGreaterThanOrEqual(2);

  // Switch back to Demo via Settings and verify clean render.
  await page.goto('/demo');
  await page.waitForURL((u) => !u.pathname.startsWith('/demo'));
  await expect(page.locator('.boot')).toHaveCount(0);

  guard.assertClean();
});
