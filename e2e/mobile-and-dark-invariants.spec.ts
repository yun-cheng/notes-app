import { expect, test, type Page } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

interface VaultInfo {
  id: string;
  name: string;
}

interface DemoVaults {
  personal: VaultInfo;
  shared: VaultInfo;
}

/** Resolves the seeded personal and unlocked shared spaces via `/api/me` instead of hardcoding vault IDs. */
async function resolveDemoVaults(page: Page): Promise<DemoVaults> {
  const res = await page.request.get('/api/me');
  expect(res.ok(), `/api/me status (got ${res.status()})`).toBe(true);
  const me = (await res.json()) as {
    vaults?: { id: string; name: string; members?: number; encryption?: unknown; lock?: string; withheld?: boolean }[];
  };
  expect(Array.isArray(me.vaults), '/api/me should return vaults array').toBe(true);
  const unlocked = (me.vaults ?? []).filter((v) => !v.encryption && v.lock !== 'pin' && !v.withheld);
  const personal =
    unlocked.find((v) => v.id === 'notes-u-demo') ?? unlocked.find((v) => (v.members ?? 1) === 1);
  const shared =
    unlocked.find((v) => (v.members ?? 1) > 1 && v.name === 'Family') ?? unlocked.find((v) => (v.members ?? 1) > 1);
  expect(personal, 'expected a seeded unlocked personal vault').toBeDefined();
  expect(shared, 'expected a seeded unlocked shared vault').toBeDefined();
  return {
    personal: { id: personal!.id, name: personal!.name },
    shared: { id: shared!.id, name: shared!.name },
  };
}

async function visitRoute(page: Page, path: string) {
  // Wait for any overlay sheet/menu BackStack `history.back()` unwind before starting a full navigation.
  await page
    .waitForFunction(() => !(window.history.state as { usr?: { overlay?: unknown } } | null)?.usr?.overlay, null, {
      timeout: 2_000,
    })
    .catch(() => {});
  await page.goto(path);
  await expect(page.locator('.boot')).toHaveCount(0);
  await expect(page.locator('.page__head h1').first()).toBeVisible({ timeout: 15_000 });
}

