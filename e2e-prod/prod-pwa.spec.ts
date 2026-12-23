import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_PHOTO_PATH = resolve(__dirname, '../scripts/demoPhotos/coast-lighthouse.jpg');

interface IdBStats {
  cardsCount: number;
  dirtyCount: number;
  pendingPhotosCount: number;
  hasText: boolean;
}

/** Reads card/dirty/photo counts (and optional text substring match) directly from a user's IndexedDB. */
async function readUserIdb(page: Page, accountId: string, textNeedle = ''): Promise<IdBStats> {
  return page.evaluate(
    async ({ dbName, needle }) =>
      new Promise<IdBStats>((resolveStats) => {
        const req = indexedDB.open(dbName);
        req.onsuccess = () => {
          const db = req.result;
          const stores = Array.from(db.objectStoreNames);
          const wanted = ['cards', 'dirty', 'photos'].filter((s) => stores.includes(s));
          if (!wanted.length) {
            db.close();
            return resolveStats({ cardsCount: 0, dirtyCount: 0, pendingPhotosCount: 0, hasText: false });
          }
          const tx = db.transaction(wanted, 'readonly');
          let cardsCount = 0;
          let dirtyCount = 0;
          let pendingPhotosCount = 0;
          let hasText = false;
          if (stores.includes('cards')) {
            const cReq = needle ? tx.objectStore('cards').getAll() : tx.objectStore('cards').count();
            cReq.onsuccess = () => {
              if (Array.isArray(cReq.result)) {
                cardsCount = cReq.result.length;
                hasText = cReq.result.some((r: { deleted?: boolean; payload?: string }) => !r.deleted && typeof r.payload === 'string' && r.payload.includes(needle));
              } else {
                cardsCount = Number(cReq.result ?? 0);
              }
            };
          }
          if (stores.includes('dirty')) {
            const dReq = tx.objectStore('dirty').count();
            dReq.onsuccess = () => {
              dirtyCount = Number(dReq.result ?? 0);
            };
          }
          if (stores.includes('photos')) {
            const pReq = tx.objectStore('photos').getAll();
            pReq.onsuccess = () => {
              const rows = (pReq.result ?? []) as { uploaded?: number }[];
              pendingPhotosCount = rows.filter((r) => r.uploaded === 0).length;
            };
          }
          tx.oncomplete = () => {
            db.close();
            resolveStats({ cardsCount, dirtyCount, pendingPhotosCount, hasText });
          };
          tx.onerror = () => {
            db.close();
            resolveStats({ cardsCount: 0, dirtyCount: 0, pendingPhotosCount: 0, hasText: false });
          };
        };
        req.onerror = () => resolveStats({ cardsCount: 0, dirtyCount: 0, pendingPhotosCount: 0, hasText: false });
      }),
    { dbName: `notes-app:user:${accountId}`, needle: textNeedle },
  );
}

/** Sets demo session cookie(s) for `vite preview` (which has no `/demo` dev middleware). */
async function setSessionCookie(context: BrowserContext, value: string) {
  await context.addCookies([
    {
      name: 'session',
      value,
      domain: 'localhost',
      path: '/api',
      httpOnly: true,
      sameSite: 'Strict',
    },
  ]);
}

/** Waits for Workbox SW to register, activate, and take control via one reload. */
async function ensureServiceWorkerControl(page: Page) {
  const swReady = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return false;
    const reg = await navigator.serviceWorker.ready;
    return !!reg.active;
  });
  expect(swReady, 'Workbox service worker should register and activate in production build').toBe(true);
  if (!(await page.evaluate(() => !!navigator.serviceWorker.controller))) {
    await page.reload();
  }
  await expect
    .poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), {
      timeout: 15_000,
      message: 'page should be controlled by the Workbox service worker',
    })
    .toBe(true);
}

