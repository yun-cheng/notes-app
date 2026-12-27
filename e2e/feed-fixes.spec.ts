import { expect, test, type Page } from '@playwright/test';
import { hashPin } from '../src/domain/pin';
import { letGoOfRoutes, signInDemo, watchPageErrors } from './helpers';

test.afterEach(letGoOfRoutes);

type Post = { id: string; title: string };

/** A Feed Space of its own holding `titles`, the first the oldest. */
async function feedSpace(page: Page, name: string, titles: string[], platform = 'x'): Promise<{ vaultId: string; posts: Post[] }> {
  return page.evaluate(
    async ({ name, titles, platform }) => {
      const post = async (path: string, body: unknown, headers: Record<string, string> = {}) =>
        (await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })).json();
      const vault = (await post('/api/vaults', { name, chat: { feed: { enabled: true, defaultMode: 'latest' } } })) as { id: string };
      const bridge = (await post(`/api/vaults/${vault.id}/feeds`, { kind: 'push', platform, title: 'Bridge' })) as { token: string };
      const now = Date.now();
      const { cardIds } = (await post(
        '/api/feeds/push',
        {
          items: titles.map((title, i) => ({
            externalId: `${platform}:${name}:${i}`,
            platform,
            title,
            text: `About ${title}`,
            url: platform === 'ptt' ? `https://www.ptt.cc/bbs/Stock/M.17663000${10 + i}.A.${100 + i}.html` : `https://x.com/a/status/${i}`,
            ...(platform === 'ptt' ? { source: 'Stock' } : {}),
            publishedAt: now - (titles.length - i) * 60_000,
          })),
        },
        { authorization: `Bearer ${bridge.token}` },
      )) as { cardIds: string[] };
      return { vaultId: vault.id, posts: cardIds.map((id, i) => ({ id, title: titles[i] })) };
    },
    { name, titles, platform },
  );
}

const removeSpace = (page: Page, id: string) =>
  id ? page.evaluate((v) => fetch(`/api/vaults/${v}`, { method: 'DELETE' }).then(() => undefined), id).catch(() => undefined) : undefined;

/** The posts' titles as listed, top to bottom. */
const listed = async (page: Page, titles: string[]) => {
  const text = await page.locator('#newsroom-panel').innerText();
  return titles.filter((t) => text.includes(`About ${t}`)).sort((a, b) => text.indexOf(`About ${a}`) - text.indexOf(`About ${b}`));
};