/** At compact widths (<=859px), the shared-space bell hides from the header and moves into the Space `⋯` sheet. */
async function verifySharedSpaceCompactMenu(
  page: Page,
  sharedVault: VaultInfo,
  prefix: string,
  { expectDark }: { expectDark: boolean },
) {
  await visitRoute(page, `/journal?vault=${encodeURIComponent(sharedVault.id)}`);
  await expect(page.locator('.page__head h1')).toContainText(sharedVault.name, { timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: shared space (${sharedVault.name})`, {
    expectDark,
    checkPhoneNotifyHidden: true,
  });

  const moreBtn = page.getByRole('button', { name: `More in ${sharedVault.name}` });
  await expect(moreBtn).toBeVisible();
  await moreBtn.click();
  const sheet = page.locator('.pick-sheet[role="menu"]');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole('menuitem', { name: 'Notifications' })).toBeVisible();
  await expect(sheet.getByRole('menuitem', { name: 'About this space' })).toBeVisible();
  await assertLayoutInvariants(page, `${prefix}: shared space (${sharedVault.name}) menu sheet`, {
    expectDark,
    checkPhoneNotifyHidden: true,
  });
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
}

/** Runs the read-only phone sweep across core screens and overlays without mutating demo data. */
async function verifyPhoneSuite(page: Page, vaults: DemoVaults, mode: 'light' | 'dark') {
  const expectDark = mode === 'dark';
  const prefix = `phone-390x844-${mode}`;

  await visitRoute(page, '/journal');
  await expect(page.getByRole('tablist', { name: 'Sidebar sections' })).toBeVisible({ timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: /journal spaces home`, { expectDark });

  await visitRoute(page, `/journal?vault=${encodeURIComponent(vaults.personal.id)}`);
  const bubble = page.getByRole('article').last();
  await expect(bubble).toBeVisible({ timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: personal space stream`, { expectDark });

  await bubble.scrollIntoViewIfNeeded();
  await bubble.click({ button: 'right' });
  const entryMenu = page.getByRole('menu', { name: 'Entry' });
  await expect(entryMenu).toBeVisible();
  await assertLayoutInvariants(page, `${prefix}: personal space entry context menu`, { expectDark });

  await entryMenu.getByRole('menuitem', { name: /^More/ }).click();
  const moreMenu = page.getByRole('menu', { name: 'More' });
  await expect(moreMenu).toBeVisible();
  await assertLayoutInvariants(page, `${prefix}: personal space entry More submenu`, { expectDark });

  await page.keyboard.press('Escape');
  await expect(moreMenu).toHaveCount(0);
  await expect(entryMenu).toHaveCount(0);

  // Open mobile DueSheet via EntryMenu -> Due date… (verify Done) and via DueMenu (verify Escape).
  const todoBubble = page.locator('.bubble--todo:has(.due-menu__label)').last();
  await expect(todoBubble).toBeVisible({ timeout: 15_000 });
  await todoBubble.scrollIntoViewIfNeeded();
  await todoBubble.click({ button: 'right' });
  const todoEntryMenu = page.getByRole('menu', { name: 'Entry' });
  await expect(todoEntryMenu).toBeVisible();
  await todoEntryMenu.getByRole('menuitem', { name: 'Due date…' }).click();
  const dueSheet = page.locator('.due-sheet[role="dialog"][aria-label="Due date"]');
  await expect(dueSheet).toBeVisible();
  await assertLayoutInvariants(page, `${prefix}: personal space DueSheet`, { expectDark });
  await dueSheet.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dueSheet).toHaveCount(0);

  await todoBubble.locator('.due-menu__label').click();
  await expect(dueSheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dueSheet).toHaveCount(0);

  // Open Todo in EntrySheet -> tap DueMenu in bottom bar -> verify Escape closes only DueSheet (LIFO).
  await todoBubble.locator('.bubble__title').dblclick();
  const entrySheet = page.locator('.note-sheet[role="dialog"][aria-label="Todo"]');
  await expect(entrySheet).toBeVisible({ timeout: 15_000 });
  await entrySheet.locator('.due-menu__btn').click();
  await expect(dueSheet).toBeVisible();
  await assertLayoutInvariants(page, `${prefix}: EntrySheet nested DueSheet`, { expectDark });
  await page.keyboard.press('Escape');
  await expect(dueSheet).toHaveCount(0);
  await expect(entrySheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(entrySheet).toHaveCount(0);

  const personalMoreBtn = page.getByRole('button', { name: `More in ${vaults.personal.name}` });
  await expect(personalMoreBtn).toBeVisible();
  await personalMoreBtn.click();
  const personalSheet = page.locator('.pick-sheet[role="menu"]');
  await expect(personalSheet).toBeVisible();
  await assertLayoutInvariants(page, `${prefix}: personal space menu sheet`, { expectDark });
  await page.keyboard.press('Escape');
  await expect(personalSheet).toHaveCount(0);

  await verifySharedSpaceCompactMenu(page, vaults.shared, prefix, { expectDark });

  await visitRoute(page, `/journal?vault=${encodeURIComponent(vaults.personal.id)}&board=state`);
  await expect(page.locator('.board')).toBeVisible({ timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: personal space board`, { expectDark });

  await visitRoute(page, '/timeline');
  await expect(page.locator('.timeline').first()).toBeVisible({ timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: /timeline`, { expectDark });

  await visitRoute(page, '/calendar');
  await expect(page.locator('.month[role="grid"]')).toBeVisible({ timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: /calendar`, { expectDark });

  await visitRoute(page, '/journal?template=1');
  await expect(page.locator('.template-gallery-wrap')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.template-card').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.composer')).toHaveCount(0);
  await assertLayoutInvariants(page, `${prefix}: /journal?template=1 (Templates gallery)`, { expectDark });

  await visitRoute(page, '/search?q=plan');
  await expect(page.locator('.search-box')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('mark.search-hit').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.search-commands')).toBeVisible();
  await assertLayoutInvariants(page, `${prefix}: /search?q=plan`, { expectDark });
  await page.getByRole('group', { name: 'Filter search results' }).getByRole('button', { name: /^Notes\b/ }).click();
  await expect(page.locator('.search-commands')).toHaveCount(0);

  await visitRoute(page, '/links');
  await expect(page.locator('.page__head h1')).toContainText('Links', { timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: /links`, { expectDark });

  await visitRoute(page, '/files');
  await expect(page.locator('.page__head h1')).toContainText('Files', { timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: /files`, { expectDark });

  await visitRoute(page, '/photos');
  await expect(page.locator('.photo-tile__open').first()).toBeVisible({ timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: /photos`, { expectDark });

  await visitRoute(page, '/settings');
  await expect(page.locator('.settings-groups').first()).toBeVisible({ timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: /settings`, { expectDark });
}

test('compound: mobile, tablet seam, and dark-mode layout invariants across core screens', async ({ browser }) => {
  // 24+ route visits and overlay checks on a 2-vCPU CI runner need headroom beyond the default 60s timeout.
  test.setTimeout(180_000);
  // Reuse one signed-in context across viewports and themes so demo bootstrap + IndexedDB sync run only once.
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
  });
  const page = await ctx.newPage();
  const guard = watchPageErrors(page);

  try {
    await signInDemo(page, 'demo');
    const vaults = await resolveDemoVaults(page);

    await test.step('phone (390x844) light', async () => {
      await verifyPhoneSuite(page, vaults, 'light');
    });

    await test.step('tablet (768x1024) light — 640-859px compact seam', async () => {
      await page.setViewportSize({ width: 768, height: 1024 });
      await verifySharedSpaceCompactMenu(page, vaults.shared, 'tablet-768x1024-light', { expectDark: false });

      await visitRoute(page, '/calendar');
      await expect(page.locator('.month[role="grid"]')).toBeVisible({ timeout: 15_000 });
      await assertLayoutInvariants(page, 'tablet-768x1024-light: /calendar', { expectDark: false });

      await visitRoute(page, '/journal?template=1');
      await expect(page.locator('.template-gallery-wrap')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.template-card').first()).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.composer')).toHaveCount(0);
      await assertLayoutInvariants(page, 'tablet-768x1024-light: /journal?template=1 (Templates gallery)', { expectDark: false });

      await visitRoute(page, '/search?q=plan');
      await expect(page.locator('.search-box')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('mark.search-hit').first()).toBeVisible({ timeout: 15_000 });
      await assertLayoutInvariants(page, 'tablet-768x1024-light: /search?q=plan', { expectDark: false });
    });

    await test.step('desktop (1280x800) system dark (prefers-color-scheme)', async () => {
      // Tested before touching Settings so the default `theme: 'system'` dark-mode path is exercised.
      await expect(page.locator('html')).not.toHaveAttribute('data-theme');
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.emulateMedia({ colorScheme: 'dark' });

      await visitRoute(page, `/journal?vault=${encodeURIComponent(vaults.personal.id)}`);
      await expect(page.getByRole('article').last()).toBeVisible({ timeout: 15_000 });
      await assertLayoutInvariants(page, 'desktop-1280x800-dark: personal space', { expectDark: true });

      const desktopTodoDue = page.locator('.bubble--todo .due-menu__label').last();
      await expect(desktopTodoDue).toBeVisible({ timeout: 15_000 });
      await desktopTodoDue.scrollIntoViewIfNeeded();
      await desktopTodoDue.click();
      const duePopover = page.locator('.due-menu__panel[role="dialog"][aria-label="Due date"]');
      await expect(duePopover).toBeVisible();
      await assertLayoutInvariants(page, 'desktop-1280x800-dark: personal space DueMenu popover', { expectDark: true });
      await page.keyboard.press('Escape');
      await expect(duePopover).toHaveCount(0);

      await visitRoute(page, `/journal?vault=${encodeURIComponent(vaults.shared.id)}`);
      await expect(page.locator('.page__head h1')).toContainText(vaults.shared.name, { timeout: 15_000 });
      await expect(page.locator('.page__head .vault-notify-btn')).toBeVisible();
      await assertLayoutInvariants(page, `desktop-1280x800-dark: shared space (${vaults.shared.name})`, {
        expectDark: true,
      });

      await visitRoute(page, `/journal?vault=${encodeURIComponent(vaults.personal.id)}&board=state`);
      await expect(page.locator('.board')).toBeVisible({ timeout: 15_000 });
      await assertLayoutInvariants(page, 'desktop-1280x800-dark: personal space board', { expectDark: true });

      await visitRoute(page, '/timeline');
      await expect(page.locator('[aria-label="Timeline zoom"]')).toBeVisible({ timeout: 15_000 });
      await assertLayoutInvariants(page, 'desktop-1280x800-dark: /timeline', { expectDark: true });

      await visitRoute(page, '/calendar');
      await expect(page.locator('.month[role="grid"]')).toBeVisible({ timeout: 15_000 });
      await assertLayoutInvariants(page, 'desktop-1280x800-dark: /calendar', { expectDark: true });

      await visitRoute(page, '/journal?template=1');
      await expect(page.locator('.template-gallery-wrap')).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.template-card').first()).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.composer')).toHaveCount(0);
      await assertLayoutInvariants(page, 'desktop-1280x800-dark: /journal?template=1 (Templates gallery)', { expectDark: true });

      await visitRoute(page, '/search?q=plan');
      await expect(page.locator('mark.search-hit').first()).toBeVisible({ timeout: 15_000 });
      await expect(page.locator('.search-commands')).toBeVisible();
      await assertLayoutInvariants(page, 'desktop-1280x800-dark: /search?q=plan', { expectDark: true });

      await visitRoute(page, '/links');
      await expect(page.locator('.page__head h1')).toContainText('Links', { timeout: 15_000 });
      await assertLayoutInvariants(page, 'desktop-1280x800-dark: /links', { expectDark: true });

      await visitRoute(page, '/files');
      await expect(page.locator('.page__head h1')).toContainText('Files', { timeout: 15_000 });
      await assertLayoutInvariants(page, 'desktop-1280x800-dark: /files', { expectDark: true });

      await visitRoute(page, '/settings');
      await expect(page.locator('.settings-groups').first()).toBeVisible({ timeout: 15_000 });
      await assertLayoutInvariants(page, 'desktop-1280x800-dark: /settings', { expectDark: true });
    });

    await test.step('phone (390x844) explicit dark theme', async () => {
      // Reset media preference to light so switching Theme -> Dark verifies explicit `[data-theme="dark"]` override.
      await page.emulateMedia({ colorScheme: 'light' });
      await page.setViewportSize({ width: 390, height: 844 });
      await visitRoute(page, '/settings/appearance');
      const themeGroup = page.getByRole('group', { name: 'Theme' });
      await expect(themeGroup).toBeVisible();
      await themeGroup.getByRole('button', { name: 'Dark', exact: true }).click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await assertLayoutInvariants(page, 'phone-390x844-dark: /settings/appearance', { expectDark: true });

      await verifyPhoneSuite(page, vaults, 'dark');
    });

    guard.assertClean();
  } finally {
    await ctx.close();
  }
});
