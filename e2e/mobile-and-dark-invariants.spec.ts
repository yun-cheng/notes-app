import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Route } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEMO_LURL_IMAGE = readFileSync(resolve(__dirname, '../scripts/demoPhotos/coast-lighthouse.jpg'));

interface SeededFeedSpace {
  vaultId: string;
  pttCardId: string;
  dcardCardId: string;
  unroute: () => Promise<void>;
}

const DEMO_PTT_COMMENTS = [
  { tag: '推', userId: 'archfan', content: '這篇整理太實用，直接收藏！', time: '12/21 18:10' },
  { tag: '推', userId: 'sysdev', content: '感謝回饋，晚點補上 P99 壓測數據', time: '12/21 18:14' },
  { tag: '→', userId: 'clouddev', content: '冷啟動那段我們團隊也遇過類似瓶頸', time: '12/21 18:19' },
  { tag: '噓', userId: 'skeptic99', content: '延遲數字沒附 P99 參考價值有限', time: '12/21 18:22' },
];

/** Seeds a temporary Feed Space (PTT ANSI + Dcard comments + mocked lurl.cc rich card) for layout-invariant checks. */
async function seedDemoFeedSpace(page: Page): Promise<SeededFeedSpace> {
  const handleResolveShortMedia = async (route: Route) => {
    const reqBody = (route.request().postDataJSON?.() ?? {}) as { url?: string; candidatePasswords?: string[] };
    const pass = Array.isArray(reqBody.candidatePasswords) && reqBody.candidatePasswords[0] ? reqBody.candidatePasswords[0] : '1221';
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'ok',
        url: reqBody.url ?? 'https://lurl.cc/Demo01',
        host: 'lurl.cc',
        images: ['https://img.lurl.cc/demo-card.jpg'],
        unlockedWith: pass,
        title: 'Distributed Cache Architecture Diagram',
        description: 'Edge caching & async pipeline whiteboard sketch',
      }),
    });
  };
  const handleLurlImage = async (route: Route) => {
    await route.fulfill({ status: 200, contentType: 'image/jpeg', body: DEMO_LURL_IMAGE });
  };
  const handlePttComments = async (route: Route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ comments: DEMO_PTT_COMMENTS, pushScore: 102, pushLabel: '爆', cached: true }),
    });
  };

  await page.route('**/api/feeds/resolve-short-media', handleResolveShortMedia);
  await page.route('https://img.lurl.cc/**', handleLurlImage);
  await page.route('**/api/feeds/ptt/comments*', handlePttComments);

  const unroute = async () => {
    await page.unroute('**/api/feeds/resolve-short-media', handleResolveShortMedia).catch(() => {});
    await page.unroute('https://img.lurl.cc/**', handleLurlImage).catch(() => {});
    await page.unroute('**/api/feeds/ptt/comments*', handlePttComments).catch(() => {});
  };

  let createdVaultId: string | null = null;
  try {
    const now = Date.now();
    const vRes = await page.request.post('/api/vaults', {
      data: {
        name: 'Taiwan Feeds',
        chat: { feed: { enabled: true, defaultMode: 'for-you', retentionDays: 14, dcardBoards: ['tech_job'] } },
      },
    });
    expect(vRes.ok(), `create feed vault failed: ${vRes.status()}`).toBe(true);
    const vault = (await vRes.json()) as { id: string };
    createdVaultId = vault.id;

    const fRes = await page.request.post(`/api/vaults/${encodeURIComponent(vault.id)}/feeds`, {
      data: { kind: 'push', platform: 'ptt', title: 'PTT & Dcard Demo Bridge' },
    });
    expect(fRes.ok(), `create feed bridge failed: ${fRes.status()}`).toBe(true);
    const { token } = (await fRes.json()) as { token: string };

    const pRes = await page.request.post('/api/feeds/push', {
      headers: { authorization: `Bearer ${token}` },
      data: {
        items: [
          {
            externalId: `ptt:Soft_Job:M.${Math.floor(now / 1000)}.A.I01`,
            platform: 'ptt',
            pttBoard: 'Soft_Job',
            author: 'sysdev',
            title: '[心得] 2026 分散式系統與 AI 推論架構筆記',
            text: '\u001b[1;33m重點整理：分散式快取與非同步管線設計\u001b[m\n\u001b[1;32m1. 邊緣節點做短暫快取，大幅降低冷啟動延遲。\u001b[m\n\u001b[1;36m2. 保留完整換行與色碼，閱讀長文更輕鬆。\u001b[m\n實測架構圖與附圖整理：\nhttps://lurl.cc/Demo01',
            url: 'https://www.ptt.cc/bbs/Soft_Job/M.1766009001.A.I01.html',
            publishedAt: now - 15 * 60_000,
            pttPushLabel: '爆',
            pttPushScore: 102,
            pttCommentCount: 128,
            pttComments: DEMO_PTT_COMMENTS,
          },
          {
            externalId: `dcard:inv:${now}`,
            platform: 'dcard',
            dcardForum: 'tech_job',
            dcardForumName: '科技業',
            author: '國立臺灣大學',
            dcardAuthorGender: 'M',
            title: '2026 系統架構面試心得與白板整理',
            text: '剛結束幾輪 Senior 系統設計面試，把高頻考題與白板架構圖整理給大家參考（圖片密碼今天日期）：\nhttps://lurl.cc/Demo01\n\n歡迎在留言區交流各家準備方向！',
            url: 'https://www.dcard.tw/f/tech_job/p/262990901',
            publishedAt: now - 5 * 60_000,
            dcardLikeCount: 186,
            dcardCommentCount: 24,
            dcardCollectionCount: 64,
            dcardImpressions: 240000,
            dcardImpressionLabel: '24萬+次曝光',
            dcardTopics: ['系統設計', '面試心得', '科技業'],
            dcardComments: [
              {
                floor: 1,
                author: '國立清華大學',
                gender: 'F',
                isPinned: true,
                isPopular: true,
                likeCount: 42,
                content: '白板架構圖好清楚！請問分散式鎖那題有追問容錯嗎？',
                createdAt: now - 4 * 60_000,
                subCommentCount: 1,
                subComments: [
                  {
                    subFloor: 1,
                    author: '國立臺灣大學',
                    gender: 'M',
                    isHost: true,
                    likeCount: 15,
                    content: '有喔！面試官追問了 Fencing Token 跟 lease expiry 情境。',
                    createdAt: now - 3 * 60_000,
                  },
                ],
              },
              {
                floor: 2,
                author: '@techmentor',
                gender: 'M',
                likeCount: 18,
                content: '這份整理比坊間講義紮實很多，推一個！',
                createdAt: now - 2 * 60_000,
              },
            ],
          },
        ],
      },
    });
    expect(pRes.ok(), `push feed items failed: ${pRes.status()}`).toBe(true);
    const pushed = (await pRes.json()) as { cardIds?: string[] };
    expect(pushed.cardIds?.length).toBeGreaterThanOrEqual(2);

    await page.request.put('/api/feeds/taste', {
      data: {
        interestPrompt: 'More deep engineering breakdowns and distributed systems; less clickbait',
        serendipity: 0.2,
        sourceWeights: { 'ptt:soft_job': 1, 'dcard:tech_job': 1 },
        labelWeights: { 系統設計: 1 },
        kindWeights: { 'deep-dive': 1 },
        autoDigest: false,
        morningBriefingHour: null,
        morningBriefingPush: false,
      },
    });

    return {
      vaultId: vault.id,
      pttCardId: pushed.cardIds![0],
      dcardCardId: pushed.cardIds![1],
      unroute,
    };
  } catch (err) {
    await unroute();
    if (createdVaultId) {
      await page.request.delete(`/api/vaults/${encodeURIComponent(createdVaultId)}`).catch(() => {});
    }
    throw err;
  }
}

