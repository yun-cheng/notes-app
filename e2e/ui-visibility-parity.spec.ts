import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SEED_SCRIPT_PATH = resolve(__dirname, '../scripts/screenshots/seed-screenshot-extras.mjs');
const DEMO_SESSION_COOKIE = 'session=demo-local-session';

interface VisibilityExpected {
  showFeedNewsroom: boolean;
  showFeedFilterBar: boolean;
  showGenericFilterBar: boolean;
  showSortMenu: boolean;
  showLayoutMenu: boolean;
  showComposer: boolean;
  showReadOnlyBar: boolean;
  showHeaderRefreshFeedButton: boolean;
  showHeaderFeedSettingsButton: boolean;
  showHeaderCallButtons: boolean;
  showHeaderAiSessionBadge: boolean;
  showHeaderNotifyButton: boolean;
  showHeaderLockButton: boolean;
  showHeaderSpaceMenu: boolean;
  showSpaceMenuSyncFeeds: boolean;
  showSpaceMenuCalls: boolean;
  showSpaceMenuNotify: boolean;
  showSpaceMenuRoomInfo: boolean;
  showSpaceMenuViewOnly: boolean;
  showSpaceMenuArchive: boolean;
  showSpaceMenuTrash: boolean;
  showSpaceMenuHistory: boolean;
  showSpaceMenuAiSession: boolean;
  showDayBadges: boolean;
  allowAsWriteOrImportTarget: boolean;
  defaultFeedReadFilter: string;
}

interface VisibilitySpec {
  scenarios: { id: string; expected: VisibilityExpected }[];
}

const VISIBILITY_SPEC = JSON.parse(
  readFileSync(resolve(__dirname, '../spec/ui-visibility.json'), 'utf8'),
) as VisibilitySpec;

function expectedScenario(id: string): VisibilityExpected {
  const found = VISIBILITY_SPEC.scenarios.find((s) => s.id === id);
  if (!found) throw new Error(`Missing scenario "${id}" in spec/ui-visibility.json`);
  return found.expected;
}

interface SeededFixtureIds {
  apiBase: string;
  personalVaultId: string;
  feedVaultId: string;
  disguisedVaultId: string;
  createdVaultIds: string[];
  createdReminderIds: string[];
  createdScheduledIds: string[];
  createdFeedTaste: boolean;
}

interface ApiVault {
  id: string;
  name: string;
  lock?: string;
  chat?: { feed?: { enabled?: boolean } };
  locked_display?: { style?: string; name?: string; icon?: string; preview?: string };
}

interface ApiRemindersResponse {
  reminders?: { id: string }[];
  scheduled?: { id: string }[];
}

async function apiJson<T>(apiBase: string, path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      cookie: DEMO_SESSION_COOKIE,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`${method} ${path} failed (${res.status}): ${text.slice(0, 200)}`);
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

/**
 * Invokes `seedScreenshotExtras` against the live test API and records only the newly created IDs
 * so `afterAll` leaves the shared demo database spotless for subsequent E2E specs.
 */
