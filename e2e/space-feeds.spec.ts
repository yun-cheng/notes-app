import path from 'node:path';
import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('Feed-Linked Space: Push bridge, image-only & emoji posts, Tapestry mufflers, All Feeds view, and Rotate confirmation', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const spaceName = `Instagram ${stamp}`;
  let vaultId = '';

  try {
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    await page.route('https://feed-img.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }),
    );
    await page.route('**/api/fetch-image', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }),
    );
    await page.route('**/api/attachments/**', async (route) => {
      const req = route.request();
      if (req.method() === 'PUT') {
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
      } else if (req.method() === 'GET') {
        await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
      } else {
        await route.continue();
      }
    });
    await signInDemo(page);

    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      const data = (await res.json()) as { id: string };
      return data.id;
    }, spaceName);

    // 1. Open Space Settings -> Feed sources -> create an Instagram Push bridge & configure a soft-mute muffler.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('heading', { name: 'Feed sources' })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('tab', { name: 'Push bridge token' }).click();
    await page.getByLabel('Feed label').fill('My IG Home Feed');
    await page.getByLabel('Platform').selectOption('instagram');
    await page.getByRole('button', { name: 'Create bridge' }).click();

    const tokenBox = page.getByRole('region', { name: 'Bridge token' });
    await expect(tokenBox).toBeVisible();
    const token = (await tokenBox.getByTestId('feed-bridge-token').textContent())?.trim() ?? '';
    expect(token.length).toBeGreaterThan(16);

    // Configure Tapestry soft-mute keyword "spoilers" + Calm mode.
    await page.getByLabel('Calm mode').check();
    await page.getByLabel('Muted keywords').fill('spoilers');
    await page.getByRole('button', { name: 'Save mufflers' }).click();

    // 2. Push 4 Instagram posts (text, image-only, emoji-only, and muted spoiler post) + verify dedup.
    const postCaption = `Sunset over Reykjavik ${stamp}`;
    const spoilerCaption = `Episode finale spoilers ${stamp}`;
    const pushResult = await page.evaluate(
      async ({ tok, caption, spoiler, s }) => {
        const send = () =>
          fetch('/api/feeds/push', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${tok}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              items: [
                {
                  externalId: `ig:${s}:1`,
                  platform: 'instagram',
                  author: '@natgeo',
                  text: caption,
                  url: 'https://www.instagram.com/p/DEMO123/',
                },
                {
                  externalId: `ig:${s}:2`,
                  platform: 'instagram',
                  author: '@photoonly',
                  images: ['https://feed-img.test/ig-photo.png'],
                },
                {
                  externalId: `ig:${s}:3`,
                  platform: 'instagram',
                  author: '@emojifan',
                  text: '🔥',
                  url: 'https://www.instagram.com/p/EMOJI1/',
                },
                {
                  externalId: `ig:${s}:4`,
                  platform: 'instagram',
                  author: '@tvfan',
                  text: spoiler,
                },
              ],
            }),
          }).then((r) => r.json());
        const first = await send();
        const second = await send();
        return { first, second };
      },
      { tok: token, caption: postCaption, spoiler: spoilerCaption, s: stamp },
    );
    expect(pushResult.first).toMatchObject({ imported: 4, skipped: 0 });
    expect(pushResult.second).toMatchObject({ imported: 0, skipped: 4 });

    // 3. Open the Instagram Space and verify normal, image-only, emoji-only, and muffled posts.
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(spaceName, { timeout: 15_000 });

    const textBubble = page.locator('.bubble', { hasText: postCaption });
    await expect(textBubble).toBeVisible({ timeout: 15_000 });
    await expect(textBubble.locator('.bubble__feed-badge')).toHaveText('Instagram');
    await expect(textBubble.locator('.bubble__feed-author')).toHaveText('@natgeo');
    await expect(textBubble.locator('.bubble__feed-link')).toHaveAttribute('href', 'https://www.instagram.com/p/DEMO123/');

    const photoOnlyBubble = page.locator('.bubble', { hasText: '@photoonly' });
    await expect(photoOnlyBubble).toBeVisible();
    await expect(photoOnlyBubble.locator('.bubble__feed-img')).toBeVisible();
    const savePhotoBtn = photoOnlyBubble.getByRole('button', { name: 'Save photo to Drive' });
    await expect(savePhotoBtn).toBeVisible();
    await savePhotoBtn.click();
    await expect(savePhotoBtn).toHaveCount(0, { timeout: 10_000 });

    const emojiBubble = page.locator('.bubble', { hasText: '@emojifan' });
    await expect(emojiBubble).toBeVisible();
    await expect(emojiBubble).not.toHaveClass(/bubble--emoji/);

    // Spoiler post is collapsed into a Tapestry muffler stub; Peek expands it and Hide collapses it back.
    const muffled = page.locator('.bubble--muffled', { hasText: 'Muted (spoilers)' });
    await expect(muffled).toBeVisible();
    await expect(page.locator('.bubble', { hasText: spoilerCaption })).toHaveCount(0);
    await muffled.getByRole('button', { name: 'Peek' }).click();
    const peeked = page.locator('.bubble', { hasText: spoilerCaption });
    await expect(peeked).toBeVisible();
    await peeked.getByRole('button', { name: 'Hide' }).click();
    await expect(muffled).toBeVisible();

    // 4. Unified AI Personal Newsroom (`/journal?feeds=1`): For You ranking, Story Clusters, Tapestry mufflers, Taste tuning, Briefing & Trends, Ask My Feed, and Chronological mode.
    // Keep real D1 state on GET /api/feeds/digest while ensuring `aiAvailable: true` + a sample Morning Briefing in local Wrangler without remote Workers AI.
    let briefingCalls = 0;
    const sampleMorningBriefing = {
      scopeKey: JSON.stringify(['24h', 'all', 'all', 'en']),
      windowKey: '24h',
      label: '',
      lang: 'en',
      headline: 'Morning Pulse: Reykjavik photography leads today',
      summary: 'Your overnight Instagram feed highlighted golden-hour views in Iceland.',
      highlights: [
        {
          title: 'Iceland sunset shots',
          summary: 'Fresh travel photos stood out overnight.',
          cardIds: [],
          labels: ['Travel', 'Photography'],
        },
      ],
      contrarian: 'Studio portrait photographers prefer indoor lighting over travel shoots.',
      cardCount: 2,
      generatedAt: Date.now(),
      cached: true,
    };

    await page.route(/\/api\/feeds\/digest(?:\?.*)?$/, async (route) => {
      const response = await route.fetch();
      const json = (await response.json()) as Record<string, unknown>;
      await route.fulfill({
        status: response.status(),
        contentType: 'application/json',
        body: JSON.stringify({
          ...json,
          aiAvailable: true,
          latestMorningBriefing: json.latestMorningBriefing ?? sampleMorningBriefing,
        }),
      });
    });

    await page.route('**/api/feeds/digest/enrich', async (route) => {
      const reqBody = (route.request().postDataJSON() ?? {}) as { cardIds?: string[]; lang?: string };
      const stateRes = await page.request.get('/api/feeds/digest');
      const state = (await stateRes.json()) as { usage: { used: number; limit: number; remaining: number; resetsAt: string } };
      const cardIds = Array.isArray(reqBody.cardIds) ? reqBody.cardIds : [];
      const lang = typeof reqBody.lang === 'string' && reqBody.lang ? reqBody.lang : 'en';
      const enriched = cardIds.map((cardId, idx) => {
        const isStory = idx < 2;
        return {
          cardId,
          vaultId,
          lang,
          labels: isStory ? ['Travel', 'Photography'] : ['Fun'],
          summary: isStory ? 'Iceland travel & photography highlight' : 'Short emoji update',
          clusterKey: isStory ? 'iceland-trip' : '',
          clusterTitle: isStory ? 'Iceland Photography Roundup' : '',
          kind: isStory ? 'visual' : 'personal',
          quality: isStory ? 5 : 3,
          entities: isStory ? ['Reykjavik'] : [],
          updatedAt: Date.now(),
        };
      });
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ enriched, remainingUnenriched: 0, usage: { ...state.usage, used: 1 } }),
      });
    });

    await page.route('**/api/feeds/briefing', async (route) => {
      briefingCalls++;
      const reqBody = (route.request().postDataJSON() ?? {}) as { windowKey?: string; label?: string; lang?: string };
      const windowKey = reqBody.windowKey || '7d';
      const label = reqBody.label || '';
      const lang = reqBody.lang || 'en';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          briefing: {
            scopeKey: JSON.stringify([windowKey, 'all', label || 'all', lang]),
            windowKey,
            label,
            lang,
            headline: 'Iceland Photography leads your feeds',
            summary: 'Travel photography stood out across your Instagram Space this week.',
            highlights: [
              {
                title: 'Reykjavik sunset views',
                summary: 'Multiple posts highlighted golden-hour views in Iceland.',
                cardIds: [],
                labels: ['Travel', 'Photography'],
              },
            ],
            contrarian: 'Some followers prefer quiet indoor studio work over travel shoots.',
            cardCount: 2,
            generatedAt: Date.now(),
            cached: false,
          },
          usage: { used: 2, limit: 100, remaining: 98, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
        }),
      });
    });

    await page.route('**/api/feeds/ask', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          answer: 'Your Instagram Space featured sunset photography from Reykjavik.',
          citations: [],
          cardCount: 2,
          usage: { used: 3, limit: 100, remaining: 97, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
        }),
      });
    });

    await page.goto('/journal?feeds=1');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Feeds', { timeout: 15_000 });
    await expect(page.locator('.composer')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Clear all' })).toHaveCount(0);

    // Morning Briefing banner renders on For You and opens directly into Last 24h without an extra POST /api/feeds/briefing call!
    await expect(page.getByRole('region', { name: 'Morning briefing ready' })).toBeVisible({ timeout: 10_000 });
    const callsBeforeMorningOpen = briefingCalls;
    await page.getByRole('button', { name: 'Read briefing →' }).click();
    await expect(page.getByRole('heading', { name: 'Morning Pulse: Reykjavik photography leads today' })).toBeVisible();
    expect(briefingCalls).toBe(callsBeforeMorningOpen);
    await page.getByRole('tab', { name: 'For You' }).click();

    // Tapestry soft-mute muffler is respected inside Newsroom too (spoiler post stays collapsed!).
    await expect(page.locator('.newsroom-card', { hasText: spoilerCaption })).toHaveCount(0);
    await expect(page.locator('.bubble--muffled', { hasText: 'Muted (spoilers)' }).first()).toBeVisible();

    // Run AI Digest -> verifies labels, 1-line TL;DR, Story Cluster grouping & expand, and Why-ranked breakdown!
    await page.getByRole('button', { name: /AI Digest/ }).click();
    await expect(page.locator('.newsroom-card__tldr', { hasText: 'Iceland travel & photography highlight' }).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.newsroom-cluster-tag', { hasText: 'Story cluster' })).toBeVisible();
    await expect(page.locator('.newsroom-label-pill', { hasText: '#Travel' }).first()).toBeVisible();
    await page.getByRole('button', { name: /Show 1 more take/ }).click();
    await expect(page.locator('.newsroom-related__item')).toHaveCount(1);
    await page.locator('.newsroom-score-pill').first().click();
    await expect(page.getByRole('region', { name: 'Ranking explanation' })).toBeVisible();

    // Open "Tune Algo", save a real Interest Prompt + Phase 3 automation (Auto-Digest + Morning Briefing) to D1!
    await page.getByRole('button', { name: 'Tune Algo' }).click();
    await page.getByLabel('Interest prompt').fill('More travel photography; less promos');
    await page.getByLabel('Background AI auto-digest').check();
    await page.getByLabel('Morning briefing hour').selectOption('8');
    await page.getByLabel('Morning briefing push notification').check();
    await page.getByRole('button', { name: 'Save algorithm preferences' }).click();
    await expect(page.getByText(/Algorithm preferences saved/)).toBeVisible();
    await expect(page.locator('.newsroom-auto-pill')).toHaveText('Auto-digest on');

    // Trigger genuine D1 learned preference (>= 0.75) on this run's `@natgeo` post via 👍 More + Pin + Open -> verifies Taste Check-In card & Apply all!
    const natgeoCard = page.locator('.newsroom-card__inner, .newsroom-related__item', { hasText: postCaption }).first();
    const likeBtn = natgeoCard.getByRole('button', { name: '👍 More' }).first();
    await likeBtn.click();
    await expect(likeBtn).toHaveAttribute('aria-pressed', 'true');
    await natgeoCard.getByRole('button', { name: 'Pin' }).first().click();
    await expect(natgeoCard.getByRole('button', { name: 'Pinned' }).first()).toBeVisible();
    await natgeoCard.getByRole('button', { name: 'Open note' }).first().click();
    await expect(page.getByRole('dialog', { name: 'Note' })).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await expect(page.locator('.dialog-backdrop')).toHaveCount(0);
    const checkIn = page.getByRole('region', { name: 'Taste check-in suggestions' });
    await expect(checkIn).toBeVisible({ timeout: 10_000 });
    await checkIn.getByRole('button', { name: 'Apply all' }).click();
    await expect(checkIn).toHaveCount(0);

    // Switch to High Signal tab -> shows high-quality (5/5) Iceland story.
    await page.getByRole('tab', { name: 'High Signal' }).click();
    await expect(page.locator('.newsroom-card__tldr', { hasText: 'Iceland travel & photography highlight' }).first()).toBeVisible();

    // Switch to Visual Wall tab -> verifies Drive-archived pure-media `@photoonly` renders a visible <img> and muted spoilers stay hidden!
    await page.getByRole('tab', { name: 'Visual Wall' }).click();
    const photoVisualCard = page.locator('.newsroom-visual-card', { hasText: '@photoonly' }).first();
    await expect(photoVisualCard).toBeVisible();
    await expect(photoVisualCard.locator('img').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.newsroom-visual-card', { hasText: spoilerCaption })).toHaveCount(0);

    // Switch to Explore tab -> shows Explore discovery banner & cards.
    await page.getByRole('tab', { name: 'Explore' }).click();
    await expect(page.locator('.newsroom-banner--explore')).toBeVisible();

    // Switch to Briefing & Trends (7d) -> verifies Trend Radar, AI Briefing, Contrarian take, and Ask My Feed!
    await page.getByRole('tab', { name: 'Briefing & Trends' }).click();
    await page.getByRole('button', { name: 'Last 7 days' }).click();
    await expect(page.getByRole('heading', { name: 'Iceland Photography leads your feeds' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('Different angle / contrarian take:')).toBeVisible();
    await page.getByLabel('Ask your feed').fill('What happened in Reykjavik?');
    await page.getByRole('button', { name: 'Ask', exact: true }).click();
    await expect(page.getByText('Your Instagram Space featured sunset photography from Reykjavik.')).toBeVisible();

    // Deep-link `/journal?feeds=1&mode=briefing&window=24h` (used by Morning Briefing Web Push) lands straight on Briefing & Trends (Last 24h),
    // and persisted Auto-Digest + Morning Briefing hour + push toggle survive reload!
    await page.goto('/journal?feeds=1&mode=briefing&window=24h');
    await expect(page.getByRole('tab', { name: 'Briefing & Trends' })).toHaveAttribute('aria-selected', 'true', { timeout: 15_000 });
    await expect(page.locator('.newsroom-auto-pill')).toHaveText('Auto-digest on', { timeout: 10_000 });
    await expect(page.getByRole('heading', { name: 'Morning Pulse: Reykjavik photography leads today' })).toBeVisible({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Tune Algo' }).click();
    await expect(page.getByLabel('Morning briefing hour')).toHaveValue('8');
    await expect(page.getByLabel('Morning briefing push notification')).toBeChecked();

    // Switch to Chronological mode -> classic `.bubble` stream renders cleanly and URL `?mode=stream` updates cleanly.
    await page.getByRole('tab', { name: 'Chronological' }).click();
    await expect(page.locator('.bubble', { hasText: postCaption })).toBeVisible({ timeout: 10_000 });

    // 5. Verify Rotate token shows inline confirmation before rotating.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}`);
    await expect(page.getByText('My IG Home Feed')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: 'Rotate token' }).click();
    await expect(page.getByRole('button', { name: 'Replace old token' })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();

    guard.assertClean();
  } finally {
    await page.evaluate(async () => {
      await fetch('/api/feeds/taste', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          interestPrompt: '',
          labelWeights: {},
          authorWeights: {},
          kindWeights: {},
          resetLearned: true,
          autoDigest: false,
          morningBriefingHour: null,
          morningBriefingPush: false,
        }),
      }).catch(() => undefined);
    }).catch(() => undefined);
    if (vaultId) {
      await page.evaluate(async (id) => {
        await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
      }, vaultId).catch(() => undefined);
    }
  }
});

test('Browser extension DOM extractors parse Instagram, Threads, X, and Facebook posts while skipping sponsored ads', async ({ page }) => {
  const extractorPath = path.resolve(process.cwd(), 'extension/extractors.js');

  await page.setContent(`
    <main>
      <article>
        <header><a href="/natgeo/">natgeo</a></header>
        <a href="/p/ABC12345/"><time datetime="2026-12-16T10:00:00Z">2h</time></a>
        <img src="https://cdn.example.com/photo-big.jpg" width="600" height="400" alt="Patagonia" />
        <img src="https://cdn.example.com/avatar.jpg" width="32" height="32" alt="natgeo's profile picture" />
        <span dir="auto">Sunrise over Patagonia</span>
      </article>
      <article>
        <header><a href="/adbrand/">adbrand</a><span>Sponsored</span></header>
        <a href="/p/AD99999/"><time datetime="2026-12-16T10:00:00Z">1h</time></a>
        <span dir="auto">Buy our stuff!</span>
      </article>
    </main>
  `);
  await page.addScriptTag({ path: extractorPath });

  const ig = await page.evaluate(() => {
    const api = (window as unknown as {
      NotesFeedExtractors: { extractInstagramPosts: (d: Document, u?: string, skip?: Set<string>) => unknown[] };
    }).NotesFeedExtractors;
    return api.extractInstagramPosts(document);
  });
  expect(ig).toHaveLength(1);
  expect(ig[0]).toMatchObject({
    externalId: 'ig:ABC12345',
    platform: 'instagram',
    author: '@natgeo',
    text: 'Sunrise over Patagonia',
    url: 'https://www.instagram.com/p/ABC12345/',
    images: ['https://cdn.example.com/photo-big.jpg'],
  });

  // Verify deep wrapper <div>s (>90 wrappers) before "Sponsored" still get skipped, Retina 32px avatars get skipped,
  // and scrolling past 40 articles with `skipIds` still extracts post #41+.
  const deepWrappers = '<div>'.repeat(95) + '<span>Sponsored</span>' + '</div>'.repeat(95);
  const manyArticles = Array.from({ length: 42 }, (_, idx) => `
    <article>
      <header><a href="/user${idx}/">user${idx}</a></header>
      <a href="/p/POST_${String(idx).padStart(4, '0')}/"><time datetime="2026-12-16T10:00:00Z">2h</time></a>
      <img src="https://cdn.example.com/retina-avatar.jpg" style="width:32px;height:32px" width="32" height="32" />
      <span dir="auto">Post number ${idx}</span>
    </article>
  `).join('');
  await page.setContent(`<main><article>${deepWrappers}<a href="/p/DEEPAD1/"></a><span dir="auto">Ad copy</span></article>${manyArticles}</main>`);
  await page.addScriptTag({ path: extractorPath });
  const scrolled = await page.evaluate(() => {
    const api = (window as unknown as {
      NotesFeedExtractors: { extractInstagramPosts: (d: Document, u?: string, skip?: Set<string>) => { externalId: string; images?: string[] }[] };
    }).NotesFeedExtractors;
    const firstBatch = api.extractInstagramPosts(document);
    const skip = new Set(firstBatch.map((x) => x.externalId));
    const secondBatch = api.extractInstagramPosts(document, 'https://www.instagram.com/', skip);
    return { firstLen: firstBatch.length, secondIds: secondBatch.map((x) => x.externalId), hasAvatar: firstBatch.some((x) => (x.images?.length ?? 0) > 0) };
  });
  expect(scrolled.firstLen).toBe(40);
  expect(scrolled.secondIds).toEqual(['ig:POST_0040', 'ig:POST_0041']);
  expect(scrolled.hasAvatar).toBe(false);

  // X tweet with an embedded quoted tweet must keep the outer tweet's timestamp link ID/author, not the quoted one.
  await page.setContent(`
    <main>
      <article data-testid="tweet">
        <a href="/quoteduser/status/11111111111">Quoted link earlier in DOM</a>
        <a href="/vercel/status/18888888888"><time datetime="2026-12-16T11:00:00Z">1h</time></a>
        <div data-testid="tweetText">Shipping faster builds today.</div>
        <div data-testid="tweetPhoto"><img src="https://pbs.twimg.com/media/Demo123.jpg" width="800" height="450" /></div>
      </article>
      <article data-testid="tweet">
        <span>Promoted</span>
        <a href="/ads/status/19999999999"></a>
        <div data-testid="tweetText">Promoted ad tweet</div>
      </article>
    </main>
  `);
  await page.addScriptTag({ path: extractorPath });
  const x = await page.evaluate(() => {
    const api = (window as unknown as { NotesFeedExtractors: { extractXPosts: (d: Document) => unknown[] } }).NotesFeedExtractors;
    return api.extractXPosts(document);
  });
  expect(x).toHaveLength(1);
  expect(x[0]).toMatchObject({
    externalId: 'x:18888888888',
    platform: 'x',
    author: '@vercel',
    text: 'Shipping faster builds today.',
    images: ['https://pbs.twimg.com/media/Demo123.jpg'],
  });

  await page.setContent(`
    <main>
      <div data-pressable-container="true">
        <a href="/@diygod/post/TH9876"><time datetime="2026-12-16T12:00:00Z">30m</time></a>
        <div dir="auto">RSSHub + Notes works great!</div>
      </div>
    </main>
  `);
  await page.addScriptTag({ path: extractorPath });
  const threads = await page.evaluate(() => {
    const api = (window as unknown as { NotesFeedExtractors: { extractThreadsPosts: (d: Document) => unknown[] } }).NotesFeedExtractors;
    return api.extractThreadsPosts(document);
  });
  expect(threads).toHaveLength(1);
  expect(threads[0]).toMatchObject({
    externalId: 'threads:TH9876',
    platform: 'threads',
    author: '@diygod',
    text: 'RSSHub + Notes works great!',
  });

  await page.setContent(`
    <main>
      <div role="article">
        <h3><a href="/alice">Alice Chen</a></h3>
        <a href="https://www.facebook.com/alice/posts/pfbid02xyz?__cft__=tracking">Just now</a>
        <div data-ad-preview="message"><div dir="auto">Weekend hike photos!</div></div>
        <img src="https://scontent.xx.fbcdn.net/v/hike1.jpg" width="600" height="400" />
        <div role="article"><div dir="auto">Nested comment should be skipped</div></div>
      </div>
      <div role="article">
        <h3><a href="/shop">Shop</a></h3>
        <span>Sponsored</span>
        <div data-ad-preview="message"><div dir="auto">50% off sale</div></div>
      </div>
    </main>
  `);
  await page.addScriptTag({ path: extractorPath });
  const fb = await page.evaluate(() => {
    const api = (window as unknown as { NotesFeedExtractors: { extractFacebookPosts: (d: Document) => unknown[] } }).NotesFeedExtractors;
    return api.extractFacebookPosts(document);
  });
  expect(fb).toHaveLength(1);
  expect(fb[0]).toMatchObject({
    externalId: 'fb:pfbid02xyz',
    platform: 'facebook',
    author: 'Alice Chen',
    text: 'Weekend hike photos!',
    url: 'https://www.facebook.com/alice/posts/pfbid02xyz',
    images: ['https://scontent.xx.fbcdn.net/v/hike1.jpg'],
  });
});
