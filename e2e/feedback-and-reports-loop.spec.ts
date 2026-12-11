import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('compound: feedback report loop (Sam submits report -> Demo sees in Reports space & replies -> Sam reads reply on /feedback/:id)', async ({
  browser,
}) => {
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  const stamp = Date.now();
  const reportText = `e2e-feedback-report-${stamp}`;
  const ownerReply = `e2e-owner-reply-${stamp}`;
  let reportId: string | null = null;

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');

    // 1. Sam submits a bug report without a screenshot via /feedback UI.
    await samPage.goto('/feedback');
    await samPage.getByRole('button', { name: 'Report without a picture' }).click();
    const dialog = samPage.getByRole('dialog', { name: 'Send feedback' });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('What went wrong').fill(reportText);
    const sendBtn = dialog.getByRole('button', { name: 'Send' });
    await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
    await sendBtn.click();
    await expect(dialog).toHaveCount(0, { timeout: 15_000 });

    // Confirm the report appears in Sam's /feedback list and capture its ID.
    const samReportLink = samPage.getByRole('main').locator('a', { hasText: reportText });
    await expect(samReportLink).toBeVisible({ timeout: 15_000 });
    const href = await samReportLink.getAttribute('href');
    reportId = href ? decodeURIComponent(href.replace(/^\/feedback\//, '')) : null;
    expect(reportId).toBeTruthy();

    // 2. Demo (app owner) opens the Reports space, finds Sam's report, and replies to it.
    await demoPage.goto('/journal?vault=reports-u-demo');
    const reportBubble = demoPage.getByRole('article').filter({ hasText: reportText });
    await expect(reportBubble).toBeVisible({ timeout: 20_000 });
    await reportBubble.getByRole('button', { name: 'Reply' }).click();
    await demoPage.locator('.ProseMirror').first().click();
    await demoPage.keyboard.type(ownerReply);
    await demoPage.keyboard.press('Enter');
    await expect(demoPage.locator('.bubble__lines', { hasText: ownerReply })).toBeVisible({ timeout: 15_000 });

    // 3. Wait for the owner's reply to reach the server, then verify Sam's /feedback/:id UI renders it.
    await expect
      .poll(
        async () =>
          samPage.evaluate(async (id) => {
            const r = await fetch(`/api/reports/${encodeURIComponent(id)}`);
            if (!r.ok) return '';
            return r.text();
          }, reportId!),
        { timeout: 20_000, message: 'owner reply should propagate to submitter report thread' },
      )
      .toContain(ownerReply);

    await samPage.goto(`/feedback/${encodeURIComponent(reportId!)}`);
    await expect(samPage.getByRole('main')).toContainText(ownerReply, { timeout: 15_000 });

    // 4. Sam deletes the temporary test report cleanly via the UI.
    await samPage.getByRole('button', { name: 'Delete report' }).click();
    await samPage.getByRole('button', { name: 'Delete', exact: true }).click();
    await samPage.waitForURL((u) => u.pathname === '/feedback', { timeout: 15_000 });
    reportId = null;
  } finally {
    if (reportId) {
      await samPage
        .evaluate(async (id) => {
          await fetch(`/api/reports/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, reportId)
        .catch(() => {});
    }
    await samCtx.close();
    await demoCtx.close();
  }

  demoGuard.assertClean();
  samGuard.assertClean();
});
