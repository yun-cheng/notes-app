import { createHash, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

test('compound: OAuth PKCE AI connection + MCP read/write/off/E2EE boundaries + Disconnect revokes token', async ({ page }) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const stamp = Date.now();
  const openVaultName = `E2E AI Open ${stamp}`;
  const secretVaultName = `E2E AI Secret ${stamp}`;
  const clientName = `E2E AI Client ${stamp}`;
  const openMarker = `e2eaiopen${stamp}`;
  const secretMarker = `e2eaisecret${stamp}`;
  const aiWrittenMarker = `e2eaiwritten${stamp}`;
  let openVaultId: string | null = null;
  let secretVaultId: string | null = null;

  try {
    // 1. Create an unencrypted space (defaults to AI off or account default) and an encrypted space via UI.
    await page.goto('/vaults/new');
    await page.getByLabel('Space name').fill(openVaultName);
    await page.getByRole('button', { name: 'Create space' }).click();
    await expect(page.getByText(`Created “${openVaultName}”`)).toBeVisible();

    await page.goto('/vaults/new');
    await page.getByLabel('Space name').fill(secretVaultName);
    await page.getByRole('radio', { name: /End-to-End Encrypted/ }).check();
    await page.getByLabel('PIN', { exact: true }).fill('7373');
    await page.getByRole('button', { name: 'Create space' }).click();
    const recoveryDialog = page.getByRole('alertdialog', { name: 'Your recovery key' });
    await expect(recoveryDialog).toBeVisible({ timeout: 15_000 });
    await recoveryDialog.getByLabel("I've saved my recovery key").check();
    await recoveryDialog.getByRole('button', { name: 'Done' }).click();

    await expect
      .poll(
        async () => {
          const ids = await page.evaluate(
            async ({ openName, secretName }) => {
              const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
              return {
                open: me.vaults.find((v) => v.name === openName)?.id ?? null,
                secret: me.vaults.find((v) => v.name === secretName)?.id ?? null,
              };
            },
            { openName: openVaultName, secretName: secretVaultName },
          );
          openVaultId = ids.open;
          secretVaultId = ids.secret;
          return !!(openVaultId && secretVaultId);
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // Ensure openVault starts with AI access explicitly set to "off".
    await page.goto(`/vault/${encodeURIComponent(openVaultId!)}/privacy`);
    await page.getByLabel(`AI access for ${openVaultName}`).selectOption('off');

    // Write a note into the open space and into the encrypted space.
    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(openVaultId!)}"]`).click();
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.type(`Open note ${openMarker}`);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: openMarker })).toBeVisible();

    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(secretVaultId!)}"]`).click();
    const pinInput = page.locator('.pin-input');
    await expect(pinInput).toBeVisible({ timeout: 15_000 });
    await pinInput.fill('7373');
    await pinInput.press('Enter');
    await expect(page.locator('.ProseMirror').first()).toBeVisible({ timeout: 15_000 });
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.type(`Secret note ${secretMarker}`);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: secretMarker })).toBeVisible();

    // Wait for both cards to sync to the server.
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ openVid, secretVid }) => {
              const res = await fetch('/api/sync/events?since=999999999&timeout=50');
              const text = await res.text();
              const match = /data:\s*(\{[^\n]+\})/.exec(text);
              const latest = match ? ((JSON.parse(match[1]) as { seq?: number }).seq ?? 0) : 0;
              const since = Math.max(0, latest - 50);
              const pull = (await (await fetch(`/api/sync/pull?since=${since}`)).json()) as {
                records: { vault_id: string; deleted: boolean }[];
              };
              const hasOpen = pull.records.some((r) => !r.deleted && r.vault_id === openVid);
              const hasSecret = pull.records.some((r) => !r.deleted && r.vault_id === secretVid);
              return hasOpen && hasSecret;
            },
            { openVid: openVaultId!, secretVid: secretVaultId! },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // 2. Register an OAuth 2.1 client and approve it through the real /oauth/authorize consent UI.
    const reg = await page.evaluate(
      async ({ name, redirect }) => {
        const r = await fetch('/api/oauth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }),
        });
        return (await r.json()) as { client_id: string };
      },
      { name: clientName, redirect: REDIRECT },
    );
    const verifier = `v${'0'.repeat(30)}${randomUUID()}`;
    const challenge = pkceChallenge(verifier);
    let capturedRedirect = '';
    await page.route(`${REDIRECT}*`, async (route) => {
      capturedRedirect = route.request().url();
      await route.fulfill({ status: 200, contentType: 'text/plain', body: 'ok' });
    });

    const authParams = new URLSearchParams({
      response_type: 'code',
      client_id: reg.client_id,
      redirect_uri: REDIRECT,
      state: 'e2e-state',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    await page.goto(`/oauth/authorize?${authParams.toString()}`);
    await expect(page.getByRole('heading', { name: `Connect ${clientName}?` })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/demo@demo\.test/)).toBeVisible();
    await page.getByRole('button', { name: 'Allow' }).click();
    await expect.poll(() => capturedRedirect, { timeout: 15_000 }).toContain('code=');
    await page.unroute(`${REDIRECT}*`);

    const code = new URL(capturedRedirect).searchParams.get('code')!;
    const tokenRes = await page.request.post('/api/oauth/token', {
      form: {
        grant_type: 'authorization_code',
        code,
        client_id: reg.client_id,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      },
    });
    expect(tokenRes.status()).toBe(200);
    const { access_token: token } = (await tokenRes.json()) as { access_token: string };
    expect(token).toBeTruthy();

    const mcpCall = async (tool: string, args: Record<string, unknown>) => {
      const res = await page.request.post('/api/mcp', {
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } },
      });
      return { status: res.status(), body: (await res.json()) as { result?: { content?: { text?: string }[]; isError?: boolean }; error?: unknown } };
    };

    // 3. With AI access OFF on openVault and E2EE on secretVault, neither space leaks via MCP.
    const searchOff = await mcpCall('search_cards', { query: openMarker });
    expect(searchOff.status).toBe(200);
    expect(searchOff.body.result?.content?.[0]?.text ?? '').toContain('Nothing matches');

    const searchSecret = await mcpCall('search_cards', { query: secretMarker });
    expect(searchSecret.status).toBe(200);
    expect(searchSecret.body.result?.content?.[0]?.text ?? '').toContain('Nothing matches');

    const writeOff = await mcpCall('create_note', { vault: openVaultId!, markdown: aiWrittenMarker });
    expect(writeOff.body.result?.isError).toBe(true);

    // 4. Switch openVault to AI "read" via Space settings UI -> search finds openMarker, write still refused, E2EE still hidden.
    await page.goto(`/vault/${encodeURIComponent(openVaultId!)}/privacy`);
    await page.getByLabel(`AI access for ${openVaultName}`).selectOption('read');
    await expect
      .poll(
        async () => {
          const r = await mcpCall('search_cards', { query: openMarker });
          return JSON.stringify(r.body).includes(openMarker);
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    const writeReadOnly = await mcpCall('create_note', { vault: openVaultId!, markdown: aiWrittenMarker });
    expect(writeReadOnly.body.result?.isError).toBe(true);

    const searchSecretStillHidden = await mcpCall('search_cards', { query: secretMarker });
    expect(searchSecretStillHidden.body.result?.content?.[0]?.text ?? '').toContain('Nothing matches');

    // 5. Switch openVault to AI "write" -> create_note succeeds and the note appears in the browser UI.
    await page.getByLabel(`AI access for ${openVaultName}`).selectOption('write');
    await expect
      .poll(
        async () => {
          const r = await mcpCall('create_note', { vault: openVaultId!, markdown: `Written by AI ${aiWrittenMarker}` });
          return !r.body.result?.isError;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    await page.goto(`/journal?vault=${encodeURIComponent(openVaultId!)}`);
    await expect(page.locator('.bubble__lines', { hasText: aiWrittenMarker })).toBeVisible({ timeout: 15_000 });

    // 6. Verify MCP Prompts/Resources respect the same boundaries, check the in-app AI Activity log, then Disconnect and verify 401.
    const promptsRes = await page.request.post('/api/mcp', {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      data: { jsonrpc: '2.0', id: 10, method: 'prompts/list', params: {} },
    });
    expect(promptsRes.status()).toBe(200);
    expect(JSON.stringify(await promptsRes.json())).toContain('daily_briefing');

    const resourcesRes = await page.request.post('/api/mcp', {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      data: { jsonrpc: '2.0', id: 11, method: 'resources/list', params: {} },
    });
    expect(resourcesRes.status()).toBe(200);
    const resourcesText = JSON.stringify(await resourcesRes.json());
    expect(resourcesText).toContain(`notes://vault/${encodeURIComponent(openVaultId!)}`);
    expect(resourcesText).not.toContain(secretVaultName);

    // Verify JSON-RPC rejects explicit null arguments with -32602 rather than silently coercing to {}.
    const nullArgsRes = await page.request.post('/api/mcp', {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      data: { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'list_vaults', arguments: null } },
    });
    expect(nullArgsRes.status()).toBe(200);
    expect(((await nullArgsRes.json()) as { error?: { code?: number } }).error?.code).toBe(-32602);

    await page.goto('/settings/privacy');
    await page.getByRole('link', { name: /^AI apps/ }).click();
    const appRow = page.locator('.row', { hasText: clientName });
    await expect(appRow).toBeVisible({ timeout: 15_000 });
    await appRow.getByRole('button', { name: 'Activity' }).click();
    const activityPanel = page.getByLabel(`Recent activity for ${clientName}`);
    await expect(activityPanel).toContainText(aiWrittenMarker, { timeout: 15_000 });
    // Inline Undo on the AI-created note moves it to Trash directly from the Activity panel.
    const activityRow = activityPanel.locator('.ai-activity__row', { hasText: aiWrittenMarker });
    await activityRow.getByRole('button', { name: 'Undo' }).click();
    await expect(activityRow).toContainText('Undone', { timeout: 15_000 });
    await appRow.getByRole('button', { name: 'Disconnect' }).click();
    await expect(appRow).toHaveCount(0, { timeout: 15_000 });

    // Confirm the undone AI note is no longer visible in the open space.
    await page.goto(`/journal?vault=${encodeURIComponent(openVaultId!)}`);
    await expect(page.locator('.bubble__lines', { hasText: openMarker })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.bubble__lines', { hasText: aiWrittenMarker })).toHaveCount(0);

    const afterRevoke = await page.request.post('/api/mcp', {
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      data: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    expect(afterRevoke.status()).toBe(401);

    guard.assertClean();
  } finally {
    await page.goto('/vaults/spaces').catch(() => undefined);
    const appsRes = await page.request.get('/api/ai/apps').catch(() => null);
    if (appsRes?.ok()) {
      const { apps } = (await appsRes.json()) as { apps: { id: string; name: string }[] };
      for (const app of apps) {
        if (app.name === clientName) {
          await page.request.delete(`/api/ai/apps/${encodeURIComponent(app.id)}`).catch(() => undefined);
        }
      }
    }
    for (const vid of [openVaultId, secretVaultId]) {
      if (!vid) continue;
      await page
        .evaluate(async (id) => {
          await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, vid)
        .catch(() => undefined);
    }
  }
});
