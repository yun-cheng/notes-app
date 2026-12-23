import { createHash, randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

test('privacy & lock boundaries: locked, disguised, and hidden spaces across Notifications/AiActivityFeed, reply lock-clear, /map PhotoViewer, and E2EE Cmd+Shift+L flush', async ({
  page,
}) => {
  test.setTimeout(120_000);
  // MapLibre fetches external vector tiles from OpenFreeMap, which may be unreachable in offline/restricted CI runners.
  const isExternalMapTile = (url: string) => url.includes('openfreemap.org');
  const guard = watchPageErrors(page, {
    allowHttp: (url) => isExternalMapTile(url),
    allowConsole: (text) => text.includes('openfreemap.org'),
  });

  await signInDemo(page, 'demo');
  const since = await latestSeq(page);

  const stamp = Date.now().toString(36);
  const realPinName = `E2E Secret Real ${stamp}`;
  const coverPinName = `Groceries Cover ${stamp}`;
  const hiddenPinName = `E2E Hidden Shared ${stamp}`;
  const e2eeName = `E2E Flush Vault ${stamp}`;
  const clientName = `E2E Privacy AI ${stamp}`;
  const aiNoteMarker = `e2e-ai-secret-${stamp}`;
  const replyTodoMarker = `e2e-reply-lock-${stamp}`;
  const afterLockNote = `e2e-after-lock-${stamp}`;
  const mapPhotoMarker = `e2e-map-photo-${stamp}`;
  const e2eeBase = `e2e-flush-base-${stamp}`;
  const e2eeUnsaved = `flushed-before-lock-${stamp}`;
  const pinCode = '2468';
  const hiddenPin = '3579';
  const e2eePin = '5678';

  let pinVaultId: string | null = null;
  let hiddenVaultId: string | null = null;
  let e2eeVaultId: string | null = null;
  let prevAiSettings: boolean | null = null;

  try {
    // 1. Create a PIN-locked, disguised, shared space (open to AI write so we can test AiActivityFeed lock boundaries).
    await page.goto('/vaults/new');
    await page.getByLabel('Space name').fill(realPinName);
    await page.getByRole('radio', { name: /Screen-Locked/ }).check();
    await page.getByLabel('PIN', { exact: true }).fill(pinCode);
    await page.getByRole('button', { name: 'Create space' }).click();

    await expect
      .poll(
        async () => {
          pinVaultId = await page.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, realPinName);
          return pinVaultId;
        },
        { timeout: 15_000 },
      )
      .toBeTruthy();

    // Configure Disguise cover name, AI access = write, and add Sam so the space appears under Settings -> Notifications.
    await page.evaluate(
      async ({ vid, cover }) => {
        const patch = await fetch(`/api/vaults/${encodeURIComponent(vid)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ai_access: 'write',
            locked_display: { style: 'disguise', name: cover },
          }),
        });
        if (!patch.ok) throw new Error(`patch vault failed: ${patch.status}`);
        const add = await fetch(`/api/vaults/${encodeURIComponent(vid)}/members`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'sam@demo.test', role: 'editor' }),
        });
        if (!add.ok) throw new Error(`add member failed: ${add.status}`);
      },
      { vid: pinVaultId!, cover: coverPinName },
    );

    // Also create a shared HIDDEN PIN-locked space so we verify hidden spaces never leak into
    // OAuth ConnectPage, Settings -> Notifications, or the sidebar while locked.
    await page.goto('/vaults/new');
    await page.getByLabel('Space name').fill(hiddenPinName);
    await page.getByRole('radio', { name: /Screen-Locked/ }).check();
    await page.getByLabel('PIN', { exact: true }).fill(hiddenPin);
    await page.getByRole('button', { name: 'Create space' }).click();

    await expect
      .poll(
        async () => {
          hiddenVaultId = await page.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, hiddenPinName);
          return hiddenVaultId;
        },
        { timeout: 15_000 },
      )
      .toBeTruthy();

    await page.evaluate(
      async ({ vid }) => {
        const patch = await fetch(`/api/vaults/${encodeURIComponent(vid)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ hidden: true }),
        });
        if (!patch.ok) throw new Error(`hide vault failed: ${patch.status}`);
        const add = await fetch(`/api/vaults/${encodeURIComponent(vid)}/members`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'sam@demo.test', role: 'editor' }),
        });
        if (!add.ok) throw new Error(`add member to hidden vault failed: ${add.status}`);
      },
      { vid: hiddenVaultId! },
    );

    // 2. Connect an OAuth/MCP client and create both a card edit and a setting change inside the PIN space.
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
      state: 'privacy-e2e',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    await page.goto(`/oauth/authorize?${authParams.toString()}`);
    await expect(page.getByRole('heading', { name: `Connect ${clientName}?` })).toBeVisible({ timeout: 15_000 });
    // Wait for the spaces list to render `coverPinName` first so negative assertions cannot false-green on an empty list.
    await expect(page.locator('.connect__card')).toContainText(coverPinName);
    await expect(page.locator('.connect__card')).not.toContainText(realPinName);
    await expect(page.locator('.connect__card')).not.toContainText(hiddenPinName);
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

    const mcpCall = async (tool: string, args: Record<string, unknown>) => {
      const res = await page.request.post('/api/mcp', {
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } },
      });
      return { status: res.status(), body: (await res.json()) as { result?: { isError?: boolean } } };
    };

    const aiAppsBefore = await page.request.get('/api/ai/apps');
    expect(aiAppsBefore.status()).toBe(200);
    prevAiSettings = ((await aiAppsBefore.json()) as { settings: boolean }).settings;
    if (!prevAiSettings) {
      const enableRes = await page.request.patch('/api/ai/settings', { data: { settings: true } });
      expect(enableRes.status()).toBe(200);
    }

    const aiCreate = await mcpCall('create_note', { vault: pinVaultId!, markdown: aiNoteMarker });
    expect(aiCreate.status).toBe(200);
    expect(aiCreate.body.result?.isError).not.toBe(true);

    const aiSetting = await mcpCall('set_space_notifications', { vault_id: pinVaultId!, mode: 'replies' });
    expect(aiSetting.status).toBe(200);
    expect(aiSetting.body.result?.isError).not.toBe(true);

    // 3. Reload into Settings -> Notifications (so all PIN spaces start locked) and verify Disguise cover name only,
    //    and verify the locked hidden shared space is completely omitted from both Notifications and the sidebar.
    await page.goto('/settings/notifications');
    await expect(page.getByRole('main').getByText(coverPinName)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('main')).not.toContainText(realPinName);
    await expect(page.getByRole('main')).not.toContainText(hiddenPinName);
    await expect(page.locator('aside')).not.toContainText(realPinName);
    await expect(page.locator('aside')).not.toContainText(hiddenPinName);

    // 4. Verify AiActivityFeed hides locked space setting diffs/Undo and masks the card's disguised space name.
    await page.goto('/settings/privacy');
    await page.getByRole('link', { name: /^AI apps/ }).click();
    const appRow = page.locator('.row', { hasText: clientName });
    await expect(appRow).toBeVisible({ timeout: 15_000 });
    await appRow.getByRole('button', { name: 'Activity' }).click();
    const activityPanel = page.getByLabel(`Recent activity for ${clientName}`);
    await expect(activityPanel).toContainText('Locked entry', { timeout: 15_000 });
    await expect(activityPanel).toContainText(coverPinName);
    await expect(activityPanel).not.toContainText(realPinName);
    await expect(activityPanel).not.toContainText(aiNoteMarker);
    // Prove the API actually recorded a `setting` activity row for `pinVaultId` so our 0-badge UI assertion cannot false-green.
    const rawActivityRes = await page.request.get(`/api/ai/activity?app=${encodeURIComponent(clientName)}`);
    expect(rawActivityRes.status()).toBe(200);
    const rawActivity = (await rawActivityRes.json()) as {
      items: Array<{ kind: string; change?: { vault_id?: string | null } }>;
    };
    expect(rawActivity.items.some((item) => item.kind === 'setting' && item.change?.vault_id === pinVaultId)).toBe(true);

    // Locked space setting diff and its Undo button must be suppressed.
    await expect(activityPanel.locator('.ai-activity__badge--setting')).toHaveCount(0);
    await expect(activityPanel.getByRole('button', { name: 'Undo' })).toHaveCount(0);

    // Disconnect the temporary OAuth client cleanly.
    await appRow.getByRole('button', { name: 'Disconnect' }).click();
    await expect(appRow).toHaveCount(0, { timeout: 15_000 });

    // 5. Unlock the PIN space, seed a due-today todo AND a geotagged photo card in it, then test across-space Reply lock-clear.
    await page.goto(`/journal?vault=${encodeURIComponent(pinVaultId!)}`);
    const pinInput = page.locator('.pin-input');
    await expect(pinInput).toBeVisible({ timeout: 15_000 });
    await pinInput.fill(pinCode);
    await pinInput.press('Enter');
    const composer = page.locator('.composer .ProseMirror').first();
    await expect(composer).toBeVisible({ timeout: 15_000 });

    await composer.click();
    await page.keyboard.type(`TODO ${replyTodoMarker} @today`);
    await page.locator('.composer__send').click();
    await expect(page.getByRole('article').filter({ hasText: replyTodoMarker }).first()).toBeVisible({ timeout: 10_000 });
    await expect(composer).toHaveText('', { timeout: 10_000 });

    // Seed a geotagged photo card in the PIN space (reusing a live unsealed demo photo asset so PhotoViewer renders cleanly).
    const attsRes = await page.request.get('/api/attachments');
    expect(attsRes.status()).toBe(200);
    const attsBody = (await attsRes.json()) as
      | { attachments?: { id: string; mime?: string; sealed?: boolean; trashed_at?: number | null }[] }
      | { id: string; mime?: string; sealed?: boolean; trashed_at?: number | null }[];
    const attList = Array.isArray(attsBody) ? attsBody : (attsBody.attachments ?? []);
    const demoPhotoId =
      attList.find((a) => !a.sealed && !a.trashed_at && a.id.startsWith('demo-photo-'))?.id ??
      attList.find((a) => !a.sealed && !a.trashed_at && a.mime?.startsWith('image/'))?.id;
    expect(demoPhotoId).toBeTruthy();

    await page.evaluate(
      async ({ vid, title, photoId }) => {
        const now = Date.now();
        const payload = JSON.stringify({
          type: 'note',
          title,
          content: {
            type: 'doc',
            content: [
              {
                type: 'photo',
                attrs: {
                  id: photoId,
                  alt: title,
                  facts: { place: { lat: 35.6895, lng: 139.6917 } },
                },
              },
            ],
          },
          tags: [],
          createdAt: now,
        });
        const res = await fetch('/api/sync/push', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            records: [{ id: `e2e-map-card-${now}`, vault_id: vid, updated_at: now, deleted: false, seq: 0, payload }],
          }),
        });
        if (!res.ok) throw new Error(`push photo card failed: ${res.status}`);
      },
      { vid: pinVaultId!, title: mapPhotoMarker, photoId: demoPhotoId! },
    );

    // Navigate via SPA to across-spaces Today (`/journal?status=today`) while the PIN space is still unlocked.
    await page.getByRole('tab', { name: 'More' }).click();
    await page.locator('aside a[href="/journal?status=today"]').click();
    await page.waitForURL((u) => u.searchParams.get('status') === 'today', { timeout: 10_000 });
    await expect(page.getByRole('heading', { name: /Due today/i })).toBeVisible({ timeout: 15_000 });
    const todayTodo = page.getByRole('article').filter({ hasText: replyTodoMarker }).first();
    await expect(todayTodo).toBeVisible({ timeout: 15_000 });

    // Start a reply to the locked-space todo, then hit Control+Shift+L -> reply banner must vanish immediately!
    await todayTodo.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Reply' }).click();
    const replyBanner = page.locator('.composer__reply');
    await expect(replyBanner).toBeVisible();
    await expect(replyBanner).toContainText(replyTodoMarker);

    await page.keyboard.press('Control+Shift+L');
    await expect(replyBanner).toHaveCount(0);
    await expect(page.getByRole('article').filter({ hasText: replyTodoMarker })).toHaveCount(0);

    // Sending a message now must land in Quick notes with NO quoted reply to the locked entry.
    const todayComposer = page.locator('.composer .ProseMirror').first();
    await todayComposer.click();
    await page.keyboard.type(afterLockNote);
    await page.keyboard.press('Enter');
    const sentBubble = page.getByRole('article').filter({ hasText: afterLockNote }).first();
    await expect(sentBubble).toBeVisible({ timeout: 10_000 });
    await expect(sentBubble.locator('.bubble__reply')).toHaveCount(0);

    // 6. Test /map?across=1&show=photos PhotoViewer immediately closes on Control+Shift+L.
    //    Re-unlock the PIN space via SPA navigation so we keep in-memory lock state.
    await page.getByRole('tab', { name: /Spaces/i }).click();
    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(pinVaultId!)}"]`).click();
    await expect(pinInput).toBeVisible({ timeout: 10_000 });
    await pinInput.fill(pinCode);
    await pinInput.press('Enter');
    await expect(page.getByRole('article').filter({ hasText: mapPhotoMarker }).first()).toBeVisible({ timeout: 15_000 });

    // Open across-spaces Map via SPA sidebar navigation (`More` tab -> Map).
    await page.getByRole('tab', { name: /More/i }).click();
    await page.locator('aside a[href^="/map"]').first().click();
    await page.waitForURL((u) => u.pathname === '/map', { timeout: 10_000 });
    await page.getByRole('button', { name: 'Entries or photos' }).click();
    await page.getByRole('menuitemradio', { name: 'Photos', exact: true }).click();
    // Filter map to our unique locked photo card and target it by its exact accessible name so filtering cannot race the click.
    await page.getByRole('button', { name: 'Search the map' }).click();
    await page.getByRole('searchbox').fill(mapPhotoMarker);
    await expect(page.locator('.map-photos .photo-tile__open')).toHaveCount(1, { timeout: 15_000 });
    const photoTile = page.getByRole('button', { name: `Photo in ${mapPhotoMarker}` });
    await expect(photoTile).toBeVisible({ timeout: 15_000 });
    await photoTile.click();
    const viewerClose = page.locator('.viewer__close');
    await expect(viewerClose).toBeVisible();

    await page.keyboard.press('Control+Shift+L');
    await expect(viewerClose).toHaveCount(0);
    await expect(page.locator('.map-photos .photo-tile__open')).toHaveCount(0);

    // 7. Create an E2EE space, edit a note in EntrySheet, and press Control+Shift+L inside the 300ms debounce window:
    //    must flush encrypted keystrokes with zero error toast and immediately lock EntrySheet.
    await page.goto('/vaults/new');
    await page.getByLabel('Space name').fill(e2eeName);
    await page.getByRole('radio', { name: /End-to-End Encrypted/ }).check();
    await page.getByLabel('PIN', { exact: true }).fill(e2eePin);
    await page.getByRole('button', { name: 'Create space' }).click();

    const recoveryDialog = page.getByRole('alertdialog', { name: 'Your recovery key' });
    await expect(recoveryDialog).toBeVisible({ timeout: 15_000 });
    await recoveryDialog.getByLabel("I've saved my recovery key").check();
    await recoveryDialog.getByRole('button', { name: 'Done' }).click();

    await expect
      .poll(
        async () => {
          e2eeVaultId = await page.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, e2eeName);
          return e2eeVaultId;
        },
        { timeout: 15_000 },
      )
      .toBeTruthy();

    await page.getByRole('tab', { name: /Spaces/i }).click();
    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(e2eeVaultId!)}"]`).click();
    const e2eeComposer = page.locator('.composer .ProseMirror').first();
    await expect(e2eeComposer).toBeVisible({ timeout: 15_000 });
    await e2eeComposer.click();
    await page.keyboard.type(e2eeBase);
    await page.keyboard.press('Enter');
    const e2eeBubble = page.getByRole('article').filter({ hasText: e2eeBase }).first();
    await expect(e2eeBubble).toBeVisible({ timeout: 10_000 });

    await e2eeBubble.dblclick();
    const sheet = page.getByRole('dialog');
    await expect(sheet).toBeVisible({ timeout: 10_000 });
    const sheetEditor = sheet.locator('.ProseMirror').first();
    await sheetEditor.click();
    await page.keyboard.press('End');
    await page.keyboard.type(` ${e2eeUnsaved}`);
    // Trigger global lock IMMEDIATELY (inside the 300ms Editor debounce window).
    await page.keyboard.press('Control+Shift+L');

    // Sheet must lock immediately without popping a "Something couldn't be saved" error toast.
    await expect(sheet.locator('.pin-input')).toBeVisible({ timeout: 10_000 });
    await expect(sheet).not.toContainText(e2eeUnsaved);
    await expect(page.locator('.toast', { hasText: "Something couldn't be saved" })).toHaveCount(0);

    // Unlock right inside the locked EntrySheet and confirm the keystrokes were flushed and encrypted before key wipe!
    await sheet.locator('.pin-input').fill(e2eePin);
    await sheet.locator('.pin-input').press('Enter');
    await expect(sheet.locator('.ProseMirror').first()).toContainText(e2eeUnsaved, { timeout: 15_000 });

    guard.assertClean();
  } finally {
    await page.unroute(`${REDIRECT}*`).catch(() => undefined);
    await page.goto('/vaults/spaces').catch(() => undefined);
    await cleanupDemoCardsContaining(page, afterLockNote, since).catch(() => undefined);
    if (prevAiSettings === false) {
      await page.request.patch('/api/ai/settings', { data: { settings: false } }).catch(() => undefined);
    }
    // Look up grants by app name so we revoke by `oauth_grants.id` (not `oauth_clients.id`) even on partial failure.
    const appsRes = await page.request.get('/api/ai/apps').catch(() => null);
    if (appsRes?.ok()) {
      const { apps } = (await appsRes.json()) as { apps: { id: string; name: string }[] };
      for (const app of apps) {
        if (app.name === clientName) {
          await page.request.delete(`/api/ai/apps/${encodeURIComponent(app.id)}`).catch(() => undefined);
        }
      }
    }
    // Look up vaults by both tracked ID and name so any space created before `expect.poll` resolved is still cleaned up.
    const targetVaultIds = new Set<string>(
      ([pinVaultId, hiddenVaultId, e2eeVaultId] as Array<string | null>).filter((v): v is string => !!v),
    );
    const targetVaultNames = new Set([realPinName, hiddenPinName, e2eeName]);
    const meRes = await page.request.get('/api/me').catch(() => null);
    if (meRes?.ok()) {
      const { vaults } = (await meRes.json()) as { vaults: { id: string; name: string }[] };
      for (const v of vaults) {
        if (targetVaultNames.has(v.name)) targetVaultIds.add(v.id);
      }
    }
    for (const vid of targetVaultIds) {
      await page.request.delete(`/api/vaults/${encodeURIComponent(vid)}`).catch(() => undefined);
    }
  }
});
