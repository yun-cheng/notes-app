import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_PHOTO_PATH = resolve(__dirname, '../scripts/demoPhotos/coast-lighthouse.jpg');

interface VaultMeta {
  id: string;
  name: string;
  members?: number;
  encryption?: unknown;
  lock?: string;
  withheld?: boolean;
}

/** Resolves the signed-in account's default unlocked personal space via `/api/me`. */
async function resolvePersonalVault(page: Page): Promise<VaultMeta> {
  const res = await page.request.get('/api/me');
  expect(res.ok(), `/api/me failed with status ${res.status()}`).toBe(true);
  const me = (await res.json()) as { vaults?: VaultMeta[] };
  const unlocked = (me.vaults ?? []).filter((v) => !v.encryption && v.lock !== 'pin' && !v.withheld);
  const personal = unlocked.find((v) => (v.members ?? 1) === 1 && /quick notes/i.test(v.name)) ?? unlocked.find((v) => (v.members ?? 1) === 1);
  expect(personal, 'expected an unlocked personal space').toBeDefined();
  return personal!;
}

/** Polls `/api/sync/pull` until a non-deleted record containing `needle` is synced to the server. */
async function waitForCardSync(page: Page, since: number, needle: string) {
  let matched: { id: string; vault_id: string; updated_at: number; seq: number; payload: string } | null = null;
  await expect
    .poll(
      async () => {
        matched = await page.evaluate(
          async ({ after, q }) => {
            let cursor = after;
            for (let i = 0; i < 30; i++) {
              const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                records: { id: string; vault_id: string; updated_at: number; seq: number; deleted: boolean; payload: string }[];
                next: number;
                more: boolean;
              };
              const hit = pull.records.find((r) => !r.deleted && r.payload.includes(q));
              if (hit) return hit;
              cursor = pull.next;
              if (!pull.more) break;
            }
            return null;
          },
          { after: since, q: needle },
        );
        return !!matched;
      },
      { timeout: 15_000, message: `expected card containing "${needle}" to sync to server` },
    )
    .toBe(true);
  return matched!;
}

async function openRoute(page: Page, path: string) {
  await page
    .waitForFunction(() => !(window.history.state as { usr?: { overlay?: unknown } } | null)?.usr?.overlay, null, { timeout: 2_000 })
    .catch(() => {});
  await page.goto(path);
  await expect(page.locator('.boot')).toHaveCount(0);
  await expect(page.locator('.page__head').first()).toBeVisible({ timeout: 15_000 });
}

