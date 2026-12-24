import { expect, test, type Page } from '@playwright/test';
import { latestSeq, signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

async function waitForSyncIdle(page: Page, timeout = 45_000) {
  await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout });
}

async function waitForOverlayMarked(page: Page) {
  await expect
    .poll(() => page.evaluate(() => Boolean((window.history.state as { usr?: { overlay?: boolean } } | null)?.usr?.overlay)), {
      timeout: 5_000,
    })
    .toBe(true);
}

function spaceLink(page: Page, exactName: string) {
  return page
    .getByRole('navigation', { name: 'Spaces' })
    .locator('a.nav-chat', { has: page.locator('.nav-chat__name', { hasText: new RegExp(`^${exactName}$`) }) })
    .first();
}

test.describe('chaos and stress E2E', () => {
  test('two-tab offline edit storm on same and different entries converges with conflict copy, zero lost text, and idle sync', async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    let offlineA = false;
    let offlineB = false;
    const isOfflineConsole = (text: string) =>
      text.includes('ERR_INTERNET_DISCONNECTED') || text.includes('Failed to fetch') || text.includes('Failed to load resource');
    const guardA = watchPageErrors(pageA, { allowConsole: (t) => offlineA && isOfflineConsole(t) });
    const guardB = watchPageErrors(pageB, { allowConsole: (t) => offlineB && isOfflineConsole(t) });

    const stamp = Date.now().toString(36);
    const spaceName = `E2E Chaos Storm ${stamp}`;
    const sharedBase = `chaos-shared-${stamp}`;
    const onlyABase = `chaos-onlyA-${stamp}`;
    const onlyBBase = `chaos-onlyB-${stamp}`;
    const editSharedA = `branchA-${stamp}`;
    const editSharedB = `branchB-${stamp}`;
    const editOnlyA = `updatedA-${stamp}`;
    const editOnlyB = `updatedB-${stamp}`;
    const newOfflineA = `chaos-newA-${stamp}`;
    const newOfflineB = `chaos-newB-${stamp}`;
    let vaultId: string | null = null;

    try {
      await signInDemo(pageA, 'demo');
      await signInDemo(pageB, 'demo');
      const since = await latestSeq(pageA);

      // 1. Create an isolated space so the offline storm never touches seeded demo cards.
      const createRes = await pageA.request.post('/api/vaults', { data: { name: spaceName } });
      expect(createRes.status()).toBe(201);
      vaultId = ((await createRes.json()) as { id: string }).id;

      await Promise.all([
        pageA.goto(`/journal?vault=${encodeURIComponent(vaultId)}`),
        pageB.goto(`/journal?vault=${encodeURIComponent(vaultId)}`),
      ]);
      await waitForSyncIdle(pageA);
      await waitForSyncIdle(pageB);

      // 2. Seed 3 online entries on Tab A and verify all 3 arrive on Tab B.
      const composerA = pageA.locator('.composer .ProseMirror').first();
      await expect(composerA).toBeVisible();
      for (const text of [sharedBase, onlyABase, onlyBBase]) {
        await composerA.click();
        await pageA.keyboard.type(text);
        await pageA.keyboard.press('Enter');
        await expect(pageA.getByRole('article').filter({ hasText: text }).first()).toBeVisible({ timeout: 10_000 });
        await expect(composerA).toHaveText('', { timeout: 10_000 });
      }
      await waitForSyncIdle(pageA);
      for (const text of [sharedBase, onlyABase, onlyBBase]) {
        await expect(pageB.getByRole('article').filter({ hasText: text }).first()).toBeVisible({ timeout: 15_000 });
      }

      // Warm lazy EntrySheet module on both tabs while online (Vite dev has no precached Service Worker).
      for (const p of [pageA, pageB]) {
        await p.getByRole('article').filter({ hasText: sharedBase }).first().dblclick();
        const warmSheet = p.getByRole('dialog', { name: 'Note' });
        await expect(warmSheet).toBeVisible({ timeout: 10_000 });
        await warmSheet.getByRole('button', { name: 'Done' }).click();
        await expect(warmSheet).toHaveCount(0);
      }

      // 3. Disconnect BOTH tabs simultaneously and apply diverging edits on the SAME entry + disjoint entries + new offline notes.
      offlineA = true;
      offlineB = true;
      await Promise.all([ctxA.setOffline(true), ctxB.setOffline(true)]);

      const editInSheet = async (p: Page, match: string, suffix: string) => {
        const bubble = p.getByRole('article').filter({ hasText: match }).first();
        await bubble.dblclick();
        const sheet = p.getByRole('dialog', { name: 'Note' });
        await expect(sheet).toBeVisible({ timeout: 10_000 });
        await sheet.locator('.ProseMirror').first().click();
        await p.keyboard.press('End');
        await p.keyboard.type(` ${suffix}`);
        await sheet.getByRole('button', { name: 'Done' }).click();
        await expect(sheet).toHaveCount(0);
        await expect(p.getByRole('article').filter({ hasText: suffix }).first()).toBeVisible({ timeout: 10_000 });
      };

      const composeOffline = async (p: Page, text: string) => {
        const comp = p.locator('.composer .ProseMirror').first();
        await comp.click();
        await p.keyboard.type(text);
        await p.keyboard.press('Enter');
        await expect(p.getByRole('article').filter({ hasText: text })).toHaveCount(1, { timeout: 10_000 });
        await expect(comp).toHaveText('', { timeout: 10_000 });
      };

      // Tab A storm while offline.
      await editInSheet(pageA, sharedBase, editSharedA);
      await editInSheet(pageA, onlyABase, editOnlyA);
      await composeOffline(pageA, newOfflineA);

      // Tab B storm while offline (happens after Tab A so updated_at diverges deterministically).
      await editInSheet(pageB, sharedBase, editSharedB);
      await editInSheet(pageB, onlyBBase, editOnlyB);
      await composeOffline(pageB, newOfflineB);

      // 4. Reconnect Tab A first, let it push cleanly, then reconnect Tab B so true server-side conflict resolution triggers.
      await ctxA.setOffline(false);
      await pageA.evaluate(() => window.dispatchEvent(new Event('online')));
      await waitForSyncIdle(pageA);
      offlineA = false;

      await ctxB.setOffline(false);
      await pageB.evaluate(() => window.dispatchEvent(new Event('online')));
      await waitForSyncIdle(pageB);
      await waitForSyncIdle(pageA);
      offlineB = false;

      // Neither tab may remain in trouble or with unsynced marks.
      for (const p of [pageA, pageB]) {
        await expect(p.locator('.sync-badge.is-trouble')).toHaveCount(0);
        await expect(p.locator('.sync-mark')).toHaveCount(0);
        await expect(p.locator('.sync-badge[data-sync-state="idle"]')).toBeVisible();
      }

      // 5. Verify BOTH tabs converged with zero lost text and the rescued `(conflict copy)` visible.
      for (const p of [pageA, pageB]) {
        await expect(p.getByRole('article').filter({ hasText: editSharedA })).toHaveCount(1, { timeout: 20_000 });
        await expect(p.getByRole('article').filter({ hasText: editSharedB })).toHaveCount(1, { timeout: 20_000 });
        await expect(p.getByRole('article').filter({ hasText: '(conflict copy)' })).toHaveCount(1, { timeout: 20_000 });
        await expect(p.getByRole('article').filter({ hasText: editOnlyA })).toHaveCount(1, { timeout: 20_000 });
        await expect(p.getByRole('article').filter({ hasText: editOnlyB })).toHaveCount(1, { timeout: 20_000 });
        await expect(p.getByRole('article').filter({ hasText: newOfflineA })).toHaveCount(1, { timeout: 20_000 });
        await expect(p.getByRole('article').filter({ hasText: newOfflineB })).toHaveCount(1, { timeout: 20_000 });
      }

      // 6. Verify canonical server state via /api/sync/pull?since= has exact 1-to-1 convergence with zero duplicates or truncation.
      const serverCheck = await pageB.evaluate(
        async ({ after, vid, sA, sB, oA, oB, nA, nB }) => {
          let cursor = after;
          let more = false;
          const byId = new Map<string, { vault_id: string; deleted: boolean; payload: string }>();
          for (let i = 0; i < 60; i++) {
            const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
              records: { id: string; vault_id: string; deleted: boolean; payload: string }[];
              next: number;
              more: boolean;
            };
            for (const r of pull.records) if (r.vault_id === vid) byId.set(r.id, r);
            cursor = pull.next;
            more = pull.more;
            if (!pull.more) break;
          }
          const live = [...byId.values()].filter((r) => !r.deleted);
          return {
            truncated: more,
            totalLive: live.length,
            sharedA: live.filter((r) => r.payload.includes(sA)).length,
            sharedB: live.filter((r) => r.payload.includes(sB)).length,
            conflictCopy: live.filter((r) => r.payload.includes('(conflict copy)')).length,
            onlyA: live.filter((r) => r.payload.includes(oA)).length,
            onlyB: live.filter((r) => r.payload.includes(oB)).length,
            newA: live.filter((r) => r.payload.includes(nA)).length,
            newB: live.filter((r) => r.payload.includes(nB)).length,
          };
        },
        {
          after: since,
          vid: vaultId,
          sA: editSharedA,
          sB: editSharedB,
          oA: editOnlyA,
          oB: editOnlyB,
          nA: newOfflineA,
          nB: newOfflineB,
        },
      );
      expect(serverCheck).toEqual({
        truncated: false,
        totalLive: 6, // shared winner + conflict copy + onlyA + onlyB + newA + newB
        sharedA: 1,
        sharedB: 1,
        conflictCopy: 1,
        onlyA: 1,
        onlyB: 1,
        newA: 1,
        newB: 1,
      });

      guardA.assertClean();
      guardB.assertClean();
    } finally {
      await ctxA.setOffline(false).catch(() => undefined);
      await ctxB.setOffline(false).catch(() => undefined);
      await ctxA.close().catch(() => undefined);
      if (vaultId) {
        await pageB.request.delete(`/api/vaults/${encodeURIComponent(vaultId)}`).catch(() => undefined);
      }
      await ctxB.close().catch(() => undefined);
    }
  });

  test('hard browser reload mid-edit in EntrySheet and composer preserves draft/edit and keeps BackStack history clean', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const guard = watchPageErrors(page);

    const stamp = Date.now().toString(36);
    const spaceName = `E2E Reload ${stamp}`;
    const baseText = `reload-base-${stamp}`;
    const draftText = `unsent-composer-draft-${stamp}`;
    const midEditSuffix = `mid-edit-survived-${stamp}`;
    let vaultId: string | null = null;

    try {
      await signInDemo(page, 'demo');
      const createRes = await page.request.post('/api/vaults', { data: { name: spaceName } });
      expect(createRes.status()).toBe(201);
      vaultId = ((await createRes.json()) as { id: string }).id;

      await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
      await waitForSyncIdle(page);

      // 1. Seed a note in the temporary space.
      const composer = page.locator('.composer .ProseMirror').first();
      await expect(composer).toBeVisible();
      await composer.click();
      await page.keyboard.type(baseText);
      await page.keyboard.press('Enter');
      await expect(page.getByRole('article').filter({ hasText: baseText }).first()).toBeVisible({ timeout: 10_000 });
      await expect(composer).toHaveText('', { timeout: 10_000 });
      await waitForSyncIdle(page);

      // 2. Type an unsent draft in the composer, then hard-reload immediately -> draft must survive!
      await composer.click();
      await page.keyboard.type(draftText);
      await expect(composer).toContainText(draftText);
      await page.reload();
      await expect(page.locator('.composer .ProseMirror').first()).toContainText(draftText, { timeout: 15_000 });

      // Clear the composer draft cleanly so it doesn't interfere with EntrySheet assertions.
      await page.locator('.composer .ProseMirror').first().click();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('Backspace');
      await expect(page.locator('.composer .ProseMirror').first()).toHaveText('');

      // 3. Open EntrySheet, type inside the 300ms debounce window, and immediately hard-reload!
      //    Editor.tsx flushes on `pagehide` -> repository crash journal replays cleanly after reload.
      await page.getByRole('article').filter({ hasText: baseText }).first().dblclick();
      const sheet = page.getByRole('dialog', { name: 'Note' });
      await expect(sheet).toBeVisible({ timeout: 10_000 });
      const sheetEditor = sheet.locator('.ProseMirror').first();
      await sheetEditor.click();
      await page.keyboard.press('End');
      await page.keyboard.type(` ${midEditSuffix}`);
      await expect(sheetEditor).toContainText(midEditSuffix);

      await page.reload();

      // EntrySheet route reloads with BOTH original text and the mid-edit suffix intact.
      const reloadedSheet = page.getByRole('dialog', { name: 'Note' });
      await expect(reloadedSheet).toBeVisible({ timeout: 15_000 });
      await expect(reloadedSheet.locator('.ProseMirror').first()).toContainText(baseText, { timeout: 15_000 });
      await expect(reloadedSheet.locator('.ProseMirror').first()).toContainText(midEditSuffix, { timeout: 15_000 });

      // BackStack history state after reload must not be stuck on a stale overlay mark.
      const overlayMarked = await page.evaluate(() => !!(window.history.state as { usr?: { overlay?: boolean } } | null)?.usr?.overlay);
      expect(overlayMarked).toBe(false);

      // Open More options inside reloaded EntrySheet -> Back closes ONLY the menu, keeping EntrySheet open.
      await reloadedSheet.getByRole('button', { name: 'More options' }).click();
      const trashItem = reloadedSheet.getByRole('menuitem', { name: 'Move to Trash' });
      await expect(trashItem).toBeVisible();
      await waitForOverlayMarked(page);
      await page.goBack();
      await expect(trashItem).toHaveCount(0);
      await expect(reloadedSheet).toBeVisible();

      // Close EntrySheet cleanly via Done and verify the edited bubble persists and syncs cleanly.
      await reloadedSheet.getByRole('button', { name: 'Done' }).click();
      await expect(reloadedSheet).toHaveCount(0);
      await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
      await expect(page.getByRole('article').filter({ hasText: midEditSuffix }).first()).toBeVisible({ timeout: 15_000 });
      await waitForSyncIdle(page);

      guard.assertClean();
    } finally {
      if (vaultId) {
        await page.request.delete(`/api/vaults/${encodeURIComponent(vaultId)}`).catch(() => undefined);
      }
    }
  });

  test('rapid space switching, search, filter toggling, and Escape/Back unwinding stay clean on desktop and 390x844 mobile', async ({
    browser,
  }) => {
    test.setTimeout(120_000);

    // Part A: Desktop (1280x800) rapid space switching + filter toggling + overlays + Escape unwinding.
    const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const desktop = await desktopCtx.newPage();
    const desktopGuard = watchPageErrors(desktop);

    try {
      await signInDemo(desktop, 'demo');
      await desktop.goto('/journal?vault=notes-u-demo');
      await waitForSyncIdle(desktop);

      // Rapid space switching without waiting for intermediate renders to settle.
      for (const name of ['Personal', 'Work', 'Family', 'Quick notes', 'Personal']) {
        await spaceLink(desktop, name).click();
      }
      await desktop.waitForURL((u) => u.pathname === '/journal' && u.searchParams.get('vault') === 'vault-u-demo', { timeout: 15_000 });
      await expect(desktop.locator('.page__head h1')).toContainText('Personal', { timeout: 10_000 });
      await assertLayoutInvariants(desktop, 'chaos-desktop: after rapid space switch');

      // Rapid filter toggling (Type -> Todos -> Notes -> Clear all).
      await desktop.getByRole('button', { name: /^Type/ }).click();
      await desktop.getByRole('menuitemradio', { name: 'Todos' }).click();
      await desktop.waitForURL((u) => u.searchParams.get('type') === 'todo', { timeout: 10_000 });

      await desktop.getByRole('button', { name: /^Type/ }).click();
      await desktop.getByRole('menuitemradio', { name: 'Notes' }).click();
      await desktop.waitForURL((u) => u.searchParams.get('type') === 'note', { timeout: 10_000 });

      await desktop.getByRole('link', { name: 'Clear all' }).click();
      await desktop.waitForURL((u) => !u.searchParams.get('type') && u.searchParams.get('vault') === 'vault-u-demo', { timeout: 10_000 });

      // In-page search: 1st Escape clears query, 2nd Escape closes search (`PageSearch.tsx`).
      await desktop.getByRole('button', { name: 'Search Personal' }).click();
      const desktopSearch = desktop.getByRole('searchbox');
      await expect(desktopSearch).toBeVisible();
      await desktopSearch.fill('coffee');
      await desktop.keyboard.press('Escape');
      await expect(desktopSearch).toHaveValue('');
      await desktop.keyboard.press('Escape');
      await expect(desktopSearch).toHaveCount(0);

      await desktop.getByRole('button', { name: 'More in Personal' }).click();
      const desktopTrashItem = desktop.getByRole('menuitemradio', { name: 'Trash' });
      await expect(desktopTrashItem).toBeVisible();
      await desktop.keyboard.press('Escape');
      await expect(desktopTrashItem).toHaveCount(0);

      await desktop.keyboard.press('ControlOrMeta+k');
      const palette = desktop.getByRole('dialog');
      await expect(palette).toBeVisible();
      await desktop.keyboard.press('Escape');
      await expect(palette).toHaveCount(0);

      await assertLayoutInvariants(desktop, 'chaos-desktop: settled after overlays');
      desktopGuard.assertClean();
    } finally {
      await desktopCtx.close().catch(() => undefined);
    }

    // Part B: Mobile (390x844) rapid space switching + filter sheet + search + space menu Back unwinding.
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const mobile = await mobileCtx.newPage();
    const mobileGuard = watchPageErrors(mobile);

    try {
      await signInDemo(mobile, 'demo');
      await mobile.goto('/journal');
      const tablist = mobile.getByRole('tablist', { name: 'Sidebar sections' });
      await expect(tablist).toBeVisible({ timeout: 15_000 });

      // Rapid open Quick notes -> Back -> open Personal.
      await spaceLink(mobile, 'Quick notes').click();
      await mobile.waitForURL((u) => u.searchParams.get('vault') === 'notes-u-demo', { timeout: 15_000 });
      await waitForSyncIdle(mobile);

      await mobile.goBack();
      await expect(tablist).toBeVisible({ timeout: 10_000 });
      await spaceLink(mobile, 'Personal').click();
      await mobile.waitForURL((u) => u.searchParams.get('vault') === 'vault-u-demo', { timeout: 15_000 });
      await assertLayoutInvariants(mobile, 'chaos-mobile: Personal stream');

      // Open Type filter sheet -> Back unwinds ONLY the sheet (stays in Personal).
      await mobile.getByRole('button', { name: /^Type/ }).click();
      const todosOpt = mobile.getByRole('menuitemradio', { name: 'Todos' });
      await expect(todosOpt).toBeVisible();
      await waitForOverlayMarked(mobile);
      await mobile.goBack();
      await expect(todosOpt).toHaveCount(0);
      expect(new URL(mobile.url()).searchParams.get('vault')).toBe('vault-u-demo');

      // Open in-page Search -> type query -> Back unwinds ONLY search (stays in Personal).
      await mobile.getByRole('button', { name: 'Search Personal' }).click();
      const mobileSearch = mobile.getByRole('searchbox');
      await expect(mobileSearch).toBeVisible();
      await waitForOverlayMarked(mobile);
      await mobileSearch.fill('coffee');
      await mobile.goBack();
      await expect(mobileSearch).toHaveCount(0);
      expect(new URL(mobile.url()).searchParams.get('vault')).toBe('vault-u-demo');

      // Immediately open space overflow menu -> Back unwinds ONLY menu (exercises consecutive POP cycle!).
      await mobile.getByRole('button', { name: 'More in Personal' }).click();
      const mobileTrashOpt = mobile.getByRole('menuitemradio', { name: 'Trash' });
      await expect(mobileTrashOpt).toBeVisible();
      await waitForOverlayMarked(mobile);
      await mobile.goBack();
      await expect(mobileTrashOpt).toHaveCount(0);
      expect(new URL(mobile.url()).searchParams.get('vault')).toBe('vault-u-demo');

      await assertLayoutInvariants(mobile, 'chaos-mobile: settled after Back unwinding');
      mobileGuard.assertClean();
    } finally {
      await mobileCtx.close().catch(() => undefined);
    }
  });
});
