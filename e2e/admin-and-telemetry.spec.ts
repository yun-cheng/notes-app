import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('monitoring & analytics: owner /admin dashboard, non-owner 403 gating, and Privacy diagnostics opt-out toggle', async ({ browser }) => {
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();

  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage, {
    allowHttp: (url, status) => status === 403 && (url.includes('/api/admin/health') || url.includes('/api/admin/features')),
    allowConsole: (text) => text.includes('403') || text.includes('Failed to load resource'),
  });

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');

    // 1. Owner sees Monitoring & health in Settings and can open /admin.
    await demoPage.goto('/settings');
    const adminRow = demoPage.locator('a.row', { hasText: 'Monitoring & health' });
    await expect(adminRow).toBeVisible({ timeout: 10_000 });
    await adminRow.click();
    await expect(demoPage).toHaveURL(/\/admin$/);

    await expect(demoPage.locator('.admin-stat', { hasText: 'Active users (DAU / WAU / MAU)' })).toBeVisible({ timeout: 10_000 });
    await expect(demoPage.getByRole('heading', { name: /Daily active users/i })).toBeVisible();
    await expect(demoPage.getByRole('heading', { name: /Product analytics/i })).toBeVisible();
    await expect(demoPage.getByRole('heading', { name: /MCP activity/i })).toBeVisible();
    await expect(demoPage.getByRole('heading', { name: /Server errors/i })).toBeVisible();
    await expect(demoPage.getByRole('heading', { name: /Frontend crashes & errors/i })).toBeVisible();
    await expect(demoPage.getByRole('heading', { name: /Slow API endpoints/i })).toBeVisible();
    await expect(demoPage.getByRole('heading', { name: /Background jobs & queues/i })).toBeVisible();
    await expect(demoPage.getByRole('heading', { name: /Proactive alerts/i })).toBeVisible();
    await expect(demoPage.getByRole('heading', { name: /Developer feature flags/i })).toBeVisible();

    // Switch platform filter All -> ios and verify filter note updates.
    const iosBtn = demoPage.getByRole('group', { name: 'Platform filter' }).getByRole('button', { name: 'ios' });
    await iosBtn.click();
    await expect(iosBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(demoPage.getByText(/Filtered to ios for analytics & client crashes/i)).toBeVisible({ timeout: 10_000 });
    await demoPage.getByRole('group', { name: 'Platform filter' }).getByRole('button', { name: 'All' }).click();

    // Switch time window 7d -> 30d and verify heading updates.
    const btn30 = demoPage.getByRole('button', { name: '30d' });
    await btn30.click();
    await expect(btn30).toHaveAttribute('aria-pressed', 'true');
    await expect(demoPage.getByRole('heading', { name: /Product analytics \(last 30 days\)/i })).toBeVisible({ timeout: 10_000 });

    // 2. Privacy diagnostics opt-out toggle persists across reload.
    await demoPage.goto('/settings/privacy');
    const diagGroup = demoPage.getByRole('group', { name: 'Share anonymous diagnostics' });
    await expect(diagGroup).toBeVisible({ timeout: 10_000 });
    await expect(diagGroup.getByRole('button', { name: 'On' })).toHaveAttribute('aria-pressed', 'true');

    await diagGroup.getByRole('button', { name: 'Off' }).click();
    await expect(diagGroup.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');

    await demoPage.reload();
    const diagGroupAfter = demoPage.getByRole('group', { name: 'Share anonymous diagnostics' });
    await expect(diagGroupAfter.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });

    // Restore default On.
    await diagGroupAfter.getByRole('button', { name: 'On' }).click();
    await expect(diagGroupAfter.getByRole('button', { name: 'On' })).toHaveAttribute('aria-pressed', 'true');

    // 2b. Settings -> Features: picking Simple notes & chat turns off specialized toggles and persists; restoring brings them back.
    await demoPage.goto('/settings/features');
    const goalsGroup = demoPage.getByRole('group', { name: 'Main usage goals' });
    await expect(goalsGroup).toBeVisible({ timeout: 10_000 });
    await goalsGroup.getByRole('button', { name: 'Simple notes & chat' }).click();
    await expect(demoPage.getByRole('group', { name: 'Project Boards' }).getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await expect(demoPage.getByRole('group', { name: 'Timeline & Planning' }).getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');

    // Restore all specialized features via goal chips, awaiting each save so buttons aren't clicked while disabled.
    await goalsGroup.getByRole('button', { name: 'Projects & planning' }).click();
    await expect(demoPage.getByRole('group', { name: 'Project Boards' }).getByRole('button', { name: 'On' })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await goalsGroup.getByRole('button', { name: 'Team meetings' }).click();
    await expect(demoPage.getByRole('group', { name: 'Meeting Tools' }).getByRole('button', { name: 'On' })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await goalsGroup.getByRole('button', { name: 'Reusable templates' }).click();
    await expect(demoPage.getByRole('group', { name: 'Templates' }).getByRole('button', { name: 'On' })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await goalsGroup.getByRole('button', { name: 'Private & locked spaces' }).click();
    await expect(demoPage.getByRole('group', { name: 'Private & Encrypted Spaces' }).getByRole('button', { name: 'On' })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });

    // 3. Non-owner does not see Monitoring & health in Settings and gets Owner access required on /admin.
    await samPage.goto('/settings');
    await expect(samPage.locator('a.row', { hasText: 'Help and feedback' })).toBeVisible({ timeout: 10_000 });
    await expect(samPage.locator('a.row', { hasText: 'Monitoring & health' })).toHaveCount(0);

    await samPage.goto('/admin');
    await expect(samPage.getByRole('heading', { name: 'Owner access required' })).toBeVisible({ timeout: 10_000 });

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    // Guarantee all specialized features stay enabled for subsequent shard 1 tests (e.g. calls.spec.ts).
    await demoPage
      .evaluate(async () => {
        await fetch('/api/me/features', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            overrides: { boards: true, planning: true, meetings: true, templates: true, private_spaces: true },
            goals: ['projects', 'meetings', 'templates', 'private'],
          }),
        });
      })
      .catch(() => undefined);
    await demoCtx.close();
    await samCtx.close();
  }
});