test('high-risk: backup export omits locked spaces, delete-then-reimport restores with fidelity, and is idempotent', async ({ browser }) => {
  test.setTimeout(120_000);
  const demoCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const demoPage = await demoCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);

  const stamp = Date.now();
  const srcVaultName = `E2E Backup Src ${stamp}`;
  const lockedVaultName = `E2E Locked Src ${stamp}`;
  const richMarker = `e2e-bk-note-${stamp}`;
  const todoMarker = `e2e-bk-todo-${stamp}`;
  const lockedSecret = `e2e-bk-locked-secret-${stamp}`;
  const tagWord = `e2ebk${String(stamp).slice(-5)}`;
  let srcVaultId: string | null = null;
  let lockedVaultId: string | null = null;
  let demoSince = 0;

  try {
    await signInDemo(demoPage, 'demo');
    demoSince = await latestSeq(demoPage);
    const meRes = await demoPage.request.get('/api/me');
    const meData = (await meRes.json()) as { vaults?: VaultMeta[] };
    const defaultPersonalVault =
      (meData.vaults ?? []).find((v) => v.id.startsWith('vault-')) ??
      (meData.vaults ?? []).find((v) => /^personal$/i.test(v.name)) ??
      (await resolvePersonalVault(demoPage));

    // 1. Create a temporary normal source space and a temporary locked E2EE space.
    const createRes = await demoPage.request.post('/api/vaults', { data: { name: srcVaultName } });
    expect(createRes.ok(), `failed creating temp source space: ${createRes.status()}`).toBe(true);
    srcVaultId = ((await createRes.json()) as { id: string }).id;

    // Create a locked E2EE space via UI, write a secret note inside it, and lock it so export must exclude it.
    await openRoute(demoPage, '/vaults/new');
    await demoPage.getByLabel('Space name').fill(lockedVaultName);
    await demoPage.getByRole('radio', { name: /End-to-End Encrypted/ }).check();
    await demoPage.getByLabel('PIN', { exact: true }).fill('6161');
    await demoPage.getByRole('button', { name: 'Create space' }).click();
    const recoveryDialog = demoPage.getByRole('alertdialog', { name: 'Your recovery key' });
    await expect(recoveryDialog).toBeVisible({ timeout: 15_000 });
    await recoveryDialog.getByLabel("I've saved my recovery key").check();
    await recoveryDialog.getByRole('button', { name: 'Done' }).click();
    await expect(recoveryDialog).toHaveCount(0);

    await expect
      .poll(
        async () => {
          lockedVaultId = await demoPage.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, lockedVaultName);
          return lockedVaultId;
        },
        { timeout: 15_000 },
      )
      .toBeTruthy();

    await demoPage.locator(`aside a[href="/journal?vault=${encodeURIComponent(lockedVaultId!)}"]`).click();
    await demoPage.locator('.ProseMirror').first().click();
    await demoPage.keyboard.type(lockedSecret);
    await demoPage.keyboard.press('Enter');
    await expect(demoPage.locator('.bubble__lines', { hasText: lockedSecret })).toBeVisible({ timeout: 15_000 });
    // Lock all private spaces via shortcut so the E2EE space is locked before exporting backup.
    await demoPage.keyboard.press('Control+Shift+L');
    await expect(demoPage.locator('.bubble__lines', { hasText: lockedSecret })).toHaveCount(0, { timeout: 10_000 });

    // 2. Write a rich note + tagged repeating todo in our temporary unlocked space.
    await openRoute(demoPage, `/journal?vault=${encodeURIComponent(srcVaultId!)}`);
    const composer = demoPage.locator('.ProseMirror').first();
    await expect(composer).toBeVisible({ timeout: 15_000 });
    await composer.click();
    await demoPage.keyboard.type(`${richMarker} #${tagWord}`);
    // Click Save explicitly because `#tag` opens the inline tag typeahead menu where Enter selects a suggestion.
    await demoPage.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(demoPage.locator('.bubble__lines', { hasText: richMarker })).toBeVisible({ timeout: 15_000 });

    await composer.click();
    await demoPage.keyboard.type(`TODO ${todoMarker} @today @weekly #${tagWord}`);
    await demoPage.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(demoPage.getByRole('article').filter({ hasText: todoMarker })).toBeVisible({ timeout: 15_000 });

    await waitForCardSync(demoPage, demoSince, richMarker);
    await waitForCardSync(demoPage, demoSince, todoMarker);

    // 3. Export full backup from /settings/data and verify fidelity + privacy hygiene + locked exclusion.
    await openRoute(demoPage, '/settings/data');
    await assertLayoutInvariants(demoPage, 'backup /settings/data desktop light', { expectDark: false });

    const downloadPromise = demoPage.waitForEvent('download');
    await demoPage.getByRole('button', { name: 'Download backup' }).click();
    const download = await downloadPromise;
    const backupPath = await download.path();
    expect(backupPath).toBeTruthy();

    const rawBackup = readFileSync(backupPath!, 'utf-8');
    // Locked/E2EE space secrets must never appear anywhere in the downloaded backup.
    expect(rawBackup).not.toContain(lockedSecret);

    const backup = JSON.parse(rawBackup) as {
      format: string;
      version: number;
      exportedAt: string;
      vaults: Record<string, unknown>[];
      cards: Record<string, unknown>[];
    };
    expect(backup.format).toBe('notes-app-backup');
    expect(backup.version).toBe(1);
    for (const v of backup.vaults) {
      expect(v.pin ?? null).toBeNull();
      expect(v).not.toHaveProperty('encryption');
      expect(v).not.toHaveProperty('my_alias_id');
    }

    const srcExportedCards = backup.cards.filter((c) => c.vaultId === srcVaultId);
    const exportedNote = srcExportedCards.find((c) => JSON.stringify(c).includes(richMarker));
    const exportedTodo = srcExportedCards.find((c) => JSON.stringify(c).includes(todoMarker));
    expect(exportedNote, 'exported backup must contain the created note').toBeTruthy();
    expect(exportedTodo, 'exported backup must contain the created repeating todo').toBeTruthy();
    expect(exportedTodo!.type).toBe('todo');
    expect(exportedTodo!.due).toBeTruthy();
    expect(exportedTodo!.repeat).toBeTruthy();

    // 4. Permanently delete the temporary source space via Danger Zone UI -> verify its cards vanish completely.
    await openRoute(demoPage, `/vault/${encodeURIComponent(srcVaultId!)}/general`);
    await demoPage.getByRole('button', { name: `Delete ${srcVaultName}…` }).click();
    const deleteDialog = demoPage.getByRole('alertdialog');
    await expect(deleteDialog).toBeVisible();
    await deleteDialog.getByRole('button', { name: 'Delete for good' }).click();
    await demoPage.waitForURL((u) => u.pathname === '/vaults/spaces', { timeout: 15_000 });
    srcVaultId = null;

    // Wait for `engine.sync()` triggered by Delete for good to prune the deleted space from local state cleanly.
    await expect(demoPage.locator('aside').getByText(srcVaultName)).toHaveCount(0, { timeout: 15_000 });
    await openRoute(demoPage, `/search?q=${encodeURIComponent(richMarker)}`);
    await expect(demoPage.getByText(`No results for “${richMarker}”.`)).toBeVisible({ timeout: 15_000 });
    await expect(demoPage.locator('.search-results')).toHaveCount(0);

    // 5. Switch to dark mode and re-import the exact unmodified downloaded backup JSON.
    //    Deleted space's cards must re-home into the default Personal space and sync back cleanly.
    const restoreSince = await latestSeq(demoPage);
    await demoPage.emulateMedia({ colorScheme: 'dark' });
    await openRoute(demoPage, '/settings/data');
    await assertLayoutInvariants(demoPage, 'backup /settings/data desktop dark', { expectDark: true });

    const backupInput = demoPage.locator('input[type="file"][accept*="json"]');
    await backupInput.setInputFiles({
      name: `roundtrip-${stamp}.json`,
      mimeType: 'application/json',
      buffer: Buffer.from(rawBackup, 'utf-8'),
    });
    await expect(demoPage.locator('.toast')).toContainText(
      new RegExp(`Restored: ${srcExportedCards.length} added, 0 updated`),
      { timeout: 15_000 },
    );

    // 6. Re-importing the exact same unmodified backup JSON a 2nd time must be strictly idempotent (0 added, 0 updated).
    await backupInput.setInputFiles({
      name: `roundtrip-repeat-${stamp}.json`,
      mimeType: 'application/json',
      buffer: Buffer.from(rawBackup, 'utf-8'),
    });
    await expect(demoPage.locator('.toast')).toContainText(/Restored: 0 added, 0 updated/, { timeout: 15_000 });

    // 7. Verify both restored entries appear in Personal, sync to server with due/repeat fidelity, and survive reload.
    await openRoute(demoPage, `/journal?vault=${encodeURIComponent(defaultPersonalVault.id)}`);
    await expect(demoPage.locator('.bubble__lines', { hasText: richMarker })).toBeVisible({ timeout: 15_000 });
    await expect(demoPage.getByRole('article').filter({ hasText: todoMarker })).toBeVisible({ timeout: 15_000 });

    const syncedRestoredTodo = await waitForCardSync(demoPage, restoreSince, todoMarker);
    const parsedRestoredTodo = JSON.parse(syncedRestoredTodo.payload) as { type?: string; due?: string; repeat?: unknown };
    expect(parsedRestoredTodo.type).toBe('todo');
    expect(parsedRestoredTodo.due).toBe(exportedTodo!.due);
    expect(parsedRestoredTodo.repeat).toEqual(exportedTodo!.repeat);

    await demoPage.reload();
    await expect(demoPage.locator('.boot')).toHaveCount(0);
    await expect(demoPage.locator('.bubble__lines', { hasText: richMarker })).toBeVisible({ timeout: 15_000 });
    await expect(demoPage.getByRole('article').filter({ hasText: todoMarker })).toBeVisible({ timeout: 15_000 });
    demoGuard.assertClean();
  } finally {
    await cleanupDemoCardsContaining(demoPage, richMarker, demoSince).catch(() => {});
    await cleanupDemoCardsContaining(demoPage, todoMarker, demoSince).catch(() => {});
    await cleanupDemoCardsContaining(demoPage, tagWord, demoSince).catch(() => {});
    for (const vid of [srcVaultId, lockedVaultId]) {
      if (!vid) continue;
      await demoPage
        .evaluate(async (id) => {
          await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, vid)
        .catch(() => {});
    }
    await demoCtx.close();
  }
});

