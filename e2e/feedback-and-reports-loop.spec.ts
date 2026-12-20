import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('compound: feedback report loop (Sam submits report -> Demo sees in Reports space & replies -> Sam reads reply on /feedback/:id)', async ({
  browser,
}) => {
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  let expectingRefusal = false;
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage, {
    allowHttp: (url, status) => expectingRefusal && status === 400 && url.includes('/api/reports'),
    allowConsole: (text) => expectingRefusal && text.includes('status of 400'),
  });

  const stamp = Date.now();
  const reportText = `e2e-feedback-report-${stamp}`;
  const ownerReply = `e2e-owner-reply-${stamp}`;
  let reportId: string | null = null;

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');

    // 1. Sam opens the bug report dialog, inspects scrubbed details, verifies error UX keeps draft intact, then submits.
    await samPage.goto('/feedback');
    await samPage.getByRole('button', { name: 'Report without a picture' }).click();
    const dialog = samPage.getByRole('dialog', { name: 'Send feedback' });
    await expect(dialog).toBeVisible();

    // Expand "See what's included" and verify no hidden-space path or email leaks into details.
    const detailsToggle = dialog.getByText("See what's included");
    await detailsToggle.click();
    const detailsPre = dialog.locator('pre');
    await expect(detailsPre).toBeVisible();
    const detailsText = await detailsPre.innerText();
    expect(detailsText).toContain('App');
    expect(detailsText).not.toContain('/vaults/hidden');
    expect(detailsText).not.toContain('@');

    const wordsInput = dialog.getByLabel('What went wrong');
    await wordsInput.fill(reportText);
    const sendBtn = dialog.getByRole('button', { name: 'Send' });
    await expect(sendBtn).toBeEnabled({ timeout: 15_000 });

    // Simulate a server 400 refusal once: dialog must stay open, display the error, and keep the user's draft text.
    let failOnce = true;
    expectingRefusal = true;
    await samPage.route('**/api/reports', async (route) => {
      if (failOnce && route.request().method() === 'POST') {
        failOnce = false;
        await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary test refusal' }) });
        return;
      }
      await route.continue();
    });
    await sendBtn.click();
    await expect(dialog.getByText('Temporary test refusal')).toBeVisible({ timeout: 10_000 });
    await expect(wordsInput).toHaveValue(reportText);
    expectingRefusal = false;
    await samPage.unroute('**/api/reports');

    // Retry submit cleanly.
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
