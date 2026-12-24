import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Route } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_PHOTO_PATH = resolve(__dirname, '../scripts/demoPhotos/coast-lighthouse.jpg');

async function openRoute(page: Page, path: string) {
  await page
    .waitForFunction(() => !(window.history.state as { usr?: { overlay?: unknown } } | null)?.usr?.overlay, null, { timeout: 2_000 })
    .catch(() => {});
  await page.goto(path);
  await expect(page.locator('.boot')).toHaveCount(0);
  await expect(page.locator('.page__head').first()).toBeVisible({ timeout: 15_000 });
}

test('integrations: Notion & Google Calendar / .ics dialogs enforce error states, locked-space guard, 409 revocation, and unlink', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const page = await ctx.newPage();

  // Intentional mocked error responses (400 bad token, 409 revoked token, 502 bad ICS URL) are verified explicitly.
  const isExpectedIntegrationError = (url: string, status: number) =>
    (status === 400 && url.includes('/api/integrations/notion/connect')) ||
    (status === 409 && (url.includes('/api/integrations/notion/') || url.includes('/api/integrations/google-calendar/'))) ||
    (status === 502 && url.includes('/api/integrations/ics/fetch'));
  const guard = watchPageErrors(page, {
    allowHttp: isExpectedIntegrationError,
    allowConsole: (text) => /\b(400|409|502)\b/.test(text),
  });

  const stamp = Date.now().toString(36);
  const lockedSpaceName = `E2E Int Locked ${stamp}`;
  const targetSpaceName = `E2E Int Target ${stamp}`;
  const notionPageTitle = `Notion Roadmap ${stamp}`;
  const notionBodyText = `notion-synced-body-${stamp}`;
  const icsEventTitle = `ICS Standup ${stamp}`;
  const gcalEventTitle = `GCal Review ${stamp}`;
  const icsFileEventTitle = `ICS Local File ${stamp}`;

  let lockedVaultId: string | null = null;
  let targetVaultId: string | null = null;
  let notionConnected = false;
  let notionRevokeNext = false;
  let gcalConnected = true;
  let gcalRevokeNext = false;
  let icsFailNext = true;

  const sampleIcs = (summary: string, uid: string) =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Notes E2E//EN',
      `X-WR-CALNAME:E2E Cal ${stamp}`,
      'BEGIN:VEVENT',
      `UID:${uid}`,
      'DTSTART;VALUE=DATE:20261224',
      'DTEND;VALUE=DATE:20261225',
      `SUMMARY:${summary}`,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

  const routeHandler = async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const method = req.method();

    if (path === '/api/integrations/notion/status') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ connected: notionConnected, workspaceName: notionConnected ? 'Demo Workspace' : null, oauthEnabled: false }),
      });
    }
    if (path === '/api/integrations/notion/connect' && method === 'POST') {
      const body = (req.postDataJSON?.() ?? {}) as { token?: string };
      if (body.token === 'ntn_invalid_token_123') {
        return route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Notion rejected that token. Check that it is active and copied in full.' }),
        });
      }
      notionConnected = true;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ connected: true, workspaceName: 'Demo Workspace' }),
      });
    }
    if (path === '/api/integrations/notion/search') {
      if (notionRevokeNext) {
        notionRevokeNext = false;
        notionConnected = false;
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Notion token was revoked. Please reconnect.' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            {
              id: `notion-page-${stamp}`,
              type: 'page',
              title: notionPageTitle,
              url: `https://www.notion.so/notion-page-${stamp}`,
              icon: '📄',
              editedAt: Date.now(),
            },
          ],
        }),
      });
    }
    if (path === '/api/integrations/notion/pull' && method === 'POST') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          pages: [
            {
              id: `notion-page-${stamp}`,
              title: notionPageTitle,
              url: `https://www.notion.so/notion-page-${stamp}`,
              createdAt: Date.now() - 10_000,
              editedAt: Date.now(),
              tags: ['roadmap'],
              blocks: [
                {
                  id: `blk-${stamp}`,
                  type: 'paragraph',
                  paragraph: { rich_text: [{ type: 'text', plain_text: notionBodyText }] },
                },
              ],
            },
          ],
          hasMore: false,
          nextCursor: null,
        }),
      });
    }
    if (path === '/api/integrations/notion' && method === 'DELETE') {
      notionConnected = false;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    }

    if (path === '/api/integrations/google-calendar/status') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          configured: true,
          connected: gcalConnected,
          email: gcalConnected ? 'demo@demo.test' : null,
          hasLinks: false,
        }),
      });
    }
    if (path === '/api/integrations/google-calendar/calendars') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          calendars: [
            { id: `gcal-${stamp}`, summary: `Work Cal ${stamp}`, primary: true, backgroundColor: null, timeZone: 'UTC', accessRole: 'owner' },
          ],
        }),
      });
    }
    if (path === '/api/integrations/google-calendar/pull' && method === 'POST') {
      if (gcalRevokeNext) {
        gcalRevokeNext = false;
        gcalConnected = false;
        return route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Google Calendar authorization expired.' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          events: [
            {
              id: `gcal-ev-${stamp}`,
              uid: `gcal-ev-${stamp}`,
              summary: gcalEventTitle,
              description: 'Quarterly roadmap sync',
              location: null,
              htmlLink: null,
              startDate: '2026-12-25',
              startTime: '10:00',
              endDate: '2026-12-25',
              endTime: '11:00',
              allDay: false,
              cancelled: false,
              createdAt: Date.now() - 10_000,
              updatedAt: Date.now(),
            },
          ],
          nextPageToken: null,
          truncated: false,
        }),
      });
    }
    if (path === '/api/integrations/google-calendar' && method === 'DELETE') {
      gcalConnected = false;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    }
    if (path === '/api/integrations/ics/fetch' && method === 'POST') {
      if (icsFailNext) {
        icsFailNext = false;
        return route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Could not reach calendar feed URL.' }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ics: sampleIcs(icsEventTitle, `ics-url-${stamp}`) }),
      });
    }
    return route.fallback();
  };

  await page.route('**/api/integrations/**', routeHandler);

  try {
    await signInDemo(page, 'demo');

    // Create one unlocked target space and one PIN-locked space so we can verify locked-space guards.
    const targetRes = await page.request.post('/api/vaults', { data: { name: targetSpaceName } });
    expect(targetRes.ok()).toBe(true);
    targetVaultId = ((await targetRes.json()) as { id: string }).id;

    await openRoute(page, '/vaults/new');
    await page.getByLabel('Space name').fill(lockedSpaceName);
    await page.getByRole('radio', { name: /Screen-Locked/ }).check();
    await page.getByLabel('PIN', { exact: true }).fill('4321');
    await page.getByRole('button', { name: 'Create space' }).click();
    await expect(page.getByText(`Created “${lockedSpaceName}”`)).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(
        async () => {
          lockedVaultId = await page.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, lockedSpaceName);
          return lockedVaultId;
        },
        { timeout: 15_000 },
      )
      .toBeTruthy();

    // ── Part A: Notion dialog (invalid token -> connect -> sync into unlocked space -> lock space -> locked guard -> unlink -> 409 revoke -> disconnect) ──
    // Navigate via SPA (not page.goto) so the newly created PIN space remains unlocked in memory until we explicitly lock it.
    await page.locator('aside a[href="/settings"]').click();
    await page.locator('a[href="/settings/data"]').click();
    await page.getByRole('button', { name: /^Notion/i }).click();
    const notionDialog = page.getByRole('dialog', { name: 'Connect Notion' });
    await expect(notionDialog).toBeVisible();
    await assertLayoutInvariants(page, 'NotionConnect desktop light', { expectDark: false });

    // Invalid token surfaces error toast and keeps disconnected form open.
    const tokenInput = notionDialog.getByLabel('Notion integration token');
    await tokenInput.fill('ntn_invalid_token_123');
    await notionDialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.locator('.toast')).toContainText('Notion rejected that token.', { timeout: 10_000 });
    await expect(tokenInput).toBeVisible();

    // Valid token connects, displays workspace name, and lists shared pages.
    await tokenInput.fill('ntn_valid_e2e_token_999');
    await notionDialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(notionDialog).toContainText('Demo Workspace', { timeout: 10_000 });
    await expect(notionDialog).toContainText(notionPageTitle, { timeout: 10_000 });

    // Sync page into our still-unlocked PIN space (verifying real 1 added with 0 skipped), then lock it with Ctrl+Shift+L and verify the locked-space guard!
    await notionDialog.locator('select').selectOption(lockedVaultId!);
    const pageRow = notionDialog.locator('.row', { hasText: notionPageTitle });
    await pageRow.getByRole('button', { name: 'Sync', exact: true }).click();
    await expect(page.locator('.toast')).toContainText(`Synced Notion “${notionPageTitle}” (1 added)`, { timeout: 15_000 });
    await expect(notionDialog.getByText('Synced from Notion')).toBeVisible({ timeout: 15_000 });

    await page.keyboard.press('Control+Shift+L');
    // Re-syncing a source linked to a locked space must refuse with the unlock prompt (never bypass into a new space).
    const linkedNotionRow = notionDialog.locator('.row', { hasText: notionPageTitle }).first();
    await linkedNotionRow.getByRole('button', { name: 'Sync now' }).click();
    await expect(page.locator('.toast')).toContainText(/Unlock .* before syncing Notion updates into it/, { timeout: 10_000 });

    // Unlink source -> removes from Synced from Notion cleanly.
    await notionDialog.getByRole('button', { name: `Unlink ${notionPageTitle}` }).click();
    await expect(notionDialog.getByText('Synced from Notion')).toHaveCount(0, { timeout: 10_000 });

    // 409 revocation on search flips UI cleanly back to disconnected token prompt.
    notionRevokeNext = true;
    await notionDialog.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(notionDialog.getByLabel('Notion integration token')).toBeVisible({ timeout: 10_000 });

    // Reconnect and verify explicit Disconnect button.
    await notionDialog.getByLabel('Notion integration token').fill('ntn_valid_e2e_token_999');
    await notionDialog.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(notionDialog).toContainText('Demo Workspace', { timeout: 10_000 });
    await notionDialog.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(notionDialog.getByLabel('Notion integration token')).toBeVisible({ timeout: 10_000 });
    await notionDialog.getByRole('button', { name: 'Close' }).click();
    await expect(notionDialog).toHaveCount(0);

    // ── Part B: Google Calendar & .ics dialog (writableVaults excludes locked space, .ics file errors + import, URL error + subscribe/unlink, GCal 409 revocation + unlink) ──
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.getByRole('button', { name: /Google Calendar/i }).click();
    const calDialog = page.getByRole('dialog', { name: 'Google Calendar & .ics sync' });
    await expect(calDialog).toBeVisible({ timeout: 10_000 });
    await expect(calDialog).toContainText(`Work Cal ${stamp}`, { timeout: 10_000 });
    await assertLayoutInvariants(page, 'CalendarConnect phone dark', { expectDark: true });

    // Destination space <select> must exclude the locked space!
    const calSpaceSelect = calDialog.locator('select');
    const optionTexts = await calSpaceSelect.locator('option').allInnerTexts();
    expect(optionTexts).toContain(targetSpaceName);
    expect(optionTexts).not.toContain(lockedSpaceName);
    await calSpaceSelect.selectOption(targetVaultId!);

    // Sync Google Calendar into targetSpace -> adds to Synced calendars -> verify 409 revocation flips back to disconnected.
    await calDialog.getByRole('button', { name: 'Sync calendar' }).click();
    await expect(calDialog.getByText('Synced calendars across your devices')).toBeVisible({ timeout: 15_000 });

    gcalRevokeNext = true;
    await calDialog.getByRole('button', { name: 'Sync', exact: true }).first().click();
    await expect(calDialog.locator('.form-error')).toContainText('Google Calendar authorization expired.', { timeout: 10_000 });
    await expect(calDialog.getByRole('button', { name: 'Connect Google Calendar' })).toBeVisible();

    // Unlink Google Calendar source.
    await calDialog.getByRole('button', { name: 'Unlink', exact: true }).click();
    await expect(calDialog.getByText('Synced calendars across your devices')).toHaveCount(0, { timeout: 10_000 });

    // Switch to .ics Feed or File tab: verify invalid local .ics error, valid local .ics import, URL error, and valid URL subscribe + unlink.
    await calDialog.getByRole('button', { name: '.ics Feed or File' }).click();
    const icsFileInput = calDialog.locator('input[type="file"][accept*=".ics"]');
    await icsFileInput.setInputFiles({
      name: 'empty.ics',
      mimeType: 'text/calendar',
      buffer: Buffer.from('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n', 'utf-8'),
    });
    await expect(calDialog.locator('.form-error')).toContainText('No calendar events were found in that .ics file.', { timeout: 10_000 });

    await icsFileInput.setInputFiles({
      name: `local-${stamp}.ics`,
      mimeType: 'text/calendar',
      buffer: Buffer.from(sampleIcs(icsFileEventTitle, `ics-file-${stamp}`), 'utf-8'),
    });
    await expect(page.locator('.toast')).toContainText(/Imported 1 added/, { timeout: 15_000 });

    // .ics URL subscription: first fails with 502 (shows .form-error and preserves URL), second succeeds and adds link.
    const urlInput = calDialog.getByPlaceholder('https://… or webcal://…');
    await urlInput.fill(`https://calendar.example.test/${stamp}.ics`);
    await calDialog.getByPlaceholder('Work holidays').fill(`Team ICS ${stamp}`);
    await calDialog.getByRole('button', { name: 'Subscribe & sync' }).click();
    await expect(calDialog.locator('.form-error')).toContainText('Could not reach calendar feed URL.', { timeout: 10_000 });
    await expect(urlInput).toHaveValue(`https://calendar.example.test/${stamp}.ics`);

    await calDialog.getByRole('button', { name: 'Subscribe & sync' }).click();
    await expect(calDialog.getByText('Synced calendars across your devices')).toBeVisible({ timeout: 15_000 });
    await expect(calDialog).toContainText(`Team ICS ${stamp}`);
    await calDialog.getByRole('button', { name: 'Unlink', exact: true }).click();
    await expect(calDialog.getByText('Synced calendars across your devices')).toHaveCount(0, { timeout: 10_000 });

    await calDialog.getByRole('button', { name: 'Close' }).click();
    await expect(calDialog).toHaveCount(0);

    // Confirm synced calendar entries landed in targetSpaceName and the synced Notion page body landed in lockedSpaceName!
    await openRoute(page, `/journal?vault=${encodeURIComponent(targetVaultId!)}`);
    await expect(page.getByRole('article').filter({ hasText: icsFileEventTitle }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('article').filter({ hasText: gcalEventTitle }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('article').filter({ hasText: icsEventTitle }).first()).toBeVisible({ timeout: 15_000 });

    await openRoute(page, `/journal?vault=${encodeURIComponent(lockedVaultId!)}`);
    await page.getByLabel('PIN', { exact: true }).fill('4321');
    await page.getByRole('button', { name: 'Unlock' }).click();
    await expect(page.getByRole('article').filter({ hasText: notionBodyText }).first()).toBeVisible({ timeout: 15_000 });

    guard.assertClean();
  } finally {
    await page.unroute('**/api/integrations/**', routeHandler).catch(() => undefined);
    await page.goto('/settings').catch(() => undefined);
    // Clean up any integration_synced_links persisted to D1 if the test failed before clicking Unlink.
    for (const provider of ['notion', 'google_calendar', 'ics'] as const) {
      const linksRes = await page.request.get(`/api/integrations/${provider}/links`).catch(() => null);
      if (!linksRes?.ok()) continue;
      const body = (await linksRes.json().catch(() => ({}))) as {
        links?: { sourceId: string; vaultId: string; title: string; deleted: boolean }[];
      };
      for (const link of body.links ?? []) {
        if (link.deleted) continue;
        if (
          link.sourceId.includes(stamp) ||
          link.title.includes(stamp) ||
          link.vaultId === lockedVaultId ||
          link.vaultId === targetVaultId
        ) {
          await page.request
            .delete(`/api/integrations/${provider}/links/${encodeURIComponent(link.sourceId)}`)
            .catch(() => undefined);
        }
      }
    }
    for (const vid of [lockedVaultId, targetVaultId]) {
      if (!vid) continue;
      await page.request.delete(`/api/vaults/${encodeURIComponent(vid)}`).catch(() => undefined);
    }
    await ctx.close().catch(() => undefined);
  }
});