async function cleanupDemoFeedSpace(page: Page, seeded: SeededFeedSpace | null) {
  if (!seeded) return;
  await seeded.unroute();
  await page.request.delete(`/api/vaults/${encodeURIComponent(seeded.vaultId)}`).catch(() => {});
  await page.request
    .put('/api/feeds/taste', {
      data: {
        interestPrompt: '',
        serendipity: 0.2,
        sourceWeights: {},
        labelWeights: {},
        kindWeights: {},
        autoDigest: false,
        morningBriefingHour: null,
        morningBriefingPush: false,
        resetLearned: true,
      },
    })
    .catch(() => {});
}

async function verifyFeedScreens(
  page: Page,
  feed: SeededFeedSpace,
  prefix: string,
  { expectDark }: { expectDark: boolean },
) {
  // Clear feed read history, the account's and this browser's, before full reload so prior viewport passes' post-detail
  // visits never hide the seeded posts from the default Unread For You feed.
  const now = Date.now();
  const cleared = await page.request.put('/api/feeds/reads', {
    data: { now, reads: [feed.pttCardId, feed.dcardCardId].map((cardId) => ({ cardId, at: now, read: false })) },
  });
  expect(cleared.ok(), `clear read posts failed: ${cleared.status()}`).toBe(true);
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('notes.feed.read')) localStorage.removeItem(key);
    }
  });
  // 1. Feed Space (For You view).
  await visitRoute(page, `/journal?vault=${encodeURIComponent(feed.vaultId)}`);
  await expect(page.locator('.page__head .feed-filter-bar')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.newsroom-card').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.composer')).toHaveCount(0);
  await assertLayoutInvariants(page, `${prefix}: feed-space (For You)`, { expectDark });

  // 2. Feed Post Detail — PTT ANSI + lurl.cc card + BBS comments.
  await page.goto(`/journal/${encodeURIComponent(feed.pttCardId)}`);
  await expect(page.locator('.feed-post-page__head')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.ptt-s').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.short-media-card.is-unlocked .short-media-card__img')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.feed-comment:not(.feed-comment--skeleton)').first()).toBeVisible({ timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: feed-post-detail (PTT ANSI + lurl.cc + comments)`, { expectDark });

  // 3. Feed Post Detail — Dcard post + B1/B2 nested comments + lurl.cc card.
  await page.goto(`/journal/${encodeURIComponent(feed.dcardCardId)}`);
  await expect(page.locator('.feed-post-page__head')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.short-media-card.is-unlocked .short-media-card__img')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.feed-comment:not(.feed-comment--skeleton)').first()).toBeVisible({ timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: feed-post-detail (Dcard + comments + lurl.cc)`, { expectDark });

  // 4. Feed Algorithm Settings (/settings/feeds).
  await visitRoute(page, '/settings/feeds');
  await expect(page.locator('#feed-algorithm')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#feed-algorithm button[type="submit"]')).toBeEnabled({ timeout: 15_000 });
  await assertLayoutInvariants(page, `${prefix}: feed-algorithm (/settings/feeds)`, { expectDark });
}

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
  // 28+ route visits and overlay checks (including Feed Space, Post Detail & Feed Algorithm) need CI headroom.
  test.setTimeout(240_000);
  // Reuse one signed-in context across viewports and themes so demo bootstrap + IndexedDB sync run only once.
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: 'light',
  });
  const page = await ctx.newPage();
  const guard = watchPageErrors(page);
  let seededFeed: SeededFeedSpace | null = null;

  try {
    await signInDemo(page, 'demo');
    const vaults = await resolveDemoVaults(page);
    seededFeed = await seedDemoFeedSpace(page);

    await test.step('phone (390x844) light', async () => {
      await verifyPhoneSuite(page, vaults, 'light');
      await verifyFeedScreens(page, seededFeed!, 'phone-390x844-light', { expectDark: false });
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

      await verifyFeedScreens(page, seededFeed!, 'tablet-768x1024-light', { expectDark: false });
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

      await verifyFeedScreens(page, seededFeed!, 'desktop-1280x800-dark', { expectDark: true });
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
      await verifyFeedScreens(page, seededFeed!, 'phone-390x844-dark', { expectDark: true });
    });

    guard.assertClean();
  } finally {
    await cleanupDemoFeedSpace(page, seededFeed);
    await ctx.close();
  }
});