test('high-risk: recurring todos and Calendar month navigation, tick advancement, Undo, and mobile dark agenda add', async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const page = await ctx.newPage();
  const guard = watchPageErrors(page);

  const stamp = Date.now();
  const monthlyMarker = `e2e-cal-monthly-${stamp}`;
  const agendaMarker = `e2e-cal-agenda-${stamp}`;
  let since = 0;

  try {
    await signInDemo(page, 'demo');
    since = await latestSeq(page);
    const personal = await resolvePersonalVault(page);

    // 1. Create a monthly repeating todo due today.
    await openRoute(page, `/journal?vault=${encodeURIComponent(personal.id)}`);
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.type(`TODO ${monthlyMarker} @today @monthly`);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('article').filter({ hasText: monthlyMarker })).toBeVisible({ timeout: 15_000 });

    const syncedTodo = await waitForCardSync(page, since, monthlyMarker);
    const parsedInitial = JSON.parse(syncedTodo.payload) as { due?: string; repeat?: unknown };
    expect(parsedInitial.due).toBeTruthy();
    expect(parsedInitial.repeat).toBeTruthy();
    const initialDue = parsedInitial.due!;

    // 2. Open /calendar on desktop light mode and verify grid + agenda + month navigation.
    await openRoute(page, '/calendar');
    await expect(page.locator('.month[role="grid"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.month__day.is-today')).toBeVisible();
    await expect(page.locator('.agenda__list')).toContainText(monthlyMarker, { timeout: 15_000 });
    await assertLayoutInvariants(page, 'calendar desktop light', { expectDark: false });

    const monthLabel = page.locator('.date-nav__label');
    const currentMonthText = (await monthLabel.innerText()).trim();
    await page.getByRole('button', { name: 'Next month' }).click();
    await expect(monthLabel).not.toHaveText(currentMonthText);
    const nextMonthText = (await monthLabel.innerText()).trim();

    await page.getByRole('button', { name: 'Previous month' }).click();
    await expect(monthLabel).toHaveText(currentMonthText);
    await page.getByRole('button', { name: 'Previous month' }).click();
    await expect(monthLabel).not.toHaveText(currentMonthText);
    await expect(monthLabel).not.toHaveText(nextMonthText);

    await page.getByRole('button', { name: 'Today', exact: true }).click();
    await expect(monthLabel).toHaveText(currentMonthText);
    await expect(page.locator('.agenda__list')).toContainText(monthlyMarker);

    // 3. Tick the repeating todo inside Calendar agenda -> verify local due advancement (leaves today's agenda) & click
    //    Undo immediately (before 7s toast auto-dismiss), then verify a second tick advances due on server and reverts cleanly.
    const agendaRow = page.locator('.agenda__item', { hasText: monthlyMarker });
    const undoBtn = page.locator('.toast').getByRole('button', { name: 'Undo', exact: true });
    await agendaRow.locator('input[type="checkbox"]').click();
    await expect(undoBtn).toBeVisible({ timeout: 5_000 });
    await expect(agendaRow).toHaveCount(0, { timeout: 5_000 });
    await undoBtn.click();
    await expect(page.locator('.agenda__list')).toContainText(monthlyMarker, { timeout: 10_000 });

    // Confirm a full server-synced tick advances `due` while staying `open`, then revert via Ctrl+Z (no 7s toast race).
    await page.locator('.agenda__item', { hasText: monthlyMarker }).locator('input[type="checkbox"]').click();
    let advancedSeq = syncedTodo.seq;
    await expect
      .poll(
        async () => {
          const hit = await page.evaluate(
            async ({ after, cid, prevDue }) => {
              let cursor = after;
              let latest: { seq: number; payload: string } | null = null;
              for (let i = 0; i < 10; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; seq: number; payload: string }[];
                  next: number;
                  more: boolean;
                };
                for (const r of pull.records) if (r.id === cid) latest = r;
                cursor = pull.next;
                if (!pull.more) break;
              }
              if (!latest) return null;
              const p = JSON.parse(latest.payload) as { status?: string; due?: string };
              return p.status === 'open' && !!p.due && p.due > prevDue ? latest.seq : null;
            },
            { after: syncedTodo.seq, cid: syncedTodo.id, prevDue: initialDue },
          );
          if (hit !== null) advancedSeq = hit;
          return hit !== null;
        },
        { timeout: 15_000, message: 'ticking monthly repeating todo should advance due date while staying open' },
      )
      .toBe(true);

    await page.keyboard.press('ControlOrMeta+z');

    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ after, cid, origDue }) => {
              let cursor = after;
              let latest: { payload: string } | null = null;
              for (let i = 0; i < 10; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; payload: string }[];
                  next: number;
                  more: boolean;
                };
                for (const r of pull.records) if (r.id === cid) latest = r;
                cursor = pull.next;
                if (!pull.more) break;
              }
              if (!latest) return false;
              const p = JSON.parse(latest.payload) as { status?: string; due?: string };
              return p.status === 'open' && p.due === origDue;
            },
            { after: advancedSeq, cid: syncedTodo.id, origDue: initialDue },
          ),
        { timeout: 15_000, message: 'Undo should restore repeating todo to its original due date' },
      )
      .toBe(true);
    await expect(page.locator('.agenda__list')).toContainText(monthlyMarker, { timeout: 15_000 });

    // 4. Mobile (390x844) + dark mode: pin `?d=initialDue` (immune to UTC midnight rollover), verify Calendar invariants,
    //    and add a repeating todo directly from the day agenda.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await openRoute(page, `/calendar?d=${encodeURIComponent(initialDue)}`);
    await expect(page.locator('.month[role="grid"]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.agenda__list')).toContainText(monthlyMarker, { timeout: 15_000 });
    await assertLayoutInvariants(page, 'calendar phone dark', { expectDark: true });

    const agendaInput = page.locator('.agenda__add input');
    await expect(agendaInput).toBeVisible();
    await agendaInput.fill(`${agendaMarker} @weekly`);
    await agendaInput.press('Enter');
    await expect(page.locator('.agenda__list')).toContainText(agendaMarker, { timeout: 15_000 });

    const syncedAgendaTodo = await waitForCardSync(page, since, agendaMarker);
    const parsedAgenda = JSON.parse(syncedAgendaTodo.payload) as { type?: string; due?: string; repeat?: unknown };
    expect(parsedAgenda.type).toBe('todo');
    expect(parsedAgenda.due).toBe(initialDue);
    expect(parsedAgenda.repeat).toBeTruthy();
    guard.assertClean();
  } finally {
    await cleanupDemoCardsContaining(page, monthlyMarker, since).catch(() => {});
    await cleanupDemoCardsContaining(page, agendaMarker, since).catch(() => {});
    await ctx.close();
  }
});