test('privacy: encrypted vaults block server Photo Vision/OCR & semantic search, and Share photo locations enforces role/encryption rules', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const demoCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const samCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  const stamp = Date.now().toString(36);
  const encVaultName = `E2E Enc Photo Priv ${stamp}`;
  const stdVaultName = `E2E Std Photo Priv ${stamp}`;
  const encCaption = `e2e-enc-vision-${stamp}`;
  let encVaultId: string | null = null;
  let stdVaultId: string | null = null;

  // Seed one non-encrypted photo embedding so store.getEmbeddings().size > 0 (making the positive control and
  // negative encrypted-space privacy assertion genuine rather than vacuously true).
  const seedEmbedding = Buffer.from(new Int8Array([120, 40, 10, 5]).buffer).toString('base64');
  const seedVisionVersion = `e2e-${stamp}`;
  const seedVisionUpdatedAt = Date.now();
  const visionAnalyzeCalls: string[] = [];
  const visionEmbedCalls: string[] = [];
  const handleVisionRoute = async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname === '/api/photo-vision' && req.method() === 'GET') {
      if (url.searchParams.get('version') === seedVisionVersion) {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ unchanged: true, version: seedVisionVersion }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          items: [
            {
              photo_id: `e2e-vision-seed-${stamp}`,
              vault_id: 'vault-u-demo',
              summary: 'Coastal lighthouse at sunset',
              labels: ['lighthouse', 'coast'],
              ocr: '',
              embedding: seedEmbedding,
              updated_at: seedVisionUpdatedAt,
            },
          ],
          count: 1,
          version: seedVisionVersion,
        }),
      });
    }
    if (url.pathname === '/api/photo-vision/embed' && req.method() === 'POST') {
      visionEmbedCalls.push(req.postData() ?? '');
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ embedding: seedEmbedding }) });
    }
    if (url.pathname.startsWith('/api/photo-vision/') && req.method() === 'POST') {
      visionAnalyzeCalls.push(url.pathname + url.search);
      const photoId = decodeURIComponent(url.pathname.slice('/api/photo-vision/'.length));
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          photo_id: photoId,
          vault_id: url.searchParams.get('vault') ?? '',
          summary: 'Mocked vision summary',
          labels: ['photo'],
          ocr: '',
          embedding: seedEmbedding,
          updated_at: Date.now(),
        }),
      });
    }
    return route.fallback();
  };
  const handleAttachmentRoute = async (route: Route) => {
    const req = route.request();
    const match = /^\/api\/attachments\/([^/]+)$/.exec(new URL(req.url()).pathname);
    if (!match || req.method() !== 'PUT') return route.fallback();
    return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: match[1] }) });
  };
  const visionRouteRe = /\/api\/photo-vision(\/|\?|$)/;
  await demoPage.route(visionRouteRe, handleVisionRoute);
  await demoPage.route('**/api/attachments/*', handleAttachmentRoute);

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');

    // 1. Create a standard shared space first and verify:
    //    - "Photo search & OCR" is exposed and toggling Off persists,
    //    - "Share photo locations" gives owner an interactive toggle while non-admin member (Sam, mobile dark)
    //      sees a read-only note that updates when owner enables sharing.
    //    Checking this before creating the E2EE space avoids a full-page reload wiping the E2EE key from memory.
    const stdRes = await demoPage.request.post('/api/vaults', { data: { name: stdVaultName } });
    expect(stdRes.ok()).toBe(true);
    stdVaultId = ((await stdRes.json()) as { id: string }).id;
    const shareStdRes = await demoPage.request.post(`/api/vaults/${encodeURIComponent(stdVaultId!)}/members`, {
      data: { email: 'sam@demo.test', role: 'editor' },
    });
    expect(shareStdRes.ok(), `failed adding Sam to standard space: ${shareStdRes.status()}`).toBe(true);

    await openRoute(demoPage, `/vault/${encodeURIComponent(stdVaultId!)}/privacy`);
    const ocrToggle = demoPage.getByLabel('Photo search & OCR');
    await expect(ocrToggle).toBeVisible({ timeout: 15_000 });
    await expect(ocrToggle).toBeChecked();
    await ocrToggle.click();
    await expect(ocrToggle).not.toBeChecked();
    await expect(demoPage.locator('.toast')).toContainText(/Photo search & OCR turned off/, { timeout: 10_000 });

    // Non-admin member (Sam, mobile dark) on shared standard space sees read-only note instead of toggle.
    await openRoute(samPage, `/vault/${encodeURIComponent(stdVaultId!)}/general`);
    await expect(samPage.getByText('Only whoever added a photo sees where it was taken.')).toBeVisible({ timeout: 15_000 });
    await expect(samPage.getByLabel('Share photo locations')).toHaveCount(0);
    await assertLayoutInvariants(samPage, 'shared space General settings phone dark', { expectDark: true });

    // Owner enables Share photo locations on shared standard space -> Sam sees updated read-only note after reload.
    await openRoute(demoPage, `/vault/${encodeURIComponent(stdVaultId!)}/general`);
    const stdSharePlaces = demoPage.getByLabel('Share photo locations');
    await expect(stdSharePlaces).toBeVisible({ timeout: 15_000 });
    await expect(stdSharePlaces).not.toBeChecked();
    await stdSharePlaces.click();
    await expect(stdSharePlaces).toBeChecked();
    await expect(demoPage.locator('.toast')).toContainText('Photo locations shared in this space', { timeout: 10_000 });
    await expect(demoPage.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });

    await samPage.reload();
    await expect(samPage.locator('.boot')).toHaveCount(0);
    await expect(samPage.getByText('Everyone here sees where photos were taken.')).toBeVisible({ timeout: 15_000 });

    // 2. Create an End-to-End Encrypted space (remains unlocked in memory across SPA navigation).
    await openRoute(demoPage, '/vaults/new');
    await demoPage.getByLabel('Space name').fill(encVaultName);
    await demoPage.getByRole('radio', { name: /End-to-End Encrypted/ }).check();
    await demoPage.getByLabel('PIN', { exact: true }).fill('7474');
    const createEncBtn = demoPage.getByRole('button', { name: 'Create space' });
    await expect(createEncBtn).toBeEnabled();
    await createEncBtn.click();
    const recoveryDialog = demoPage.getByRole('alertdialog', { name: 'Your recovery key' });
    await expect(recoveryDialog).toBeVisible({ timeout: 15_000 });
    await recoveryDialog.getByLabel("I've saved my recovery key").check();
    await recoveryDialog.getByRole('button', { name: 'Done' }).click();
    await expect(recoveryDialog).toHaveCount(0);

    await expect
      .poll(
        async () => {
          encVaultId = await demoPage.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, encVaultName);
          return encVaultId;
        },
        { timeout: 15_000 },
      )
      .toBeTruthy();

    // Encrypted space must hide both "Photo search & OCR" and "Cloud translation".
    await demoPage.locator(`aside a[href="/journal?vault=${encodeURIComponent(encVaultId!)}"]`).click();
    await demoPage.getByRole('button', { name: `More in ${encVaultName}` }).click();
    await demoPage.getByRole('menuitemradio', { name: 'Space settings' }).click();
    await demoPage.getByRole('link', { name: /Privacy & AI/ }).click();
    await expect(demoPage.locator('.access-note', { hasText: /End-to-end encrypted/i })).toBeVisible({ timeout: 15_000 });
    await expect(demoPage.getByLabel('Photo search & OCR')).toHaveCount(0);
    await expect(demoPage.getByLabel('Cloud translation')).toHaveCount(0);

    // 3. Share the encrypted space with Sam as editor -> verify SharePlacesField rules on both Owner and non-admin member!
    const shareRes = await demoPage.request.post(`/api/vaults/${encodeURIComponent(encVaultId!)}/members`, {
      data: { email: 'sam@demo.test', role: 'editor' },
    });
    expect(shareRes.ok(), `failed adding Sam to encrypted space: ${shareRes.status()}`).toBe(true);
    // Trigger an immediate sync pull so local vault metadata reflects members > 1 without reloading (keeping E2EE unlocked).
    await demoPage.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(demoPage.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });

    // Owner opens General settings on the shared encrypted space (via SPA Back -> General to stay unlocked)
    // and verifies the encrypted EXIF-stripping notice is shown when Share photo locations is off.
    await demoPage.getByRole('button', { name: 'Back' }).click();
    await demoPage.getByRole('link', { name: /General/ }).click();
    const sharePlacesToggle = demoPage.getByLabel('Share photo locations');
    await expect(sharePlacesToggle).toBeVisible({ timeout: 15_000 });
    await expect(sharePlacesToggle).not.toBeChecked();
    await expect(
      demoPage.getByText(/In this encrypted space it’s taken out of photos as they’re added/),
    ).toBeVisible();

    // Ungranted non-admin member (Sam, mobile dark) opening the encrypted space's settings sees the E2EE PIN onboarding gate.
    await openRoute(samPage, `/vault/${encodeURIComponent(encVaultId!)}/general`);
    await expect(samPage.getByText(`Set your own PIN to see ${encVaultName}`)).toBeVisible({ timeout: 15_000 });
    await expect(samPage.getByLabel('Share photo locations')).toHaveCount(0);
    await assertLayoutInvariants(samPage, 'encrypted shared space onboarding phone dark', { expectDark: true });

    // 4. Enable global "Search inside photos" in Appearance (via SPA link so E2EE key stays unlocked),
    //    upload a photo into the unlocked E2EE space, and verify ZERO /api/photo-vision calls fire for the encrypted vault!
    await demoPage.locator('aside a[href="/settings"]').click();
    await demoPage.getByRole('link', { name: /Appearance/ }).click();
    const searchInsidePhotos = demoPage.getByLabel('Search inside photos');
    await expect(searchInsidePhotos).toBeVisible({ timeout: 15_000 });
    if (!(await searchInsidePhotos.isChecked())) {
      await searchInsidePhotos.click();
      await expect(searchInsidePhotos).toBeChecked();
    }

    // 4a. Positive control: with Search inside photos ON and embeddings loaded, searching an OCR-enabled standard
    //     space (Personal) MUST call POST /api/photo-vision/embed (proving the negative E2EE assertion below is non-vacuous).
    visionEmbedCalls.length = 0;
    await demoPage.locator('aside a[href="/journal?vault=vault-u-demo"]').click();
    await demoPage.getByRole('button', { name: /Layout:/ }).click();
    await demoPage.getByRole('menuitemradio', { name: 'Photos' }).click();
    await demoPage.getByRole('button', { name: 'Search photos, people, things, or text' }).click();
    const stdPhotoSearch = demoPage.getByRole('searchbox');
    await expect(stdPhotoSearch).toBeVisible();
    await stdPhotoSearch.fill(`coastal ${stamp}`);
    await expect
      .poll(() => visionEmbedCalls.some((b) => b.includes(`coastal ${stamp}`)), {
        timeout: 10_000,
        message: 'positive control: searching an OCR-enabled standard space should call /api/photo-vision/embed',
      })
      .toBe(true);

    // 4b. Upload a photo into the unlocked E2EE space and switch to Photos layout -> searching inside the encrypted
    //     space must NEVER call /api/photo-vision/embed (even well past the 260ms debounce) or /api/photo-vision/:id!
    await demoPage.locator(`aside a[href="/journal?vault=${encodeURIComponent(encVaultId!)}"]`).click();
    await expect(demoPage.locator('.ProseMirror').first()).toBeVisible({ timeout: 15_000 });
    await demoPage.locator('.composer input[type="file"][accept*="image"]').first().setInputFiles(DEMO_PHOTO_PATH);
    const sendSheet = demoPage.getByRole('dialog', { name: 'Send photo' });
    await expect(sendSheet).toBeVisible({ timeout: 15_000 });
    await sendSheet.locator('.media-send__caption').fill(encCaption);
    await sendSheet.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(sendSheet).toHaveCount(0, { timeout: 15_000 });
    await expect(demoPage.getByRole('article').filter({ hasText: encCaption })).toBeVisible({ timeout: 15_000 });
    await expect(demoPage.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });

    visionEmbedCalls.length = 0;
    await demoPage.getByRole('button', { name: /Layout:/ }).click();
    await demoPage.getByRole('menuitemradio', { name: 'Photos' }).click();
    await expect(demoPage.getByRole('button', { name: `Photo in ${encCaption}` })).toBeVisible({ timeout: 15_000 });
    await demoPage.getByRole('button', { name: 'Search photos, people, things, or text' }).click();
    const photoSearchBox = demoPage.getByRole('searchbox');
    await expect(photoSearchBox).toBeVisible();
    await photoSearchBox.fill(`lighthouse ${stamp}`);
    // Wait for local filter to settle AND wait past the 260ms semantic-search debounce before asserting zero embed calls.
    await expect(demoPage.getByRole('button', { name: `Photo in ${encCaption}` })).toHaveCount(0, { timeout: 10_000 });
    await demoPage.evaluate(() => new Promise((resolve) => setTimeout(resolve, 500)));
    await expect(demoPage.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 10_000 });

    expect(
      visionAnalyzeCalls.filter((u) => u.includes(encVaultId!)),
      'encrypted space photos must never be sent to server /api/photo-vision/:id',
    ).toEqual([]);
    expect(
      visionEmbedCalls.filter((b) => b.includes(`lighthouse ${stamp}`)),
      'searching inside an encrypted space must never send search query to /api/photo-vision/embed',
    ).toEqual([]);

    // Restore global Search inside photos back to default (Off).
    await demoPage.locator('aside a[href="/settings"]').click();
    await demoPage.getByRole('link', { name: /Appearance/ }).click();
    if (await demoPage.getByLabel('Search inside photos').isChecked()) {
      await demoPage.getByLabel('Search inside photos').click();
    }

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    await samPage.goto('/settings').catch(() => undefined);
    await demoPage.goto('/settings').catch(() => undefined);
    await demoPage.unroute(visionRouteRe, handleVisionRoute).catch(() => undefined);
    await demoPage.unroute('**/api/attachments/*', handleAttachmentRoute).catch(() => undefined);
    for (const vid of [encVaultId, stdVaultId]) {
      if (!vid) continue;
      await demoPage.request.delete(`/api/vaults/${encodeURIComponent(vid)}`).catch(() => undefined);
    }
    await samCtx.close().catch(() => undefined);
    await demoCtx.close().catch(() => undefined);
  }
});

