import { expect, test, type Page } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

interface VaultMeta {
  id: string;
  name: string;
  members?: number;
  encryption?: unknown;
  lock?: string;
  withheld?: boolean;
}

/** Resolves the signed-in account's default personal space and shared Family space via `/api/me`. */
async function resolveAccountVaults(page: Page): Promise<{ personal: VaultMeta; shared?: VaultMeta }> {
  const res = await page.request.get('/api/me');
  expect(res.ok(), `/api/me failed with status ${res.status()}`).toBe(true);
  const me = (await res.json()) as { vaults?: VaultMeta[] };
  const unlocked = (me.vaults ?? []).filter((v) => !v.encryption && v.lock !== 'pin' && !v.withheld);
  const personal = unlocked.find((v) => (v.members ?? 1) === 1 && /quick notes/i.test(v.name)) ?? unlocked.find((v) => (v.members ?? 1) === 1);
  const shared = unlocked.find((v) => (v.members ?? 1) > 1 && v.name === 'Family') ?? unlocked.find((v) => (v.members ?? 1) > 1);
  expect(personal, 'expected an unlocked personal space').toBeDefined();
  return { personal: personal!, shared };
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

/** Visits a route cleanly after any BackStack overlay unwind, waiting for boot and page header to mount. */
async function openRoute(page: Page, path: string) {
  await page
    .waitForFunction(() => !(window.history.state as { usr?: { overlay?: unknown } } | null)?.usr?.overlay, null, { timeout: 2_000 })
    .catch(() => {});
  await page.goto(path);
  await expect(page.locator('.boot')).toHaveCount(0);
  await expect(page.locator('.page__head').first()).toBeVisible({ timeout: 15_000 });
}

test('high-risk: multi-account switching isolates private notes and search across desktop, mobile, and dark mode', async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const page = await ctx.newPage();
  const guard = watchPageErrors(page);

  const stamp = Date.now();
  const demoOnlyNote = `e2e-iso-demo-${stamp}`;
  const samOnlyNote = `e2e-iso-sam-${stamp}`;
  let demoSince = 0;
  let samSince = 0;

  try {
    // 1. Sign in as Demo and create a Demo-only note in Demo's personal space.
    await signInDemo(page, 'demo');
    demoSince = await latestSeq(page);
    const demoVaults = await resolveAccountVaults(page);

    await openRoute(page, `/journal?vault=${encodeURIComponent(demoVaults.personal.id)}`);
    const composer = page.locator('.ProseMirror').first();
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type(demoOnlyNote);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: demoOnlyNote })).toBeVisible({ timeout: 15_000 });
    await waitForCardSync(page, demoSince, demoOnlyNote);

    // 2. Sign in as Sam in the SAME browser context (multi-account session).
    await signInDemo(page, 'sam');
    samSince = await latestSeq(page);
    const samVaults = await resolveAccountVaults(page);
    expect(samVaults.personal.id, 'Sam personal space must differ from Demo personal space').not.toBe(demoVaults.personal.id);

    // Write a Sam-only note first so Sam's local index is demonstrably populated before negative isolation checks.
    await openRoute(page, `/journal?vault=${encodeURIComponent(samVaults.personal.id)}`);
    await expect(page.locator('.ProseMirror').first()).toBeVisible();
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.type(samOnlyNote);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: samOnlyNote })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.bubble__lines', { hasText: demoOnlyNote })).toHaveCount(0);
    await waitForCardSync(page, samSince, samOnlyNote);

    // Positive search check for Sam's own note, followed by negative check proving Demo's note is invisible to Sam.
    await openRoute(page, `/search?q=${encodeURIComponent(samOnlyNote)}`);
    await expect(page.locator('.search-results')).toContainText(samOnlyNote, { timeout: 15_000 });

    await openRoute(page, `/search?q=${encodeURIComponent(demoOnlyNote)}`);
    await expect(page.locator('.search-box')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(`No results for “${demoOnlyNote}”.`)).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.search-results')).toHaveCount(0);

    // 3. Switch back to Demo via the desktop in-app SidebarAccount switcher UI.
    const accountBtn = page.locator('aside button.sidebar__account');
    await expect(accountBtn).toBeVisible();
    await accountBtn.click();
    const accountMenu = page.locator('.account-menu');
    await expect(accountMenu).toBeVisible();
    await accountMenu.locator('button.account-menu__item', { hasText: 'demo@demo.test' }).click();
    await expect(page.locator('aside button.sidebar__account')).toContainText('demo@demo.test', { timeout: 15_000 });
    await expect(page.locator('.boot')).toHaveCount(0);

    // Demo must see Demo's note, and must NEVER see Sam's note in stream or search.
    await openRoute(page, `/journal?vault=${encodeURIComponent(demoVaults.personal.id)}`);
    await expect(page.locator('.bubble__lines', { hasText: demoOnlyNote })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.bubble__lines', { hasText: samOnlyNote })).toHaveCount(0);
    await assertLayoutInvariants(page, 'multi-account desktop light (Demo space)', { expectDark: false });

    await openRoute(page, `/search?q=${encodeURIComponent(samOnlyNote)}`);
    await expect(page.locator('.search-box')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(`No results for “${samOnlyNote}”.`)).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.search-results')).toHaveCount(0);

    // 4. Switch to mobile (390x844) + dark mode and switch back to Sam via the mobile AccountSwitcher in /settings.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await openRoute(page, '/settings');
    const switcher = page.locator('.account-switcher');
    await expect(switcher).toBeVisible({ timeout: 15_000 });
    await assertLayoutInvariants(page, 'multi-account phone dark (/settings AccountSwitcher)', { expectDark: true });

    await switcher.locator('button.account-menu__item', { hasText: /sam/i }).click();
    await expect(switcher.locator('.account-menu__me')).toContainText(/sam/i, { timeout: 15_000 });
    await expect(page.locator('.boot')).toHaveCount(0);

    // Reload while signed in as Sam to verify active account and isolation persist across full page reload.
    await openRoute(page, `/journal?vault=${encodeURIComponent(samVaults.personal.id)}`);
    await page.reload();
    await expect(page.locator('.boot')).toHaveCount(0);
    await expect(page.locator('.bubble__lines', { hasText: samOnlyNote })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.bubble__lines', { hasText: demoOnlyNote })).toHaveCount(0);
    await assertLayoutInvariants(page, 'multi-account phone dark (Sam space after reload)', { expectDark: true });
    guard.assertClean();
  } finally {
    // Clean up both accounts' temporary notes cleanly.
    await signInDemo(page, 'sam').catch(() => {});
    await cleanupDemoCardsContaining(page, samOnlyNote, samSince).catch(() => {});
    await signInDemo(page, 'demo').catch(() => {});
    await cleanupDemoCardsContaining(page, demoOnlyNote, demoSince).catch(() => {});
    await ctx.close();
  }
});

