import { expect, test, type Page } from '@playwright/test';

test('production bundle: first sign-in redirect, SW precache, lazy chunks, and cold offline boot', async ({
  context,
  page,
}) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message || String(err)));

  // 1. Set the local demo session cookie (prod preview has no /demo dev middleware) and load bare /journal.
  await context.addCookies([
    {
      name: 'session',
      value: 'demo-local-session',
      domain: 'localhost',
      path: '/api',
      httpOnly: true,
      sameSite: 'Strict',
    },
  ]);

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
  const swReady = await page.evaluate(async () => {
    if (!('serviceWorker' in navigator)) return false;
    const reg = await navigator.serviceWorker.ready;
    return !!reg.active;
  });
  expect(swReady, 'Workbox service worker should register and activate in production build').toBe(true);

  await page.reload();
  const controlled = await page.evaluate(() => !!navigator.serviceWorker.controller);
  expect(controlled, 'page should be controlled by the Workbox service worker after reload').toBe(true);

  // Wait for sync to finish populating local IndexedDB before going offline.
  await expect(page.getByRole('article').first()).toBeVisible({ timeout: 15_000 });
  const idbCards = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const req = indexedDB.open('notes-app:user:u-demo');
        req.onsuccess = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('cards')) {
            db.close();
            return resolve(0);
          }
          const tx = db.transaction('cards', 'readonly');
          const c = tx.objectStore('cards').count();
          c.onsuccess = () => {
            db.close();
            resolve(c.result);
          };
          c.onerror = () => {
            db.close();
            resolve(0);
          };
        };
        req.onerror = () => resolve(0);
      }),
  );
  expect(idbCards, 'IndexedDB should hold synced cards before offline reload').toBeGreaterThan(10);

  // 3. Exercise lazy-loaded CommandPalette and EntrySheet chunks online in the production build.
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Commands' });
  await expect(palette).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toHaveCount(0);

  // 4. Cut network completely and verify a true cold offline PWA boot + lazy-loaded routes & sheets work offline!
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
    const firstBubble = offlinePage.getByRole('article').first();
    await expect(firstBubble).toBeVisible({ timeout: 15_000 });

    // Open a lazy-loaded route (/settings) while completely offline (proves Workbox precached lazy chunks).
    await offlinePage.getByRole('link', { name: 'Settings' }).click();
    await offlinePage.waitForURL((u) => u.pathname === '/settings', { timeout: 15_000 });
    await expect(offlinePage.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible({ timeout: 15_000 });

    // Navigate back to Quick notes and open a lazy-loaded EntrySheet while still offline.
    await offlinePage.getByRole('link', { name: /Quick notes/i }).first().click();
    await offlinePage.waitForURL((u) => u.searchParams.get('vault') === 'notes-u-demo', { timeout: 15_000 });
    const bubbleOffline = offlinePage.getByRole('article').first();
    await expect(bubbleOffline).toBeVisible({ timeout: 15_000 });
    await bubbleOffline.dblclick();
    const sheet = offlinePage.getByRole('dialog');
    await expect(sheet).toBeVisible({ timeout: 15_000 });
    await offlinePage.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  } finally {
    if (offlinePage && !offlinePage.isClosed()) await offlinePage.close().catch(() => {});
    await context.setOffline(false);
  }

  expect(pageErrors, 'uncaught page errors during production PWA offline flow').toEqual([]);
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