async function ensureScreenshotExtras(baseURL: string): Promise<SeededFixtureIds> {
  const apiBase = `${baseURL.replace(/\/$/, '')}/api`;
  const beforeMe = await apiJson<{ vaults?: ApiVault[] }>(apiBase, '/me');
  const beforeVaultIds = new Set((beforeMe?.vaults ?? []).map((v) => v.id));
  const beforeRem = await apiJson<ApiRemindersResponse>(apiBase, '/entry-reminders');
  const beforeReminderIds = new Set((beforeRem?.reminders ?? []).map((r) => r.id));
  const beforeScheduledIds = new Set((beforeRem?.scheduled ?? []).map((s) => s.id));

  try {
    const seedMod = (await import(pathToFileURL(SEED_SCRIPT_PATH).href)) as {
      seedScreenshotExtras: (opts?: { apiBase?: string }) => Promise<{
        feedVaultId: string | null;
        seededFeed: boolean;
        seededReminder: boolean;
        seededScheduled: boolean;
        seededDisguised: boolean;
      }>;
    };
    const summary = await seedMod.seedScreenshotExtras({ apiBase });

    const afterMe = await apiJson<{ vaults?: ApiVault[] }>(apiBase, '/me');
    const afterVaults = afterMe?.vaults ?? [];
    const afterRem = await apiJson<ApiRemindersResponse>(apiBase, '/entry-reminders');

    const personal = afterVaults.find((v) => v.name === 'Personal' && v.lock !== 'pin') ?? afterVaults.find((v) => v.lock !== 'pin');
    const feedVault = afterVaults.find((v) => v.name === 'Taiwan Feeds' && v.chat?.feed?.enabled);
    const disguisedVault = afterVaults.find((v) => v.locked_display?.style === 'disguise');

    if (!personal) throw new Error('Could not find unlocked Personal vault');
    if (!feedVault) throw new Error('Could not find seeded Taiwan Feeds vault');
    if (!disguisedVault) throw new Error('Could not find seeded Disguised PIN vault');

    return {
      apiBase,
      personalVaultId: personal.id,
      feedVaultId: feedVault.id,
      disguisedVaultId: disguisedVault.id,
      createdVaultIds: afterVaults.filter((v) => !beforeVaultIds.has(v.id)).map((v) => v.id),
      createdReminderIds: (afterRem?.reminders ?? []).filter((r) => !beforeReminderIds.has(r.id)).map((r) => r.id),
      createdScheduledIds: (afterRem?.scheduled ?? []).filter((s) => !beforeScheduledIds.has(s.id)).map((s) => s.id),
      createdFeedTaste: summary.seededFeed || !beforeVaultIds.has(feedVault.id),
    };
  } catch (err) {
    // Roll back any partially seeded records so a mid-setup failure never pollutes later specs in the same shard.
    const partialMe = await apiJson<{ vaults?: ApiVault[] }>(apiBase, '/me').catch(() => ({ vaults: [] }));
    const partialVaults = partialMe?.vaults ?? [];
    const partialRem = await apiJson<ApiRemindersResponse>(apiBase, '/entry-reminders').catch(() => ({
      reminders: [],
      scheduled: [],
    }));
    const createdVaults = partialVaults.filter((v) => !beforeVaultIds.has(v.id));
    await cleanupScreenshotExtras({
      apiBase,
      personalVaultId: '',
      feedVaultId: '',
      disguisedVaultId: '',
      createdVaultIds: createdVaults.map((v) => v.id),
      createdReminderIds: (partialRem?.reminders ?? []).filter((r) => !beforeReminderIds.has(r.id)).map((r) => r.id),
      createdScheduledIds: (partialRem?.scheduled ?? []).filter((s) => !beforeScheduledIds.has(s.id)).map((s) => s.id),
      createdFeedTaste: createdVaults.some((v) => v.chat?.feed?.enabled),
    });
    throw err;
  }
}

async function cleanupScreenshotExtras(fixtures: SeededFixtureIds | null) {
  if (!fixtures) return;
  const { apiBase, createdVaultIds, createdReminderIds, createdScheduledIds, createdFeedTaste } = fixtures;
  for (const id of createdReminderIds) {
    await apiJson(apiBase, `/entry-reminders/${encodeURIComponent(id)}`, 'DELETE').catch(() => {});
  }
  for (const id of createdScheduledIds) {
    await apiJson(apiBase, `/scheduled-cards/${encodeURIComponent(id)}`, 'DELETE').catch(() => {});
  }
  for (const id of createdVaultIds) {
    await apiJson(apiBase, `/vaults/${encodeURIComponent(id)}`, 'DELETE').catch(() => {});
  }
  if (createdFeedTaste) {
    await apiJson(apiBase, '/feeds/taste', 'PUT', {
      interestPrompt: '',
      serendipity: 0.2,
      sourceWeights: {},
      labelWeights: {},
      kindWeights: {},
      autoDigest: false,
      autoDigestSources: [],
      autoSummarizePosts: false,
      autoSummarizePostSources: [],
      autoSummarizeComments: false,
      autoSummarizeSources: [],
      morningBriefingHour: null,
      morningBriefingPush: false,
      resetLearned: true,
    }).catch(() => {});
  }
}