/** Returns the server's current highest seq via SSE `hello` watermark (optionally scoped to `accountId`). */
async function latestSeq(page: Page, accountId?: string): Promise<number> {
  return page.evaluate(async (acct) => {
    const res = await fetch('/api/sync/events?since=999999999&timeout=50', {
      headers: acct ? { 'X-Account': acct } : undefined,
    });
    const text = await res.text();
    const match = /data:\s*(\{[^\n]+\})/.exec(text);
    return match ? ((JSON.parse(match[1]) as { seq?: number }).seq ?? 0) : 0;
  }, accountId ?? null);
}

/** Soft-deletes cards created after `since` matching `marker` via sync push API. */
async function cleanupCards(page: Page, marker: string, since = 0) {
  await page
    .evaluate(
      async ({ needle, after }) => {
        let cursor = after;
        const matches: { id: string; vault_id: string; updated_at: number; deleted: boolean; seq: number; payload: string }[] = [];
        for (let i = 0; i < 60; i++) {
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
            records: matches.map((r) => ({ ...r, deleted: true, updated_at: Math.max(now, r.updated_at + 1000) })),
          }),
        });
      },
      { needle: marker, after: since },
    )
    .catch(() => undefined);
}

test('production bundle: first sign-in redirect, SW precache, lazy chunks, and cold offline boot across routes', async ({
  context,
  page,
}) => {
  test.setTimeout(90_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));

  // 1. Set the local demo session cookie and load bare /journal.
  await setSessionCookie(context, 'demo-local-session');
  await page.goto('/journal');
  const continueBtn = page.getByRole('button', { name: /Continue as Demo/i });
  await expect(continueBtn).toBeVisible({ timeout: 15_000 });
  await continueBtn.click();

  // Confirm first sign-in on bare /journal waits for real spaces and lands on Quick notes (never "Not found").
  await page.waitForURL((u) => u.pathname === '/journal' && u.searchParams.get('vault') === 'notes-u-demo', {
    timeout: 20_000,
  });
  await expect(page.getByRole('heading', { level: 1 })).toContainText('Quick notes', { timeout: 15_000 });
  await expect(page.getByRole('article').first()).toBeVisible({ timeout: 20_000 });

  // 2. Verify Workbox Service Worker registers, activates, and takes control after a reload.
  await ensureServiceWorkerControl(page);

  // Wait for sync to finish populating local IndexedDB before going offline.
  await expect(page.getByRole('article').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });
  const idb = await readUserIdb(page, 'u-demo');
  expect(idb.cardsCount, 'IndexedDB should hold synced cards before offline reload').toBeGreaterThan(10);

  // 3. Exercise lazy-loaded CommandPalette chunk online in the production build.
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Commands' });
  await expect(palette).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);

  // 4. Cut network completely and verify a true cold offline PWA boot + precached lazy routes & sheets work offline!
  // Open a fresh tab rather than calling `page.reload()` right after `setOffline(true)`: a fresh tab has zero in-memory
  // JS/DOM state (a stronger cold-boot proof) and avoids a Chromium CDP `Page.reload` + Service Worker stall while offline.
  await context.setOffline(true);
  let offlinePage: Page | null = null;
  try {
    offlinePage = await context.newPage();
    offlinePage.on('pageerror', (err) => pageErrors.push(err.message || String(err)));
    await offlinePage.goto('/journal?vault=notes-u-demo');
    const offlineState = await offlinePage.evaluate(() => ({
      onLine: navigator.onLine,
      controlled: !!navigator.serviceWorker?.controller,
    }));
    expect(offlineState.onLine, 'cold offline tab should see navigator.onLine === false').toBe(false);
    expect(offlineState.controlled, 'cold offline tab should be served by the Workbox service worker').toBe(true);

    await expect(offlinePage.getByRole('heading', { level: 1 })).toContainText('Quick notes', { timeout: 15_000 });
    await expect(offlinePage.getByRole('article').first()).toBeVisible({ timeout: 15_000 });

    // Open multiple precached lazy-loaded routes while completely offline.
    await offlinePage.getByRole('link', { name: 'Settings' }).click();
    await offlinePage.waitForURL((u) => u.pathname === '/settings', { timeout: 15_000 });
    await expect(offlinePage.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible({ timeout: 15_000 });

    for (const [route, heading] of [
      ['/calendar', /Calendar/],
      ['/photos', /Photos/],
      ['/search', /Search/],
      ['/vaults', /Spaces/],
    ] as const) {
      await offlinePage.goto(route);
      await expect(offlinePage.locator('.boot')).toHaveCount(0);
      await expect(offlinePage.getByRole('heading', { level: 1 })).toContainText(heading, { timeout: 15_000 });
    }

    // Open CommandPalette and EntrySheet while still completely offline.
    await offlinePage.goto('/journal?vault=notes-u-demo');
    await expect(offlinePage.getByRole('article').first()).toBeVisible({ timeout: 15_000 });
    await offlinePage.keyboard.press('Control+k');
    const offlinePalette = offlinePage.getByRole('dialog', { name: 'Commands' });
    await expect(offlinePalette).toBeVisible({ timeout: 10_000 });
    await offlinePage.keyboard.press('Escape');
    await expect(offlinePalette).toHaveCount(0);

    await offlinePage.getByRole('article').first().dblclick();
    const sheet = offlinePage.getByRole('dialog');
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await offlinePage.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  } finally {
    if (offlinePage && !offlinePage.isClosed()) await offlinePage.close().catch(() => {});
    await context.setOffline(false).catch(() => {});
  }

  expect(pageErrors, 'uncaught page errors during production PWA offline flow').toEqual([]);
});