test('mobile dark-mode (390x844) layout invariants across secondary routes and dialogs', async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
  const page = await ctx.newPage();
  const isExternalMapTile = (url: string) => url.includes('openfreemap.org');
  const guard = watchPageErrors(page, {
    allowHttp: (url) => isExternalMapTile(url),
    allowConsole: (text) => text.includes('openfreemap.org'),
  });

  try {
    await signInDemo(page, 'demo');

    // 1. High-traffic routes at 390x844 dark mode.
    for (const [route, label] of [
      ['/map', 'phone-dark: /map'],
      ['/reminders', 'phone-dark: /reminders'],
      ['/trash', 'phone-dark: /trash'],
      ['/vaults', 'phone-dark: /vaults (Spaces)'],
      ['/vaults?tab=folders', 'phone-dark: /vaults (Folders)'],
      ['/vaults/new', 'phone-dark: /vaults/new'],
      ['/settings/data', 'phone-dark: /settings/data'],
      ['/settings/privacy', 'phone-dark: /settings/privacy'],
    ] as const) {
      await openRoute(page, route);
      await assertLayoutInvariants(page, label, { expectDark: true });
    }

    // 2. ExportDialog in phone dark mode.
    await openRoute(page, '/settings/data');
    await page.getByRole('button', { name: /Rich export/i }).click();
    const exportDialog = page.getByRole('dialog');
    await expect(exportDialog).toBeVisible({ timeout: 10_000 });
    await assertLayoutInvariants(page, 'phone-dark: ExportDialog', { expectDark: true });
    await page.keyboard.press('Escape');
    await expect(exportDialog).toHaveCount(0);

    // 3. CommandPalette and ShareDialog in phone dark mode.
    await openRoute(page, '/journal?vault=notes-u-demo');
    await expect(page.getByRole('article').last()).toBeVisible({ timeout: 15_000 });

    await page.keyboard.press('Control+k');
    const palette = page.getByRole('dialog', { name: 'Commands' });
    await expect(palette).toBeVisible({ timeout: 10_000 });
    await assertLayoutInvariants(page, 'phone-dark: CommandPalette', { expectDark: true });
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);

    const bubble = page.getByRole('article').last();
    await bubble.scrollIntoViewIfNeeded();
    await bubble.click({ button: 'right' });
    const entryMenu = page.getByRole('menu', { name: 'Entry' });
    await expect(entryMenu).toBeVisible();
    await entryMenu.getByRole('menuitem', { name: /^More/ }).click();
    const moreMenu = page.getByRole('menu', { name: 'More' });
    await expect(moreMenu).toBeVisible();
    await moreMenu.getByRole('menuitem', { name: /^Share/ }).click();
    const shareDialog = page.getByRole('dialog');
    await expect(shareDialog).toBeVisible({ timeout: 10_000 });
    await assertLayoutInvariants(page, 'phone-dark: ShareDialog', { expectDark: true });
    await page.keyboard.press('Escape');
    await expect(shareDialog).toHaveCount(0);

    guard.assertClean();
  } finally {
    await ctx.close().catch(() => undefined);
  }
});