test('Latest: Less like this, Topic filters, Saved goes by when it was saved, and refreshing offline says so', async ({ page, context }) => {
  const guard = watchPageErrors(page, { allowConsole: (t) => t.includes('ERR_INTERNET_DISCONNECTED') });
  const stamp = Date.now().toString(36);
  const titles = [`Alpha ${stamp}`, `Bravo ${stamp}`, `Charlie ${stamp}`];
  let vaultId = '';
  try {
    await signInDemo(page);
    const made = await feedSpace(page, `Fixes ${stamp}`, titles);
    vaultId = made.vaultId;
    const [alpha, bravo] = made.posts;
    await page.route('**/api/feeds/digest?**', async (route) => {
      const res = await route.fetch();
      const body = await res.json();
      const ai = (id: string, label: string) => ({ cardId: id, vaultId, lang: 'en', summary: `Sum ${id}`, labels: [label], clusterKey: '', clusterTitle: '', kind: 'news', quality: 3, entities: [], updatedAt: Date.now() });
      await route.fulfill({ response: res, json: { ...body, enrichments: [ai(alpha.id, 'Rockets'), ai(bravo.id, 'Gardens')] } });
    });
    await page.goto(`/journal?vault=${vaultId}`);
    await expect.poll(() => listed(page, titles), { timeout: 15_000 }).toEqual([...titles].reverse());

    // Topic
    await page.getByRole('button', { name: /Filter by topic/i }).click();
    await page.getByRole('menuitemradio', { name: /#Rockets/ }).click();
    await expect.poll(() => listed(page, titles)).toEqual([titles[0]]);
    // Everything selected is only what's listed.
    await page.keyboard.press('ControlOrMeta+a');
    await expect(page.locator('.batch__count')).toHaveText('1 selected');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect.poll(async () => (await listed(page, titles)).length).toBe(3);

    // Less like this, from the menu in the list, then in the open post
    const sent: string[] = [];
    page.on('request', (r) => r.url().endsWith('/api/feeds/feedback') && sent.push((r.postDataJSON() as { signal: string }).signal));
    await page.locator('#newsroom-panel').getByText(`About ${titles[1]}`).click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Less like this' }).click();
    await expect(page.locator('.toast')).toContainText('Dialed down similar topics');
    expect(sent).toEqual(['vote_down']);
    await page.goto(`/journal/${bravo.id}`);
    await page.locator('.feed-post-page').getByRole('button', { name: 'More options' }).click();
    const less = page.getByRole('menuitemcheckbox', { name: 'Less like this' });
    await expect(less).toHaveAttribute('aria-checked', 'true', { timeout: 10_000 });
    await less.click();
    await expect(page.locator('.toast')).toContainText('No longer shown less');
    expect(sent).toEqual(['vote_down', 'vote_clear']);

    // Saved: Charlie, then Alpha, so Alpha is first though it's the oldest
    for (const p of [made.posts[2], alpha]) {
      await page.evaluate((cardId) => fetch('/api/feeds/feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cardId, signal: 'save' }) }), p.id);
    }
    await page.goto(`/journal?vault=${vaultId}&saved=1&read=all`);
    await expect.poll(() => listed(page, titles), { timeout: 15_000 }).toEqual([titles[0], titles[2]]);
    await page.getByRole('button', { name: /Sort saved posts/i }).click();
    await expect(page.getByRole('menuitemradio', { name: 'Saved time' })).toHaveAttribute('aria-checked', 'true');
    await page.keyboard.press('Escape');

    guard.assertClean();
    await context.setOffline(true);
    await page.getByRole('button', { name: 'Refresh feed' }).first().click();
    await expect(page.locator('.toast').filter({ hasText: "Couldn't check for new posts" })).toBeVisible({ timeout: 10_000 });
    await context.setOffline(false);
  } finally {
    await context.setOffline(false);
    await removeSpace(page, vaultId);
  }
});

test('PTT comments stay when refreshing them fails', async ({ page }) => {
  const stamp = Date.now().toString(36);
  let vaultId = '';
  let fail = false;
  await page.route('**/api/feeds/ptt/comments?**', (route) =>
    fail
      ? route.fulfill({ status: 502, json: { error: 'PTT did not answer.' } })
      : route.fulfill({
          json: { url: 'https://www.ptt.cc/x', fetchedAt: Date.now(), comments: [{ tag: '推', userId: 'reader1', content: `Kept words ${stamp}`, time: '12/26 10:00' }], board: 'Stock', articleId: 'M.1', author: 'op', authorId: 'op', title: 'T', publishedAt: Date.now(), pushCount: 1, booCount: 0, arrowCount: 0, netScore: 1, pushLabel: '1', cached: false },
        }),
  );
  try {
    await signInDemo(page);
    const made = await feedSpace(page, `Ptt ${stamp}`, [`Ptt post ${stamp}`], 'ptt');
    vaultId = made.vaultId;
    await page.goto(`/journal/${made.posts[0].id}`);
    const post = page.locator('.feed-post-page');
    await expect(post.getByText(`Kept words ${stamp}`)).toBeVisible({ timeout: 15_000 });
    fail = true;
    await post.getByRole('button', { name: /^Refresh/ }).last().click();
    await expect(post.getByRole('alert')).toContainText('PTT did not answer.');
    await expect(post.getByText(`Kept words ${stamp}`)).toBeVisible();
    fail = false;
    await post.getByRole('button', { name: 'Retry' }).click();
    await expect(post.getByRole('alert')).toHaveCount(0);
  } finally {
    await removeSpace(page, vaultId);
  }
});

test('a shared space that opens as Files is seen once opened there', async ({ page, browser }) => {
  const stamp = Date.now().toString(36);
  const name = `Files room ${stamp}`;
  const samContext = await browser.newContext();
  const sam = await samContext.newPage();
  let vaultId = '';
  try {
    await signInDemo(page);
    vaultId = await page.evaluate(async (n) => {
      const send = (path: string, method: string, body: unknown) => fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const v = (await (await send('/api/vaults', 'POST', { name: n, chat: { defaultLayout: 'files' } })).json()) as { id: string };
      await send(`/api/vaults/${v.id}/members`, 'POST', { email: 'sam@demo.test', role: 'editor' });
      return v.id;
    }, name);
    await signInDemo(sam, 'sam');
    await sam.goto(`/journal?vault=${vaultId}`);
    await sam.locator('.composer__prose').fill(`Hello ${stamp}`);
    await sam.locator('.composer__prose').press('Enter');
    await expect(sam.locator('.bubble', { hasText: `Hello ${stamp}` })).toBeVisible();

    await page.goto('/files');
    const row = page.locator('.sidebar').getByRole('link', { name: new RegExp(name) });
    await expect(row).toContainText('1', { timeout: 20_000 });
    const badge = row.locator('.nav-item__badge');
    await expect(badge).toBeVisible();

    await row.click();
    await expect(page).toHaveURL(/\/files\?vault=/);
    await expect(badge).toHaveCount(0);
  } finally {
    await removeSpace(page, vaultId);
    await samContext.close();
  }
});

test('a PIN space has AI summaries, Like and Save once unlocked, and shows and keeps none of them while locked', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const [secret, open] = [`Secret ${stamp}`, `Open ${stamp}`];
  const made: { vaultId: string; posts: Post[] }[] = [];
  const stored = () => page.evaluate(() => JSON.stringify(Object.entries(localStorage)));
  try {
    await signInDemo(page);
    for (const title of [secret, open]) made.push(await feedSpace(page, title, [title]));
    const status = await page.evaluate(
      async ({ id, pin }) =>
        (await fetch(`/api/vaults/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lock: 'pin', pin }) })).status,
      { id: made[0].vaultId, pin: await hashPin('1234') },
    );
    expect(status).toBe(200);
    // As a server with AI would answer: what's asked for, and the PIN space's over all feeds only once it's said to be unlocked.
    await page.route('**/api/feeds/digest?**', async (route) => {
      const query = new URL(route.request().url()).searchParams;
      const res = await route.fetch();
      const enrichments = made
        .filter((m, i) => (query.get('vaultId') ? query.get('vaultId') === m.vaultId : i > 0 || (query.get('private') ?? '').split(',').includes(m.vaultId)))
        .map((m) => ({ cardId: m.posts[0].id, vaultId: m.vaultId, lang: 'en', summary: `Summary of ${m.posts[0].title}`, labels: [m.posts[0].title], clusterKey: '', clusterTitle: '', kind: 'news', quality: 3, entities: [], updatedAt: Date.now() }));
      await route.fulfill({ response: res, json: { ...(await res.json()), aiAvailable: true, enrichments } });
    });

    // Locked, all feeds have the open space's only.
    await page.goto('/journal?feeds=1');
    const list = page.locator('#newsroom-panel');
    await expect(list.getByText(`Summary of ${open}`)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('body')).not.toContainText(`Summary of ${secret}`);

    // Unlocked, it has its own.
    await page.locator('.sidebar').getByText(secret).first().click();
    await page.locator('.pin-input').first().fill('1234');
    await page.locator('.pin-input').first().press('Enter');
    await page.getByRole('button', { name: /^Feed view/ }).click();
    await page.getByRole('menuitemradio', { name: 'For You' }).click();
    const post = page.locator('.newsroom-card', { hasText: `About ${secret}` });
    await expect(post.getByText(`Summary of ${secret}`)).toBeVisible({ timeout: 15_000 });
    await post.getByRole('button', { name: /^Like/ }).click();
    await expect(page.locator('.toast')).toContainText('Liked · boosts similar topics');
    await post.getByRole('button', { name: /^Save/ }).click();
    await expect(page.locator('.toast')).toContainText('Saved post');
    expect(await stored()).toContain(`Summary of ${open}`);
    expect(await stored()).not.toContain(`Summary of ${secret}`);

    // Unlocked still, all feeds have both; locked again, only the open one's.
    await page.locator('.sidebar').getByRole('tab', { name: 'More' }).click();
    await page.locator('.sidebar').getByRole('link', { name: 'Feeds' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Feeds');
    await expect(list.getByText(`Summary of ${open}`)).toBeVisible({ timeout: 15_000 });
    await expect(list.getByText(`Summary of ${secret}`)).toBeVisible({ timeout: 15_000 });
    await page.keyboard.press('ControlOrMeta+Shift+L');
    await expect(list.getByText(`Summary of ${secret}`)).toHaveCount(0);
    await expect(list.getByText(`Summary of ${open}`)).toBeVisible();
    await page.waitForTimeout(1000);
    await expect(page.locator('body')).not.toContainText(`Summary of ${secret}`);
    expect(await stored()).not.toContain(`Summary of ${secret}`);

    // The app's feed settings name its topic only while it's unlocked, and locking it keeps what's being typed.
    await page.locator('.sidebar').getByRole('tab', { name: /Spaces/ }).click();
    await page.locator('.sidebar').getByText(secret).first().click();
    await page.locator('.pin-input').first().fill('1234');
    await page.locator('.pin-input').first().press('Enter');
    await expect(list.getByText(`About ${secret}`)).toBeVisible({ timeout: 15_000 });
    await page.locator('.sidebar').getByRole('tab', { name: 'More' }).click();
    await page.locator('.sidebar').getByRole('link', { name: 'Feeds' }).click();
    await page.locator('main a[href^="/settings/feeds"]').first().click();
    const settings = page.locator('main');
    const prompt = settings.getByLabel('Interest prompt');
    await expect(prompt).toBeVisible({ timeout: 15_000 });
    // Loading fills the box in, so wait for that before typing. Only then is the topic named.
    await expect(settings).toContainText(secret, { timeout: 15_000 });
    await prompt.fill('More about typography');
    await page.keyboard.press('ControlOrMeta+Shift+L');
    await expect(settings).not.toContainText(secret);
    await expect(settings).toContainText(open);
    await expect(prompt).toHaveValue('More about typography');
    guard.assertClean();
  } finally {
    for (const m of made) await removeSpace(page, m.vaultId);
  }
});

test('the briefing over all feeds has a PIN space only while it is unlocked, and asks once each time that changes', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const [secret, open] = [`Hush ${stamp}`, `Plain ${stamp}`];
  const made: { vaultId: string; posts: Post[] }[] = [];
  const asked: string[][] = [];
  try {
    await signInDemo(page);
    for (const title of [secret, open]) made.push(await feedSpace(page, title, [title]));
    const pinned = made[0].vaultId;
    await page.evaluate(
      ({ id, pin }) => fetch(`/api/vaults/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lock: 'pin', pin }) }),
      { id: pinned, pin: await hashPin('1234') },
    );
    await page.route('**/api/feeds/digest?**', async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...(await res.json()), aiAvailable: true } });
    });
    await page.route('**/api/feeds/briefing', (route) => {
      const spaces = ((route.request().postDataJSON() as { privateSpaces?: string[] }).privateSpaces ?? []).filter((id) => id === pinned);
      asked.push(spaces);
      return route.fulfill({
        json: {
          includesPrivate: spaces.length > 0,
          usage: { used: 1, limit: 100, day: '2026-12-27' },
          briefing: { windowKey: '7d', label: '', lang: 'en', headline: spaces.length ? `About ${secret} too` : `Only ${open}`, summary: 'Summary', highlights: [], contrarian: '', cardCount: 2, generatedAt: Date.now(), cached: false, scopeKey: '' },
        },
      });
    });
    const sidebar = page.locator('.sidebar');
    const main = page.locator('main');
    await page.goto('/journal');
    await sidebar.getByText(secret).first().click();
    await page.locator('.pin-input').first().fill('1234');
    await page.locator('.pin-input').first().press('Enter');
    await expect(page.locator('#newsroom-panel').getByText(`About ${secret}`)).toBeVisible({ timeout: 15_000 });
    await sidebar.getByRole('tab', { name: 'More' }).click();
    await sidebar.getByRole('link', { name: 'Feeds' }).click();
    await main.getByRole('button', { name: /^Feed view/ }).click();
    await page.getByRole('menuitemradio', { name: /Briefing/ }).click();
    await expect(main).toContainText(`About ${secret} too`, { timeout: 15_000 });
    await page.waitForTimeout(500);
    expect(asked).toEqual([[pinned]]);

    await page.keyboard.press('ControlOrMeta+Shift+L');
    await expect(main).not.toContainText(secret);
    await expect(main).toContainText(`Only ${open}`);
    await page.waitForTimeout(500);
    expect(asked).toEqual([[pinned], []]);
    guard.assertClean();
  } finally {
    for (const m of made) await removeSpace(page, m.vaultId);
  }
});