test('production bundle: queued offline create, edit, and photo attachment survive offline reload and converge on reconnect', async ({
  context,
  page,
}) => {
  test.setTimeout(120_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));

  // Local Wrangler runs without Google Drive OAuth, so intercept attachment PUT/GET for uploaded UUIDs.
  // Explicitly abort when `isOffline === true` because Playwright `route.fulfill` bypasses `context.setOffline(true)`.
  let isOffline = false;
  const uploadedAttachments = new Map<string, { body: Buffer; contentType: string }>();
  const handleAttachmentRoute = async (route: Route) => {
    const req = route.request();
    const match = /^\/api\/attachments\/([^/]+)$/.exec(new URL(req.url()).pathname);
    if (!match) return route.fallback();
    if (isOffline) return route.abort('internetdisconnected');
    const id = decodeURIComponent(match[1]);
    if (req.method() === 'PUT') {
      uploadedAttachments.set(id, {
        body: req.postDataBuffer() ?? Buffer.alloc(0),
        contentType: req.headers()['content-type'] ?? 'application/octet-stream',
      });
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id, stored: true }) });
    }
    if (req.method() === 'GET' && uploadedAttachments.has(id)) {
      const stored = uploadedAttachments.get(id)!;
      return route.fulfill({ status: 200, contentType: stored.contentType, body: stored.body });
    }
    return route.fallback();
  };
  await context.route('**/api/attachments/*', handleAttachmentRoute);

  const stamp = Date.now().toString(36);
  const spaceName = `PWA Offline ${stamp}`;
  const editBase = `pwa-edit-base-${stamp}`;
  const editSuffix = `pwa-edited-offline-${stamp}`;
  const createdOffline = `pwa-created-offline-${stamp}`;
  const photoCaption = `pwa-photo-offline-${stamp}`;
  let vaultId: string | null = null;
  let offlineTab: Page | null = null;

  try {
    await setSessionCookie(context, 'demo-local-session');
    await page.goto('/journal');
    await page.getByRole('button', { name: /Continue as Demo/i }).click();
    await page.waitForURL((u) => u.pathname === '/journal' && !!u.searchParams.get('vault'), { timeout: 20_000 });
    await ensureServiceWorkerControl(page);

    // Create an isolated temp space so offline queues and photo cleanup never pollute seeded spaces.
    const createRes = await page.request.post('/api/vaults', { data: { name: spaceName } });
    expect(createRes.ok(), `failed creating temp space: ${createRes.status()}`).toBe(true);
    vaultId = ((await createRes.json()) as { id: string }).id;
    const since = await latestSeq(page);

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(page.locator('.composer .ProseMirror').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });

    // Seed 1 baseline note online so we can edit it while offline.
    await page.locator('.composer .ProseMirror').first().click();
    await page.keyboard.type(editBase);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('article').filter({ hasText: editBase }).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });

    // Cut network completely before creating, editing, and attaching a photo offline.
    isOffline = true;
    await context.setOffline(true);

    // 1. Offline create note.
    await page.locator('.composer .ProseMirror').first().click();
    await page.keyboard.type(createdOffline);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('article').filter({ hasText: createdOffline }).first()).toBeVisible({ timeout: 10_000 });

    // 2. Offline edit of the baseline note.
    await page.getByRole('article').filter({ hasText: editBase }).first().dblclick();
    const editSheet = page.getByRole('dialog', { name: 'Note' });
    await expect(editSheet).toBeVisible({ timeout: 10_000 });
    const sheetEditor = editSheet.locator('.ProseMirror').first();
    await sheetEditor.click();
    await page.keyboard.press('End');
    await page.keyboard.type(` ${editSuffix}`);
    await editSheet.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(editSheet).toHaveCount(0);
    await expect(page.getByRole('article').filter({ hasText: editSuffix }).first()).toBeVisible({ timeout: 10_000 });

    // 3. Offline photo attachment via MediaSendSheet -> renders locally from IndexedDB while queued (`uploaded: 0`).
    const photoInput = page.locator('.composer input[type="file"][accept*="image"]').first();
    await photoInput.setInputFiles(DEMO_PHOTO_PATH);
    const sendSheet = page.getByRole('dialog', { name: 'Send photo' });
    await expect(sendSheet).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => sendSheet.locator('img.media-send__preview').evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), {
        timeout: 10_000,
      })
      .toBe(true);
    await sendSheet.locator('.media-send__caption').fill(photoCaption);
    await sendSheet.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(sendSheet).toHaveCount(0, { timeout: 15_000 });

    const offlinePhotoBubble = page.getByRole('article').filter({ hasText: photoCaption }).first();
    await expect(offlinePhotoBubble).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => offlinePhotoBubble.locator('img').first().evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), {
        timeout: 15_000,
      })
      .toBe(true);

    // Confirm offline durability in IndexedDB: dirty queue >= 3, pending photo >= 1, zero server photo uploads yet.
    const offlineIdb = await readUserIdb(page, 'u-demo');
    expect(offlineIdb.dirtyCount, 'offline create/edit/photo must queue in IndexedDB dirty store').toBeGreaterThanOrEqual(3);
    expect(offlineIdb.pendingPhotosCount, 'offline photo must queue with uploaded=0 in IndexedDB').toBeGreaterThanOrEqual(1);
    expect(uploadedAttachments.size, 'no attachment upload may succeed while offline').toBe(0);

    // 4. Open a fresh cold tab while STILL offline and verify all 3 offline mutations + photo survive cold boot!
    offlineTab = await context.newPage();
    offlineTab.on('pageerror', (err) => pageErrors.push(err.message || String(err)));
    await offlineTab.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(offlineTab.getByRole('article').filter({ hasText: createdOffline }).first()).toBeVisible({ timeout: 15_000 });
    await expect(offlineTab.getByRole('article').filter({ hasText: editSuffix }).first()).toBeVisible({ timeout: 15_000 });
    const coldPhotoBubble = offlineTab.getByRole('article').filter({ hasText: photoCaption }).first();
    await expect(coldPhotoBubble).toBeVisible({ timeout: 15_000 });
    await expect
      .poll(() => coldPhotoBubble.locator('img').first().evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0), {
        timeout: 15_000,
      })
      .toBe(true);
    await offlineTab.close();
    offlineTab = null;

    // 5. Reconnect and verify cards + photo binary flush cleanly to server with zero duplicates and zero leftover dirty rows.
    isOffline = false;
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));

    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 25_000 });
    await expect(page.locator('.sync-badge.is-trouble')).toHaveCount(0);

    let syncedPhotoId = '';
    await expect
      .poll(
        async () => {
          const state = await page.evaluate(
            async ({ after, vid, created, edited, caption }) => {
              let cursor = after;
              const byId = new Map<string, { id: string; vault_id: string; deleted: boolean; payload: string }>();
              for (let i = 0; i < 40; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; vault_id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                for (const r of pull.records) if (r.vault_id === vid) byId.set(r.id, r);
                cursor = pull.next;
                if (!pull.more) break;
              }
              const live = [...byId.values()].filter((r) => !r.deleted);
              const photoRec = live.find((r) => r.payload.includes(caption));
              let pid = '';
              if (photoRec) {
                const parsed = JSON.parse(photoRec.payload) as { content?: { content?: { type?: string; attrs?: { id?: string } }[] } };
                pid = parsed.content?.content?.find((n) => n.type === 'photo')?.attrs?.id ?? '';
              }
              return {
                createdCount: live.filter((r) => r.payload.includes(created)).length,
                editedCount: live.filter((r) => r.payload.includes(edited)).length,
                photoCount: live.filter((r) => r.payload.includes(caption)).length,
                photoId: pid,
              };
            },
            { after: since, vid: vaultId!, created: createdOffline, edited: editSuffix, caption: photoCaption },
          );
          if (state.photoId) syncedPhotoId = state.photoId;
          return state.createdCount === 1 && state.editedCount === 1 && state.photoCount === 1 && !!state.photoId;
        },
        { timeout: 20_000, message: 'offline create, edit, and photo card should converge 1-to-1 on server' },
      )
      .toBe(true);

    // Photo binary must upload via PUT /api/attachments/:id on reconnect and clear pending IndexedDB queue.
    await expect
      .poll(() => uploadedAttachments.get(syncedPhotoId)?.body.byteLength ?? 0, {
        timeout: 20_000,
        message: 'queued offline photo should upload binary bytes on reconnect',
      })
      .toBeGreaterThan(1000);
    expect(uploadedAttachments.get(syncedPhotoId)?.contentType).toMatch(/^image\//);

    await expect
      .poll(
        async () => {
          const stats = await readUserIdb(page, 'u-demo');
          return stats.dirtyCount === 0 && stats.pendingPhotosCount === 0;
        },
        { timeout: 15_000, message: 'IndexedDB dirty and pending photo queues should drain completely after reconnect' },
      )
      .toBe(true);

    expect(pageErrors, 'uncaught page errors during offline queue + reconnect flow').toEqual([]);
  } finally {
    isOffline = false;
    if (offlineTab && !offlineTab.isClosed()) await offlineTab.close().catch(() => undefined);
    await context.setOffline(false).catch(() => undefined);
    if (vaultId) {
      await page.request.delete(`/api/vaults/${encodeURIComponent(vaultId)}`).catch(() => undefined);
    }
    await context.unroute('**/api/attachments/*', handleAttachmentRoute).catch(() => undefined);
  }
});