test('high-risk: E2EE + hidden space secrecy, wrong-PIN rejection, search exclusion, and Ctrl+Shift+L eviction', async ({ browser }) => {
  test.setTimeout(120_000);
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const page = await ctx.newPage();
  const guard = watchPageErrors(page);

  const stamp = Date.now();
  const vaultName = `E2E Hidden E2EE ${stamp}`;
  const secretMarker = `機密筆記-e2e-e2ee-${stamp}`;
  const pin = '5353';
  let vaultId: string | null = null;

  try {
    await signInDemo(page, 'demo');

    // 1. Create an End-to-End Encrypted space and dismiss the recovery key dialog.
    await openRoute(page, '/vaults/new');
    await page.getByLabel('Space name').fill(vaultName);
    await page.getByRole('radio', { name: /End-to-End Encrypted/ }).check();
    await page.getByLabel('PIN', { exact: true }).fill(pin);
    await page.getByRole('button', { name: 'Create space' }).click();

    const recoveryDialog = page.getByRole('alertdialog', { name: 'Your recovery key' });
    await expect(recoveryDialog).toBeVisible({ timeout: 15_000 });
    await recoveryDialog.getByLabel("I've saved my recovery key").check();
    await recoveryDialog.getByRole('button', { name: 'Done' }).click();
    await expect(recoveryDialog).toHaveCount(0);

    await expect
      .poll(
        async () => {
          vaultId = await page.evaluate(async (name) => {
            const me = (await (await fetch('/api/me')).json()) as { vaults: { id: string; name: string }[] };
            return me.vaults.find((v) => v.name === name)?.id ?? null;
          }, vaultName);
          return vaultId;
        },
        { timeout: 15_000, message: 'new encrypted space should sync to /api/me' },
      )
      .toBeTruthy();

    // 2. Write a CJK + Latin secret note via SPA navigation (key stays unlocked in memory) and verify e1: ciphertext on wire.
    const since = await latestSeq(page);
    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId!)}"]`).click();
    const composer = page.locator('.ProseMirror').first();
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type(secretMarker);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: secretMarker })).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ after, vid, needle }) => {
              let cursor = after;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { vault_id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                const hit = pull.records.find((r) => !r.deleted && r.vault_id === vid);
                if (hit) return hit.payload.startsWith('e1:') && !hit.payload.includes(needle) && !hit.payload.includes('機密筆記');
                cursor = pull.next;
                if (!pull.more) break;
              }
              return false;
            },
            { after: since, vid: vaultId!, needle: secretMarker },
          ),
        { timeout: 15_000, message: 'encrypted note must reach server only as e1: ciphertext' },
      )
      .toBe(true);

    // 3. Mark the E2EE space as Hidden and lock it.
    await page.getByRole('button', { name: `More in ${vaultName}` }).click();
    await page.getByRole('menuitemradio', { name: 'Space settings' }).click();
    await page.getByRole('link', { name: /Privacy & AI/ }).click();
    const hideToggle = page.getByLabel('Hide this space until it is unlocked');
    await hideToggle.click();
    await expect(hideToggle).toBeChecked();
    await page.getByRole('button', { name: 'Lock now' }).click();

    // 4. Verify complete secrecy while locked & hidden: absent from sidebar, /vaults/spaces, /search, and direct URL.
    await openRoute(page, '/vaults/spaces');
    // Confirm populated spaces list has rendered before negative presence assertions.
    await expect(page.getByRole('main').getByText('Personal')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('aside').getByText(vaultName)).toHaveCount(0);
    await expect(page.getByRole('main').getByText(vaultName)).toHaveCount(0);

    await openRoute(page, `/search?q=${encodeURIComponent(secretMarker)}`);
    await expect(page.locator('.search-box')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(`No results for “${secretMarker}”.`)).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.search-results')).toHaveCount(0);
    await expect(page.locator('.search-spaces')).toHaveCount(0);
    await expect(page.getByRole('main').getByText(vaultName)).toHaveCount(0);

    await openRoute(page, `/journal?vault=${encodeURIComponent(vaultId!)}`);
    await expect(page.locator('.page__head h1')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.page__head h1')).not.toContainText(vaultName);
    await expect(page.locator('.bubble__lines', { hasText: secretMarker })).toHaveCount(0);

    // 5. Wrong PIN on /vaults/hidden must be rejected cleanly and keep the space hidden.
    await openRoute(page, '/vaults/hidden');
    const hiddenPinInput = page.getByLabel('PIN for a hidden space');
    await hiddenPinInput.fill('9999');
    await hiddenPinInput.press('Enter');
    await expect(page.getByText("That PIN isn't right.")).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('aside').getByText(vaultName)).toHaveCount(0);
    await assertLayoutInvariants(page, 'hidden space wrong-PIN desktop light', { expectDark: false });

    // 6. Correct PIN unlocks the hidden E2EE space and decrypts the secret note.
    await hiddenPinInput.fill(pin);
    await hiddenPinInput.press('Enter');
    await page.waitForURL((u) => u.pathname === '/vaults/spaces', { timeout: 15_000 });
    await expect(page.getByRole('main').getByText(vaultName)).toBeVisible();

    await page.locator(`aside a[href="/journal?vault=${encodeURIComponent(vaultId!)}"]`).click();
    await expect(page.locator('.bubble__lines', { hasText: secretMarker })).toBeVisible({ timeout: 15_000 });

    // 7. Dark mode layout check while unlocked + Ctrl+Shift+L immediate lock & eviction from hidden space.
    await page.emulateMedia({ colorScheme: 'dark' });
    await assertLayoutInvariants(page, 'unlocked hidden E2EE space desktop dark', { expectDark: true });

    await page.keyboard.press('Control+Shift+L');
    await expect(page.locator('.bubble__lines', { hasText: secretMarker })).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator('aside').getByText(vaultName)).toHaveCount(0, { timeout: 10_000 });

    // 8. Mobile (390x844) + dark mode /vaults/hidden unlock check.
    await page.setViewportSize({ width: 390, height: 844 });
    await openRoute(page, '/vaults/hidden');
    await expect(page.getByLabel('PIN for a hidden space')).toBeVisible({ timeout: 15_000 });
    await assertLayoutInvariants(page, 'hidden space unlock phone dark', { expectDark: true });
    await page.getByLabel('PIN for a hidden space').fill(pin);
    await page.getByLabel('PIN for a hidden space').press('Enter');
    // `useLeave('/vaults/spaces')` returns to the previous route (/journal spaces home on mobile) or /vaults/spaces.
    await page.waitForURL((u) => u.pathname === '/vaults/spaces' || u.pathname === '/journal', { timeout: 15_000 });
    await expect(page.getByRole('main').getByText(vaultName)).toBeVisible({ timeout: 15_000 });
    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => {});
    }
    await ctx.close();
  }
});