async function visitAndWait(page: Page, path: string, readySelector: string) {
  // Wait for any pending `useBackToClose` `history.back()` unwind (e.g. mobile PickSheet) before navigating.
  await page
    .waitForFunction(() => !(window.history.state as { usr?: { overlay?: unknown } } | null)?.usr?.overlay, {
      timeout: 2_000,
    })
    .catch(() => {});
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.boot')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.locator(readySelector).first()).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(150);
}

/** Asserts live host-screen header, filter bar, composer, and optional SpaceMenu chrome against `spec/ui-visibility.json`. */
async function assertChromeVisibility(
  page: Page,
  expected: VisibilityExpected,
  { inspectSpaceMenu = false }: { inspectSpaceMenu?: boolean } = {},
) {
  // Composer & readonly bar
  await expect(page.locator('.composer'), 'composer visibility').toHaveCount(expected.showComposer ? 1 : 0);
  await expect(page.locator('.readonly-bar'), 'readonly bar visibility').toHaveCount(expected.showReadOnlyBar ? 1 : 0);

  // Feed filter bar vs generic FilterBar / Sort / Layout
  await expect(page.locator('.feed-filter-bar [aria-label="Feed filters"]'), 'feed filter bar').toHaveCount(
    expected.showFeedFilterBar ? 1 : 0,
  );
  await expect(page.locator('[role="group"][aria-label="Filters"]'), 'generic FilterBar').toHaveCount(
    expected.showGenericFilterBar ? 1 : 0,
  );
  await expect(page.locator('button[aria-label^="Sort:"]'), 'generic Sort menu').toHaveCount(
    expected.showSortMenu ? 1 : 0,
  );
  await expect(page.locator('button[aria-label^="Layout:"]'), 'generic Layout menu').toHaveCount(
    expected.showLayoutMenu ? 1 : 0,
  );

  // Header controls
  await expect(page.locator('.page__head button[aria-label="Refresh feed"]'), 'header Refresh feed').toHaveCount(
    expected.showHeaderRefreshFeedButton ? 1 : 0,
  );
  await expect(page.locator('.page__head a[aria-label="Feed settings"]'), 'header Feed settings').toHaveCount(
    expected.showHeaderFeedSettingsButton ? 1 : 0,
  );
  await expect(
    page.locator(
      '.page__head button[aria-label="Start voice call"], .page__head button[aria-label="Start video call"], .page__head button[aria-label="Start voice room"]',
    ),
    'header Call buttons',
  ).toHaveCount(expected.showHeaderCallButtons ? 2 : 0);
  await expect(page.locator('.page__head .vault-notify-btn'), 'header Bell button').toHaveCount(
    expected.showHeaderNotifyButton ? 1 : 0,
  );
  if (!expected.showHeaderAiSessionBadge) {
    await expect(
      page.locator('.page__head .ai-session-pill-wrap, .page__head .ai-session-pill'),
      'header AI session pill',
    ).toHaveCount(0);
  }
  await expect(page.locator('.page__head button[aria-label="Lock space"]'), 'header Lock space button').toHaveCount(
    expected.showHeaderLockButton ? 1 : 0,
  );
  await expect(page.locator('.page__head button[aria-label^="More in "]'), 'header SpaceMenu trigger').toHaveCount(
    expected.showHeaderSpaceMenu ? 1 : 0,
  );

  // Default Unread filter when in Feed Newsroom
  if (expected.showFeedFilterBar) {
    const readChip = page.locator('.feed-filter-bar button[aria-label^="Read status"]').first();
    await expect(readChip).toBeVisible();
    await expect(readChip).toContainText(new RegExp(`^${expected.defaultFeedReadFilter}$`, 'i'));
  }

  // DayBadges
  if (expected.showDayBadges) {
    await expect(page.locator('.stream__day').first(), 'DayBadges visible in chronological stream').toBeVisible();
  } else if (expected.showFeedNewsroom) {
    await expect(page.locator('.stream__day'), 'DayBadges hidden in For You newsroom').toHaveCount(0);
  }

  // SpaceMenu subtractive checks (opened & dismissed cleanly)
  if (inspectSpaceMenu && expected.showHeaderSpaceMenu) {
    await page.locator('.page__head button[aria-label^="More in "]').first().click();
    const menu = page.locator('.pick-menu[role="menu"], .pick-sheet[role="menu"]').first();
    await expect(menu).toBeVisible({ timeout: 5_000 });

    const expectItem = async (name: string | RegExp, present: boolean) => {
      const item = menu.locator('[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]').filter({ hasText: name });
      await expect(item, `SpaceMenu item ${String(name)}`).toHaveCount(present ? 1 : 0);
    };

    await expectItem(/^Sync feeds$|^Syncing feeds…$/, expected.showSpaceMenuSyncFeeds);
    await expectItem(/^Voice call$/, expected.showSpaceMenuCalls);
    await expectItem(/^Video call$/, expected.showSpaceMenuCalls);
    await expectItem(/^Notifications$/, expected.showSpaceMenuNotify);
    await expectItem(/^About this space$/, expected.showSpaceMenuRoomInfo);
    await expectItem(/^View only$/, expected.showSpaceMenuViewOnly);
    await expectItem(/^Archive$/, expected.showSpaceMenuArchive);
    await expectItem(/^Trash$/, expected.showSpaceMenuTrash);
    await expectItem(/^History$/, expected.showSpaceMenuHistory);
    await expectItem(/Allow AI for 5 min|Revoke temporary AI/, expected.showSpaceMenuAiSession);

    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden({ timeout: 5_000 });
  }
}