test('production bundle: PWA manifest, icons, Workbox precache freshness, fallback denylist, and update check', async ({
  context,
  page,
}) => {
  test.setTimeout(90_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));

  await setSessionCookie(context, 'demo-local-session');
  await page.goto('/journal');
  await page.getByRole('button', { name: /Continue as Demo/i }).click();
  await page.waitForURL((u) => u.pathname === '/journal' && !!u.searchParams.get('vault'), { timeout: 20_000 });
  await ensureServiceWorkerControl(page);

  // 1. Validate <link rel="manifest"> and manifest.webmanifest schema + icon reachability.
  const manifestHref = await page.locator('link[rel="manifest"]').getAttribute('href');
  expect(manifestHref).toBe('/manifest.webmanifest');
  const manifestRes = await page.request.get('/manifest.webmanifest');
  expect(manifestRes.status()).toBe(200);
  const manifest = (await manifestRes.json()) as {
    name?: string;
    short_name?: string;
    start_url?: string;
    scope?: string;
    display?: string;
    share_target?: { action?: string };
    icons?: { src: string; type?: string }[];
  };
  expect(manifest.name).toBe('Notes');
  expect(manifest.short_name).toBe('Notes');
  expect(manifest.start_url).toBe('/');
  expect(manifest.scope).toBe('/');
  expect(manifest.display).toBe('standalone');
  expect(manifest.share_target?.action).toBe('/capture');
  expect(manifest.icons?.length ?? 0).toBeGreaterThanOrEqual(4);

  for (const icon of manifest.icons ?? []) {
    const iconUrl = icon.src.startsWith('/') ? icon.src : `/${icon.src}`;
    const res = await page.request.get(iconUrl);
    expect(res.status(), `manifest icon ${iconUrl} should return 200`).toBe(200);
    expect((await res.body()).byteLength, `manifest icon ${iconUrl} should be non-empty`).toBeGreaterThan(100);
  }
  for (const staticAsset of ['/icon.svg', '/apple-touch-icon-180x180.png', '/favicon.ico', '/push-sw.js']) {
    const res = await page.request.get(staticAsset);
    expect(res.status(), `static PWA asset ${staticAsset} should return 200`).toBe(200);
    expect((await res.body()).byteLength).toBeGreaterThan(50);
  }

  // 2. Verify Workbox precache freshness: caches `/` + active hashed entry JS/CSS and excludes heavy globIgnores.
  const cacheAudit = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    const activeScripts = Array.from(document.querySelectorAll<HTMLScriptElement>('script[src*="/assets/"]')).map(
      (s) => new URL(s.src).pathname,
    );
    const activeStyles = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href*="/assets/"]')).map(
      (l) => new URL(l.href).pathname,
    );
    const cacheNames = await caches.keys();
    const precacheName = cacheNames.find((n) => n.startsWith('workbox-precache'));
    const paths: string[] = [];
    if (precacheName) {
      const cache = await caches.open(precacheName);
      const reqs = await cache.keys();
      for (const r of reqs) paths.push(new URL(r.url).pathname);
    }
    return {
      scriptURL: reg.active?.scriptURL ?? '',
      precacheName: precacheName ?? null,
      paths,
      activeAssets: [...activeScripts, ...activeStyles],
    };
  });
  expect(cacheAudit.scriptURL).toMatch(/\/sw\.js$/);
  expect(cacheAudit.precacheName).toBeTruthy();
  expect(cacheAudit.paths).toContain('/');
  expect(cacheAudit.activeAssets.length).toBeGreaterThan(0);
  for (const asset of cacheAudit.activeAssets) {
    expect(cacheAudit.paths, `Workbox precache should contain active asset ${asset}`).toContain(asset);
  }
  for (const excluded of ['face-api', 'models/face', 'libheif', 'heic.worker', 'telegramLive-', 'maplibre-gl', 'stickerAnimation-']) {
    expect(
      cacheAudit.paths.some((p) => p.includes(excluded)),
      `Workbox precache must exclude optional heavy chunk "${excluded}"`,
    ).toBe(false);
  }

  // 3. Verify navigateFallbackDenylist via real browser navigations under the controlling SW
  //    (page.request.get bypasses the SW, so we navigate a tab directly and assert index.html is NOT served).
  const checkPage = await context.newPage();
  try {
    const privacyRes = await checkPage.goto('/privacy.html', { waitUntil: 'domcontentloaded' });
    expect(privacyRes?.status()).toBe(200);
    expect(await checkPage.evaluate(() => !!navigator.serviceWorker?.controller)).toBe(true);
    await expect(checkPage.locator('#root')).toHaveCount(0);
    await expect(checkPage.locator('body')).toContainText(/privacy/i);

    const configRes = await checkPage.goto('/api/config', { waitUntil: 'domcontentloaded' });
    expect(configRes?.status()).toBe(200);
    expect(configRes?.headers()['content-type'] ?? '').toContain('application/json');
    expect(await checkPage.locator('body').innerText()).toMatch(/^\{/);
  } finally {
    await checkPage.close().catch(() => undefined);
  }

  // 4. Verify Settings -> App version "Check for updates" works online and gives offline feedback cleanly.
  await page.goto('/settings');
  const appVersion = page.locator('section').filter({ has: page.getByRole('heading', { name: 'App version', exact: true }) });
  await expect(appVersion).toBeVisible({ timeout: 15_000 });
  const checkBtn = appVersion.getByRole('button', { name: 'Check for updates' });
  await checkBtn.click();
  await expect(appVersion.getByRole('status')).toContainText(/latest version/i, { timeout: 10_000 });

  await context.setOffline(true);
  try {
    await checkBtn.click();
    await expect(appVersion.getByRole('status')).toContainText(/Connect to the internet/i, { timeout: 10_000 });
  } finally {
    await context.setOffline(false).catch(() => undefined);
  }

  expect(pageErrors, 'uncaught page errors during PWA manifest/cache audit').toEqual([]);
});