test('turning AI off for a space with many boards leaves the boards elsewhere on', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const made: { vaultId: string; posts: Post[] }[] = [];
  const saved: { autoDigest: boolean; autoDigestSources: string[] }[] = [];
  try {
    await signInDemo(page);
    for (const name of [`Many ${stamp}`, `Other ${stamp}`]) made.push(await feedSpace(page, name, [name]));
    const [here, elsewhere] = [
      Array.from({ length: 45 }, (_, i) => `rss:here${i}`),
      Array.from({ length: 30 }, (_, i) => `ptt:elsewhere${i}`),
    ];
    const taste = { autoDigest: true, autoDigestSources: [] as string[] };
    await page.route('**/api/feeds/digest?**', async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as { profile: object };
      const configuredSources = [...here.map((key) => ({ vaultId: made[0].vaultId, key })), ...elsewhere.map((key) => ({ vaultId: made[1].vaultId, key }))];
      await route.fulfill({ response: res, json: { ...body, aiAvailable: true, configuredSources, profile: { ...body.profile, sourceWeights: {}, sourceStats: {}, ...taste } } });
    });
    // Kept here, so the demo account's own choices stay as they are.
    await page.route('**/api/feeds/taste', async (route) => {
      saved.push(route.request().postDataJSON() as (typeof saved)[number]);
      Object.assign(taste, saved[saved.length - 1]);
      const { profile } = (await (await page.request.get('/api/feeds/digest?profileOnly=1')).json()) as { profile: object };
      await route.fulfill({ json: { profile: { ...profile, sourceWeights: {}, sourceStats: {}, ...taste } } });
    });
    await page.goto(`/vault/${made[0].vaultId}/algorithm`);
    const region = page.getByRole('region', { name: 'Per-board AI summaries' });
    // The bridge the space was made with is one too.
    await expect(region).toContainText('All in this space (46)', { timeout: 15_000 });
    const all = region.getByRole('button', { name: 'Background auto-digest for all boards in this space' });
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await all.click();
    await expect(all).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(() => saved.length).toBe(1);
    expect(saved[0].autoDigest).toBe(true);
    expect(saved[0].autoDigestSources.filter((k) => here.includes(k))).toEqual([]);
    expect(saved[0].autoDigestSources).toEqual(expect.arrayContaining(elsewhere));

    // On again, that's all boards. From none they're more than can be chosen by name: the button still says on, and turns
    // them off again.
    await all.click();
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => saved.length).toBe(2);
    expect(saved[1]).toMatchObject({ autoDigest: true, autoDigestSources: [] });
    Object.assign(taste, { autoDigest: false, autoDigestSources: [] });
    await page.reload();
    await expect(all).toHaveAttribute('aria-pressed', 'false', { timeout: 15_000 });
    await all.click();
    await expect(all).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => saved.length).toBe(3);
    await all.click();
    await expect(all).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(() => saved.length).toBe(4);
    expect(saved[3]).toMatchObject({ autoDigest: false, autoDigestSources: [] });
    guard.assertClean();
  } finally {
    for (const m of made) await removeSpace(page, m.vaultId);
  }
});