test('high-risk: disappearing timer expiry sweep and view-once single-open lifecycle across sender and recipient', async ({ browser }) => {
  test.setTimeout(120_000);
  const demoCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const samCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  const stamp = Date.now();
  const disappearMarker = `e2e-disappear-${stamp}`;
  const viewOnceSecret = `e2e-viewonce-secret-${stamp}`;
  let demoSince = 0;

  try {
    await signInDemo(demoPage, 'demo');
    demoSince = await latestSeq(demoPage);
    const demoVaults = await resolveAccountVaults(demoPage);
    expect(demoVaults.shared, 'expected a shared Family space for view-once test').toBeDefined();

    // ── Part A: Disappearing entry timer + deterministic expiry sweep ──
    await openRoute(demoPage, `/journal?vault=${encodeURIComponent(demoVaults.personal.id)}`);
    const addBtn = demoPage.locator('.composer button[aria-label="Add"]');
    await expect(addBtn).toBeVisible();
    await addBtn.click();
    await demoPage.getByRole('menuitem', { name: 'Disappearing timer…' }).click();

    const timerDialog = demoPage.getByRole('dialog', { name: 'Disappearing timer' });
    await expect(timerDialog).toBeVisible();
    await timerDialog.getByRole('button', { name: '1 minute' }).click();
    await expect(timerDialog).toHaveCount(0);
    await expect(demoPage.locator('.composer__chip--ephemeral')).toContainText('Disappears in 1m');

    const composer = demoPage.locator('.ProseMirror').first();
    await composer.click();
    await demoPage.keyboard.type(disappearMarker);
    await demoPage.keyboard.press('Enter');

    const disappearBubble = demoPage.getByRole('article').filter({ hasText: disappearMarker });
    await expect(disappearBubble).toBeVisible({ timeout: 15_000 });
    await expect(disappearBubble.locator('.bubble__disappear')).toBeVisible();
    await assertLayoutInvariants(demoPage, 'disappearing entry desktop light', { expectDark: false });

    // Confirm expiresAt synced cleanly to server, then expire it deterministically without sleeping 60s.
    const syncedDisappear = await waitForCardSync(demoPage, demoSince, disappearMarker);
    const parsedDisappear = JSON.parse(syncedDisappear.payload) as { expiresAt?: number };
    expect(typeof parsedDisappear.expiresAt).toBe('number');
    expect(parsedDisappear.expiresAt!).toBeGreaterThan(Date.now());

    // Navigate away briefly before pushing the expired timestamp so live SSE cannot race a page reload
    // mid-IndexedDB rewrite/delete transaction; then reopen the journal so `useChatWaveWatchers` sweeps cleanly on mount.
    await demoPage.goto('about:blank');
    const expiredAt = Date.now() - 5_000;
    const expiredBody = { ...(JSON.parse(syncedDisappear.payload) as Record<string, unknown>), expiresAt: expiredAt };
    const pushRes = await demoPage.request.post('/api/sync/push', {
      data: {
        records: [
          {
            id: syncedDisappear.id,
            vault_id: syncedDisappear.vault_id,
            updated_at: Math.max(Date.now(), syncedDisappear.updated_at + 1000),
            deleted: false,
            seq: syncedDisappear.seq,
            expires_at: expiredAt,
            payload: JSON.stringify(expiredBody),
          },
        ],
      },
    });
    expect(pushRes.ok(), `pushing expired card record failed: ${pushRes.status()}`).toBe(true);
    const pushJson = (await pushRes.json()) as { results?: { id?: string; status?: string }[] };
    expect(pushJson.results?.[0]?.status, 'server must accept expired card update').toBe('ok');

    await openRoute(demoPage, `/journal?vault=${encodeURIComponent(demoVaults.personal.id)}`);
    await expect(demoPage.getByRole('article').first()).toBeVisible({ timeout: 15_000 });

    // Confirm the client watcher truly swept, scrubbed plaintext, and synced `deleted: true` to the server.
    await expect
      .poll(
        async () =>
          demoPage.evaluate(
            async ({ after, cid, needle }) => {
              let cursor = after;
              let latest: { deleted: boolean; payload: string } | null = null;
              for (let i = 0; i < 30; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                for (const r of pull.records) if (r.id === cid) latest = r;
                cursor = pull.next;
                if (!pull.more) break;
              }
              return !!latest && latest.deleted === true && !latest.payload.includes(needle);
            },
            { after: syncedDisappear.seq, cid: syncedDisappear.id, needle: disappearMarker },
          ),
        { timeout: 15_000, message: 'expired disappearing card should be scrubbed and soft-deleted on server' },
      )
      .toBe(true);

    await expect(demoPage.getByRole('article').filter({ hasText: disappearMarker })).toHaveCount(0);
    await openRoute(demoPage, '/trash');
    await expect(demoPage.locator('.sync-badge[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });
    await expect(demoPage.getByRole('main').getByText(disappearMarker)).toHaveCount(0);

    // ── Part B: View-once lifecycle across Demo (sender) -> Sam (recipient, phone + dark mode) ──
    await openRoute(demoPage, `/journal?vault=${encodeURIComponent(demoVaults.shared!.id)}`);
    await expect(demoPage.locator('.composer button[aria-label="Add"]')).toBeVisible();
    await demoPage.locator('.composer button[aria-label="Add"]').click();
    await demoPage.getByRole('menuitemcheckbox', { name: 'View once' }).click();
    await expect(demoPage.locator('.composer__chip--ephemeral')).toContainText('View once');

    await demoPage.locator('.ProseMirror').first().click();
    await demoPage.keyboard.type(viewOnceSecret);
    await demoPage.keyboard.press('Enter');

    const syncedViewOnce = await waitForCardSync(demoPage, demoSince, viewOnceSecret);
    const senderBubble = demoPage.locator(`article.bubble--view-once[data-card-id="${syncedViewOnce.id}"]`);
    await expect(senderBubble).toBeVisible({ timeout: 15_000 });
    const senderPill = senderBubble.locator('button.view-once-pill');
    await expect(senderPill).toContainText('View-once message · Sent');
    await expect(senderPill).toBeDisabled();
    await expect(senderBubble).not.toContainText(viewOnceSecret);

    // Recipient (Sam on mobile 390x844 dark mode) opens shared Family space and sees sealed pill with zero plaintext leak.
    await signInDemo(samPage, 'sam');
    const samVaults = await resolveAccountVaults(samPage);
    expect(samVaults.shared?.id).toBe(demoVaults.shared!.id);
    await openRoute(samPage, `/journal?vault=${encodeURIComponent(samVaults.shared!.id)}`);

    const recipientBubble = samPage.locator(`article.bubble--view-once[data-card-id="${syncedViewOnce.id}"]`);
    await expect(recipientBubble).toBeVisible({ timeout: 15_000 });
    const recipientPill = recipientBubble.locator('button.view-once-pill');
    await expect(recipientPill).toContainText('Tap to view message once');
    await expect(recipientPill).toBeEnabled();
    // Secret plaintext must not be rendered anywhere in the visible page before opening.
    const bodyBeforeOpen = await samPage.locator('body').innerText();
    expect(bodyBeforeOpen).not.toContain(viewOnceSecret);
    await assertLayoutInvariants(samPage, 'view-once sealed phone dark', { expectDark: true, checkPhoneNotifyHidden: true });

    // Sam opens the view-once entry -> server records consumption -> modal reveals secret -> close -> permanently Opened across reload.
    const consumePostPromise = samPage.waitForResponse(
      (res) => res.url().includes(`/api/cards/${encodeURIComponent(syncedViewOnce.id)}/view-once`) && res.request().method() === 'POST',
      { timeout: 15_000 },
    );
    await recipientPill.click();
    const viewOnceModal = samPage.getByRole('dialog', { name: 'View-once entry' });
    await expect(viewOnceModal).toBeVisible({ timeout: 10_000 });
    await expect(viewOnceModal).toContainText(viewOnceSecret);
    const consumeRes = await consumePostPromise;
    expect(consumeRes.ok(), `POST /api/view-once failed: ${consumeRes.status()}`).toBe(true);
    await assertLayoutInvariants(samPage, 'view-once modal phone dark', { expectDark: true });

    await viewOnceModal.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(viewOnceModal).toHaveCount(0);
    await expect(recipientPill).toContainText('View-once message · Opened');
    await expect(recipientPill).toBeDisabled();
    expect(await samPage.locator('body').innerText()).not.toContain(viewOnceSecret);

    // Full reload must preserve consumed state so view-once content cannot be replayed.
    await samPage.reload();
    await expect(samPage.locator('.boot')).toHaveCount(0);
    const reloadedPill = samPage.locator(`article.bubble--view-once[data-card-id="${syncedViewOnce.id}"] button.view-once-pill`);
    await expect(reloadedPill).toContainText('View-once message · Opened', { timeout: 15_000 });
    await expect(reloadedPill).toBeDisabled();
    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    await cleanupDemoCardsContaining(demoPage, disappearMarker, demoSince).catch(() => {});
    await cleanupDemoCardsContaining(demoPage, viewOnceSecret, demoSince).catch(() => {});
    await demoCtx.close();
    await samCtx.close();
  }
});