test('high-risk: photo attachment upload, MediaSendSheet preview, bubble rendering, PhotoViewer, /photos gallery, and reload persistence', async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const page = await ctx.newPage();
  const guard = watchPageErrors(page);

  const stamp = Date.now();
  const photoCaption = `e2e-photo-upload-${stamp}`;
  let since = 0;

  // Local/CI Wrangler runs without Google Drive OAuth credentials, so `PUT /api/attachments/:id` returns 503.
  // Intercept attachment uploads into an in-memory map for this test so we verify the real binary PUT + GET flow
  // while passing seeded demo-photo-* requests through to the local server untouched.
  const uploadedAttachments = new Map<string, { body: Buffer; contentType: string }>();
  const handleAttachmentRoute = async (route: import('@playwright/test').Route) => {
    const req = route.request();
    const url = new URL(req.url());
    const match = /^\/api\/attachments\/([^/]+)$/.exec(url.pathname);
    if (!match) return route.fallback();
    const id = decodeURIComponent(match[1]);
    if (req.method() === 'PUT') {
      const body = req.postDataBuffer() ?? Buffer.alloc(0);
      const contentType = req.headers()['content-type'] ?? 'application/octet-stream';
      uploadedAttachments.set(id, { body, contentType });
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ id, stored: true }),
      });
    }
    if (req.method() === 'GET' && uploadedAttachments.has(id)) {
      const stored = uploadedAttachments.get(id)!;
      return route.fulfill({
        status: 200,
        contentType: stored.contentType,
        body: stored.body,
      });
    }
    return route.fallback();
  };
  await page.route('**/api/attachments/*', handleAttachmentRoute);

  try {
    await signInDemo(page, 'demo');
    since = await latestSeq(page);
    const personal = await resolvePersonalVault(page);

    await openRoute(page, `/journal?vault=${encodeURIComponent(personal.id)}`);
    await expect(page.locator('.ProseMirror').first()).toBeVisible({ timeout: 15_000 });

    // 1. Attach a real JPEG via the composer's hidden photo/video file input -> opens MediaSendSheet.
    const mediaInput = page.locator('.composer input[type="file"][accept*="image"]').first();
    await mediaInput.setInputFiles(DEMO_PHOTO_PATH);

    const sendSheet = page.getByRole('dialog', { name: 'Send photo' });
    await expect(sendSheet).toBeVisible({ timeout: 15_000 });

    // Verify preview image decodes cleanly before sending.
    const previewImg = sendSheet.locator('img.media-send__preview');
    await expect(previewImg).toBeVisible();
    await expect
      .poll(() => previewImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), {
        timeout: 10_000,
        message: 'MediaSendSheet preview image should decode with naturalWidth > 0',
      })
      .toBe(true);
    await assertLayoutInvariants(page, 'photo MediaSendSheet desktop light', { expectDark: false });

    // 2. Add a unique caption and send.
    await sendSheet.locator('.media-send__caption').fill(photoCaption);
    await sendSheet.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(sendSheet).toHaveCount(0, { timeout: 20_000 });

    // 3. Verify the sent photo bubble renders in the stream with a loaded <img> (naturalWidth > 0).
    const photoBubble = page.getByRole('article').filter({ hasText: photoCaption });
    await expect(photoBubble).toBeVisible({ timeout: 15_000 });
    const bubbleImg = photoBubble.locator('img').first();
    await expect(bubbleImg).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => bubbleImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), {
        timeout: 15_000,
        message: 'uploaded photo thumbnail in bubble should render with naturalWidth > 0',
      })
      .toBe(true);

    // 4. Open full-screen PhotoViewer lightbox and verify full image decodes cleanly.
    const tileBtn = photoBubble.locator('button.media-bubble__frame, button[data-photo-id]').first();
    await expect(tileBtn).toBeVisible({ timeout: 15_000 });

    await tileBtn.click();
    const viewer = page.getByRole('dialog', { name: 'Photo' });
    await expect(viewer).toBeVisible({ timeout: 15_000 });
    const viewerImg = viewer.locator('img.viewer__img');
    await expect(viewerImg).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => viewerImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), {
        timeout: 15_000,
        message: 'PhotoViewer full image should render with naturalWidth > 0',
      })
      .toBe(true);
    await assertLayoutInvariants(page, 'photo PhotoViewer desktop light', { expectDark: false });

    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);

    // 5. Verify both card metadata and binary attachment upload (`PUT /api/attachments/:id`) succeeded cleanly.
    const syncedCard = await waitForCardSync(page, since, photoCaption);
    const parsedPhotoCard = JSON.parse(syncedCard.payload) as {
      content?: { content?: { type?: string; attrs?: { id?: string } }[] };
    };
    const photoId = parsedPhotoCard.content?.content?.find((n) => n.type === 'photo')?.attrs?.id;
    expect(photoId, 'synced photo card payload must contain a photo node with id').toBeTruthy();
    await expect
      .poll(() => uploadedAttachments.get(photoId!)?.body.byteLength ?? 0, {
        timeout: 15_000,
        message: 'PhotoService should upload real image bytes via PUT /api/attachments/:id',
      })
      .toBeGreaterThan(1000);
    expect(uploadedAttachments.get(photoId!)?.contentType).toMatch(/^image\//);

    // 6. Full page reload must keep the photo bubble and rendered image intact.
    await page.reload();
    await expect(page.locator('.boot')).toHaveCount(0);
    const reloadedBubble = page.getByRole('article').filter({ hasText: photoCaption });
    await expect(reloadedBubble).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => reloadedBubble.locator('img').first().evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), {
        timeout: 15_000,
        message: 'uploaded photo should survive full reload with naturalWidth > 0',
      })
      .toBe(true);

    // 7. Mobile (390x844) + dark mode: verify the exact uploaded photo (not a seeded tile) renders in /photos gallery.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await openRoute(page, `/photos?q=${encodeURIComponent(photoCaption)}`);
    const galleryTile = page.getByRole('button', { name: new RegExp(`Photo in .*${photoCaption}`) });
    await expect(galleryTile).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.photo-tile__open')).toHaveCount(1);
    await expect
      .poll(() => galleryTile.locator('img').first().evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), {
        timeout: 15_000,
        message: 'uploaded photo should render cleanly in /photos gallery',
      })
      .toBe(true);
    await assertLayoutInvariants(page, 'photo /photos gallery phone dark', { expectDark: true });
    guard.assertClean();
  } finally {
    // Scrub the photo node before soft-deleting so later tests visiting /trash never fetch a mocked-only attachment ID.
    await page
      .evaluate(
        async ({ needle, after }) => {
          let cursor = after;
          const matches: { id: string; vault_id: string; updated_at: number; seq: number; payload: string }[] = [];
          for (let i = 0; i < 40; i++) {
            const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
              records: { id: string; vault_id: string; updated_at: number; deleted: boolean; seq: number; payload: string }[];
              next: number;
              more: boolean;
            };
            for (const r of pull.records) if (!r.deleted && r.payload.includes(needle)) matches.push(r);
            cursor = pull.next;
            if (!pull.more) break;
          }
          if (!matches.length) return;
          const now = Date.now();
          await fetch('/api/sync/push', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              records: matches.map((r) => ({
                id: r.id,
                vault_id: r.vault_id,
                seq: r.seq,
                deleted: true,
                updated_at: Math.max(now, r.updated_at + 1000),
                payload: JSON.stringify({ type: 'note', title: '', content: { type: 'doc', content: [{ type: 'paragraph' }] }, tags: [], createdAt: now }),
              })),
            }),
          });
        },
        { needle: photoCaption, after: since },
      )
      .catch(() => {});
    await page.unroute('**/api/attachments/*', handleAttachmentRoute).catch(() => {});
    await ctx.close();
  }
});