test('production bundle: multi-account switching and IndexedDB isolation persist across reload under SW', async ({
  context,
  page,
}) => {
  test.setTimeout(120_000);
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));

  const stamp = Date.now().toString(36);
  const demoMarker = `pwa-iso-demo-${stamp}`;
  const samMarker = `pwa-iso-sam-${stamp}`;
  let demoSince = 0;
  let samSince = 0;

  try {
    // Set multi-account cookie containing both Demo and Sam.
    await setSessionCookie(context, 'demo-local-session.demo-local-session-sam');
    await page.goto('/journal');
    await expect(page.getByRole('button', { name: /Continue as Demo/i })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: /Continue as Sam/i })).toBeVisible({ timeout: 15_000 });

    // 1. Sign in as Demo, activate SW, write Demo-only note in Quick notes.
    await page.getByRole('button', { name: /Continue as Demo/i }).click();
    await page.waitForURL((u) => u.pathname === '/journal' && u.searchParams.get('vault') === 'notes-u-demo', { timeout: 20_000 });
    await ensureServiceWorkerControl(page);
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });
    demoSince = await latestSeq(page);

    await page.locator('.composer .ProseMirror').first().click();
    await page.keyboard.type(demoMarker);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: demoMarker })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });

    // 2. Switch to Sam via SidebarAccount UI, wait for sync, write Sam-only note in Sam's Quick notes.
    await page.getByRole('button', { name: 'Demo (demo@demo.test): switch account or sign out' }).click();
    await page.locator('.account-menu .account-menu__item', { hasText: /sam@demo\.test/i }).click();
    await expect(page.getByRole('button', { name: 'Sam (sam@demo.test): switch account or sign out' })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.locator('.boot')).toHaveCount(0);
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });
    samSince = await latestSeq(page, 'u-demo-sam');

    await page.goto('/journal?vault=notes-u-demo-sam');
    await expect(page.locator('.composer .ProseMirror').first()).toBeVisible({ timeout: 15_000 });
    await page.locator('.composer .ProseMirror').first().click();
    await page.keyboard.type(samMarker);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: samMarker })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });

    // 3. Reload while signed in as Sam under SW control -> Sam stays active, sees samMarker, never sees demoMarker.
    await page.reload();
    await expect(page.locator('.boot')).toHaveCount(0);
    expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    expect(
      await page.evaluate(() => {
        const raw = localStorage.getItem('notes-app:account');
        return raw ? (JSON.parse(raw) as { id?: string }).id : null;
      }),
    ).toBe('u-demo-sam');
    await expect(page.locator('.bubble__lines', { hasText: samMarker })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.bubble__lines', { hasText: demoMarker })).toHaveCount(0);

    // Verify per-account IndexedDB isolation directly!
    const [demoIdb, samIdb] = await Promise.all([
      readUserIdb(page, 'u-demo', demoMarker),
      readUserIdb(page, 'u-demo-sam', samMarker),
    ]);
    const [demoHasSam, samHasDemo] = await Promise.all([
      readUserIdb(page, 'u-demo', samMarker),
      readUserIdb(page, 'u-demo-sam', demoMarker),
    ]);
    expect(demoIdb.hasText).toBe(true);
    expect(samIdb.hasText).toBe(true);
    expect(demoHasSam.hasText, 'Demo IDB must never contain Sam private notes').toBe(false);
    expect(samHasDemo.hasText, 'Sam IDB must never contain Demo private notes').toBe(false);

    // Search as Sam must match samMarker and return no results for demoMarker.
    await page.goto(`/search?q=${encodeURIComponent(samMarker)}`);
    await expect(page.locator('.search-results')).toContainText(samMarker, { timeout: 15_000 });
    await page.goto(`/search?q=${encodeURIComponent(demoMarker)}`);
    await expect(page.getByText(`No results for “${demoMarker}”.`)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.search-results')).toHaveCount(0);

    // 4. Switch back to Demo via UI and reload -> Demo stays active, sees demoMarker, never sees samMarker.
    await page.getByRole('button', { name: 'Sam (sam@demo.test): switch account or sign out' }).click();
    await page.locator('.account-menu .account-menu__item', { hasText: /demo@demo\.test/i }).click();
    await expect(page.getByRole('button', { name: 'Demo (demo@demo.test): switch account or sign out' })).toBeVisible({
      timeout: 20_000,
    });
    await page.goto('/journal?vault=notes-u-demo');
    await page.reload();
    await expect(page.locator('.boot')).toHaveCount(0);
    expect(
      await page.evaluate(() => {
        const raw = localStorage.getItem('notes-app:account');
        return raw ? (JSON.parse(raw) as { id?: string }).id : null;
      }),
    ).toBe('u-demo');
    await expect(page.locator('.bubble__lines', { hasText: demoMarker })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.bubble__lines', { hasText: samMarker })).toHaveCount(0);

    expect(pageErrors, 'uncaught page errors during multi-account PWA isolation flow').toEqual([]);
  } finally {
    await setSessionCookie(context, 'demo-local-session-sam').catch(() => undefined);
    await cleanupCards(page, samMarker, samSince);
    await setSessionCookie(context, 'demo-local-session').catch(() => undefined);
    await cleanupCards(page, demoMarker, demoSince);
  }
});

test('production bundle: stale/poisoned entry chunk triggers automatic recovery instead of a blank page', async ({ page }) => {
  let blockedOnce = false;
  await page.route(/\/assets\/index-[^/]+\.js$/, async (route) => {
    if (!blockedOnce) {
      blockedOnce = true;
      // Simulate the pre-fix Cloudflare SPA fallback returning 200 text/html for an old hashed chunk.
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<!doctype html><html><body>stale html</body></html>',
      });
      return;
    }
    await route.continue();
  });

  await page.goto('/');
  // Watchdog detects the failed boot, clears caches/SW, reloads once, and the real app mounts cleanly.
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 15_000 });
  expect(blockedOnce).toBe(true);
});
