import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('compound: shared space roles & room rules (editor reply -> broadcast mode onlyAdminsPost -> viewer downgrade + server push enforcement)', async ({
  browser,
}) => {
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  const stamp = Date.now();
  const vaultName = `E2E Room ${stamp}`;
  const ownerMsg = `e2e-owner-msg-${stamp}`;
  const samReply = `e2e-sam-reply-${stamp}`;
  let vaultId: string | null = null;

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');

    // 1. Demo creates a shared space and adds Sam as editor.
    await demoPage.goto('/vaults/new');
    await demoPage.getByLabel('Space name').fill(vaultName);
    await demoPage.getByRole('button', { name: 'Create space' }).click();
    await expect(demoPage.getByText(`Created “${vaultName}”`)).toBeVisible();

    await expect
      .poll(
        async () => {
          vaultId = await demoPage.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, vaultName);
          return vaultId;
        },
        { timeout: 15_000 },
      )
      .toBeTruthy();

    await demoPage.goto(`/vault/${encodeURIComponent(vaultId!)}/people`);
    await demoPage.getByRole('button', { name: 'Share with someone' }).click();
    await demoPage.getByLabel('Email address to share with').fill('sam@demo.test');
    demoPage.once('dialog', (d) => d.accept());
    await demoPage.getByRole('button', { name: 'Share', exact: true }).click();
    await expect(demoPage.getByText(/sam@demo\.test/)).toBeVisible({ timeout: 15_000 });

    // 2. Demo posts a message; Sam sees it and sends a quoted Reply.
    await demoPage.goto(`/journal?vault=${encodeURIComponent(vaultId!)}`);
    await demoPage.locator('.ProseMirror').first().click();
    await demoPage.keyboard.type(ownerMsg);
    await demoPage.keyboard.press('Enter');
    await expect(demoPage.locator('.bubble__lines', { hasText: ownerMsg })).toBeVisible();

    await samPage.goto(`/journal?vault=${encodeURIComponent(vaultId!)}`);
    const ownerBubbleInSam = samPage.getByRole('article').filter({ hasText: ownerMsg });
    await expect(ownerBubbleInSam).toBeVisible({ timeout: 15_000 });
    await ownerBubbleInSam.getByRole('button', { name: 'Reply' }).click();
    await samPage.locator('.ProseMirror').first().click();
    await samPage.keyboard.type(samReply);
    await samPage.keyboard.press('Enter');
    await expect(samPage.locator('.bubble__lines', { hasText: samReply })).toBeVisible();

    // Demo sees Sam's quoted reply live via SSE.
    await expect(demoPage.locator('.bubble__lines', { hasText: samReply })).toBeVisible({ timeout: 20_000 });

    // 3. Demo turns on Broadcast mode ("Only admins can post").
    await demoPage.goto(`/vault/${encodeURIComponent(vaultId!)}/general`);
    const onlyAdminsBox = demoPage.getByLabel('Only admins can post');
    await onlyAdminsBox.click();
    await expect(onlyAdminsBox).toBeChecked();

    await expect
      .poll(
        async () =>
          samPage.evaluate(async (vid) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; chat?: { onlyAdminsPost?: boolean } }[] };
            return !!me.vaults.find((v) => v.id === vid)?.chat?.onlyAdminsPost;
          }, vaultId!),
        { timeout: 15_000 },
      )
      .toBe(true);

    // Sam reloads and sees the broadcast banner + hidden composer, while messages remain readable.
    await samPage.goto(`/journal?vault=${encodeURIComponent(vaultId!)}`);
    await expect(samPage.locator('.bubble__lines', { hasText: ownerMsg })).toBeVisible();
    await expect(samPage.getByText('Only admins can post in this space.')).toBeVisible();
    await expect(samPage.locator('.ProseMirror')).toBeHidden();

    // 4. Demo turns off Broadcast mode and downgrades Sam to Viewer.
    await onlyAdminsBox.click();
    await expect(onlyAdminsBox).not.toBeChecked();
    await demoPage.goto(`/vault/${encodeURIComponent(vaultId!)}/people`);
    await demoPage.getByLabel('Role for Sam').selectOption('viewer');

    await expect
      .poll(
        async () =>
          samPage.evaluate(async (vid) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; role?: string }[] };
            return me.vaults.find((v) => v.id === vid)?.role;
          }, vaultId!),
        { timeout: 15_000 },
      )
      .toBe('viewer');

    await samPage.goto(`/journal?vault=${encodeURIComponent(vaultId!)}`);
    await expect(samPage.locator('.bubble__lines', { hasText: ownerMsg })).toBeVisible();
    await expect(samPage.getByText('You have view-only access to this space.')).toBeVisible();
    await expect(samPage.locator('.ProseMirror')).toBeHidden();

    // Verify server also enforces viewer read-only on direct push API calls.
    const pushStatuses = await samPage.evaluate(async (vid) => {
      const res = await fetch('/api/sync/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          records: [
            {
              id: `e2e-forbid-${Date.now()}`,
              vault_id: vid,
              updated_at: Date.now(),
              deleted: false,
              seq: 0,
              payload: JSON.stringify({ type: 'note', title: 'Illegal write', content: { type: 'doc', content: [] }, tags: [], createdAt: Date.now() }),
            },
          ],
        }),
      });
      const body = (await res.json()) as { results?: { status: string }[] };
      return body.results?.map((r) => r.status) ?? [];
    }, vaultId!);
    expect(pushStatuses).toEqual(['forbidden']);

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    await samCtx.close().catch(() => undefined);
    if (vaultId) {
      await demoPage
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
    await demoCtx.close().catch(() => undefined);
  }
});