async function runFullVisibilityMatrix(
  page: Page,
  fixtures: SeededFixtureIds,
  {
    label,
    isMobile,
    expectDark,
    explicitDarkTheme = false,
  }: { label: string; isMobile: boolean; expectDark: boolean; explicitDarkTheme?: boolean },
) {
  const errors = watchPageErrors(page);

  await signInDemo(page);
  // Clear client-side feed read history so seeded posts stay in the default Unread view across matrix runs,
  // and persist explicit `[data-theme="dark"]` in `notes-app:display` when testing explicit dark mode.
  await page.evaluate((useExplicitDark) => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('notes.feed.read')) localStorage.removeItem(key);
    }
    if (useExplicitDark) {
      localStorage.setItem('notes-app:display', JSON.stringify({ theme: 'dark' }));
    } else {
      localStorage.removeItem('notes-app:display');
    }
  }, explicitDarkTheme);

  const layoutOpts = { expectDark, checkPhoneNotifyHidden: isMobile };

  // 1. Feed Space — For You mode
  await visitAndWait(page, `/journal?vault=${encodeURIComponent(fixtures.feedVaultId)}`, '.newsroom-card');
  const feedForYouExpected = expectedScenario('feed_space_owner_for_you');
  await assertChromeVisibility(page, feedForYouExpected, { inspectSpaceMenu: true });
  await assertLayoutInvariants(page, `${label}: Feed Space (For You)`, layoutOpts);

  // 2. Feed Space — switch to Latest (chronological stream) mode
  const feedViewChip = page.locator('.feed-filter-bar button[aria-label^="Feed view"]').first();
  await feedViewChip.click();
  const latestOpt = page.locator('[role="menuitemradio"], [role="menuitem"]').filter({ hasText: /^Latest$/ }).first();
  await expect(latestOpt).toBeVisible({ timeout: 5_000 });
  await latestOpt.click();
  await expect(page.locator('.stream--feed .stream__day').first()).toBeVisible({ timeout: 10_000 });
  const feedLatestExpected = expectedScenario('feed_space_owner_latest');
  await assertChromeVisibility(page, feedLatestExpected, { inspectSpaceMenu: true });
  await assertLayoutInvariants(page, `${label}: Feed Space (Latest)`, layoutOpts);

  // 3. All Feeds hub (/journal?feeds=1)
  await visitAndWait(page, '/journal?feeds=1', '.newsroom-card');
  const allFeedsExpected = expectedScenario('all_feeds_hub');
  await assertChromeVisibility(page, allFeedsExpected);
  await assertLayoutInvariants(page, `${label}: All Feeds hub`, layoutOpts);

  // 4. Reminders (/reminders)
  await visitAndWait(page, '/reminders', '.sched-list');
  await expect(page.locator('.page__head h1')).toHaveText('Reminders');
  await expect(page.locator('.sched-section__title', { hasText: /^Scheduled messages \(/ })).toBeVisible();
  await expect(page.locator('.sched-list')).toContainText('Weekly team check-in');
  await expect(page.locator('.sched-section__title', { hasText: /^Reminders \(/ })).toBeVisible();
  await assertLayoutInvariants(page, `${label}: Reminders`, layoutOpts);

  // 5. New Space Wizard (/vaults/new)
  await visitAndWait(page, '/vaults/new', '.new-space');
  await expect(page.locator('.page__head h1')).toHaveText('New space');
  await expect(page.locator('[role="tablist"][aria-label="Space type"]')).toBeVisible();
  await assertLayoutInvariants(page, `${label}: New Space Wizard`, layoutOpts);

  // 6. Space Settings sub-pages (/vault/:id/{general,people,privacy,preferences})
  const spaceSubpages: { section: string; heading: string }[] = [
    { section: 'general', heading: 'Personal · General' },
    { section: 'people', heading: 'Personal · People & sharing' },
    { section: 'privacy', heading: 'Personal · Privacy & AI' },
    { section: 'preferences', heading: 'Personal · Just for you' },
  ];
  for (const { section, heading } of spaceSubpages) {
    await visitAndWait(
      page,
      `/vault/${encodeURIComponent(fixtures.personalVaultId)}/${section}`,
      '.page__head h1',
    );
    await expect(page.locator('.page__head h1')).toHaveText(heading);
    await expect(page.locator('main section').first()).toBeVisible();
    await assertLayoutInvariants(page, `${label}: Space Settings (${section})`, layoutOpts);
  }

  // 7. Settings -> Features (/settings/features)
  await visitAndWait(page, '/settings/features', '.page__head h1');
  await expect(page.locator('.page__head h1')).toHaveText('Features');
  await expect(page.locator('main')).toContainText('Specialized features');
  await assertLayoutInvariants(page, `${label}: Settings -> Features`, layoutOpts);

  // 8. Disguised Locked Space (`Reading list` cover; must never leak real name `Private journal` in main OR sidebar)
  await visitAndWait(page, `/journal?vault=${encodeURIComponent(fixtures.disguisedVaultId)}`, '.locked-vault');
  await expect(page.locator('.page__head h1')).toContainText('Reading list');
  await expect(page.locator('body')).not.toContainText('Private journal');
  await expect(page.locator('.locked-vault__prompt')).toHaveCount(0);
  // LockedVault renders its own PIN-dots `.composer` dock; assert all remaining `locked_pin_space` flags from spec/ui-visibility.json.
  const lockedExpected = expectedScenario('locked_pin_space');
  await expect(page.locator('.readonly-bar')).toHaveCount(lockedExpected.showReadOnlyBar ? 1 : 0);
  await expect(page.locator('.feed-filter-bar')).toHaveCount(lockedExpected.showFeedFilterBar ? 1 : 0);
  await expect(page.locator('[role="group"][aria-label="Filters"]')).toHaveCount(lockedExpected.showGenericFilterBar ? 1 : 0);
  await expect(page.locator('button[aria-label^="Sort:"]')).toHaveCount(lockedExpected.showSortMenu ? 1 : 0);
  await expect(page.locator('button[aria-label^="Layout:"]')).toHaveCount(lockedExpected.showLayoutMenu ? 1 : 0);
  await expect(page.locator('.page__head button[aria-label^="More in "]')).toHaveCount(lockedExpected.showHeaderSpaceMenu ? 1 : 0);
  await expect(page.locator('.page__head button[aria-label="Refresh feed"]')).toHaveCount(
    lockedExpected.showHeaderRefreshFeedButton ? 1 : 0,
  );
  await expect(page.locator('.page__head a[aria-label="Feed settings"]')).toHaveCount(
    lockedExpected.showHeaderFeedSettingsButton ? 1 : 0,
  );
  await expect(
    page.locator(
      '.page__head button[aria-label="Start voice call"], .page__head button[aria-label="Start video call"], .page__head button[aria-label="Start voice room"]',
    ),
  ).toHaveCount(lockedExpected.showHeaderCallButtons ? 2 : 0);
  await expect(page.locator('.page__head button[aria-label="Lock space"]')).toHaveCount(
    lockedExpected.showHeaderLockButton ? 1 : 0,
  );
  await expect(page.locator('.page__head .vault-notify-btn')).toHaveCount(lockedExpected.showHeaderNotifyButton ? 1 : 0);
  if (!lockedExpected.showHeaderAiSessionBadge) {
    await expect(page.locator('.page__head .ai-session-pill-wrap, .page__head .ai-session-pill')).toHaveCount(0);
  }
  await assertLayoutInvariants(page, `${label}: Disguised Locked Space`, layoutOpts);

  // 9. Command Palette (`Ctrl+K`) overlay layout & Escape dismissal
  await page.keyboard.press('Control+k');
  const palette = page.locator('.palette[role="dialog"][aria-label="Commands"]');
  await expect(palette).toBeVisible({ timeout: 5_000 });
  await assertLayoutInvariants(page, `${label}: Command Palette`, layoutOpts);
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden({ timeout: 5_000 });

  errors.assertClean();
}

test.describe('Live UI visibility parity & layout invariants (spec/ui-visibility.json)', () => {
  test.describe.configure({ mode: 'serial', timeout: 120_000 });

  let fixtures: SeededFixtureIds | null = null;

  test.beforeAll(async ({}, testInfo) => {
    const baseURL = testInfo.project.use.baseURL ?? process.env.E2E_BASE_URL ?? 'http://localhost:5191';
    fixtures = await ensureScreenshotExtras(baseURL);
  });

  test.afterAll(async () => {
    await cleanupScreenshotExtras(fixtures);
    fixtures = null;
  });

  test('Desktop (1440x900) Light enforces spec/ui-visibility.json and layout invariants', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    const page = await ctx.newPage();
    try {
      await runFullVisibilityMatrix(page, fixtures!, { label: 'Desktop Light', isMobile: false, expectDark: false });
    } finally {
      await ctx.close();
    }
  });

  test('Mobile (390x844) Light enforces spec/ui-visibility.json and layout invariants', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'light' });
    const page = await ctx.newPage();
    try {
      await runFullVisibilityMatrix(page, fixtures!, { label: 'Mobile Light', isMobile: true, expectDark: false });
    } finally {
      await ctx.close();
    }
  });

  test('Desktop (1440x900) Dark ([data-theme="dark"]) enforces spec/ui-visibility.json and layout invariants', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    const page = await ctx.newPage();
    try {
      await runFullVisibilityMatrix(page, fixtures!, {
        label: 'Desktop Dark ([data-theme="dark"])',
        isMobile: false,
        expectDark: true,
        explicitDarkTheme: true,
      });
    } finally {
      await ctx.close();
    }
  });

  test('Mobile (390x844) Dark enforces spec/ui-visibility.json and layout invariants', async ({ browser }) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
    const page = await ctx.newPage();
    try {
      await runFullVisibilityMatrix(page, fixtures!, { label: 'Mobile Dark', isMobile: true, expectDark: true });
    } finally {
      await ctx.close();
    }
  });
});
