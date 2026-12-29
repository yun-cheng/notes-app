import path from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { hashPin } from '../src/domain/pin';
import { cleanupDemoCardsContaining, latestSeq, letGoOfRoutes, signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

test.afterEach(letGoOfRoutes);

async function pickMenu(scope: Page | Locator, triggerName: RegExp | string, optionName: RegExp | string) {
  await scope.getByRole('button', { name: triggerName }).click();
  await scope.getByRole('menuitemradio', { name: optionName }).click();
}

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

    // Start from a clean taste profile (clears any leftover checkinDismissedAt cooldown on shared local D1).
    await page.evaluate(async () => {
      await fetch('/api/feeds/taste', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          interestPrompt: '',
          labelWeights: {},
          authorWeights: {},
          kindWeights: {},
          sourceWeights: {},
          resetLearned: true,
          autoDigest: false,
          morningBriefingHour: null,
          morningBriefingPush: false,
        }),
      });
    });

    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, chat: { feed: { enabled: true, defaultMode: 'latest' } } }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      const data = (await res.json()) as { id: string };
      return data.id;
    }, spaceName);

    // 1. Open Space Settings → Sources & sync -> create an Instagram Push bridge, then Reader -> configure a soft-mute muffler.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}/feeds`);
    await expect(page.getByRole('heading', { name: 'Feed sources' })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: '+ Add feed source' }).click();
    await page.getByRole('tab', { name: 'Advanced / Import' }).click();
    await page.getByLabel('Feed label').fill('My IG Home Feed');
    await page.getByLabel('Platform').selectOption('instagram');
    await page.getByRole('button', { name: 'Create bridge' }).click();

    const tokenBox = page.getByRole('region', { name: 'Bridge token' });
    await expect(tokenBox).toBeVisible();
    const token = (await tokenBox.getByTestId('feed-bridge-token').textContent())?.trim() ?? '';
    expect(token.length).toBeGreaterThan(16);

    // Configure Tapestry soft-mute keyword "spoilers" + Calm mode in Space Settings → Reader.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}/reader`);
    await page.getByLabel('Calm mode').check();
    await page.getByLabel('Muted keywords').fill('spoilers');
    await page.getByRole('button', { name: 'Save mufflers' }).click();
    await expect(page.getByText('Soft-mute mufflers updated')).toBeVisible({ timeout: 10_000 });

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

    const textBubble = page.locator('.bubble--feed', { hasText: postCaption });
    await expect(textBubble).toBeVisible({ timeout: 15_000 });
    // Inside an "Instagram ..." space, redundant › Instagram is omitted; header shows just @natgeo + subtle ↗ link.
    await expect(textBubble.locator('.bubble__feed-author')).toHaveText('@natgeo');
    await expect(textBubble.locator('.bubble__feed-source')).toHaveCount(0);
    await expect(textBubble.locator('.bubble__feed-link')).toHaveAttribute('href', 'https://www.instagram.com/p/DEMO123/');
    await expect(textBubble.locator('.bubble__fold')).toHaveCount(0);

    const photoOnlyBubble = page.locator('.bubble', { hasText: '@photoonly' });
    await expect(photoOnlyBubble).toBeVisible();
    await expect(photoOnlyBubble.locator('.bubble__feed-img')).toBeVisible();
    // Save photo to Drive is moved OFF the card surface into the PhotoViewer & context menu!
    await expect(photoOnlyBubble.getByRole('button', { name: 'Save photo to Drive' })).toHaveCount(0);
    // Clicking the photo opens our app's native PhotoViewer (not an external link), with Save photo to Drive inside its toolbar!
    await photoOnlyBubble.locator('.bubble__feed-img-btn').click();
    const viewer = page.locator('.viewer[role="dialog"]');
    await expect(viewer).toBeVisible({ timeout: 10_000 });
    await viewer.getByRole('button', { name: 'Save photo to Drive' }).click();
    // PhotoViewer stays smoothly open on the newly archived Drive photo instead of abruptly unmounting!
    await expect(viewer.getByRole('button', { name: 'Save photo to Drive' })).toHaveCount(0, { timeout: 10_000 });
    await expect(viewer).toBeVisible();
    await expect(viewer.locator('.viewer__img')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(photoOnlyBubble.locator('.bubble__feed-img')).toHaveCount(0, { timeout: 10_000 });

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

    const pushedCardIds: string[] = Array.isArray(pushResult.first.cardIds) ? pushResult.first.cardIds : [];
    const mockedAutoDigestEnrichments = pushedCardIds.map((cardId, idx) => {
      const isStory = idx < 2;
      return {
        cardId,
        vaultId,
        lang: 'en',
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

    await page.route(/\/api\/feeds\/digest(?:\?.*)?$/, async (route) => {
      const response = await route.fetch();
      const json = (await response.json()) as Record<string, unknown>;
      const existing = Array.isArray(json.enrichments) ? json.enrichments : [];
      await route.fulfill({
        status: response.status(),
        contentType: 'application/json',
        body: JSON.stringify({
          ...json,
          enrichments: existing.length > 0 ? existing : mockedAutoDigestEnrichments,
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
    await expect(page).toHaveURL(/mode=briefing/, { timeout: 10_000 });
    await expect(page.getByRole('heading', { name: 'Morning Pulse: Reykjavik photography leads today' })).toBeVisible();
    expect(briefingCalls).toBe(callsBeforeMorningOpen);
    await expect(async () => {
      await pickMenu(page, /^Feed view/, 'For You');
      await expect(page).not.toHaveURL(/mode=/);
      await expect(page.getByRole('button', { name: 'Feed view' })).toContainText('For You');
    }).toPass({ timeout: 10_000 });

    // Tapestry soft-mute muffler is respected inside Newsroom too (spoiler post stays collapsed!).
    await expect(page.locator('.newsroom-card', { hasText: spoilerCaption })).toHaveCount(0);
    await expect(page.locator('.bubble--muffled', { hasText: 'Muted (spoilers)' }).first()).toBeVisible();

    // Verify the redundant `AI Digest` button is removed from the filter bar (AI enrichment runs via board/post settings & background auto-digest).
    await expect(page.getByRole('button', { name: /AI Digest/ })).toHaveCount(0);
    // Background auto-digest enrichments -> verifies labels, 1-line TL;DR, Story Cluster grouping & expand, and Why-ranked breakdown!
    await expect(page.locator('.newsroom-card__tldr', { hasText: 'Iceland travel & photography highlight' }).first()).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.newsroom-cluster-tag', { hasText: 'Story cluster' }).first()).toBeVisible();
    await expect(page.locator('.newsroom-label-pill', { hasText: '#Travel' }).first()).toBeVisible();
    await page.getByRole('button', { name: /Show 1 more take/ }).first().click();
    await expect(page.locator('.newsroom-related__item').first()).toBeVisible();
    await page.locator('.newsroom-score-pill').first().click();
    await expect(page.getByRole('region', { name: 'Ranking explanation' })).toBeVisible();

    // Open Feed Settings (/settings/feeds) via the quiet header gear icon and save Interest Prompt + per-board Auto-Digest + Morning Briefing to D1!
    await page.getByRole('link', { name: 'Feed settings' }).click();
    await expect(page).toHaveURL(/\/settings\/feeds$/, { timeout: 10_000 });
    await expect(page.getByRole('heading', { name: 'Feed algorithm' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Save algorithm preferences' })).toBeEnabled({ timeout: 15_000 });
    const igAutoDigestBtn = page
      .getByRole('region', { name: 'Per-board AI summaries' })
      .getByRole('button', { name: /Background auto-digest for Instagram/i });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      igAutoDigestBtn.click(),
    ]);
    await expect(igAutoDigestBtn).toHaveAttribute('aria-pressed', 'true');
    await page.getByLabel('Interest prompt').fill('More travel photography; less promos');
    await page.getByLabel('Morning briefing hour').selectOption('8');
    await page.getByLabel('Morning briefing push notification').check();
    await page.getByRole('button', { name: 'Save algorithm preferences' }).click();
    await expect(page.getByText(/Algorithm preferences saved/)).toBeVisible();
    // Saving the form must NOT clobber the instant-saving per-board Auto-digest pill.
    await expect(igAutoDigestBtn).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(
      page.getByRole('region', { name: 'Per-board AI summaries' }).getByRole('button', { name: /Background auto-digest for Instagram/i }),
    ).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });

    // Return to /journal?feeds=1 -> trigger genuine D1 learned preference (>= 0.75) on `@natgeo` via context menu More like this + Pin + Open -> verifies Taste Check-In card & Apply all!
    await page.goto('/journal?feeds=1');
    await expect(page.locator('.newsroom-card').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.newsroom-card__tldr', { hasText: 'Iceland travel & photography highlight' }).first()).toBeVisible({ timeout: 10_000 });
    const moreTakesBtn = page.getByRole('button', { name: /Show 1 more take/ }).first();
    if (await moreTakesBtn.isVisible().catch(() => false)) {
      await moreTakesBtn.click();
    }
    const natgeoCard = page.locator('.newsroom-card__inner, .newsroom-related__item', { hasText: postCaption }).first();
    await expect(natgeoCard.getByRole('button', { name: 'Read', exact: true })).toHaveCount(0);
    await natgeoCard.getByRole('button', { name: 'Post actions' }).click();
    await page.getByRole('menu', { name: 'Feed post' }).getByRole('menuitem', { name: /More like this/ }).click();
    await natgeoCard.getByRole('button', { name: 'Post actions' }).click();
    await page.getByRole('menu', { name: 'Feed post' }).getByRole('menuitem', { name: 'Pin' }).click();
    await expect(natgeoCard.locator('.newsroom-card__pinned')).toBeVisible();
    await natgeoCard.locator('.newsroom-card__excerpt').click();
    await expect(page.locator('.feed-post-page')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.dialog-backdrop')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.locator('.feed-post-page')).toHaveCount(0);
    const checkIn = page.getByRole('region', { name: 'Taste check-in suggestions' });
    await expect(checkIn).toBeVisible({ timeout: 10_000 });
    await checkIn.getByRole('button', { name: 'Apply all' }).click();
    await expect(checkIn).toHaveCount(0);

    // Switch to High Signal via Feed view dropdown -> shows high-quality (5/5) Iceland story.
    await pickMenu(page, /^Feed view/, 'High Signal');
    await expect(page.locator('.newsroom-card__tldr', { hasText: 'Iceland travel & photography highlight' }).first()).toBeVisible();

    // Switch to Visual Wall -> verifies Drive-archived pure-media `@photoonly` renders a visible <img> and muted spoilers stay hidden!
    await pickMenu(page, /^Feed view/, 'Visual Wall');
    const photoVisualCard = page.locator('.newsroom-visual-card', { hasText: '@photoonly' }).first();
    await expect(photoVisualCard).toBeVisible();
    await expect(photoVisualCard.locator('img').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.newsroom-visual-card', { hasText: spoilerCaption })).toHaveCount(0);

    // Switch to Explore -> shows Explore discovery banner & cards.
    await pickMenu(page, /^Feed view/, 'Explore');
    await expect(page.locator('.newsroom-banner--explore')).toBeVisible();

    // Switch to Briefing & Trends (7d) -> verifies Trend Radar, AI Briefing, Contrarian take, and Ask My Feed!
    await pickMenu(page, /^Feed view/, 'Briefing & Trends');
    await page.getByRole('button', { name: 'Last 7 days' }).click();
    await expect(page.getByRole('heading', { name: 'Iceland Photography leads your feeds' })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('Different angle / contrarian take:')).toBeVisible();
    await page.getByLabel('Ask your feed').fill('What happened in Reykjavik?');
    await page.getByRole('button', { name: 'Ask', exact: true }).click();
    await expect(page.getByText('Your Instagram Space featured sunset photography from Reykjavik.')).toBeVisible();

    // Deep-link `/journal?feeds=1&mode=briefing&window=24h` (used by Morning Briefing Web Push) lands straight on Briefing & Trends (Last 24h),
    // and persisted Auto-Digest + Morning Briefing hour + push toggle survive reload in `/settings/feeds`!
    await page.goto('/journal?feeds=1&mode=briefing&window=24h');
    await expect(page.getByRole('button', { name: 'Feed view: Briefing & Trends' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Morning Pulse: Reykjavik photography leads today' })).toBeVisible({ timeout: 10_000 });
    await page.getByRole('link', { name: 'Feed settings' }).click();
    await expect(page.getByLabel('Morning briefing hour')).toHaveValue('8', { timeout: 10_000 });
    await expect(page.getByLabel('Morning briefing push notification')).toBeChecked();

    // Switch to Latest mode + Read filter -> postCaption (read earlier before reload!) moved to Read cleanly.
    await page.goto('/journal?feeds=1');
    await expect(page.locator('.feed-filter-bar')).toBeVisible({ timeout: 15_000 });
    const idxBeforePick = await page.evaluate(() => (window.history.state as { idx?: number } | null)?.idx ?? 0);
    await pickMenu(page, /^Read status/, /^Read/);
    await pickMenu(page, /^Feed view/, 'Latest');
    await expect(page).toHaveURL(/mode=stream/, { timeout: 10_000 });
    await expect(page.locator('.bubble', { hasText: postCaption })).toBeVisible({ timeout: 10_000 });
    // Wait for `BackStack`'s async `navigate(-1)` + `thenReplace` unwind from closing `PickMenu` to settle before `page.goto`.
    await expect
      .poll(() =>
        page.evaluate((expectedIdx) => {
          const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
          return idx <= expectedIdx && new URLSearchParams(window.location.search).get('mode') === 'stream';
        }, idxBeforePick),
      )
      .toBe(true);

    // 5. Verify Rotate token shows inline confirmation before rotating.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}/feeds`);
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
          sourceWeights: {},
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

test('Taiwan PTT Feeds: PTT board preset setup, push badges, live 推/噓/原PO comments, Refresh, and AI 整理推文', async ({ page, context }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const spaceName = `PTT Soft_Job ${stamp}`;
  let vaultId = '';

  try {
    await signInDemo(page);
    // Ensure automation flags start disabled even if a prior run aborted before cleanup.
    await context.request
      .put('/api/feeds/taste', {
        data: {
          autoDigest: false,
          autoDigestSources: [],
          autoSummarizePosts: false,
          autoSummarizePostSources: [],
          autoSummarizeComments: false,
          autoSummarizeSources: [],
        },
      })
      .catch(() => undefined);

    // Start from a clean taste profile (clears any leftover checkinDismissedAt cooldown on shared local D1).
    await page.evaluate(async () => {
      await fetch('/api/feeds/taste', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          interestPrompt: '',
          labelWeights: {},
          authorWeights: {},
          kindWeights: {},
          sourceWeights: {},
          resetLearned: true,
          autoDigest: false,
          morningBriefingHour: null,
          morningBriefingPush: false,
        }),
      });
    });

    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, chat: { feed: { enabled: true, defaultMode: 'latest' } } }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      return ((await res.json()) as { id: string }).id;
    }, spaceName);

    // Forward real D1 board creation with syncNow:false so E2E never depends on live www.ptt.cc network access.
    let capturedPttCreate: Record<string, unknown> | null = null;
    await page.route(`**/api/vaults/${encodeURIComponent(vaultId)}/feeds`, async (route) => {
      if (route.request().method() === 'POST') {
        const body = (route.request().postDataJSON() ?? {}) as Record<string, unknown>;
        if (body.pttBoard) {
          capturedPttCreate = body;
          await route.continue({ postData: JSON.stringify({ ...body, syncNow: false }) });
          return;
        }
      }
      await route.continue();
    });

    // 1. Add a PTT board using preset chip + minPush filter in Space Settings → Sources & sync.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}/feeds`);
    await expect(page.getByRole('heading', { name: 'Feed sources' })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: '+ Add feed source' }).click();
    await page.getByRole('tab', { name: 'PTT Board' }).click();
    await page.getByRole('group', { name: 'Popular PTT boards' }).getByRole('button', { name: /Soft_Job/ }).click();
    await page.getByLabel('Minimum push count').selectOption('30');
    await page.getByRole('button', { name: 'Add & sync' }).click();

    await expect(page.locator('.feed-cfg__item-title', { hasText: 'PTT Soft_Job (≥30推)' })).toBeVisible({ timeout: 10_000 });
    expect(capturedPttCreate).toMatchObject({
      kind: 'rss',
      pttBoard: 'Soft_Job',
      minPush: 30,
      skipAnnouncements: true,
      platform: 'ptt',
    });

    // 2. Push a real PTT post (including an inline Imgur image URL between paragraphs) into this Space via Push bridge.
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    await page.route('https://i.imgur.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }),
    );
    // Simulate a legacy HTTP-only `.jpg` host whose HTTPS upgrade fails, triggering automatic `/api/fetch-image` proxy fallback.
    await page.route('https://legacy-ptt.example.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/plain', body: 'not-an-image' }),
    );
    let proxiedHttpImageUrl = '';
    await page.route('**/api/fetch-image', async (route) => {
      const body = (route.request().postDataJSON() ?? {}) as { url?: string };
      proxiedHttpImageUrl = body.url ?? '';
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    });
    const postCleanTitle = `2026 軟體工程師面試心得 ${stamp}`;
    const postTitle = `[請益] ${postCleanTitle}`;
    await page.evaluate(
      async ({ vid, title, s }) => {
        const createRes = await fetch(`/api/vaults/${encodeURIComponent(vid)}/feeds`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PyPtt Bridge' }),
        });
        if (!createRes.ok) throw new Error(`push bridge create failed: ${createRes.status}`);
        const { token } = (await createRes.json()) as { token: string };
        const pushRes = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [
              {
                externalId: `ptt:Soft_Job:M.1765872000.A.${s}`,
                platform: 'ptt',
                author: 'opdev (原PO工程師)',
                title,
                text:
                  '\x1b[1;33m分享最近幾間台北外商與新創的面試流程與心得。\x1b[m\nhttps://i.imgur.com/DemoChart.png\n\x1b[44;1;33m補充：\x1b[1;31m以上皆為實際面試經驗。\x1b[m\n\n我覺得這次面試最大的收穫在於團隊非常重視系統架構與長期維護性，加上面試官\n人很友善也給了許多具體建議。\n\n如題\n想問大家怎麼看？\n\nhttp://legacy-ptt.example.test/salary.jpg',
                images: ['https://i.imgur.com/DemoChart.png', 'https://i.imgur.com/DemoChart2.png'],
                url: 'https://www.ptt.cc/bbs/Soft_Job/M.1765872000.A.777.html',
                publishedAt: Date.now() - 120_000,
                pttBoard: 'Soft_Job',
                pttPushLabel: '爆',
                pttPushScore: 105,
                pttCommentCount: 6,
              },
              {
                externalId: `ptt:Soft_Job:M.1765872060.A.${s}`,
                platform: 'ptt',
                author: 'replydev (回文工程師)',
                title: `Re: ${title}`,
                text:
                  '補充一下同一間外商二面的系統設計題目與面試細節：面試官先請我設計一個高併發的分散式通知排程系統，接著深入追問資料庫分片策略、訊息佇列重試機制、冪等性處理與監控告警指標，整場討論節奏非常紮實，建議準備時多練習估計 QPS、儲存空間與權衡一致性跟延遲。',
                url: 'https://www.ptt.cc/bbs/Soft_Job/M.1765872060.A.778.html',
                publishedAt: Date.now() - 60_000,
                pttBoard: 'Soft_Job',
                pttPushLabel: '42',
                pttPushScore: 42,
                pttCommentCount: 2,
              },
            ],
          }),
        });
        if (!pushRes.ok) throw new Error(`ptt push failed: ${pushRes.status}`);
      },
      { vid: vaultId, title: postTitle, s: stamp },
    );

    // Mock live PTT comments (with a slight delay on first load to prove zero layout shift!) & AI comment summary routes.
    await page.route(/\/api\/feeds\/ptt\/comments(?:\?.*)?$/, async (route) => {
      const url = new URL(route.request().url());
      const refresh = url.searchParams.get('refresh') === '1';
      if (!refresh) await new Promise((r) => setTimeout(r, 150));
      const comments = [
        { tag: '推', userId: 'alice', content: '感謝分享，超詳細！https://youtu.be/dQw4w9WgXcQ', time: '114.32.12.5 12/16 11:53' },
        { tag: '噓', userId: 'bob', content: '這薪水也太低了吧', time: '2001:b011:3800::1 12/16 11:55' },
        { tag: '→', userId: 'opdev', content: '補充一下底薪不含股票，而且今年分紅是看團隊績效跟公司整', time: '12/16 11:58' },
        { tag: '→', userId: 'opdev', content: '體獲利來算的', time: '12/16 11:58' },
        { tag: '推', userId: 'dave', content: '系統設計那一關好硬', time: '12/16 11:59' },
        { tag: '推', userId: 'eve', content: '收藏起來慢慢看', time: '12/16 12:00' },
        { tag: '→', userId: 'frank', content: '請問演算法題目難度大概 LeetCode Medium 嗎？', time: '12/16 12:01' },
        ...(refresh ? [{ tag: '推', userId: 'carol', content: '剛刷新看到的最新推文！', time: '12/16 12:02' }] : []),
      ];
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          board: 'Soft_Job',
          articleId: 'M.1765872000.A.777',
          url: 'https://www.ptt.cc/bbs/Soft_Job/M.1765872000.A.777.html',
          author: 'opdev (原PO工程師)',
          authorId: 'opdev',
          title: postTitle,
          publishedAt: Date.now() - 60_000,
          pushCount: refresh ? 4 : 3,
          booCount: 1,
          arrowCount: 2,
          netScore: refresh ? 3 : 2,
          pushLabel: '爆',
          comments,
          fetchedAt: Date.now(),
          cached: !refresh,
          source: 'bbs',
        }),
      });
    });

    let summarizeCardId = '';
    let summarizeCallCount = 0;
    let lastSummarizeForce = false;
    await page.route('**/api/feeds/ptt/comments/summarize', async (route) => {
      const body = (route.request().postDataJSON() ?? {}) as { cardId?: string; force?: boolean };
      summarizeCardId = body.cardId ?? '';
      summarizeCallCount++;
      lastSummarizeForce = body.force === true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          summary: '多數鄉民肯定面試分享很實用，原PO也補充了薪資結構細節。',
          highlights: ['alice 大讚整理詳盡', 'opdev 補充底薪不含股票'],
          contrarian: 'bob 質疑薪資水準偏低。',
          commentCount: 7,
          cached: summarizeCallCount > 1 && !lastSummarizeForce,
          usage: { used: 1, limit: 100, remaining: 99, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
        }),
      });
    });

    let postSummaryCallCount = 0;
    let lastPostSummaryForce = false;
    let lastPostSummaryLang: string | undefined;
    await page.route('**/api/feeds/digest/enrich', async (route) => {
      const body = (route.request().postDataJSON() ?? {}) as { cardIds?: string[]; vaultId?: string; force?: boolean; lang?: string };
      const cardId = body.cardIds?.[0] ?? '';
      postSummaryCallCount++;
      lastPostSummaryForce = body.force === true;
      lastPostSummaryLang = body.lang;
      const isCachedHit = postSummaryCallCount > 1 && !lastPostSummaryForce;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          enriched: [
            {
              cardId,
              vaultId: body.vaultId || vaultId,
              lang: body.lang || 'en',
              labels: ['面試心得', '系統設計'],
              summary: lastPostSummaryForce
                ? '更新摘要：詳細整理台北外商二面系統設計與高併發架構考點。'
                : '摘要：分享台北外商與新創軟體工程師面試流程、薪資與系統設計準備重點。',
              clusterKey: '',
              clusterTitle: '',
              kind: 'discussion',
              quality: 4,
              entities: ['PTT Soft_Job'],
              updatedAt: Date.now(),
            },
          ],
          cacheHits: isCachedHit ? 1 : 0,
          freshCount: isCachedHit ? 0 : 1,
          remainingUnenriched: 0,
          usage: { used: 1, limit: 100, remaining: 99, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
        }),
      });
    });

    // 3. Open the PTT Space stream -> verify top-to-bottom newest-first order, who › Category header, native Sort dropdown,
    //    inline image embedding, zero layout shift on async comments, and clean native Comments section.
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(spaceName, { timeout: 15_000 });
    await expect(page.locator('.stream')).toHaveClass(/stream--top/);

    // Newest post (`Re: ...`) appears ABOVE the older original post (top-to-bottom normal feed order).
    const feedBubbles = page.locator('.bubble--feed');
    await expect(feedBubbles).toHaveCount(2, { timeout: 15_000 });
    await expect(feedBubbles.nth(0)).toContainText(`Re: ${postCleanTitle}`);
    await expect(feedBubbles.nth(1)).toContainText(postCleanTitle);

    // Switching Feed Space Sort dropdown to "Oldest" reverses the feed order; switching back to "Newest" restores newest-first.
    await pickMenu(page, /^Sort posts/, 'Oldest');
    await expect(feedBubbles.nth(0)).toContainText(postCleanTitle);
    await expect(feedBubbles.nth(1)).toContainText(`Re: ${postCleanTitle}`);
    await pickMenu(page, /^Sort posts/, 'Newest');
    await expect(feedBubbles.nth(0)).toContainText(`Re: ${postCleanTitle}`);

    const pttBubble = page.locator('.bubble--feed', { hasText: postCleanTitle }).filter({ hasNotText: `Re: ${postCleanTitle}` });
    await expect(pttBubble).toBeVisible();
    // Modifier-clicking a feed card selects it instead of opening the post page.
    await pttBubble.locator('.bubble__title').click({ modifiers: ['ControlOrMeta'] });
    await expect(pttBubble).toHaveAttribute('aria-current', 'true');
    await expect(page.locator('.feed-post-page')).toHaveCount(0);
    await expect(page.locator('.note-sheet')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(pttBubble).not.toHaveAttribute('aria-current', 'true');
    // Raw image URL and raw ANSI escape codes are never leaked into the bubble text preview in Latest.
    await expect(pttBubble.locator('.bubble__text')).not.toContainText('https://i.imgur.com/DemoChart.png');
    await expect(pttBubble.locator('.bubble__text')).not.toContainText('[1;33m');
    // Threads-style header: inside "PTT Soft_Job ...", redundant board is omitted while `[請益]` moves to `opdev › 請益`!
    await expect(pttBubble.locator('.bubble__feed-author')).toHaveText('opdev');
    await expect(pttBubble.locator('.bubble__feed-source')).toHaveCount(0);
    await expect(pttBubble.locator('.bubble__feed-category')).toHaveText('請益');
    await expect(pttBubble.locator('.bubble__title')).toHaveText(postCleanTitle);
    // Zero legacy pill soup or More/Less fold buttons in stream feed cards.
    await expect(pttBubble.locator('.bubble__feed-badge')).toHaveCount(0);
    await expect(pttBubble.locator('.ptt-board-pill')).toHaveCount(0);
    await expect(pttBubble.locator('.bubble__fold')).toHaveCount(0);
    // Engagement & comments live natively in the bottom bar (105 from pushScore/爆 floor before live comments load).
    await expect(pttBubble.locator('.bubble__feed-heat--boom')).toHaveText('爆');
    const commentsBtn = pttBubble.getByRole('button', { name: 'Comments (105)' });
    await expect(commentsBtn).toBeVisible();

    // Clicking the post title opens the full-page Threads-style post detail view (NO modal dialog scrim; desktop sidebar stays visible),
    // with inline image embedding, PhotoViewer navigation across all entry photos, ZERO layout shift, and merged split same-author PTT comments!
    await pttBubble.locator('.bubble__title').click();
    const postPage = page.locator('.feed-post-page');
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.dialog-backdrop')).toHaveCount(0);
    await expect(page.locator('.sidebar')).toBeVisible();
    const postColBox = await postPage.locator('.feed-post-page__col').boundingBox();
    expect(postColBox?.width ?? 0).toBeLessThanOrEqual(642);
    expect(postColBox?.width ?? 0).toBeGreaterThan(500);
    await expect(postPage.locator('.bubble__feed-author')).toHaveText('opdev');
    await expect(postPage.locator('.bubble__feed-source')).toHaveText('PTT Soft_Job');
    await expect(postPage.locator('.bubble__feed-category')).toHaveText('請益');
    await expect(postPage.locator('.note-sheet__feed-title')).toHaveText(postCleanTitle);

    const titleRectBefore = await postPage.locator('.note-sheet__feed-title').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, left: r.left };
    });
    const commentsBox = postPage.getByRole('region', { name: 'Comments' });
    await expect(commentsBox).toContainText('感謝分享，超詳細！', { timeout: 10_000 });
    const titleRectAfter = await postPage.locator('.note-sheet__feed-title').evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, left: r.left };
    });
    expect(Math.abs(titleRectAfter.top - titleRectBefore.top)).toBeLessThan(2);
    expect(Math.abs(titleRectAfter.left - titleRectBefore.left)).toBeLessThan(1);

    // Inline images are embedded directly inside the post body (including legacy `http://` `.jpg` via HTTPS upgrade -> `/api/fetch-image` blob fallback);
    // remaining enclosure image #2 shows below via FeedMedia without duplicating #1.
    const inlineImgs = postPage.locator('.note-sheet__feed-body .feed-inline-img img');
    await expect(inlineImgs).toHaveCount(2);
    await expect(inlineImgs.nth(0)).toHaveAttribute('src', 'https://i.imgur.com/DemoChart.png');
    await expect(inlineImgs.nth(1)).toHaveAttribute('src', /^blob:/, { timeout: 10_000 });
    expect(proxiedHttpImageUrl).toBe('http://legacy-ptt.example.test/salary.jpg');
    await expect(postPage.locator('.feed-reader-prose')).not.toContainText('https://i.imgur.com/DemoChart.png');
    await expect(postPage.locator('.feed-reader-prose')).not.toContainText('http://legacy-ptt.example.test/salary.jpg');
    await expect(postPage.locator('.feed-reader-prose > *')).toHaveCount(6);
    await expect(postPage.locator('.feed-reader-prose > p').nth(0)).toContainText('分享最近幾間台北外商與新創的面試流程與心得。');
    await expect(postPage.locator('.feed-reader-prose > p').nth(1)).toContainText('補充：以上皆為實際面試經驗。');
    // PTT ANSI text styles render with allowlisted `.ptt-s` classes + `data-ptt-style` and visible colors/backgrounds.
    await expect(postPage.locator('.feed-reader-prose .ptt-s.ptt-f3.ptt-hl[data-ptt-style="f3 hl"]')).toContainText('分享最近幾間台北外商與新創的面試流程與心得。');
    await expect(postPage.locator('.feed-reader-prose .ptt-s.ptt-b4.ptt-f3.ptt-hl[data-ptt-style="f3 b4 hl"]')).toHaveText('補充：');
    await expect(postPage.locator('.feed-reader-prose .ptt-s.ptt-b4.ptt-f1.ptt-hl[data-ptt-style="f1 b4 hl"]')).toHaveText('以上皆為實際面試經驗。');
    // Legacy 80-col PTT hard-wrapped prose unwraps cleanly into a single flowing paragraph (0 `<br>`),
    // while short intentional lines (`如題\n想問大家怎麼看？`) keep their `<br>`.
    const reflowedPara = postPage.locator('.feed-reader-prose p', { hasText: '我覺得這次面試最大的收穫' });
    await expect(reflowedPara).toContainText('加上面試官人很友善也給了許多具體建議。');
    await expect(reflowedPara.locator('br')).toHaveCount(0);
    const shortPara = postPage.locator('.feed-reader-prose p', { hasText: '想問大家怎麼看？' });
    await expect(shortPara.locator('br')).toHaveCount(1);
    // Overflow `⋯` -> "Original line breaks" toggles raw BBS line breaks back on and off cleanly.
    await postPage.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menu', { name: 'More options' }).getByRole('menuitemcheckbox', { name: 'Original line breaks' }).click();
    await expect(reflowedPara.locator('br')).toHaveCount(1);
    await postPage.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menu', { name: 'More options' }).getByRole('menuitemcheckbox', { name: 'Original line breaks' }).click();
    await expect(reflowedPara.locator('br')).toHaveCount(0);
    await expect(postPage.locator('.bubble__feed-media img')).toHaveCount(1);
    await expect(postPage.locator('.bubble__feed-media img')).toHaveAttribute('src', 'https://i.imgur.com/DemoChart2.png');

    // Clicking the inline photo opens our app's native PhotoViewer showing ALL 3 photos in the feed entry (1 / 3 -> 2 / 3),
    // and Escape closes ONLY PhotoViewer while keeping the full-page post view open!
    await postPage.locator('.feed-inline-img__btn').first().click();
    const viewer = page.locator('.viewer[role="dialog"]');
    await expect(viewer).toBeVisible({ timeout: 10_000 });
    await expect(viewer.locator('.viewer__count')).toHaveText('1 / 3');
    await page.keyboard.press('ArrowRight');
    await expect(viewer.locator('.viewer__count')).toHaveText('2 / 3');
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    await expect(postPage).toBeVisible();

    // Threads-style Comments section: relative timestamp right next to author (exact time in tooltip), subtle OP / ↑ / ↓, IP stripped,
    // and split consecutive same-author PTT push lines (opdev #3 + #4) merge seamlessly into one logical comment!
    const firstCommentTime = commentsBox.locator('.feed-comment__time').first();
    await expect(firstCommentTime).toHaveAttribute('title', '12/16 11:53');
    await expect(firstCommentTime).toHaveText(/^(?:now|\d+[mhd]|12\/16 11:53)$/);
    await expect(commentsBox).not.toContainText('114.32.12.5');
    await expect(commentsBox).not.toContainText('2001:b011');
    await expect(commentsBox).toContainText('OP');
    await expect(commentsBox.locator('.ptt-source-badge')).toHaveCount(0);
    await expect(commentsBox).toContainText('補充一下底薪不含股票，而且今年分紅是看團隊績效跟公司整體獲利來算的');
    await expect(commentsBox.locator('.feed-comment')).toHaveCount(6);

    // Toggle Search comments -> floor jump (#2 and #4 inside merged opdev #3-#4) & click-author highlight in-place with ZERO layout shift and without hiding other comments.
    await commentsBox.getByRole('button', { name: 'Search comments' }).click();
    const commentSearch = commentsBox.getByRole('searchbox', { name: 'Search comments' });
    await commentSearch.fill('#2');
    await expect(commentsBox.locator('.feed-comment')).toHaveCount(1);
    await expect(commentsBox).toContainText('這薪水也太低了吧');
    await commentSearch.fill('#4');
    await expect(commentsBox.locator('.feed-comment')).toHaveCount(1);
    await expect(commentsBox).toContainText('體獲利來算的');
    await commentSearch.fill('');
    const aliceBtn = commentsBox.getByRole('button', { name: 'alice' }).first();
    const listGapBefore = await commentsBox.evaluate((el) => {
      const head = el.querySelector('.feed-comments__head')!.getBoundingClientRect();
      const list = el.querySelector('.feed-comments__list')!.getBoundingClientRect();
      return list.top - head.top;
    });
    await aliceBtn.click();
    await expect(commentsBox.locator('.feed-comments__active-filter')).toHaveCount(0);
    await expect(commentsBox.locator('.feed-comment')).toHaveCount(6);
    await expect(commentsBox.locator('.feed-comment--highlighted')).toHaveCount(1);
    const listGapAfter = await commentsBox.evaluate((el) => {
      const head = el.querySelector('.feed-comments__head')!.getBoundingClientRect();
      const list = el.querySelector('.feed-comments__list')!.getBoundingClientRect();
      return list.top - head.top;
    });
    expect(Math.abs(listGapAfter - listGapBefore)).toBeLessThanOrEqual(1);
    await aliceBtn.click();
    await expect(commentsBox.locator('.feed-comment--highlighted')).toHaveCount(0);

    // Native PickMenu Filter comments -> Downvoted (↓) -> Author (OP) -> All comments.
    await pickMenu(commentsBox, /^Filter comments/, /Downvoted/);
    await expect(commentsBox.locator('.feed-comment')).toHaveCount(1);
    await expect(commentsBox).toContainText('這薪水也太低了吧');

    await pickMenu(commentsBox, /^Filter comments/, /Author \(OP\)/);
    await expect(commentsBox.locator('.feed-comment')).toHaveCount(1);
    await expect(commentsBox).toContainText('補充一下底薪不含股票，而且今年分紅是看團隊績效跟公司整體獲利來算的');

    await pickMenu(commentsBox, /^Filter comments/, /All comments/);
    await commentsBox.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(commentsBox).toContainText('剛刷新看到的最新推文！');
    await expect(commentsBox.locator('.feed-comment')).toHaveCount(7);

    // Manual "Summarize post" action on the post page renders AI post summary on demand, sends canonical lang (never raw en-US),
    // and hides the manual "Summarize post" button once the summary is rendered.
    await postPage.getByRole('button', { name: 'Summarize post' }).click();
    const manualPostSummary = postPage.getByRole('region', { name: 'AI post summary' });
    await expect(manualPostSummary).toBeVisible({ timeout: 10_000 });
    await expect(manualPostSummary).toContainText('分享台北外商與新創軟體工程師面試流程');
    expect(lastPostSummaryLang).not.toBe('en-US');
    await expect(postPage.getByRole('button', { name: 'Summarize post' })).toHaveCount(0);

    // Summarize -> shows AI comment summary and sends real cardId.
    await commentsBox.getByRole('button', { name: 'Summarize' }).click();
    const aiSummary = commentsBox.getByRole('region', { name: 'AI comment summary' });
    await expect(aiSummary).toBeVisible();
    await expect(aiSummary).toContainText('多數鄉民肯定面試分享很實用');
    await expect(aiSummary).toContainText('bob 質疑薪資水準偏低');
    expect(summarizeCardId.length).toBeGreaterThan(8);

    // Calm Related posts disclosure renders inside the post page.
    await postPage.getByRole('button', { name: /Related posts \(1\/2\)/ }).click();
    await expect(postPage.locator('.feed-series__list')).toContainText(`Re: ${postTitle}`);

    // Block a commenter (`bob`) from the ⋯ More menu -> turns bob's comment into an in-place "This comment is blocked" row with Show toggle & Unblock in ⋯ menu.
    const bobComment = commentsBox.locator('.feed-comment', { hasText: '這薪水也太低了吧' });
    // Timestamp renders inline inside `.feed-comment__who` right next to the author (Threads style).
    await expect(bobComment.locator('.feed-comment__who .feed-comment__time')).toBeVisible();
    await bobComment.getByRole('button', { name: 'Comment actions for bob' }).click();
    await page.getByRole('menu', { name: 'Comment actions' }).getByRole('menuitem', { name: 'Block bob' }).click();
    const blockedRow = commentsBox.locator('.feed-comment--blocked');
    await expect(blockedRow).toHaveCount(1, { timeout: 10_000 });
    await expect(blockedRow).toContainText('This comment is blocked');
    // Peek the blocked comment in-place with Show, then collapse with Hide.
    await blockedRow.getByRole('button', { name: 'Show' }).click();
    await expect(commentsBox).toContainText('這薪水也太低了吧');
    await commentsBox.locator('.feed-comment', { hasText: '這薪水也太低了吧' }).getByRole('button', { name: 'Hide' }).click();
    await expect(blockedRow).toHaveCount(1);

    // Pressing `/` inside `.feed-post-page` must NOT hijack focus into background PageSearch, and background `<main>` is inert.
    await expect(page.locator('main.main')).toHaveAttribute('aria-hidden', 'true');
    await page.keyboard.press('/');
    await expect(page.locator('.page-search__input')).toHaveCount(0);
    // Overflow menu (`⋯`) opens cleanly and Escape dismisses ONLY the menu, keeping `.feed-post-page` open.
    await postPage.getByRole('button', { name: 'More options' }).click();
    await expect(page.getByRole('menu', { name: 'More options' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu', { name: 'More options' })).toHaveCount(0);
    await expect(postPage).toBeVisible();

    // 4. Close post page and verify live comment count updated on the card (8 raw lines after Refresh) and clicking Comments opens post page to Comments directly.
    await page.keyboard.press('Escape');
    await expect(postPage).toHaveCount(0);
    await expect(page.locator('main.main')).not.toHaveAttribute('aria-hidden', 'true');
    const updatedCommentsBtn = pttBubble.getByRole('button', { name: 'Comments (8)' });
    await expect(updatedCommentsBtn).toBeVisible();
    await updatedCommentsBtn.click();
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await expect(postPage.getByRole('region', { name: 'Comments' })).toBeVisible();
    // Reopening a post whose AI summary is already in the per-account cache must show it immediately and NOT render a duplicate Summarize post button.
    await expect(postPage.getByRole('region', { name: 'AI post summary' })).toBeVisible();
    await expect(postPage.getByRole('button', { name: 'Summarize post' })).toHaveCount(0);

    // 5. Add a second empty PTT board (`PTT Stock`) to this Space so `All in this space (2)` renders in Feed algorithm,
    //    and seed unrelated Dcard board weights + "All boards" (`[]`) wildcard auto-digest in the user's global taste profile
    //    to prove:
    //    (a) PTT Space settings (`/vault/:id/feeds` & `/vault/:id/algorithm`) strictly show THIS Space's boards (ZERO Dcard bleed!)
    //    (b) Toggling `All in this space (2)` OFF from `"All boards"` (`[]`) preserves other Spaces' `dcard:tech_job` setting!
    await page.evaluate(async (vid) => {
      const r = await fetch(`/api/vaults/${encodeURIComponent(vid)}/feeds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'rss', platform: 'ptt', pttBoard: 'Stock', intervalMinutes: 30, syncNow: false }),
      });
      if (!r.ok) throw new Error(`add PTT Stock failed: ${r.status}`);
    }, vaultId);

    await context.request.put('/api/feeds/taste', {
      data: {
        sourceWeights: { 'dcard:tech_job': 2 },
        autoDigest: true,
        autoDigestSources: ['dcard:tech_job'],
      },
    });

    // Configure per-board Auto-Digest, Post on open & Comments on open directly on the board row in Sources & sync (`/vault/:id/feeds`),
    // verify persistence across reload AND automatic sync with Feed algorithm (`/vault/:id/algorithm`), then confirm
    // opening a post auto-summarizes BOTH the post and comments (showing `Cached` + `Refresh` sending `force: true`).
    await page.goto(`/vault/${encodeURIComponent(vaultId)}/feeds`);
    const boardAutoGroup = page.getByRole('group', { name: /Board options for PTT Soft_Job/i });
    await expect(boardAutoGroup).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/Dcard 科技業/)).toHaveCount(0);
    const boardDigestToggle = boardAutoGroup.getByRole('button', { name: /Background auto-digest for PTT Soft_Job/i });
    const boardPostToggle = boardAutoGroup.getByRole('button', { name: /Auto-summarize post on open for PTT Soft_Job/i });
    const boardCommentsToggle = boardAutoGroup.getByRole('button', { name: /Auto-summarize comments on open for PTT Soft_Job/i });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      boardDigestToggle.click(),
    ]);
    await expect(boardDigestToggle).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      boardPostToggle.click(),
    ]);
    await expect(boardPostToggle).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      boardCommentsToggle.click(),
    ]);
    await expect(boardCommentsToggle).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await assertLayoutInvariants(page, 'Feed Sources Per-Board Auto-Summarize Desktop');

    // Verify 390px Dark mobile layout invariants on Sources & sync per-board pills.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'Feed Sources Per-Board Auto-Summarize Mobile Dark', { expectDark: true });
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.reload();
    await expect(
      page.getByRole('button', { name: /Background auto-digest for PTT Soft_Job/i }),
    ).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await expect(
      page.getByRole('button', { name: /Auto-summarize post on open for PTT Soft_Job/i }),
    ).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await expect(
      page.getByRole('button', { name: /Auto-summarize comments on open for PTT Soft_Job/i }),
    ).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });

    await page.goto(`/vault/${encodeURIComponent(vaultId)}/algorithm`);
    await expect(page.getByRole('heading', { name: 'Feed algorithm', exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Save algorithm preferences' })).toBeEnabled({ timeout: 15_000 });
    // Strictly scoped to THIS PTT Space: ZERO Dcard boards appear in Per-board AI summaries or Boards in this space!
    await expect(page.getByText(/Dcard 科技業/)).toHaveCount(0);
    const perBoardAi = page.getByRole('region', { name: 'Per-board AI summaries' });
    await expect(perBoardAi).toBeVisible();
    // All 3 PTT sources in this Space (PTT Stock, PTT push bridge, PTT Soft_Job) + `All in this space (3)` batch row render!
    await expect(perBoardAi.getByText('All in this space (3)')).toBeVisible();
    const algoDigestBtn = perBoardAi.getByRole('button', { name: /Background auto-digest for PTT Soft_Job/i });
    const algoStockDigestBtn = perBoardAi.getByRole('button', { name: /Background auto-digest for PTT Stock/i });
    const algoPostBtn = perBoardAi.getByRole('button', { name: /Auto-summarize post on open for PTT Soft_Job/i });
    const algoCommentsBtn = perBoardAi.getByRole('button', { name: /Auto-summarize comments on open for PTT Soft_Job/i });
    await expect(algoDigestBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(algoStockDigestBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(algoPostBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(algoCommentsBtn).toHaveAttribute('aria-pressed', 'true');

    // Toggle `All in this space (2)` Auto-digest ON -> enables both PTT boards; then OFF -> preserves `dcard:tech_job`!
    const batchDigestBtn = perBoardAi.getByRole('button', { name: /Background auto-digest for all boards in this space/i });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      batchDigestBtn.click(),
    ]);
    await expect(batchDigestBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(algoStockDigestBtn).toHaveAttribute('aria-pressed', 'true');

    const offRes = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      batchDigestBtn.click(),
    ]);
    const offJson = (await offRes[0].json()) as { profile: { autoDigest: boolean; autoDigestSources: string[] } };
    expect(offJson.profile.autoDigest).toBe(true);
    expect(offJson.profile.autoDigestSources).toContain('dcard:tech_job');
    expect(offJson.profile.autoDigestSources).not.toContain('ptt:soft_job');
    expect(offJson.profile.autoDigestSources).not.toContain('ptt:stock');
    await expect(algoDigestBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(algoStockDigestBtn).toHaveAttribute('aria-pressed', 'false');

    // Re-enable PTT Soft_Job Auto-digest so subsequent reload assertions verify persistence cleanly.
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      algoDigestBtn.click(),
    ]);
    await expect(algoDigestBtn).toHaveAttribute('aria-pressed', 'true');
    await assertLayoutInvariants(page, 'Feed Algorithm Per-Board Automation Desktop');

    // Verify 390px Dark mobile invariants on Feed algorithm per-board AI list.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'Feed Algorithm Per-Board Automation Mobile Dark', { expectDark: true });
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.reload();
    await expect(page.getByRole('button', { name: /Background auto-digest for PTT Soft_Job/i })).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await expect(page.getByRole('button', { name: /Auto-summarize post on open for PTT Soft_Job/i })).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });
    await expect(page.getByRole('button', { name: /Auto-summarize comments on open for PTT Soft_Job/i })).toHaveAttribute('aria-pressed', 'true', { timeout: 15_000 });

    // Return to PTT space and open the unread `Re:` post -> BOTH post summary AND comments summary auto-trigger on open, showing Cached + Refresh!
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const replyCard = page.locator('.bubble--feed', { hasText: `Re: ${postCleanTitle}` });
    await expect(replyCard).toBeVisible({ timeout: 15_000 });
    await replyCard.click();
    await expect(postPage).toBeVisible({ timeout: 10_000 });

    const autoPostSummary = postPage.getByRole('region', { name: 'AI post summary' });
    await expect(autoPostSummary).toBeVisible({ timeout: 10_000 });
    await expect(autoPostSummary).toContainText('Cached');
    await expect(postPage.getByRole('button', { name: 'Summarize post' })).toHaveCount(0);
    await autoPostSummary.getByRole('button', { name: 'Refresh post summary' }).click();
    await expect.poll(() => lastPostSummaryForce).toBe(true);
    await expect(autoPostSummary).toContainText('更新摘要：詳細整理台北外商二面系統設計');
    await expect(autoPostSummary).not.toContainText('Cached');

    const autoSummary = postPage.getByRole('region', { name: 'AI comment summary' });
    await expect(autoSummary).toBeVisible({ timeout: 10_000 });
    await expect(autoSummary).toContainText('Cached');
    await autoSummary.getByRole('button', { name: 'Refresh comment summary' }).click();
    await expect.poll(() => lastSummarizeForce).toBe(true);
    await expect(autoSummary).not.toContainText('Cached');
    await assertLayoutInvariants(page, 'Feed Post Page Auto-Summarize Post & Comments Desktop');

    // Verify 768px compact seam + 390px Dark mobile invariants on the opened post page with both AI summaries visible.
    await page.setViewportSize({ width: 768, height: 1024 });
    await assertLayoutInvariants(page, 'Feed Post Page Auto-Summarize Compact 768px');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'Feed Post Page Auto-Summarize Mobile 390px Dark', { expectDark: true });
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await page.setViewportSize({ width: 1280, height: 800 });

    guard.assertClean();
  } finally {
    // Reset auto-summarize, auto-digest & seeded sourceWeights via API context so cleanup runs even if the page timed out.
    await context.request
      .put('/api/feeds/taste', {
        data: {
          autoDigest: false,
          autoDigestSources: [],
          autoSummarizePosts: false,
          autoSummarizePostSources: [],
          autoSummarizeComments: false,
          autoSummarizeSources: [],
          sourceWeights: {},
        },
      })
      .catch(() => undefined);
    if (vaultId) {
      await context.request.delete(`/api/vaults/${encodeURIComponent(vaultId)}`).catch(() => undefined);
    }
  }
});

test('Sidebar + New space wizard: create a space directly from a feed source', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36).slice(-5);
  const bridgeSpaceName = `PTT Live ${stamp}`;
  let createdVaultId = '';

  try {
    await signInDemo(page);
    await page.goto('/journal');
    const newSpaceLink = page.locator('.folder-tabs__actions').getByRole('link', { name: 'New space' });
    await expect(newSpaceLink).toBeVisible({ timeout: 15_000 });
    await newSpaceLink.click();
    await expect(page).toHaveURL(/\/vaults\/new$/);

    // Switch from Normal space to From a feed source.
    await page.getByRole('tab', { name: /From a feed source/ }).click();

    // Selecting 1 PTT board auto-suggests "PTT Stock"; selecting a 2nd multi-board switches to "PTT".
    await page.getByRole('button', { name: /Stock 股板/ }).click();
    await expect(page.getByLabel('Space name')).toHaveValue('PTT Stock');
    await page.getByRole('button', { name: /Soft_Job 軟體工作/ }).click();
    await expect(page.getByLabel('Space name')).toHaveValue('PTT');

    // Selecting PTT Real-Time BBS bridge creates the space + token in one step and opens the space.
    await page.getByRole('radio', { name: /PTT 即時 BBS/ }).click();
    await expect(page.getByLabel('Space name')).toHaveValue('PTT Live');
    await page.getByLabel('Space name').fill(bridgeSpaceName);
    await page.getByRole('button', { name: 'Create space & get token' }).click();

    const bridgeRegion = page.getByRole('region', { name: 'Feed bridge created' });
    await expect(bridgeRegion).toBeVisible({ timeout: 15_000 });
    await expect(bridgeRegion.getByTestId('new-space-bridge-token')).not.toBeEmpty();
    await expect(bridgeRegion).toContainText('bridges/ptt_bbs_bridge.py --watch');

    await bridgeRegion.getByRole('button', { name: new RegExp(`Open “${bridgeSpaceName}”`) }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(bridgeSpaceName, { timeout: 15_000 });
    createdVaultId = new URL(page.url()).searchParams.get('vault') ?? '';
    expect(createdVaultId.length).toBeGreaterThan(8);

    // Verify 14-day Auto-Prune default was saved on the newly created Feed-Linked Space.
    const retentionDays = await page.evaluate(async (id) => {
      const res = await fetch('/api/me');
      if (!res.ok) return null;
      const list = (await res.json()) as { vaults?: Array<{ id: string; chat?: { feed?: { retentionDays?: number } } }> };
      return list.vaults?.find((v) => v.id === id)?.chat?.feed?.retentionDays ?? null;
    }, createdVaultId);
    expect(retentionDays).toBe(14);

    guard.assertClean();
  } finally {
    if (createdVaultId) {
      await page
        .evaluate(async (id) => {
          await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, createdVaultId)
        .catch(() => undefined);
    }
  }
});

test('Adaptive personal feed engine: velocity ranking, implicit read learning, Boards & sources weights, and unfollowed-board discovery', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36).slice(-5);
  const spaceName = `PTT Adaptive ${stamp}`;
  let vaultId = '';

  try {
    await signInDemo(page);

    const fastTitle = `[新聞] 台積電 2nm 法說會釋出 TSMC ETF 展望 ${stamp}`;
    const slowTitle = `[閒聊] 五天前的舊文章討論 ${stamp}`;

    await page.route(/\/api\/feeds\/ptt\/comments(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          board: 'Soft_Job',
          articleId: `M.1766000001.A.${stamp}`,
          url: `https://www.ptt.cc/bbs/Soft_Job/M.1766000001.A.${stamp}.html`,
          author: 'fastdev',
          authorId: 'fastdev',
          title: fastTitle,
          publishedAt: Date.now() - 300_000,
          pushCount: 30,
          booCount: 0,
          arrowCount: 5,
          netScore: 30,
          pushLabel: '30',
          comments: [],
          fetchedAt: Date.now(),
          cached: false,
        }),
      });
    });

    // Start from a clean learned taste profile so assertions are deterministic.
    await page.evaluate(async () => {
      await fetch('/api/feeds/taste', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resetLearned: true, sourceWeights: {}, labelWeights: {}, authorWeights: {}, kindWeights: {}, interestPrompt: '' }),
      });
    });

    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, chat: { feed: { retentionDays: 14 } } }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      return ((await res.json()) as { id: string }).id;
    }, spaceName);

    await page.evaluate(
      async ({ vid, fast, slow, s }) => {
        const createRes = await fetch(`/api/vaults/${encodeURIComponent(vid)}/feeds`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PTT Adaptive Push' }),
        });
        if (!createRes.ok) throw new Error(`push bridge create failed: ${createRes.status}`);
        const { token } = (await createRes.json()) as { token: string };
        const now = Date.now();
        const pushRes = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [
              {
                externalId: `ptt:Soft_Job:M.1766000001.A.${s}`,
                platform: 'ptt',
                pttBoard: 'Soft_Job',
                author: 'fastdev',
                title: fast,
                text: '台積電法說會重點與半導體產業分析。',
                url: `https://www.ptt.cc/bbs/Soft_Job/M.1766000001.A.${s}.html`,
                publishedAt: now - 5 * 60_000,
                pttPushLabel: '30',
                pttPushScore: 30,
                pttCommentCount: 35,
              },
              {
                externalId: `ptt:Soft_Job:M.1766000002.A.${s}`,
                platform: 'ptt',
                pttBoard: 'Soft_Job',
                author: 'olddev',
                title: slow,
                text: '同樣是 30 推但已經是五天前的文章。',
                url: `https://www.ptt.cc/bbs/Soft_Job/M.1766000002.A.${s}.html`,
                publishedAt: now - 5 * 86_400_000,
                pttPushLabel: '30',
                pttPushScore: 30,
                pttCommentCount: 35,
              },
            ],
          }),
        });
        if (!pushRes.ok) throw new Error(`push failed: ${pushRes.status}`);
      },
      { vid: vaultId, fast: fastTitle, slow: slowTitle, s: stamp },
    );

    // 1. Opening a Feed Space directly lands in Newsroom For You mode -> verify 5m-old 30-push post ranks ABOVE 5-day-old 30-push post.
    const fastClean = `台積電 2nm 法說會釋出 TSMC ETF 展望 ${stamp}`;
    const slowClean = `五天前的舊文章討論 ${stamp}`;
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const cards = page.locator('.newsroom-card');
    await expect(cards).toHaveCount(2, { timeout: 15_000 });
    await expect(cards.nth(0)).toContainText(fastClean);
    await expect(cards.nth(1)).toContainText(slowClean);

    // Capture scores & order BEFORE opening/voting -> opening a post or voting must NEVER change scores or jump feed order mid-session!
    const score0Before = await cards.nth(0).locator('.newsroom-score-pill').textContent();
    const score1Before = await cards.nth(1).locator('.newsroom-score-pill').textContent();

    // 2. Open the 台積電 / TSMC / ETF post -> EntrySheet's useFeedDwellTracker records 'open' and flushes on close.
    const batchReqPromise = page.waitForResponse((res) => res.url().includes('/api/feeds/feedback/batch') && res.status() === 200);
    await cards.nth(0).getByRole('button', { name: fastClean }).click();
    await expect(page.locator('.feed-post-page')).toBeVisible({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(page.locator('.feed-post-page')).toHaveCount(0);
    await batchReqPromise;

    // Displayed scores & card order stay frozen after opening/closing, AND the opened post shows its read indicator!
    await expect(cards.nth(0)).toContainText(fastClean);
    await expect(cards.nth(0).locator('.newsroom-score-pill')).toHaveText(score0Before ?? '');
    await expect(cards.nth(1).locator('.newsroom-score-pill')).toHaveText(score1Before ?? '');
    await expect(cards.nth(0).locator('.newsroom-card__inner')).toHaveClass(/is-read/);
    await expect(cards.nth(0).locator('.feed-read-mark')).toBeVisible();
    await expect(cards.nth(1).locator('.newsroom-card__inner')).not.toHaveClass(/is-read/);

    // Mark as unread from Post actions menu restores unread state cleanly, then re-mark as read to test deferred move-on-refresh!
    await cards.nth(0).getByRole('button', { name: 'Post actions' }).click();
    await page.getByRole('menu', { name: 'Feed post' }).getByRole('menuitem', { name: 'Mark as unread' }).click();
    await expect(cards.nth(0).locator('.newsroom-card__inner')).not.toHaveClass(/is-read/);
    await cards.nth(0).getByRole('button', { name: 'Post actions' }).click();
    await page.getByRole('menu', { name: 'Feed post' }).getByRole('menuitem', { name: 'Mark as read' }).click();
    // Stays visible in Unread during the current session (never yanked immediately!).
    await expect(cards).toHaveCount(2);
    await expect(cards.nth(0).locator('.newsroom-card__inner')).toHaveClass(/is-read/);

    // Also record a positive vote via Post actions menu so learned keywords & board bandit exceed discovery threshold cleanly.
    const voteRespPromise = page.waitForResponse(
      (res) => res.url().includes('/api/feeds/feedback') && !res.url().includes('/batch') && res.status() === 200,
    );
    await cards.nth(0).getByRole('button', { name: 'Post actions' }).click();
    await page.getByRole('menu', { name: 'Feed post' }).getByRole('menuitem', { name: /More like this/ }).click();
    await voteRespPromise;

    // Displayed scores & card order STILL stay frozen right after voting!
    await expect(cards.nth(0)).toContainText(fastClean);
    await expect(cards.nth(0).locator('.newsroom-score-pill')).toHaveText(score0Before ?? '');
    await expect(cards.nth(1).locator('.newsroom-score-pill')).toHaveText(score1Before ?? '');

    // 3. Reload For You -> read post (`fastClean`) has now moved out of Unread into Read!
    //    Also verify unfollowed-board Discovery recommends PTT Stock, and Feed Space Settings shows Feed algorithm.
    await page.reload();
    await expect(cards).toHaveCount(1, { timeout: 15_000 });
    await expect(cards.nth(0)).toContainText(slowClean);
    await pickMenu(page, /^Read status/, /^Read/);
    await expect(cards).toHaveCount(1);
    await expect(cards.nth(0)).toContainText(fastClean);
    await pickMenu(page, /^Read status/, 'All posts');
    await expect(cards).toHaveCount(2);
    const discover = page.getByRole('region', { name: 'Discover boards' });
    await expect(discover).toBeVisible({ timeout: 15_000 });
    await expect(discover).toContainText('Stock');

    await page.goto(`/vault/${encodeURIComponent(vaultId)}/algorithm`);
    await expect(page.getByRole('heading', { name: 'Feed algorithm', exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.newsroom-pace-pill')).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.newsroom-taste')).toContainText('Boards in this space');
    await expect(page.locator('.newsroom-taste')).toContainText('PTT Soft_Job');

    guard.assertClean();
  } finally {
    await page
      .evaluate(async () => {
        await fetch('/api/feeds/taste', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ resetLearned: true, sourceWeights: {} }),
        });
      })
      .catch(() => undefined);
    if (vaultId) {
      await page
        .evaluate(async (id) => {
          await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test('Dedicated Feed Space Reader UX: For You default, read-only Reader Sheet, feed-only filters & settings, Save to Space, mobile & dark invariants', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36).slice(-5);
  const feedSpaceName = `PTT Reader ${stamp}`;
  const normalSpaceName = `Normal Notes ${stamp}`;
  let feedVaultId = '';
  let normalVaultId = '';

  try {
    await signInDemo(page);

    // Create one Normal Space and one Dedicated Feed Space.
    const created = await page.evaluate(
      async ({ fName, nName }) => {
        const make = async (body: Record<string, unknown>) => {
          const res = await fetch('/api/vaults', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          });
          if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
          return ((await res.json()) as { id: string }).id;
        };
        const feedId = await make({ name: fName, chat: { feed: { enabled: true, retentionDays: 14 } } });
        const normalId = await make({ name: nName });
        return { feedId, normalId };
      },
      { fName: feedSpaceName, nName: normalSpaceName },
    );
    feedVaultId = created.feedId;
    normalVaultId = created.normalId;

    // 1. Normal Space Settings Hub groups settings like Global Settings and does NOT show Feeds group.
    await page.goto(`/vault/${encodeURIComponent(normalVaultId)}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(normalSpaceName, { timeout: 15_000 });
    await expect(page.getByRole('link', { name: /Sources & sync/ })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Feed algorithm/ })).toHaveCount(0);
    await page.getByRole('link', { name: /General/ }).click();
    await expect(page.getByLabel('Default layout')).toBeVisible({ timeout: 15_000 });

    // 2. Feed Space Settings Hub promotes the Feeds group (Sources & sync, Reader, Feed algorithm), offers Default feed view, and hides todo/auto-delete noise.
    await page.goto(`/vault/${encodeURIComponent(feedVaultId)}`);
    const hubMain = page.getByRole('main');
    await expect(hubMain.getByRole('link', { name: /Sources & sync/ })).toBeVisible({ timeout: 15_000 });
    await expect(hubMain.getByRole('link', { name: /Reader/ })).toBeVisible();
    await expect(hubMain.getByRole('link', { name: /Feed algorithm/ })).toBeVisible();
    await hubMain.getByRole('link', { name: /Reader/ }).click();
    await expect(page.getByLabel('Default feed view')).toHaveValue('for-you', { timeout: 15_000 });
    await page.goto(`/vault/${encodeURIComponent(feedVaultId)}/general`);
    await expect(page.getByRole('heading', { name: 'General' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByLabel('Default layout')).toHaveCount(0);
    await expect(page.getByLabel('Archive done todos')).toHaveCount(0);
    await expect(page.getByLabel('Auto-delete')).toHaveCount(0);

    // Push two posts from two different PTT boards into the Feed Space.
    const postSoftClean = `2026 系統設計整理 ${stamp}`;
    const postSoft = `[情報] ${postSoftClean}`;
    const postStockClean = `半導體景氣觀察 ${stamp}`;
    const postStock = `[新聞] ${postStockClean}`;
    await page.route(/\/api\/feeds\/ptt\/comments(?:\?.*)?$/, async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          board: 'Soft_Job',
          articleId: `M.1766001111.A.${stamp}`,
          url: `https://www.ptt.cc/bbs/Soft_Job/M.1766001111.A.${stamp}.html`,
          author: 'sysdev',
          authorId: 'sysdev',
          title: postSoft,
          publishedAt: Date.now() - 120_000,
          pushCount: 25,
          booCount: 0,
          arrowCount: 2,
          netScore: 25,
          pushLabel: '25',
          comments: [],
          fetchedAt: Date.now(),
          cached: false,
        }),
      });
    });

    const previewArticleUrl = `https://preview-news.example/distributed-systems-${stamp}`;
    const previewImgUrl = `https://preview-cdn.example/og-${stamp}.png`;
    const unfurlRequestedUrls: string[] = [];
    const TINY_PREVIEW_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    await page.route(previewImgUrl, (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PREVIEW_PNG }),
    );
    await page.route('**/api/unfurl', async (route) => {
      const body = route.request().postDataJSON() as { url?: string } | null;
      const reqUrl = body?.url ?? '';
      unfurlRequestedUrls.push(reqUrl);
      if (reqUrl === previewArticleUrl) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            url: previewArticleUrl,
            title: `Distributed Systems Architecture Guide ${stamp}`,
            description: 'Deep dive on consensus, partitioning, and low-latency replication.',
            image: previewImgUrl,
            site: 'Preview News',
          }),
        });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ url: reqUrl }) });
    });

    await page.evaluate(
      async ({ vid, sTitle, stTitle, s, refUrl }) => {
        const createRes = await fetch(`/api/vaults/${encodeURIComponent(vid)}/feeds`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PTT Multi-Board' }),
        });
        if (!createRes.ok) throw new Error(`push bridge create failed: ${createRes.status}`);
        const { token } = (await createRes.json()) as { token: string };
        const selfSoftUrl = `https://www.ptt.cc/bbs/Soft_Job/M.1766001111.A.${s}.html`;
        const pushRes = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [
              {
                externalId: `ptt:Soft_Job:M.1766001111.A.${s}`,
                platform: 'ptt',
                pttBoard: 'Soft_Job',
                author: 'sysdev',
                title: sTitle,
                text: `\x1b[1;33m分散式系統架構筆記重點摘要。\x1b[m\n第二行實務建議：保留換行讓閱讀更清楚。\n參考文章 ${refUrl}\n${selfSoftUrl}`,
                url: selfSoftUrl,
                publishedAt: Date.now() - 120_000,
                pttPushLabel: '25',
                pttPushScore: 25,
                pttCommentCount: 0,
              },
              {
                externalId: `ptt:Stock:M.1766001112.A.${s}`,
                platform: 'ptt',
                pttBoard: 'Stock',
                author: 'mktfan',
                title: stTitle,
                text: '先進製程產能與市場需求分析。',
                url: `https://www.ptt.cc/bbs/Stock/M.1766001112.A.${s}.html`,
                publishedAt: Date.now() - 60_000,
                pttPushLabel: '50',
                pttPushScore: 50,
                pttCommentCount: 55,
              },
              {
                externalId: `ptt:Gossiping:M.1766001113.A.${s}`,
                platform: 'ptt',
                pttBoard: 'Gossiping',
                author: 'gossiprep',
                title: `[新聞] 八卦板同分類新聞 ${s}`,
                text: '這是八卦板的新聞，不該和股板新聞混在一起。',
                url: `https://www.ptt.cc/bbs/Gossiping/M.1766001113.A.${s}.html`,
                publishedAt: Date.now() - 4 * 3_600_000,
                pttPushLabel: '18',
                pttPushScore: 18,
                pttCommentCount: 18,
              },
            ],
          }),
        });
        if (!pushRes.ok) throw new Error(`push failed: ${pushRes.status}`);
      },
      { vid: feedVaultId, sTitle: postSoft, stTitle: postStock, s: stamp, refUrl: previewArticleUrl },
    );

    // 3. Open the Feed Space -> single unified FilterBar row PINNED inside `.page__head` (For You dropdown, Source dropdown, Read status, Time dropdown),
    //    zero stacked bars, zero Tune Algo inline button, zero composer, zero Layout/Type/Calls, has Refresh feed in topbar & Sync feeds in More menu.
    await page.goto(`/journal?vault=${encodeURIComponent(feedVaultId)}`);
    await expect(page.locator('.page__head .feed-filter-bar')).toHaveCount(1, { timeout: 15_000 });
    await expect(page.locator('.newsroom-bar')).toHaveCount(0);
    await expect(page.locator('.feed-space-bar')).toHaveCount(0);
    await expect(page.locator('.ptt-filter-bar')).toHaveCount(0);
    await expect(page.locator('.ptt-hot-strip')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Tune Algo' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Feed view' })).toContainText('For You');
    await expect(page.locator('.composer')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Layout' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Type of entry' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Voice call/i })).toHaveCount(0);
    await expect(page.locator('.page__head').getByRole('button', { name: 'Refresh feed' })).toBeVisible();
    await expect(page.locator('.page__head').getByRole('button', { name: 'Sync feeds' })).toHaveCount(0);

    // Feed Spaces automatically appear under the built-in `Feeds` tab in the sidebar space list (and stay out of `Personal`).
    const folderTablist = page.getByRole('tablist', { name: 'Folders' });
    await expect(folderTablist.getByRole('tab', { name: 'Feeds', exact: true })).toBeVisible();
    await folderTablist.getByRole('tab', { name: 'Feeds', exact: true }).click();
    await expect(page.locator('.sidebar__vaults .folder-pane')).toContainText(feedSpaceName);
    await expect(page.locator('.sidebar__vaults .folder-pane')).not.toContainText(normalSpaceName);
    await folderTablist.getByRole('tab', { name: 'All', exact: true }).click();

    // Multi-source PickMenu & direct clickable Board / Subgroup breadcrumbs on cards!
    await expect(page.locator('.newsroom-card')).toHaveCount(3, { timeout: 25_000 });
    // Threads-style centered post column width (<= 640px on desktop).
    const feedColBox = await page.locator('.newsroom-story-list').boundingBox();
    expect(feedColBox && feedColBox.width <= 642).toBe(true);
    // Verify who › Board › Category breadcrumb layout on cards + preserved line breaks in preview + comment count fallback from pttPushScore (25)!
    const softCard = page.locator('.newsroom-card', { hasText: postSoftClean });
    await expect(softCard.locator('.bubble__feed-author')).toHaveText('sysdev');
    await expect(softCard.locator('.bubble__feed-category')).toHaveText('情報');
    const softExcerptText = await softCard.locator('.newsroom-card__excerpt').textContent();
    expect(softExcerptText).toContain('分散式系統架構筆記重點摘要。\n第二行實務建議：保留換行讓閱讀更清楚。');
    await expect(softCard.getByRole('button', { name: 'Comments (25)' })).toBeVisible();
    // Card has zero Read / More / Less / Original button clutter on its surface, and Post actions hides no-op Select.
    await expect(softCard.getByRole('button', { name: 'Read', exact: true })).toHaveCount(0);
    await expect(softCard.getByRole('button', { name: /👍 More/ })).toHaveCount(0);
    await softCard.getByRole('button', { name: 'Post actions' }).click();
    await expect(page.getByRole('menu', { name: 'Feed post' }).getByRole('menuitem', { name: 'Select' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Clicking `新聞` on Stock filters strictly to `Stock › 新聞` (excluding `Gossiping › 新聞`!).
    const stockCard = page.locator('.newsroom-card', { hasText: postStockClean });
    await stockCard.locator('.bubble__feed-category').click();
    await expect(page.locator('.newsroom-card')).toHaveCount(1);
    await expect(page.locator('.newsroom-card').first()).toContainText(postStockClean);
    await expect(page.locator('.newsroom-card')).not.toContainText('八卦板同分類新聞');
    await page.getByRole('button', { name: 'Clear category filter: Stock › 新聞' }).click();
    await expect(page.locator('.newsroom-card')).toHaveCount(3);

    // Clicking the board (`PTT Stock`) directly on the feed card activates the Source filter!
    await stockCard.locator('.bubble__feed-source').click();
    await expect(page.locator('.newsroom-card')).toHaveCount(1);
    await expect(page.locator('.newsroom-card').first()).toContainText(postStockClean);
    await pickMenu(page, /^Filter by source/, 'All sources');
    await expect(page.locator('.newsroom-card')).toHaveCount(3);

    // Sub-24h Time filter options (Last 1h / Last 3h / Last 6h / Last 12h / Last 24h) filter accurately and survive reload!
    await page.getByRole('button', { name: /^Filter by time/ }).click();
    const timeMenu = page.getByRole('menu', { name: 'Filter by time' });
    await expect(timeMenu.getByRole('menuitemradio', { name: 'Last 1h' })).toBeVisible();
    await expect(timeMenu.getByRole('menuitemradio', { name: 'Last 3h' })).toBeVisible();
    await expect(timeMenu.getByRole('menuitemradio', { name: 'Last 6h' })).toBeVisible();
    await expect(timeMenu.getByRole('menuitemradio', { name: 'Last 12h' })).toBeVisible();
    await timeMenu.getByRole('menuitemradio', { name: 'Last 1h' }).click();
    await expect(page).toHaveURL(/time=1h/);
    await expect(page.locator('.newsroom-card')).toHaveCount(2);
    await expect(page.locator('.newsroom-card', { hasText: '八卦板同分類新聞' })).toHaveCount(0);
    await page.reload();
    await expect(page).toHaveURL(/time=1h/);
    await expect(page.locator('.newsroom-card')).toHaveCount(2, { timeout: 15_000 });
    await pickMenu(page, /^Filter by time/, 'Last 6h');
    await expect(page).toHaveURL(/time=6h/);
    await expect(page.locator('.newsroom-card')).toHaveCount(3);
    await pickMenu(page, /^Filter by time/, 'All time');
    await expect(page.locator('.newsroom-card')).toHaveCount(3);

    // Space menu (⋯) hides View only, History, and Calls.
    await page.getByRole('button', { name: `More in ${feedSpaceName}` }).click();
    await expect(page.getByRole('menuitemradio', { name: 'Space settings' })).toBeVisible();
    await expect(page.getByRole('menuitemcheckbox', { name: 'View only' })).toHaveCount(0);
    await expect(page.getByRole('menuitemradio', { name: 'History' })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // 4. Open a post -> full-page Threads-style post detail view (no modal dialog, FeedReaderBody, zero editable ProseMirror/formatting/comment composer) + Save to Space excludes Feed Spaces!
    await softCard.getByRole('button', { name: postSoftClean }).click();
    const postPage = page.locator('.feed-post-page');
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.dialog-backdrop')).toHaveCount(0);
    await expect(postPage.locator('.note-sheet__feed-title')).toHaveText(postSoftClean);
    await expect(postPage.locator('.note-sheet__feed-body')).toBeVisible();
    // Feed post fetches and displays rich link preview card (image + title + description + site) via /api/unfurl, skipping self-link!
    const linkCards = postPage.locator('.feed-reader-link .link-card');
    await expect(linkCards).toHaveCount(1, { timeout: 10_000 });
    const richCard = linkCards.first();
    await expect(richCard).toHaveClass(/link-card--rich/);
    await expect(richCard).toContainText(`Distributed Systems Architecture Guide ${stamp}`);
    await expect(richCard).toContainText('Deep dive on consensus, partitioning, and low-latency replication.');
    await expect(richCard).toContainText('Preview News');
    await expect(richCard.locator('img.link-card__image')).toBeVisible();
    await expect
      .poll(() => richCard.locator('img.link-card__image').evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
    // The card is the link: its address isn't written over it as well.
    await expect(postPage.locator('.note-sheet__feed-body')).toContainText('參考文章');
    await expect(postPage.locator('.note-sheet__feed-body')).not.toContainText(previewArticleUrl);
    expect(unfurlRequestedUrls).toContain(previewArticleUrl);
    expect(unfurlRequestedUrls.some((u) => u.includes('M.1766001111'))).toBe(false);
    // Verify rich link preview card layout invariants on Desktop Light and Mobile 390px Dark!
    await assertLayoutInvariants(page, 'Feed Post Link Preview Desktop Light');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.setViewportSize({ width: 390, height: 844 });
    await assertLayoutInvariants(page, 'Feed Post Link Preview Mobile 390px Dark', { expectDark: true });
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(postPage.locator('[contenteditable="true"]')).toHaveCount(0);
    await expect(postPage.getByRole('button', { name: 'Formatting' })).toHaveCount(0);
    await expect(postPage.getByRole('button', { name: 'Tags' })).toHaveCount(0);
    await expect(postPage.locator('.comment-form')).toHaveCount(0);
    // Save to Space is tucked inside ⋯ More options (not cluttering the post bottom bar) and opens a searchable, folder-filterable SpacePickerDialog!
    await expect(postPage.locator('.feed-post-page__actions').getByRole('button', { name: 'Save to Space…' })).toHaveCount(0);

    // Open Save to Space… from ⋯ More options -> lists Normal Space, excludes read-only Feed Space, supports search, empty state & keyboard Enter.
    await postPage.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menu', { name: 'More options' }).getByRole('menuitem', { name: 'Save to Space…' }).click();
    const saveDialog = page.getByRole('dialog', { name: 'Save to Space' });
    await expect(saveDialog).toBeVisible();
    await expect(saveDialog.getByRole('option', { name: new RegExp(normalSpaceName) })).toBeVisible();
    await expect(saveDialog.getByRole('option', { name: new RegExp(feedSpaceName) })).toHaveCount(0);
    const spaceSearch = saveDialog.getByRole('searchbox', { name: 'Search spaces' });
    await expect(spaceSearch).toBeVisible();
    // Non-matching query shows clean empty state with Clear filters; Escape clears query first without closing dialog.
    await spaceSearch.fill('no-such-space-xyz-999');
    await expect(saveDialog.getByText(/No spaces match/)).toBeVisible();
    await expect(saveDialog.getByRole('button', { name: 'Clear filters' })).toBeVisible();
    await spaceSearch.press('Escape');
    await expect(saveDialog).toBeVisible();
    await expect(spaceSearch).toHaveValue('');
    // Narrow to Normal Space and select via Enter from the search input.
    await spaceSearch.fill(normalSpaceName);
    await expect(saveDialog.getByRole('option', { name: new RegExp(normalSpaceName) })).toBeVisible();
    await expect(saveDialog.getByRole('option')).toHaveCount(1);
    await spaceSearch.press('Enter');
    await expect(saveDialog).toHaveCount(0);

    // Inline Pin and Remind buttons are hidden from the post bottom bar (still available in ⋯ More options).
    await expect(postPage.locator('.feed-post-page__actions').getByRole('button', { name: /^Pin/ })).toHaveCount(0);
    await expect(postPage.locator('.feed-post-page__actions').getByRole('button', { name: /Remind/ })).toHaveCount(0);
    // Open original is promoted to the sticky pinned top header bar of the post.
    await expect(postPage.locator('.feed-post-page__head').getByRole('link', { name: 'Open original' })).toBeVisible();

    // Pin from the post page's ⋯ More options menu -> Back -> verify PinnedBanner opens post page in For You mode (never dead-clicks).
    await postPage.getByRole('button', { name: 'More options' }).click();
    await page.getByRole('menu', { name: 'More options' }).getByRole('menuitem', { name: 'Pin' }).click();
    await postPage.getByRole('button', { name: 'Back' }).click();
    await expect(postPage).toHaveCount(0);
    const pinnedBanner = page.locator('.pinned-banner');
    await expect(pinnedBanner).toBeVisible({ timeout: 10_000 });
    await pinnedBanner.locator('.pinned-banner__main').click();
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await postPage.getByRole('button', { name: 'Back' }).click();
    await expect(postPage).toHaveCount(0);

    // 5. Verify saved copy in Normal Space is a normal EDITABLE note and does NOT turn Normal Space into a Feed Space!
    await page.goto(`/journal?vault=${encodeURIComponent(normalVaultId)}`);
    const savedBubble = page.locator('.bubble', { hasText: postSoft }).first();
    await expect(savedBubble).toBeVisible({ timeout: 15_000 });
    await expect(savedBubble).not.toHaveClass(/bubble--feed/);
    await savedBubble.locator('.bubble__title').dblclick();
    const savedSheet = page.locator('.note-sheet');
    await expect(savedSheet).toBeVisible({ timeout: 10_000 });
    await expect(savedSheet.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    await expect(savedSheet.locator('.ProseMirror .ptt-s.ptt-f3.ptt-hl')).toContainText('分散式系統架構筆記重點摘要。');
    await expect(savedSheet.getByRole('button', { name: 'Formatting' })).toBeVisible();
    await page.getByRole('button', { name: 'Done' }).click();
    await page.goto(`/vault/${encodeURIComponent(normalVaultId)}`);
    await expect(page.getByRole('link', { name: /General/ })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('link', { name: /Sources & sync/ })).toHaveCount(0);

    // 6. Back to Feed Space -> switch Read status to All posts (postSoft moved to Read after Step 4!) -> Latest mode -> right-click EntryMenu shows clean feed actions and Hide posts from sysdev collapses the post.
    await page.goto(`/journal?vault=${encodeURIComponent(feedVaultId)}`);
    await expect(page.locator('.feed-filter-bar')).toBeVisible({ timeout: 15_000 });
    await pickMenu(page, /^Read status/, 'All posts');
    await pickMenu(page, /^Feed view/, 'Latest');
    const bubble = page.locator('.bubble--feed', { hasText: postSoftClean }).first();
    await expect(bubble).toBeVisible({ timeout: 10_000 });
    await bubble.locator('.bubble__title').click({ button: 'right' });
    const ctxMenu = page.getByRole('menu', { name: 'Feed post' });
    await expect(ctxMenu).toBeVisible();
    await expect(ctxMenu.getByRole('menuitem', { name: /^Open(\s+Enter)?$/ })).toBeVisible();
    await expect(ctxMenu.getByRole('menuitem', { name: 'Save to Space…' })).toBeVisible();
    await expect(ctxMenu.getByRole('menuitem', { name: 'Hide posts from sysdev' })).toBeVisible();
    await expect(ctxMenu.getByRole('menuitem', { name: 'Edit' })).toHaveCount(0);
    await expect(ctxMenu.getByRole('menuitem', { name: 'Reply' })).toHaveCount(0);
    await expect(ctxMenu.getByRole('menuitem', { name: 'Tags…' })).toHaveCount(0);
    await ctxMenu.getByRole('menuitem', { name: 'Hide posts from sysdev' }).click();
    await expect(page.locator('.bubble--muffled', { hasText: 'Muted (@sysdev)' })).toBeVisible({ timeout: 10_000 });

    // 7. Verify layout invariants on Desktop Light, Desktop Dark, 768px compact seam, Mobile 390px Dark, and Mobile 390px Reader Sheet.
    await pickMenu(page, /^Feed view/, 'For You');
    await assertLayoutInvariants(page, 'Feed Space Desktop Light');
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'Feed Space Desktop Dark', { expectDark: true });
    await page.setViewportSize({ width: 768, height: 900 });
    await assertLayoutInvariants(page, 'Feed Space 768px Compact Seam Dark', { expectDark: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await assertLayoutInvariants(page, 'Feed Space Mobile 390px Dark', { expectDark: true });
    await page.locator('.newsroom-card', { hasText: postStockClean }).getByRole('button', { name: postStockClean }).click();
    await expect(page.locator('.feed-post-page')).toBeVisible({ timeout: 10_000 });
    await assertLayoutInvariants(page, 'Feed Post Page Mobile 390px Dark', { expectDark: true });
    await page.locator('.feed-post-page').getByRole('button', { name: 'Back' }).click();

    guard.assertClean();
  } finally {
    for (const id of [feedVaultId, normalVaultId]) {
      if (!id) continue;
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, id)
        .catch(() => undefined);
    }
  }
});

test('Feed hardening: cloud_translate=false zero-404 gating, digest/comments 500 + Retry, keyboard tablist/Escape, and Dark mobile/tablet invariants', async ({
  page,
}) => {
  const allowExpectedErrors = (url: string, status: number) =>
    status === 500 && (url.includes('/api/feeds/digest') || url.includes('/api/feeds/ptt/comments'));
  const guard = watchPageErrors(page, {
    allowHttp: allowExpectedErrors,
    allowConsole: (text) => text.includes('status of 500'),
  });
  const stamp = Date.now().toString(36).slice(-5);
  const spaceName = `PTT Hardening ${stamp}`;
  let vaultId = '';

  try {
    await signInDemo(page);

    // 1. Create a Dedicated Feed Space with cloud_translate: false and push one PTT post.
    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, cloud_translate: false, chat: { feed: { enabled: true, retentionDays: 14 } } }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      return ((await res.json()) as { id: string }).id;
    }, spaceName);

    const postCleanTitle = `隱私與錯誤復原測試 ${stamp}`;
    const postTitle = `[心得] ${postCleanTitle}`;
    await page.evaluate(
      async ({ vid, title, s }) => {
        const bRes = await fetch(`/api/vaults/${encodeURIComponent(vid)}/feeds`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PTT Hardening Push' }),
        });
        if (!bRes.ok) throw new Error(`push bridge create failed: ${bRes.status}`);
        const { token } = (await bRes.json()) as { token: string };
        const pRes = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [
              {
                externalId: `ptt:Soft_Job:M.1766002222.A.${s}`,
                platform: 'ptt',
                pttBoard: 'Soft_Job',
                author: 'harddev',
                title,
                text: '測試關閉雲端 AI 時不送出任何無效請求，且錯誤狀態可正常重試。',
                url: `https://www.ptt.cc/bbs/Soft_Job/M.1766002222.A.${s}.html`,
                publishedAt: Date.now() - 120_000,
                pttPushLabel: '35',
                pttPushScore: 35,
                pttCommentCount: 3,
              },
            ],
          }),
        });
        if (!pRes.ok) throw new Error(`push failed: ${pRes.status}`);
      },
      { vid: vaultId, title: postTitle, s: stamp },
    );

    // Track any illegal POST to /api/feeds/briefing or /api/feeds/feedback while cloud_translate=false.
    const blockedAiCalls: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && (req.url().includes('/api/feeds/briefing') || req.url().includes('/api/feeds/feedback'))) {
        blockedAiCalls.push(`${req.method()} ${req.url()}`);
      }
    });

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const card = page.locator('.newsroom-card', { hasText: postCleanTitle });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: /AI Digest/ })).toHaveCount(0);
    await card.getByRole('button', { name: 'Post actions' }).click();
    const privateMenu = page.getByRole('menu', { name: 'Feed post' });
    await expect(privateMenu).toBeVisible();
    await expect(privateMenu.getByRole('menuitem', { name: /More like this/ })).toHaveCount(0);
    await expect(privateMenu.getByRole('menuitem', { name: /Less like this/ })).toHaveCount(0);
    await page.keyboard.press('Escape');

    // Switching to Briefing & Trends via Feed view menu shows the privacy note with ZERO POST /api/feeds/briefing requests.
    await pickMenu(page, /^Feed view/, 'Briefing & Trends');
    await expect(page.getByText(/Cloud AI is turned off for this space/i)).toBeVisible();
    expect(blockedAiCalls).toEqual([]);

    // Keyboard navigation on Feed view PickMenu: Escape closes menu cleanly, ArrowDown/Enter picks Latest, then return to For You.
    await page.getByRole('button', { name: /^Feed view/ }).click();
    await expect(page.getByRole('menu', { name: 'Feed view' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu', { name: 'Feed view' })).toHaveCount(0);
    await pickMenu(page, /^Feed view/, 'Latest');
    await expect(page).toHaveURL(/mode=stream/, { timeout: 10_000 });
    await pickMenu(page, /^Feed view/, 'For You');
    await expect(page).not.toHaveURL(/mode=/);

    // 2. Enable cloud_translate, fail the first GET /api/feeds/digest with 500 -> verify Retry + disabled taste writes inside Feed Space Settings (`/vault/:id`)!
    await page.evaluate(async (id) => {
      const res = await fetch(`/api/vaults/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cloud_translate: true }),
      });
      if (!res.ok) throw new Error(`enable cloud_translate failed: ${res.status}`);
    }, vaultId);

    let failDigest = true;
    await page.route(/\/api\/feeds\/digest(?:\?.*)?$/, async (route) => {
      if (failDigest) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Simulated digest outage' }) });
        return;
      }
      await route.continue();
    });

    await page.goto(`/vault/${encodeURIComponent(vaultId)}/algorithm`);
    await expect(page.getByRole('heading', { name: 'Feed algorithm', exact: true })).toBeVisible({ timeout: 15_000 });
    const algoError = page.locator('#feed-algorithm [role="alert"]', { hasText: /Simulated digest outage|Could not load|500/i });
    await expect(algoError).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('button', { name: 'Save algorithm preferences' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Reset learned signals' })).toBeDisabled();

    // Click Retry -> error clears and Save becomes enabled!
    failDigest = false;
    await algoError.getByRole('button', { name: 'Retry' }).click();
    await expect(algoError).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Save algorithm preferences' })).toBeEnabled();

    // 3. Back on Feed Space: clicking Comments button on a For You card opens the Reader Sheet scrolled to Comments (NEVER inline on card).
    //    First call fails 500 -> shows error (not false empty) and Retry recovers cleanly.
    let failComments = true;
    await page.route(/\/api\/feeds\/ptt\/comments(?:\?.*)?$/, async (route) => {
      if (failComments) {
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'PTT upstream timeout' }) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          board: 'Soft_Job',
          articleId: `M.1766002222.A.${stamp}`,
          url: `https://www.ptt.cc/bbs/Soft_Job/M.1766002222.A.${stamp}.html`,
          author: 'harddev',
          authorId: 'harddev',
          title: postTitle,
          publishedAt: Date.now() - 120_000,
          pushCount: 2,
          booCount: 0,
          arrowCount: 1,
          netScore: 2,
          pushLabel: '35',
          comments: [
            { tag: '推', userId: 'alice', content: '重試成功！', time: '12/18 10:01' },
            { tag: '推', userId: 'bob', content: '測試深色模式與行動版排版', time: '12/18 10:02' },
            { tag: '→', userId: 'harddev', content: '感謝回饋', time: '12/18 10:03' },
          ],
          fetchedAt: Date.now(),
          cached: false,
        }),
      });
    });

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const card2 = page.locator('.newsroom-card', { hasText: postCleanTitle });
    await expect(card2).toBeVisible({ timeout: 15_000 });
    await card2.getByRole('button', { name: 'Comments (35)' }).click();
    // Never renders inline comments inside the feed card — always opens full-page post detail view!
    await expect(card2.locator('.feed-comments')).toHaveCount(0);
    const postPage = page.locator('.feed-post-page');
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    const commentsBox = postPage.getByRole('region', { name: 'Comments' });
    await expect(commentsBox.locator('[role="alert"]')).toBeVisible({ timeout: 10_000 });
    await expect(commentsBox).not.toContainText('No comments yet');
    failComments = false;
    await commentsBox.getByRole('button', { name: 'Retry' }).click();
    await expect(commentsBox).toContainText('重試成功！', { timeout: 10_000 });
    await expect(commentsBox.locator('.feed-comment')).toHaveCount(3);

    // 4. Layout invariants in Dark mode at 768px and 390px with full-page Post Detail + native FeedComments open, plus Feed Space Settings.
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.setViewportSize({ width: 768, height: 900 });
    await assertLayoutInvariants(page, 'Hardened Feed Post Page + FeedComments 768px Dark', { expectDark: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await assertLayoutInvariants(page, 'Hardened Feed Post Page + FeedComments 390px Dark', { expectDark: true });
    await postPage.getByRole('button', { name: 'Back' }).click();
    await assertLayoutInvariants(page, 'Hardened Feed Space 390px Dark', { expectDark: true });

    await page.goto(`/vault/${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('link', { name: /Sources & sync/ })).toBeVisible({ timeout: 15_000 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'Grouped Space Settings Hub 390px Dark', { expectDark: true });
    await page.getByRole('link', { name: /Sources & sync/ }).click();
    await expect(page.getByRole('heading', { name: 'Feed sources' })).toBeVisible({ timeout: 15_000 });
    await assertLayoutInvariants(page, 'FeedSourcesSection 390px Dark', { expectDark: true });

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (id) => {
          await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test('Browser extension reads the title, name and counts of an open Dcard post as Dcard lays it out', async ({ page }) => {
  const openPost = (byline: string, below = '') => `
    <main><article>
      <div>
        <div><h2>不同階級的人</h2></div>
        <div><div>${byline}</div></div>
      </div>
      <div><span>講一個很多人不敢承認的事</span></div>
      ${below}
    </article></main>`;
  const read = async (html: string) => {
    await page.setContent(html);
    await page.addScriptTag({ path: path.resolve(process.cwd(), 'extension/extractors.js') });
    return page.evaluate(() => {
      const api = (window as unknown as {
        NotesFeedExtractors: { extractDcardPosts: (d: Document, u: string) => Record<string, unknown>[] };
      }).NotesFeedExtractors;
      return api.extractDcardPosts(document, 'https://www.dcard.tw/f/talk/p/262657924')[0];
    });
  };
  const persona = (name: string) => `
    <a href="/@anberwu"><div><picture><img alt="${name}"></picture></div><div><svg></svg></div></a>
    <div><a href="/@anberwu"><div>${name}</div></a><a href="/@anberwu"></a></div>
    <button><div>Follow</div></button>
    <a href="/@anberwu"><time datetime="2026-12-29T11:10:52.209Z">Today 19:10</time></a>`;
  const row = (likes: string, comments: string, saved: string) =>
    `<div>${[likes, comments, saved].map((n) => `<button><div><svg></svg></div><div>${n}</div></button>`).join('')}</div>`;

  // The post quoted in it has a row of its own, which isn't this post's.
  const quoted = `<div><article><div><h2>引用的文</h2></div>${row('900', '90', '9')}</article></div>`;
  expect(await read(openPost(persona('多吉多吉在台北｜小鳥胃'), quoted + row('10K+', '', '7')))).toMatchObject({
    title: '不同階級的人',
    author: '多吉多吉在台北｜小鳥胃',
    text: expect.stringContaining('講一個很多人不敢承認的事'),
    dcardLikeCount: 10_000,
    dcardCollectionCount: 7,
  });
  const onlyQuotedCounts = await read(openPost(persona('1111'), quoted));
  expect(onlyQuotedCounts).toMatchObject({ author: '1111' });
  expect(onlyQuotedCounts).not.toHaveProperty('dcardLikeCount');

  const school = `
    <div><svg></svg></div><a href="/school/ntu"><div>國立臺灣大學</div></a>
    <button><div>Follow</div></button><time datetime="2026-12-29T11:10:52.209Z">Today 19:10</time>`;
  expect(await read(openPost(school))).toMatchObject({ title: '不同階級的人', author: '國立臺灣大學' });
});

test("Browser extension tells an open Dcard post's title from one in a list", async ({ page }) => {
  const title = async (html: string) => {
    await page.setContent(html);
    await page.addScriptTag({ path: path.resolve(process.cwd(), 'extension/extractors.js') });
    return page.evaluate(
      () =>
        (window as unknown as { NotesFeedExtractors: { findOpenDcardPostHeading: (d: Document) => Element | null } })
          .NotesFeedExtractors.findOpenDcardPostHeading(document)?.textContent ?? null,
    );
  };
  const listed = '<article><a href="/f/talk/p/262657924"><time>1h</time></a><h2>清單的文</h2></article>';
  const opened = '<article><h2>打開的文</h2><a href="/@anberwu"><time>Today 19:10</time></a></article>';
  expect(await title(`<main>${listed}</main>`)).toBeNull();
  expect(await title(`<main>${listed}${opened}</main>`)).toBe('打開的文');
  expect(await title(`<main>${listed}</main><div role="dialog">${opened}</div>`)).toBe('打開的文');
});

test("Browser extension asks for a Dcard check only when it stays on the page, and says when it has passed", async ({ page }) => {
  const check = '<title>Just a moment...</title><div id="challenge-running"></div>';
  await page.route('https://www.dcard.tw/**', (route) => route.fulfill({ contentType: 'text/html', body: check }));
  await page.clock.install();
  const open = async () => {
    await page.goto('https://www.dcard.tw/f');
    await page.evaluate(() => {
      const sent: string[] = [];
      const event = { addListener: () => {} };
      type Listener = (msg: { type: string }, sender: object, reply: (r: unknown) => void) => void;
      let answer: Listener;
      Object.assign(window, {
        sent,
        ask: (type: string) => new Promise((resolve) => answer({ type }, {}, resolve)),
        chrome: {
          runtime: {
            id: 'ext-test',
            onMessage: { addListener: (fn: Listener) => void (answer = fn) },
            sendMessage: (msg: { type: string }, cb?: (r: unknown) => void) => {
              if (msg.type.startsWith('NOTES_DCARD_PAGE_')) sent.push(msg.type);
              cb?.({ ok: true });
            },
          },
          storage: {
            local: { get: (_k: unknown, cb?: (d: unknown) => void) => cb?.({ tokens: {}, autoCapture: {} }) },
            onChanged: event,
          },
        },
      });
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), 'extension/extractors.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), 'extension/content.js') });
  };
  const sent = () => page.evaluate(() => (window as unknown as { sent: string[] }).sent);
  const pass = () =>
    page.evaluate(() => {
      document.title = '熱門 | Dcard';
      document.body.innerHTML = '<article><a href="/f/talk/p/262657924">文</a></article>';
    });

  const ask = (type: string) =>
    page.evaluate((t) => (window as unknown as { ask: (type: string) => Promise<unknown> }).ask(t), type);

  // Gone in a few seconds, as most are: nobody is told. What's asked of the page meanwhile says to wait for it.
  await open();
  expect(await ask('NOTES_DCARD_FETCH_POST_COMMENTS')).toMatchObject({ needsVerification: true, pageChallenge: true });
  expect(await ask('NOTES_DCARD_PAGE_STATE')).toEqual({ ok: true, state: 'challenge' });
  await page.clock.runFor(8_000);
  await pass();
  await page.clock.runFor(30_000);
  expect(await sent()).toEqual(['NOTES_DCARD_PAGE_READY']);
  expect(await ask('NOTES_DCARD_PAGE_STATE')).toEqual({ ok: true, state: 'ready' });

  // Still there: the person is told, and the notice goes once they've passed it.
  await open();
  await page.clock.runFor(40_000);
  expect(await sent()).toEqual(['NOTES_DCARD_PAGE_CHALLENGE']);
  await pass();
  await page.clock.runFor(2_000);
  expect(await sent()).toEqual(['NOTES_DCARD_PAGE_CHALLENGE', 'NOTES_DCARD_PAGE_READY']);
});

test('Browser extension reads the comments that come inside a Dcard post, opened in its own tab or by a click', async ({ page }) => {
  const comment = (floor: number, content: string) => ({ id: `c-${floor}`, floor, content, likeCount: 1, school: '亞洲大學' });
  /** A post's page data as Dcard sends it: a long body in a row of its own, measured in bytes, that the post points to. */
  const pageData = (id: string, body: string) => {
    const query = (queryKey: unknown[], data: unknown) => ({ queryKey, state: { data } });
    const queries = [
      query(['post', '999999999', false], { id: '999999999', title: '別篇', content: '別篇', commentCount: 1 }),
      query(['post', id, false], { id, forumAlias: 'mood', title: '標題', content: '$5b', school: '亞洲大學', commentCount: 40 }),
      query(['comments', id, { sort: 'popular' }], {
        pages: [{ items: [comment(7, '$$100 元'), comment(2, '$5c:props:children')], nextKey: 'k' }],
      }),
    ];
    const cached = '9:T1,\n8:{"a":1}\n';
    return [
      '1:"$Sreact.fragment"\n:HL["/a.css","style"]\n',
      `3e:o${Buffer.byteLength(cached).toString(16)},${cached}`,
      `5b:T${Buffer.byteLength(body).toString(16)},${body}`,
      `5c:["$","p",null,{"children":"被指到的留言"}]\n`,
      `6:["$","$L4",null,{"state":${JSON.stringify({ queries })}}]\n`,
    ].join('');
  };
  const body = '第一行\n5b:"不是資料"\n最後一行 🐈';
  const data = pageData('262655534', body);
  const half = Math.floor(data.length / 2);
  const scripts = [data.slice(0, half), data.slice(half)]
    .map((part) => `<script>self.__next_f.push(${JSON.stringify([1, part]).replace(/</g, '\\u003c')})</script>`)
    .join('');
  await page.route('https://www.dcard.tw/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/262650429')) return route.fulfill({ status: 429, body: '' });
    if (url.searchParams.has('_rsc')) {
      return route.fulfill({ contentType: 'text/x-component', body: pageData('262654766', body) });
    }
    const floor = Number(url.searchParams.get('nextKey')?.match(/^floor-(\d+)$/)?.[1]);
    if (floor) return route.fulfill({ json: { items: [comment(floor, '再往下的')] } });
    if (url.pathname.includes('commentRanking')) return route.fulfill({ json: { items: [comment(31, '往下捲的')], nextKey: 'k2' } });
    if (url.pathname.includes('/api/v3/')) return route.fulfill({ json: { items: [comment(1, '最舊的')] } });
    return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<title>標題 | Dcard</title><script>self.__next_f = []</script><main></main>${url.pathname.includes('/p/') ? scripts : ''}`,
    });
  });
  await page.clock.install();
  await page.addInitScript({ path: path.resolve(process.cwd(), 'extension/dcard-passive-hook.js') });
  const open = async (url: string) => {
    await page.goto(url);
    await page.evaluate(() => {
      const pushed: unknown[] = [];
      const sent: string[] = [];
      type Listener = (msg: object, sender: object, reply: (r: unknown) => void) => void;
      let answer: Listener;
      Object.assign(window, {
        pushed,
        sent,
        ask: (msg: object) => new Promise((resolve) => answer(msg, {}, resolve)),
        chrome: {
          runtime: {
            id: 'ext-test',
            onMessage: { addListener: (fn: Listener) => void (answer = fn) },
            sendMessage: (msg: { type: string; items?: unknown[] }, cb?: (r: unknown) => void) => {
              sent.push(msg.type);
              if (msg.type === 'NOTES_PUSH_ITEMS') pushed.push(...(msg.items ?? []));
              const { held } = window as unknown as { held?: ((reply?: unknown) => void)[] };
              if (held) held.push((reply) => cb?.(reply));
              else cb?.({ ok: true });
            },
          },
          storage: {
            local: { get: (_k: unknown, cb?: (d: unknown) => void) => cb?.({ tokens: { dcard: 'tok' }, autoCapture: {} }) },
            onChanged: { addListener: () => {} },
          },
        },
      });
    });
    await page.addScriptTag({ path: path.resolve(process.cwd(), 'extension/extractors.js') });
    await page.addScriptTag({ path: path.resolve(process.cwd(), 'extension/content.js') });
  };
  const ask = (msg: object) =>
    page.evaluate((m) => (window as unknown as { ask: (msg: object) => Promise<unknown> }).ask(m), msg);
  await open('https://www.dcard.tw/f/mood/p/262655534');

  type Pushed = { externalId: string; text: string; dcardDetailSyncedAt?: number; dcardComments?: { floor: number; content: string }[] };
  const last = async (id: string) => {
    const all = await page.evaluate(() => (window as unknown as { pushed: Pushed[] }).pushed);
    return all.filter((it) => it.externalId === `dcard:${id}`).at(-1);
  };
  const floors = async (id: string) => (await last(id))?.dcardComments?.map((c) => c.floor);

  // In its own tab, both are in the page already. They're sent within two seconds, as the person may be going straight back.
  await page.clock.runFor(2_000);
  const opened = await last('262655534');
  expect(opened).toMatchObject({ title: '標題', dcardDetailSyncedAt: expect.any(Number) });
  expect(opened?.text).toContain('最後一行 🐈');
  expect(opened?.dcardComments).toMatchObject([
    { floor: 2, content: '被指到的留言' },
    { floor: 7, content: '$100 元' },
  ]);
  expect(await last('999999999')).toBeUndefined();

  // The app asking for them gets them from there too, without another request to Dcard.
  const asked = await ask({ type: 'NOTES_DCARD_FETCH_POST_COMMENTS', postId: '262655534', forum: 'mood' });
  expect(asked).toMatchObject({ ok: true, source: 'passive', item: { dcardComments: [{ floor: 2 }, { floor: 7 }] } });

  // Scrolling for more, and sorting by the oldest.
  await page.evaluate(async () => {
    await fetch('/service/api/v2/commentRanking/posts/262655534/comments?withPreview=true&nextKey=k');
    await fetch('/service/api/v3/posts/262655534/comments?sort=oldest');
  });
  await expect(async () => {
    await page.clock.runFor(16_000);
    expect(await floors('262655534')).toEqual([1, 2, 7, 31]);
  }).toPass();

  // Leaving right after scrolling sends what came at once: a closed tab never gets to its timer.
  const setVisibility = (value: 'visible' | 'hidden') =>
    page.evaluate((v) => {
      Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, value);
  const scrollTo = (floor: number) =>
    page.evaluate((n) => fetch(`/service/api/v2/commentRanking/posts/262655534/comments?nextKey=floor-${n}`), floor);
  const floorsOnceLeft = () =>
    expect.poll(async () => {
      await setVisibility('visible');
      await setVisibility('hidden');
      return floors('262655534');
    });
  await scrollTo(32);
  await floorsOnceLeft().toEqual([1, 2, 7, 31, 32]);

  // Even while an earlier send waits for its answer, which Chrome drops if the page is kept for the Back button.
  await page.evaluate(() => Object.assign(window, { held: [] }));
  await scrollTo(33);
  await floorsOnceLeft().toEqual([1, 2, 7, 31, 32, 33]);
  await scrollTo(34);
  await floorsOnceLeft().toEqual([1, 2, 7, 31, 32, 33, 34]);
  await page.evaluate(() => {
    const w = window as unknown as { held?: (() => void)[]; chrome: { runtime: { lastError?: { message: string } } } };
    const held = w.held ?? [];
    delete w.held;
    w.chrome.runtime.lastError = {
      message: 'The page keeping the extension port is moved into back/forward cache, so the message channel is closed.',
    };
    held.forEach((reply) => reply());
    delete w.chrome.runtime.lastError;
  });
  await scrollTo(35);
  await floorsOnceLeft().toEqual([1, 2, 7, 31, 32, 33, 34, 35]);

  // What went as a copy goes again with the next send, as the server may have dropped one of the two.
  await page.evaluate(() => Object.assign(window, { held: [] }));
  await scrollTo(36);
  await floorsOnceLeft().toEqual([1, 2, 7, 31, 32, 33, 34, 35, 36]);
  await scrollTo(37);
  await floorsOnceLeft().toEqual([1, 2, 7, 31, 32, 33, 34, 35, 36, 37]);
  await setVisibility('visible');
  await page.evaluate(() => {
    const w = window as unknown as { held?: ((reply?: unknown) => void)[]; pushed: unknown[] };
    const held = w.held ?? [];
    delete w.held;
    held.forEach((reply) => reply({ ok: true }));
    w.pushed.length = 0;
  });
  await page.clock.runFor(16_000);
  expect(await floors('262655534')).toEqual([1, 2, 7, 31, 32, 33, 34, 35, 36, 37]);

  // Clicked in a list, the page data comes by itself.
  await page.evaluate(() => fetch('/f/mood/p/262654766?_rsc=abc'));
  await expect
    .poll(() => ask({ type: 'NOTES_DCARD_FETCH_POST_COMMENTS', postId: '262654766', forum: 'mood' }))
    .toMatchObject({ ok: true, source: 'passive' });
  await page.clock.runFor(2_000);
  expect(await floors('262654766')).toEqual([2, 7]);

  // In a hidden tab the app's own sync clicks the post, and goes back to the list even if the data came before the page.
  await open('https://www.dcard.tw/f/mood');
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    const link = Object.assign(document.createElement('a'), { href: '/f/mood/p/262654766', textContent: '文' });
    link.onclick = (e) => {
      e.preventDefault();
      void fetch('/f/mood/p/262654766?_rsc=abc');
      setTimeout(() => history.pushState(null, '', '/f/mood/p/262654766'), 900);
    };
    document.querySelector('main')!.append(link);
  });
  const click = {
    type: 'NOTES_DCARD_FETCH_POST',
    postId: '262654766',
    forum: 'mood',
    allowSpaClick: true,
    includeComments: false,
    manual: true,
  };
  expect(await ask(click)).toMatchObject({ ok: true, source: 'spa-passive', commentsIncluded: true });
  await page.clock.runFor(1_000);
  expect(new URL(page.url()).pathname).toBe('/f/mood');

  // Someone who switches to the tab meanwhile isn't sent back.
  await page.evaluate(() =>
    setTimeout(() => Object.defineProperty(document, 'visibilityState', { value: 'visible' }), 700),
  );
  expect(await ask(click)).toMatchObject({ ok: true });
  await page.clock.runFor(1_000);
  expect(new URL(page.url()).pathname).toBe('/f/mood/p/262654766');

  // Too many requests is said at once, so that syncing pauses.
  await page.evaluate(() => fetch('/f/mood/p/262650429?_rsc=abc'));
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { sent: string[] }).sent))
    .toContain('NOTES_DCARD_PASSIVE_RATE_LIMIT');
});

test('Taiwan Dcard Feeds: browser extension DOM extractor (forum + article B1/B2 comments), New Space wizard, board chips, Reader Sheet & AI summary', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36).slice(-5);
  const extractorPath = path.resolve(process.cwd(), 'extension/extractors.js');
  const spaceName = `Dcard ${stamp}`;
  let vaultId = '';

  try {
    // 1. Verify Chrome Extension Dcard DOM extractor on both forum list page (skipping ads) and real-world SPA modal article page
    //    (bare 原PO text without data-host, aria-label="心情" with numeric textContent, comment quoting B5, nested divs).
    //    Stub the Dcard CDN image with a 600x400 SVG so Playwright never makes a live network request under watchPageErrors.
    const COVER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#006aa6"/></svg>';
    const YT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"><rect width="480" height="360" fill="#1f2937"/><text x="24" y="180" font-size="28" fill="#f8fafc">YouTube Preview</text></svg>';
    await page.route('https://megapx-assets.dcard.tw/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: COVER_SVG });
    });
    await page.route('https://i.ytimg.com/**', async (route) => {
      await route.fulfill({ status: 200, contentType: 'image/svg+xml', body: YT_SVG });
    });
    await page.setContent(`
      <script src="/cdn-cgi/challenge-platform/h/b/scripts/jsd/main.js" type="text/plain"></script>
      <div class="cf-turnstile" aria-hidden="true"></div>
      <main>
        <article data-key="post-256789001">
          <header>
            <a href="/f/tech_job">科技業</a>
            <span data-key="post-author">國立臺灣大學</span>
            <time datetime="2026-12-19T08:00:00Z">2h</time>
          </header>
          <h2><a href="/f/tech_job/p/256789001">2026 外商軟體面試經驗分享 ${stamp}</a></h2>
          <p data-key="post-excerpt">分享最近面試三間台北外商的系統設計重點。</p>
          <img src="https://megapx-assets.dcard.tw/images/demo-cover.jpg" width="600" height="400" />
          <footer>
            <button aria-label="心情"><span>342</span></button>
            <button aria-label="留言"><span>89</span></button>
          </footer>
        </article>
        <article data-key="post-ad-1">
          <span>贊助</span>
          <h2><a href="/f/tech_job/p/256789002">限時優惠課程廣告</a></h2>
        </article>
      </main>
    `);
    await page.addScriptTag({ path: extractorPath });
    const forumItems = await page.evaluate(() => {
      const api = (window as unknown as {
        NotesFeedExtractors: {
          extractDcardPosts: (d: Document, u?: string) => unknown[];
          isCloudflareChallengeDocument: (d: Document) => boolean;
        };
      }).NotesFeedExtractors;
      return {
        isChallenge: api.isCloudflareChallengeDocument(document),
        items: api.extractDcardPosts(document, 'https://www.dcard.tw/f/tech_job'),
      };
    });
    expect(forumItems.isChallenge).toBe(false);
    expect(forumItems.items).toHaveLength(1);
    expect(forumItems.items[0]).toMatchObject({
      externalId: 'dcard:256789001',
      platform: 'dcard',
      dcardForum: 'tech_job',
      dcardForumName: '科技業',
      author: '國立臺灣大學',
      title: `2026 外商軟體面試經驗分享 ${stamp}`,
      url: 'https://www.dcard.tw/f/tech_job/p/256789001',
      dcardLikeCount: 342,
      dcardCommentCount: 89,
      images: ['https://megapx-assets.dcard.tw/images/demo-cover.jpg'],
    });

    await page.setContent(`
      <main>
        <article data-key="post-bg-other">
          <h2><a href="/f/tech_job/p/999999999">背景列表文章不該被誤抓</a></h2>
        </article>
      </main>
      <div role="dialog">
        <article>
          <header>
            <a href="/f/tech_job">科技業</a>
            <span data-key="post-author">國立臺灣大學</span>
          </header>
          <h1>#請益 2026 外商軟體面試經驗分享 ${stamp}</h1>
          <div data-key="post-content">
            <div><div>完整記錄每一關的演算法與系統設計流程。</div></div>
            <button type="button"><img src="https://megapx-assets.dcard.tw/images/inline-diagram.jpg" width="600" height="400" /></button>
            <p>最後附上薪資談判重點。</p>
          </div>
          <footer>
            <button aria-label="心情"><span>350</span></button>
            <button aria-label="留言"><span>91</span></button>
          </footer>
        </article>
        <section aria-label="留言">
          <div id="comment-1">
            <header><strong data-key="comment-author">國立清華大學</strong><span>B1</span><time datetime="2026-12-19T09:15:00Z">2026-12-19</time></header>
            <p data-key="comment-content">${'超實用推整理！'.repeat(55)}我也認同 B5 的看法</p>
            <img src="https://megapx-assets.dcard.tw/images/reply-meme.jpg" width="320" height="240" />
            <button aria-label="讚"><span>28</span></button>
            <div data-floor="1-1">
              <header><strong data-key="comment-author">陽明交大</strong><span>B1-1</span></header>
              <p data-key="comment-content">子留言回覆<br>第二行</p>
            </div>
          </div>
          <div id="comment-2">
            <header><strong data-key="comment-author">國立臺灣大學 原PO</strong><span>B2</span></header>
            <p data-key="comment-content">謝謝大家，有問題歡迎問！</p>
            <button aria-label="讚"><span>15</span></button>
          </div>
          <div id="comment-5">
            <header><strong data-key="comment-author">成功大學</strong><span>B5</span></header>
            <p data-key="comment-content">真正的 B5 留言不可被 B1 搶樓！</p>
            <button aria-label="讚"><span>9</span></button>
          </div>
        </section>
      </div>
    `);
    await page.addScriptTag({ path: extractorPath });
    const articleItems = await page.evaluate(() => {
      const api = (window as unknown as {
        NotesFeedExtractors: { extractDcardPosts: (d: Document, u?: string, skip?: Set<string>) => unknown[] };
      }).NotesFeedExtractors;
      // Pass skipIds containing this post's externalId -> single article page must STILL extract for excerpt/comment upgrades!
      return api.extractDcardPosts(document, 'https://www.dcard.tw/f/tech_job/p/256789001', new Set(['dcard:256789001']));
    });
    expect(articleItems).toHaveLength(1);
    expect(articleItems[0]).toMatchObject({
      externalId: 'dcard:256789001',
      title: `#請益 2026 外商軟體面試經驗分享 ${stamp}`,
      text: '完整記錄每一關的演算法與系統設計流程。\n\nhttps://megapx-assets.dcard.tw/images/inline-diagram.jpg\n\n最後附上薪資談判重點。',
      dcardLikeCount: 350,
      dcardCommentCount: 91,
    });
    const extractedComments = (articleItems[0] as {
      dcardComments: {
        floor: number;
        content: string;
        likeCount?: number;
        isHost?: boolean;
        createdAt?: number;
        subComments?: { subFloor: number; author: string; content: string }[];
      }[];
    }).dcardComments;
    expect(extractedComments).toHaveLength(3);
    expect(extractedComments[0].subComments).toEqual([
      { subFloor: 1, author: '陽明交大', content: '子留言回覆\n第二行' },
    ]);
    // Long comment + image URL MUST keep the full intact image URL without mid-URL truncation!
    expect(extractedComments[0].content.endsWith('https://megapx-assets.dcard.tw/images/reply-meme.jpg')).toBe(true);
    expect(extractedComments[0].content.length).toBeLessThanOrEqual(420);
    expect(extractedComments[0].createdAt).toBe(Date.parse('2026-12-19T09:15:00Z'));
    expect(extractedComments[1]).toMatchObject({ floor: 2, isHost: true, likeCount: 15 });
    expect(extractedComments[2]).toMatchObject({ floor: 5, likeCount: 9 });

    // Also verify styled-components article (NO [data-key="post-content"], 0 comments, skipIds set) ignores non-<p> metadata divs!
    await page.setContent(`
      <article>
        <header><a href="/f/tech_job">科技業</a></header>
        <h1>無留言文章升級測試</h1>
        <div class="meta-pills"><span>雜訊標籤不該被抓進正文</span></div>
        <p>這才是真正的文章正文。</p>
      </article>
    `);
    await page.addScriptTag({ path: extractorPath });
    const zeroCommentArticle = await page.evaluate(() => {
      const api = (window as unknown as {
        NotesFeedExtractors: { extractDcardPosts: (d: Document, u?: string, skip?: Set<string>) => unknown[] };
      }).NotesFeedExtractors;
      return api.extractDcardPosts(document, 'https://www.dcard.tw/f/tech_job/p/256789003', new Set(['dcard:256789003']));
    });
    expect(zeroCommentArticle).toHaveLength(1);
    expect(zeroCommentArticle[0]).toMatchObject({
      externalId: 'dcard:256789003',
      text: '這才是真正的文章正文。',
    });

    // 1d. Styled-components real-world Dcard DOM (no <header>, no <footer>, no data-key): extracts school, nickname, and [likes, comments, saved] counts.
    await page.setContent(`
      <div class="sc-list">
        <article class="sc-card-1">
          <div class="sc-meta"><span>科技業</span><span>·</span><span>國立臺灣大學</span><span>資訊工程學系</span><span>·</span><span>2小時前</span></div>
          <h2><a href="/f/tech_job/p/256789004">styled-components 校系作者測試</a></h2>
          <div><p>測試沒有 header 與 data-key 時也能抓取真實作者與收藏數。</p></div>
          <div class="sc-stats">
            <button type="button"><svg></svg><span>188</span></button>
            <button type="button"><svg></svg><span>36</span></button>
            <button type="button"><svg></svg><span>74</span></button>
          </div>
        </article>
        <article class="sc-card-2">
          <div class="sc-meta"><span>科技業</span><span>·</span><a href="/@ming_dev">工程師小明</a><span>·</span><span>1小時前</span></div>
          <h2><a href="/f/tech_job/p/256789005">卡稱作者測試</a></h2>
          <div><p>卡稱身分應保留暱稱而非匿名。</p></div>
          <div class="sc-stats">
            <span aria-label="心情 52">52</span>
            <span aria-label="留言 9">9</span>
            <span aria-label="收藏 21">21</span>
          </div>
        </article>
        <article class="sc-card-3">
          <div class="sc-meta"><span>考試</span><span>·</span><span>匿名</span><span>·</span><span>30分鐘前</span></div>
          <h2><a href="/p/256789006">熱門頁未知看板匿名測試</a></h2>
          <div><p>內文提到 <a href="/@someone_else">@someone_else</a> 不應該搶走作者。</p></div>
          <div class="sc-stats">
            <button type="button"><svg></svg>77</button>
            <button type="button"><svg></svg>12</button>
            <button type="button"><svg></svg>19</button>
          </div>
        </article>
        <article class="sc-card-4"><div>
          <div><picture></picture></div>
          <div>
            <div><span>成為 工程師 的第一篇內容</span><span>工程師</span><span><a href="/f/talk/p/256789007"><time datetime="2026-12-29T11:43:16.130Z">42m</time></a></span></div>
            <div><h2><span>剛發的文，讚是零</span></h2></div>
            <div><button type="button"><svg></svg></button></div>
            <div><div>
              <div><button type="button"><div><svg></svg><svg></svg></div><div></div></button></div>
              <button type="button"><div><svg></svg></div><div>14</div></button>
              <button type="button"><div><svg></svg></div><div></div></button>
              <button type="button"><div><svg></svg></div><div></div></button>
              <button type="button"><div><svg></svg></div><div>1</div></button>
            </div></div>
          </div>
        </div></article>
        <article class="sc-card-persona"><div>
          <div><a href="/@k_1111"><div aria-label="1111">K</div></a></div>
          <div>
            <div><span><a href="/@k_1111">1111</a></span><span><a href="/f/talk/p/256789008"><time datetime="2026-12-29T11:43:16.130Z">1h</time></a></span></div>
            <div><h2><span>卡稱的文 1111</span></h2></div>
            <div><div>
              <div><button type="button"><div><svg></svg></div><div>2</div></button></div>
              <button type="button"><div><svg></svg></div><div></div></button>
              <button type="button"><div><svg></svg></div><div></div></button>
            </div></div>
          </div>
        </div></article>
        <article class="sc-card-persona"><div>
          <div><a href="/@danneil"><picture></picture></a></div>
          <div>
            <div><span><a href="/@danneil">慢熟男</a></span><span><a href="/f/talk/p/256789009"><time datetime="2026-12-29T11:43:16.130Z">1h</time></a></span></div>
            <div><h2><span>卡稱的文 慢熟男</span></h2></div>
            <div><div>
              <div><button type="button"><div><svg></svg></div><div></div></button></div>
              <button type="button"><div><svg></svg></div><div>3</div></button>
              <button type="button"><div><svg></svg></div><div></div></button>
            </div></div>
          </div>
        </div></article>
      </div>
    `);
    await page.addScriptTag({ path: extractorPath });
    const styledItems = await page.evaluate(() => {
      const api = (window as unknown as {
        NotesFeedExtractors: { extractDcardPosts: (d: Document, u?: string) => unknown[] };
      }).NotesFeedExtractors;
      return api.extractDcardPosts(document, 'https://www.dcard.tw/f');
    });
    expect(styledItems).toHaveLength(6);
    expect(styledItems[0]).toMatchObject({
      externalId: 'dcard:256789004',
      author: '國立臺灣大學 資訊工程學系',
      dcardLikeCount: 188,
      dcardCommentCount: 36,
      dcardCollectionCount: 74,
    });
    expect(styledItems[1]).toMatchObject({
      externalId: 'dcard:256789005',
      author: '工程師小明',
      dcardLikeCount: 52,
      dcardCommentCount: 9,
      dcardCollectionCount: 21,
    });
    expect(styledItems[2]).toMatchObject({
      externalId: 'dcard:256789006',
      author: '匿名',
      dcardLikeCount: 77,
      dcardCommentCount: 12,
      dcardCollectionCount: 19,
    });
    // Dcard's badge for a first post as an engineer isn't part of the name.
    // Written "42m" ago isn't 42 million likes, and a blank count, a zero, doesn't move the next one into its place.
    expect(styledItems[3]).toMatchObject({ externalId: 'dcard:256789007', author: '工程師', dcardCommentCount: 14 });
    expect(styledItems[3]).not.toHaveProperty('dcardLikeCount');
    expect(styledItems[3]).not.toHaveProperty('dcardCollectionCount');
    // Someone named "1111" has neither 1,111 likes nor the letter in their picture for a name; nor is a name their account.
    expect(styledItems[4]).toMatchObject({ externalId: 'dcard:256789008', author: '1111', dcardLikeCount: 2 });
    expect(styledItems[4]).not.toHaveProperty('dcardCommentCount');
    expect(styledItems[5]).toMatchObject({ externalId: 'dcard:256789009', author: '慢熟男', dcardCommentCount: 3 });
    expect(styledItems[5]).not.toHaveProperty('dcardLikeCount');

    // 2. Create a Dcard Feed Space through + New space -> From a feed source -> Dcard 低卡!
    await signInDemo(page);
    await page.goto('/vaults/new?kind=feed');
    await page.getByRole('radio', { name: /Dcard 低卡/ }).click();
    await page.getByRole('group', { name: 'Popular Dcard forums' }).getByRole('button', { name: /科技業/ }).click();
    await expect(page.getByLabel('Space name')).toHaveValue('Dcard 科技業');
    await page.getByRole('group', { name: 'Popular Dcard forums' }).getByRole('button', { name: /股票/ }).click();
    await expect(page.getByLabel('Space name')).toHaveValue('Dcard');
    // Verify typing an RSSHub URL switches the submit button label from token mode to sync mode, then clear it back.
    const rsshubInput = page.getByLabel('Optional self-hosted RSSHub Dcard URL');
    await rsshubInput.fill('https://rsshub.example/dcard/forum/tech_job/popular');
    await expect(page.getByRole('button', { name: 'Create space & sync' })).toBeVisible();
    await rsshubInput.fill('');
    await expect(page.getByRole('button', { name: 'Create space & get token' })).toBeVisible();
    await page.getByLabel('Space name').fill(spaceName);
    await page.getByRole('button', { name: 'Create space & get token' }).click();

    const bridgeRegion = page.getByRole('region', { name: 'Feed bridge created' });
    await expect(bridgeRegion).toBeVisible({ timeout: 15_000 });
    const token = (await bridgeRegion.getByTestId('new-space-bridge-token').textContent())?.trim() ?? '';
    expect(token.length).toBeGreaterThan(16);
    await expect(bridgeRegion.getByRole('link', { name: /Dcard 科技業/ })).toHaveAttribute('href', 'https://www.dcard.tw/f/tech_job');
    await expect(bridgeRegion.getByRole('link', { name: /Dcard 股票/ })).toHaveAttribute('href', 'https://www.dcard.tw/f/stock');

    await bridgeRegion.getByRole('button', { name: new RegExp(`Open “${spaceName}”`) }).click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(spaceName, { timeout: 15_000 });
    vaultId = new URL(page.url()).searchParams.get('vault') ?? '';
    expect(vaultId.length).toBeGreaterThan(8);

    // 3. Push two Dcard posts (科技業 with [心得] verbatim title, gender icon, native #topics, quoted post, CDN-variant image,
    //    YouTube embed, OP-pinned + popular + multiline + Threads-style nested subcomments + same-school identity guard) via /api/feeds/push.
    const techTitle = `[心得] 2026 外商軟體面試經驗分享 ${stamp}`;
    const stockTitle = `台積電法說會後持股分享 ${stamp}`;
    await page.evaluate(
      async ({ tok, tTitle, sTitle, s }) => {
        const res = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [
              {
                externalId: `dcard:tech_job:256789101${s}`,
                platform: 'dcard',
                dcardForum: 'tech_job',
                author: '國立臺灣大學',
                dcardAuthorGender: 'M',
                dcardTopics: ['外商面試', '系統設計', '軟體工程師'],
                dcardQuotedPosts: [
                  {
                    postId: '256789102',
                    url: 'https://www.dcard.tw/f/stock/p/256789102',
                    title: sTitle,
                    excerpt: '長期持有台積電與 0050 的心得。',
                    forum: 'stock',
                    forumName: '股票',
                    author: '匿名',
                    gender: 'F',
                    likeCount: 1250,
                    commentCount: 210,
                  },
                ],
                title: tTitle,
                text: '分享面試準備清單與系統設計重點。\n\nhttps://megapx-assets.dcard.tw/images/11111111-aaaa-4bbb-8ccc-222222222222/orig.jpeg\n\n這篇前情提要一定要看：\nhttps://www.dcard.tw/f/stock/p/256789102\n\n推薦參考影片：\nhttps://youtu.be/dQw4w9WgXcQ?t=42\n\n附上面試心得。',
                url: 'https://www.dcard.tw/f/tech_job/p/256789101',
                // Deliberately push a different CDN variant (/640.jpeg) of the same image UUID to verify zero end-of-post duplication!
                images: ['https://megapx-assets.dcard.tw/images/11111111-aaaa-4bbb-8ccc-222222222222/640.jpeg'],
                publishedAt: Date.now() - 180_000,
                dcardLikeCount: 342,
                dcardCommentCount: 89,
                dcardCollectionCount: 85,
                dcardImpressions: 200_000,
                dcardImpressionLabel: '20萬+次曝光',
                dcardComments: [
                  {
                    floor: 1,
                    author: '國立臺灣大學',
                    gender: 'M',
                    content: '超實用，推整理！\n第二行也幫推\nhttps://megapx-assets.dcard.tw/images/reply-meme.jpg',
                    likeCount: 4,
                    createdAt: Date.parse('2026-12-19T09:15:00Z'),
                    subCommentCount: 3,
                    subComments: [
                      { subFloor: 1, author: '清大工程師', authorKey: 'persona:nthu_dev', gender: 'M', avatar: 'https://megapx-assets.dcard.tw/images/persona-avatar.jpg', content: '這段超關鍵！', likeCount: 6 },
                      { subFloor: 2, author: '國立臺灣大學', gender: 'F', content: '同意原樓主\n另外也推影片 https://www.youtube.com/watch?v=9bZkp7q19f0', likeCount: 2 },
                      { subFloor: 3, author: '國立臺灣大學', isHost: true, gender: 'M', content: '謝謝大家支持～', likeCount: 9 },
                    ],
                  },
                  {
                    floor: 2,
                    author: '清大工程師',
                    authorKey: 'persona:nthu_dev',
                    gender: 'M',
                    avatar: 'https://megapx-assets.dcard.tw/images/persona-avatar.jpg',
                    content: '這篇乾貨滿滿，收藏起來慢慢看！',
                    likeCount: 28,
                    isPopular: true,
                    createdAt: Date.parse('2026-12-19T09:20:00Z'),
                  },
                  {
                    floor: 3,
                    author: '國立臺灣大學',
                    gender: 'F',
                    content: '請問英文面試會很難嗎？',
                    likeCount: 2,
                  },
                  {
                    floor: 4,
                    author: '國立臺灣大學',
                    gender: 'M',
                    content: '原PO置頂補充：\n二面考了分散式快取與限流',
                    isHost: true,
                    isPinned: true,
                    likeCount: 15,
                  },
                ],
              },
              {
                externalId: `dcard:stock:256789102${s}`,
                platform: 'dcard',
                dcardForum: 'stock',
                author: '匿名',
                dcardAuthorGender: 'F',
                dcardTopics: ['外商面試', '台積電'],
                dcardImpressions: 1_200_000,
                dcardImpressionLabel: '120萬+次曝光',
                title: sTitle,
                text: '長期持有台積電與 0050 的心得。',
                url: 'https://www.dcard.tw/f/stock/p/256789102',
                publishedAt: Date.now() - 60_000,
                dcardLikeCount: 1250,
                dcardCommentCount: 210,
              },
            ],
          }),
        });
        if (!res.ok) throw new Error(`dcard push failed: ${res.status}`);
      },
      { tok: token, tTitle: techTitle, sTitle: stockTitle, s: stamp },
    );

    // Mock AI Dcard comment summary route so E2E verifies the full UI flow without remote Workers AI.
    await page.route('**/api/feeds/dcard/comments/summarize', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          summary: '網友普遍肯定面試整理很詳細，原PO也補充了二面考題。',
          highlights: ['B2 推面試準備清單', '原PO B4 置頂補充系統設計快取考題'],
          contrarian: '',
          commentCount: 4,
          usage: { used: 1, limit: 100, remaining: 99, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
        }),
      });
    });

    // 4. Reload Dcard Feed Space -> verify For You default, neutral outline likes BEFORE comments, gender avatars,
    //    verbatim [心得] title (no subgroup stripping), anonymous mute guard, full Post View (no duplicate bottom image,
    //    YouTube embeds, native #topics, embedded quoted post, engagement stats BELOW body, OP-pinned -> Popular -> All
    //    comment order, multiline comments, Threads-style subcomments, and same-school identity guard).
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('button', { name: 'Feed view' })).toContainText('For You', { timeout: 15_000 });
    await expect(page.locator('.newsroom-card')).toHaveCount(2, { timeout: 15_000 });

    // Verify anonymous Dcard post does NOT offer "Hide posts from 匿名", uses interactive outline Like button (not yellow heat!), shows F gender icon & 120萬+ purple viral impressions!
    const stockCard = page.locator('.newsroom-card', { hasText: stockTitle });
    await expect(stockCard.getByRole('button', { name: 'Like (1.3k)' })).toBeVisible();
    await expect(stockCard.locator('.bubble__feed-heat')).toHaveCount(0);
    await expect(stockCard.locator('.feed-post__avatar[data-gender="F"]')).toHaveCount(1);
    await expect(stockCard.locator('.dcard-impressions--viral')).toContainText('120萬+');
    await stockCard.getByRole('button', { name: 'Post actions' }).click();
    const anonMenu = page.getByRole('menu', { name: 'Feed post' });
    await expect(anonMenu).toBeVisible();
    await expect(anonMenu.getByRole('menuitem', { name: /Hide posts from/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(anonMenu).toHaveCount(0);

    // Verify tech_job card preserves `[心得]` verbatim in title (NOT stripped as subgroup!), shows M gender avatar,
    // shows 20萬+ impressions, and places Like button BEFORE Comments button!
    const techCard = page.locator('.newsroom-card', { hasText: techTitle });
    await expect(techCard).toBeVisible();
    await expect(techCard.locator('.feed-post__avatar[data-gender="M"]')).toHaveCount(1);
    await expect(techCard.getByRole('button', { name: 'Like (342)' })).toBeVisible();
    await expect(techCard.getByLabel('Impressions 20萬+次曝光')).toContainText('20萬+');
    await expect(techCard).not.toContainText('https://megapx-assets.dcard.tw');
    const likesBox = await techCard.getByRole('button', { name: 'Like (342)' }).boundingBox();
    const commentsBox = await techCard.getByRole('button', { name: 'Comments (89)' }).boundingBox();
    expect(likesBox && commentsBox && likesBox.x < commentsBox.x).toBe(true);

    await techCard.getByRole('button', { name: 'Post actions' }).click();
    const namedMenu = page.getByRole('menu', { name: 'Feed post' });
    await expect(namedMenu).toBeVisible();
    await expect(namedMenu.getByRole('menuitem', { name: 'Hide posts from 國立臺灣大學' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(namedMenu).toHaveCount(0);

    // Click 科技業 board breadcrumb directly -> filters cleanly!
    await techCard.getByRole('button', { name: '科技業', exact: true }).click();
    await expect(page.locator('.newsroom-card')).toHaveCount(1);
    await expect(page.locator('.newsroom-card').first()).toContainText(techTitle);

    // Click Comments button on the Dcard card -> opens full-page Post View!
    await page.locator('.newsroom-card').first().getByRole('button', { name: 'Comments (89)' }).click();
    const postPage = page.locator('.feed-post-page');
    await expect(postPage).toBeVisible({ timeout: 10_000 });

    // Inline photo renders ONCE (CDN variant /640.jpeg in feed.images is deduplicated against inline /orig.jpeg!)
    await expect(postPage.locator('.feed-inline-img__img')).toHaveCount(1);
    await expect(postPage.locator('.bubble__feed-img')).toHaveCount(0);

    // YouTube link in post body embeds cleanly as click-to-play facade!
    await expect(postPage.locator('.note-sheet__page .feed-yt[data-youtube-id="dQw4w9WgXcQ"]')).toHaveCount(1);

    // Referenced Dcard post placed inline by OP renders INLINE inside the prose (between paragraphs) and NOT duplicated at the end!
    const inlineQuote = postPage.locator('.note-sheet__page .dcard-quoted-post--inline[data-quoted-post-id="256789102"]');
    await expect(inlineQuote).toHaveCount(1);
    await expect(inlineQuote).toContainText(stockTitle);
    await expect(postPage.locator('.dcard-quoted-list')).toHaveCount(0);
    const quoteInlineOrderOk = await postPage.evaluate((el) => {
      const prose = el.querySelector('.feed-reader-prose');
      if (!prose) return false;
      const quote = prose.querySelector('.dcard-quoted-post--inline[data-quoted-post-id="256789102"]');
      const ps = [...prose.querySelectorAll('p')];
      const beforeP = ps.find((p) => p.textContent?.includes('這篇前情提要一定要看'));
      const afterP = ps.find((p) => p.textContent?.includes('附上面試心得'));
      if (!quote || !beforeP || !afterP) return false;
      const qr = quote.getBoundingClientRect();
      const br = beforeP.getBoundingClientRect();
      const ar = afterP.getBoundingClientRect();
      return br.bottom <= qr.top + 4 && qr.bottom <= ar.top + 4;
    });
    expect(quoteInlineOrderOk).toBe(true);

    // Native Dcard #topics render in Post tags bar inside the post.
    const topicsBar = postPage.getByLabel('Post tags');
    await expect(topicsBar).toContainText('#外商面試');
    await expect(topicsBar).toContainText('#系統設計');

    // Post engagement stats sit BELOW the post body (NOT on top of the post!) and show 20萬+次曝光
    const engagementBelowBody = await postPage.evaluate((el) => {
      const bodyRect = el.querySelector('.note-sheet__page')?.getBoundingClientRect();
      const statsRect = el.querySelector('[aria-label="Post engagement"]')?.getBoundingClientRect();
      return !!bodyRect && !!statsRect && statsRect.top >= bodyRect.bottom - 4;
    });
    expect(engagementBelowBody).toBe(true);
    await expect(postPage.getByLabel('Post engagement')).toContainText('85');
    await expect(postPage.getByLabel('Post engagement')).toContainText('342');
    await expect(postPage.getByLabel('Post engagement')).toContainText('20萬+次曝光');

    // Custom persona avatar renders on B2 & B1-1!
    await expect(postPage.locator('.feed-comment[data-floor="2"] .feed-avatar__img')).toHaveCount(1);

    // Verify Dcard default comment order: B4 (Pinned by OP) FIRST -> B2 (Popular) SECOND -> B1 & B3 (All comments), deduplicated!
    const commentsSection = postPage.getByRole('region', { name: 'Comments' });
    await expect(commentsSection).toBeVisible();
    await expect(commentsSection.locator('.feed-comment')).toHaveCount(4);
    const orderedFloors = await commentsSection.locator('.feed-comment').evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-floor')),
    );
    expect(orderedFloors).toEqual(['4', '2', '1', '3']);
    await expect(commentsSection).toContainText('Pinned by OP');
    await expect(commentsSection).toContainText('Popular comments');
    await expect(commentsSection).toContainText('All comments');

    // Verify preserved line breaks in multiline comment B1
    const b1BodyText = await commentsSection.locator('.feed-comment[data-floor="1"] > .feed-comment__main > .feed-comment__body').textContent();
    expect(b1BodyText).toContain('超實用，推整理！\n第二行也幫推');
    await expect(commentsSection.locator('.feed-comment__thumb')).toHaveCount(1);

    // Verify Threads-style nested subcomments (B1-1, B1-2 shown + "View 1 more reply" button reveals B1-3) + YouTube embed inside subcomment!
    const b1Replies = commentsSection.locator('.feed-comment[data-floor="1"] .feed-comment__replies');
    await expect(b1Replies.locator('.feed-subcomment')).toHaveCount(2);
    await expect(b1Replies.locator('.feed-yt[data-youtube-id="9bZkp7q19f0"]')).toHaveCount(1);
    await b1Replies.getByRole('button', { name: 'View 1 more reply' }).click();
    await expect(b1Replies.locator('.feed-subcomment')).toHaveCount(3);
    await expect(b1Replies).toContainText('B1-3');

    // Verify unique commenter identity guard:
    // Same-school commenters (B1, B1-2, & B3 all `國立臺灣大學`, non-OP) are STATIC non-clickable text (NOT buttons!).
    await expect(commentsSection.locator('.feed-comment[data-floor="1"] > .feed-comment__main > header .feed-comment__author--static')).toHaveText('國立臺灣大學');
    await expect(commentsSection.locator('.feed-subcomment[data-subfloor="1-2"] .feed-comment__author--static')).toHaveText('國立臺灣大學');
    await expect(commentsSection.locator('.feed-comment[data-floor="3"] > .feed-comment__main > header .feed-comment__author--static')).toHaveText('國立臺灣大學');

    // Custom nickname (`清大工程師`, authorKey: `persona:nthu_dev`) IS clickable and highlights BOTH top-level B2 AND subcomment B1-1 with zero layout shift!
    const nthuBtn = commentsSection.locator('.feed-comment[data-floor="2"]').getByRole('button', { name: '清大工程師', exact: true });
    const dcardGapBefore = await commentsSection.evaluate((el) => {
      const head = el.querySelector('.feed-comments__head')!.getBoundingClientRect();
      const list = el.querySelector('.feed-comments__list')!.getBoundingClientRect();
      return list.top - head.top;
    });
    await nthuBtn.click();
    await expect(commentsSection.locator('.feed-comments__active-filter')).toHaveCount(0);
    await expect(commentsSection.locator('.feed-comment--highlighted')).toHaveCount(1);
    await expect(commentsSection.locator('.feed-subcomment--highlighted')).toHaveCount(1);
    const dcardGapAfter = await commentsSection.evaluate((el) => {
      const head = el.querySelector('.feed-comments__head')!.getBoundingClientRect();
      const list = el.querySelector('.feed-comments__list')!.getBoundingClientRect();
      return list.top - head.top;
    });
    expect(Math.abs(dcardGapAfter - dcardGapBefore)).toBeLessThanOrEqual(1);
    await nthuBtn.click();
    await expect(commentsSection.locator('.feed-comment--highlighted')).toHaveCount(0);
    await expect(commentsSection.locator('.feed-subcomment--highlighted')).toHaveCount(0);

    await commentsSection.getByRole('button', { name: 'Summarize' }).click();
    await expect(commentsSection.getByRole('region', { name: 'AI comment summary' })).toContainText('原PO也補充了二面考題');
    await expect(commentsSection.getByRole('region', { name: 'AI comment summary' })).toContainText('AI 1/100');

    // Clicking a native Dcard #tag inside the post navigates to the Feeds page filtered by `#外商面試` (like board/subgroup),
    // showing the removable `#外商面試 ×` chip, matching Space posts, and the inline "More on Dcard #外商面試" section (no modal!).
    await topicsBar.getByRole('button', { name: '#外商面試' }).click();
    await expect(postPage).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Clear tag filter: #外商面試' })).toBeVisible();
    await expect(page.locator('.newsroom-card')).toHaveCount(2);
    await expect(page.getByRole('region', { name: 'More from Dcard #外商面試' })).toBeVisible();
    await assertLayoutInvariants(page, 'Dcard Space #topic Filter Light');

    // Clear the #tag filter chip -> back to full Space view (source filter was already cleared when jumping to #tag from post).
    await page.getByRole('button', { name: 'Clear tag filter: #外商面試' }).click();
    await expect(page.getByRole('button', { name: 'Clear tag filter: #外商面試' })).toHaveCount(0);
    await expect(page.locator('.newsroom-card')).toHaveCount(2);
    // Clicking a #tag pill directly on a feed card in the Feeds page also toggles the #tag filter chip cleanly!
    await page.locator('.newsroom-card', { hasText: techTitle }).getByRole('button', { name: '#系統設計' }).click();
    await expect(page.getByRole('button', { name: 'Clear tag filter: #系統設計' })).toBeVisible();
    await expect(page.locator('.newsroom-card')).toHaveCount(1);
    await expect(page.locator('.newsroom-card').first()).toContainText(techTitle);
    await page.getByRole('button', { name: 'Clear tag filter: #系統設計' }).click();
    await expect(page.locator('.newsroom-card')).toHaveCount(2);

    await expect(page.locator('.newsroom-card', { hasText: techTitle }).locator('.feed-read-mark')).toBeVisible();
    await expect(page.locator('.scroll-jump-float').getByRole('button', { name: 'Refresh feed' })).toBeVisible();
    await page.locator('.scroll-jump-float').getByRole('button', { name: 'Refresh feed' }).click();
    await expect(page.locator('.newsroom-card')).toHaveCount(1, { timeout: 10_000 });
    await expect(page.locator('.newsroom-card').first()).toContainText(stockTitle);

    // Read stockTitle SECOND (after techTitle, which has higher Rank score ★128) so:
    // - Read time (default) puts stockTitle FIRST, techTitle SECOND
    // - Switching to Rank genuinely REVERSES order (techTitle FIRST, stockTitle SECOND)!
    await page.locator('.newsroom-card', { hasText: stockTitle }).getByRole('button', { name: stockTitle, exact: true }).click();
    await expect(page.locator('.feed-post-page')).toBeVisible({ timeout: 10_000 });
    await page.locator('.feed-post-page').getByRole('button', { name: 'Back' }).click();
    await expect(page.locator('.feed-post-page')).toHaveCount(0);

    await pickMenu(page, /^Read status/, /^Read\b/);
    await expect(page.locator('.newsroom-card')).toHaveCount(2);
    await expect(page.getByRole('button', { name: /^Sort read posts/ })).toContainText('Read time');
    await expect(page.locator('.newsroom-card').nth(0)).toContainText(stockTitle);
    await expect(page.locator('.newsroom-card').nth(1)).toContainText(techTitle);

    // Switching Sort read posts to Rank genuinely flips card order (higher-ranked techTitle FIRST, stockTitle SECOND)!
    await pickMenu(page, /^Sort read posts/, 'Rank');
    await expect(page.getByRole('button', { name: /^Sort read posts/ })).toContainText('Rank');
    await expect(page.locator('.newsroom-card').nth(0)).toContainText(techTitle);
    await expect(page.locator('.newsroom-card').nth(1)).toContainText(stockTitle);

    // Switch back to Read time -> flips back to stockTitle FIRST!
    await pickMenu(page, /^Sort read posts/, 'Read time');
    await expect(page.locator('.newsroom-card').nth(0)).toContainText(stockTitle);
    await expect(page.locator('.newsroom-card').nth(1)).toContainText(techTitle);

    // Rapid re-open of techTitle bumps techTitle to FIRST under Read time, and Latest (`stream`) mode matches with zero console errors!
    await page.locator('.newsroom-card', { hasText: techTitle }).getByRole('button', { name: techTitle, exact: true }).click();
    await expect(page.locator('.feed-post-page')).toBeVisible({ timeout: 10_000 });
    await page.locator('.feed-post-page').getByRole('button', { name: 'Back' }).click();
    await expect(page.locator('.feed-post-page')).toHaveCount(0);
    await expect(page.locator('.newsroom-card').nth(0)).toContainText(techTitle);
    await expect(page.locator('.newsroom-card').nth(1)).toContainText(stockTitle);

    await pickMenu(page, /^Feed view/, 'Latest');
    await expect(page.locator('.bubble--feed').nth(0)).toContainText(techTitle);
    await expect(page.locator('.bubble--feed').nth(1)).toContainText(stockTitle);
    await pickMenu(page, /^Feed view/, 'For You');

    await pickMenu(page, /^Read status/, 'All posts');
    await expect(page.getByRole('button', { name: /^Sort read posts/ })).toHaveCount(0);
    await expect(page.locator('.newsroom-card')).toHaveCount(2);

    // Layout invariants across Desktop Light, Desktop Dark, 768px seam, and 390px Mobile Dark.
    await assertLayoutInvariants(page, 'Dcard Space Desktop Light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'Dcard Space Desktop Dark', { expectDark: true });
    await page.setViewportSize({ width: 768, height: 900 });
    await assertLayoutInvariants(page, 'Dcard Space 768px Seam Dark', { expectDark: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await assertLayoutInvariants(page, 'Dcard Space Mobile 390px Dark', { expectDark: true });

    // 5. Verify grouped Space Settings Hub (`/vault/:id` -> `Sources & sync`), zero-copy-paste extension pairing,
    //    app-managed Dcard boards/schedule pushing `SYNC_DCARD_CONFIG`, background board sync, click-to-sync on post open,
    //    `Refetch & update posts` (`SYNC_DCARD_POSTS_BATCH`), and `Clear feed posts` (`keepPinned: true`)!
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/vault/${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('main').getByRole('link', { name: /Sources & sync/ })).toBeVisible({ timeout: 15_000 });
    await assertLayoutInvariants(page, 'Dcard Grouped Space Settings Hub Desktop Dark', { expectDark: true });

    // Install a test double for `extension/notes-bridge.js` (v0.3.0) backed by real `/api/feeds/push` BEFORE entering Sources & sync!
    const bgPostTitle = `自動背景同步文章 ${stamp}`;
    await page.evaluate(
      ({ initialToken, titleText, stockTitleText }) => {
        const state = {
          token: '',
          initialToken,
          pushUrl: `${window.location.origin}/api/feeds/push`,
          vaultId: null as string | null,
          spaceName: null as string | null,
          boards: ['tech_job', 'stock'],
          postsPerBoard: 20,
          autoSyncMinutes: 0,
          failVerification: false,
          needsVerification: false,
          configuredCount: 0,
          configSyncCount: 0,
          boardSyncCount: 0,
          postSyncCount: 0,
          batchSyncCount: 0,
          lastConfigurePayload: null as Record<string, unknown> | null,
          lastConfigSyncPayload: null as Record<string, unknown> | null,
          lastBoardSyncPayload: null as Record<string, unknown> | null,
          lastPostSyncPayload: null as Record<string, unknown> | null,
          lastBatchSyncPayload: null as Record<string, unknown> | null,
        };
        (window as unknown as { __dcardExtMock: typeof state }).__dcardExtMock = state;
        window.addEventListener('message', (event) => {
          if (event.source !== window) return;
          const msg = event.data as Record<string, unknown> | null;
          if (!msg || msg.channel !== 'notes-feed-bridge' || msg.direction !== 'web-to-ext') return;
          const reply = (payload: Record<string, unknown>) => {
            window.postMessage(
              { channel: 'notes-feed-bridge', direction: 'ext-to-web', requestId: msg.requestId, ...payload },
              window.location.origin,
            );
          };
          if (msg.action === 'PING') {
            reply({
              ok: true,
              installed: true,
              version: '0.6.0',
              hasDcardToken: !!state.token,
              dcardVaultId: state.vaultId,
              dcardSpaceName: state.spaceName,
              dcardBoards: state.boards,
              postsPerBoard: state.postsPerBoard,
              autoSyncMinutes: state.autoSyncMinutes,
              lastSyncedAt: Date.now(),
              needsVerification: state.needsVerification,
            });
            return;
          }
          if (msg.action === 'CONFIGURE_DCARD') {
            const p = (msg.payload || {}) as {
              token?: string;
              pushUrl?: string;
              vaultId?: string;
              spaceName?: string;
              boards?: string[];
              postsPerBoard?: number;
              autoSyncMinutes?: number;
            };
            state.lastConfigurePayload = p as Record<string, unknown>;
            if (p.token) state.token = p.token;
            if (p.pushUrl) state.pushUrl = p.pushUrl;
            if (p.vaultId) state.vaultId = p.vaultId;
            if (p.spaceName) state.spaceName = p.spaceName;
            if (Array.isArray(p.boards) && p.boards.length) state.boards = p.boards;
            if (typeof p.postsPerBoard === 'number') state.postsPerBoard = p.postsPerBoard;
            if (typeof p.autoSyncMinutes === 'number') state.autoSyncMinutes = p.autoSyncMinutes;
            state.configuredCount++;
            reply({
              ok: true,
              configured: true,
              dcardVaultId: state.vaultId,
              dcardSpaceName: state.spaceName,
              dcardBoards: state.boards,
              postsPerBoard: state.postsPerBoard,
              autoSyncMinutes: state.autoSyncMinutes,
            });
            return;
          }
          if (msg.action === 'SYNC_DCARD_CONFIG') {
            const p = (msg.payload || {}) as {
              vaultId?: string;
              spaceName?: string;
              boards?: string[];
              postsPerBoard?: number;
              autoSyncMinutes?: number;
            };
            state.lastConfigSyncPayload = p as Record<string, unknown>;
            if (p.spaceName) state.spaceName = p.spaceName;
            if (Array.isArray(p.boards) && p.boards.length) state.boards = p.boards;
            if (typeof p.postsPerBoard === 'number') state.postsPerBoard = p.postsPerBoard;
            if (typeof p.autoSyncMinutes === 'number') state.autoSyncMinutes = p.autoSyncMinutes;
            state.configSyncCount++;
            reply({
              ok: true,
              configured: true,
              dcardVaultId: state.vaultId,
              dcardSpaceName: state.spaceName,
              dcardBoards: state.boards,
              postsPerBoard: state.postsPerBoard,
              autoSyncMinutes: state.autoSyncMinutes,
            });
            return;
          }
          if (msg.action === 'SYNC_DCARD_BOARDS') {
            state.lastBoardSyncPayload = (msg.payload || {}) as Record<string, unknown>;
            state.boardSyncCount++;
            if (state.failVerification) {
              state.needsVerification = true;
              reply({
                ok: false,
                needsVerification: true,
                error: 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.',
              });
              return;
            }
            state.needsVerification = false;
            void fetch(state.pushUrl, {
              method: 'POST',
              headers: { Authorization: `Bearer ${state.token || state.initialToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                items: [
                  {
                    externalId: 'dcard:256789903',
                    platform: 'dcard',
                    dcardForum: 'tech_job',
                    author: '匿名',
                    title: titleText,
                    text: '列表摘要預覽…',
                    url: 'https://www.dcard.tw/f/tech_job/p/256789903',
                    publishedAt: Date.now() - 10_000,
                    dcardLikeCount: 44,
                    dcardCommentCount: 5,
                  },
                ],
              }),
            })
              .then((r) => r.json())
              .then((body: { imported?: number; updated?: number; skipped?: number }) => {
                reply({
                  ok: true,
                  boardsSynced: state.boards.length,
                  totalFound: 1,
                  imported: body.imported ?? 0,
                  updated: body.updated ?? 0,
                  skipped: body.skipped ?? 0,
                });
              })
              .catch((err: unknown) => reply({ ok: false, error: String(err) }));
            return;
          }
          if (msg.action === 'SYNC_DCARD_POST') {
            state.lastPostSyncPayload = (msg.payload || {}) as Record<string, unknown>;
            state.postSyncCount++;
            if (state.failVerification) {
              state.needsVerification = true;
              reply({
                ok: false,
                needsVerification: true,
                error: 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.',
              });
              return;
            }
            state.needsVerification = false;
            void fetch(state.pushUrl, {
              method: 'POST',
              headers: { Authorization: `Bearer ${state.token || state.initialToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                items: [
                  {
                    externalId: 'dcard:256789903',
                    platform: 'dcard',
                    dcardForum: 'tech_job',
                    author: '台積電 · 研發工程師',
                    title: titleText,
                    text: '列表摘要預覽…點開文章後由擴充套件自動在背景抓回完整全文、真實職場作者、收藏數與 B1 留言。',
                    url: 'https://www.dcard.tw/f/tech_job/p/256789903',
                    publishedAt: Date.now() - 10_000,
                    dcardLikeCount: 68,
                    dcardCommentCount: 7,
                    dcardCollectionCount: 92,
                    dcardComments: [
                      { floor: 1, author: '清華大學 資工系', content: '點擊自動同步太方便了！', likeCount: 11 },
                    ],
                  },
                ],
              }),
            })
              .then((r) => r.json())
              .then((body: { imported?: number; updated?: number; skipped?: number }) => {
                reply({
                  ok: true,
                  source: 'api',
                  imported: body.imported ?? 0,
                  updated: body.updated ?? 0,
                  skipped: body.skipped ?? 0,
                  author: '台積電 · 研發工程師',
                  commentCount: 1,
                  likeCount: 68,
                  collectionCount: 92,
                });
              })
              .catch((err: unknown) => reply({ ok: false, error: String(err) }));
            return;
          }
          if (msg.action === 'SYNC_DCARD_POSTS_BATCH') {
            state.lastBatchSyncPayload = (msg.payload || {}) as Record<string, unknown>;
            state.batchSyncCount++;
            void fetch(state.pushUrl, {
              method: 'POST',
              headers: { Authorization: `Bearer ${state.token || state.initialToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                items: [
                  {
                    externalId: 'dcard:256789902',
                    platform: 'dcard',
                    dcardForum: 'stock',
                    author: '證券分析師',
                    title: stockTitleText,
                    text: '更新後補回真實作者與收藏數！',
                    url: 'https://www.dcard.tw/f/stock/p/256789902',
                    publishedAt: Date.now() - 60_000,
                    dcardLikeCount: 1280,
                    dcardCommentCount: 245,
                    dcardCollectionCount: 55,
                  },
                ],
              }),
            })
              .then((r) => r.json())
              .then((body: { imported?: number; updated?: number; skipped?: number }) => {
                reply({
                  ok: true,
                  refreshed: 1,
                  imported: body.imported ?? 0,
                  updated: body.updated ?? 0,
                  skipped: body.skipped ?? 0,
                });
              })
              .catch((err: unknown) => reply({ ok: false, error: String(err) }));
          }
        });
      },
      { initialToken: token, titleText: bgPostTitle, stockTitleText: stockTitle },
    );

    // Enter Sources & sync via SPA so `FeedSourcesSection` detects the installed mock extension on mount!
    await page.getByRole('main').getByRole('link', { name: /Sources & sync/ }).click();
    await expect(page.getByRole('heading', { name: 'Feed sources' })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Dcard boards & extension' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Refetch & clear' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Connect Chrome Extension' })).toBeVisible({ timeout: 10_000 });

    // 1-click zero-copy-paste pairing for existing Dcard bridge (no token box shown!).
    await page.getByRole('button', { name: 'Connect Chrome Extension' }).click();
    await expect(page.getByText('Chrome extension connected', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('region', { name: 'Bridge token' })).toHaveCount(0);
    await expect.poll(async () => page.evaluate(() => (window as unknown as { __dcardExtMock: { configuredCount: number } }).__dcardExtMock.configuredCount)).toBe(1);
    const configurePayload = await page.evaluate(
      () => (window as unknown as { __dcardExtMock: { lastConfigurePayload: Record<string, unknown> } }).__dcardExtMock.lastConfigurePayload,
    );
    expect(configurePayload).toMatchObject({ vaultId, spaceName, boards: expect.arrayContaining(['tech_job']) });
    expect(String(configurePayload.pushUrl)).toMatch(/\/api\/feeds\/push$/);

    // Update app-managed Dcard boards, posts/board, and background auto-sync -> pushes SYNC_DCARD_CONFIG to extension!
    const managedBoards = page.getByRole('group', { name: 'Dcard boards to sync' });
    await managedBoards.getByRole('button', { name: /感情/ }).click();
    await page.getByLabel('Dcard posts per board').selectOption('30');
    await page.getByLabel('Dcard background auto-sync').selectOption('60');
    await page.getByRole('button', { name: 'Save Dcard settings' }).click();
    await expect.poll(async () => page.evaluate(() => (window as unknown as { __dcardExtMock: { configSyncCount: number } }).__dcardExtMock.configSyncCount)).toBeGreaterThanOrEqual(1);
    const configSyncPayload = await page.evaluate(
      () => (window as unknown as { __dcardExtMock: { lastConfigSyncPayload: Record<string, unknown> } }).__dcardExtMock.lastConfigSyncPayload,
    );
    expect(configSyncPayload).toMatchObject({
      vaultId,
      spaceName,
      boards: expect.arrayContaining(['tech_job', 'relationship']),
      postsPerBoard: 30,
      autoSyncMinutes: 60,
    });
    await assertLayoutInvariants(page, 'Dcard FeedSourcesSection Desktop Dark', { expectDark: true });

    // Navigate back to the Dcard space via SPA back link (keeps our in-page bridge mock listener alive!),
    // open More menu -> Sync feeds -> triggers SYNC_DCARD_BOARDS in background -> click new post -> triggers SYNC_DCARD_POST on click!
    await page.getByRole('link', { name: spaceName }).first().click();
    await expect(page.getByRole('heading', { level: 1 })).toContainText(spaceName, { timeout: 10_000 });
    await page.getByRole('button', { name: `More in ${spaceName}` }).click();
    await page.getByRole('menuitem', { name: 'Sync feeds' }).click();
    await expect(page.locator('.newsroom-card', { hasText: bgPostTitle })).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => page.evaluate(() => (window as unknown as { __dcardExtMock: { boardSyncCount: number } }).__dcardExtMock.boardSyncCount)).toBeGreaterThanOrEqual(1);
    const boardPayload = await page.evaluate(
      () => (window as unknown as { __dcardExtMock: { lastBoardSyncPayload: Record<string, unknown> } }).__dcardExtMock.lastBoardSyncPayload,
    );
    expect(boardPayload).toMatchObject({ boards: expect.arrayContaining(['tech_job', 'relationship']), postsPerBoard: 30 });

    // Verify immediate Dcard verification hint on FIRST click into a post (no page refresh needed!) + Space-wide verification banner!
    await page.evaluate(() => {
      (window as unknown as { __dcardExtMock: { failVerification: boolean } }).__dcardExtMock.failVerification = true;
    });
    await page.locator('.newsroom-card', { hasText: bgPostTitle }).click();
    const upgradedSheet = page.locator('.feed-post-page');
    await expect(upgradedSheet).toBeVisible({ timeout: 10_000 });
    await expect(upgradedSheet.locator('.dcard-verify-bar--post')).toBeVisible({ timeout: 10_000 });
    await expect(upgradedSheet.locator('.dcard-verify-bar--post')).toContainText('Open Dcard to verify');
    await upgradedSheet.getByRole('button', { name: 'Back' }).click();
    await expect(upgradedSheet).toHaveCount(0);

    // Space-wide Dcard verification banner is immediately visible at the top of the Dcard Space!
    const spaceVerifyBanner = page.getByRole('status', { name: 'Dcard browser verification' });
    await expect(spaceVerifyBanner).toBeVisible({ timeout: 10_000 });
    await expect(spaceVerifyBanner).toContainText('Open Dcard to verify');
    await assertLayoutInvariants(page, 'Dcard Space Verification Banner Desktop Dark', { expectDark: true });

    // Simulate user completing Cloudflare check in Dcard tab -> click Retry sync on Space banner -> banner clears!
    await page.evaluate(() => {
      const m = (window as unknown as { __dcardExtMock: { failVerification: boolean; needsVerification: boolean } }).__dcardExtMock;
      m.failVerification = false;
      m.needsVerification = false;
    });
    await spaceVerifyBanner.getByRole('button', { name: 'Retry sync' }).click();
    await expect(spaceVerifyBanner).toHaveCount(0, { timeout: 10_000 });

    // The sync refreshed the feed, which puts away what's been read, the excerpt post too.
    await page.getByRole('button', { name: 'Show read posts' }).click();
    // Re-click the excerpt post -> cooldown was NOT poisoned by the earlier verification failure, so auto-sync succeeds immediately!
    await page.locator('.newsroom-card', { hasText: bgPostTitle }).click();
    await expect(upgradedSheet).toBeVisible({ timeout: 10_000 });
    await expect.poll(async () => page.evaluate(() => (window as unknown as { __dcardExtMock: { postSyncCount: number } }).__dcardExtMock.postSyncCount)).toBe(2);
    const postPayload = await page.evaluate(
      () => (window as unknown as { __dcardExtMock: { lastPostSyncPayload: Record<string, unknown> } }).__dcardExtMock.lastPostSyncPayload,
    );
    expect(postPayload).toMatchObject({ url: 'https://www.dcard.tw/f/tech_job/p/256789903', forum: 'tech_job' });
    await expect(upgradedSheet).toContainText('台積電 · 研發工程師', { timeout: 10_000 });
    await expect(upgradedSheet).toContainText('點擊自動同步太方便了！', { timeout: 10_000 });
    await expect(upgradedSheet.getByLabel('Post engagement')).toContainText('92');
    await expect(upgradedSheet.getByRole('button', { name: 'Refresh' })).toBeVisible();
    await page.getByRole('button', { name: 'Back' }).click();
    await expect(upgradedSheet).toHaveCount(0);

    // 6. Verify Refetch & update posts (batch-upgrades older 匿名 stock post) and Clear feed posts (with keepPinned)!
    await page.getByRole('button', { name: `More in ${spaceName}` }).click();
    await page.getByRole('menuitemradio', { name: 'Space settings' }).click();
    await page.getByRole('link', { name: /Sources & sync/ }).click();
    await expect(page.getByText('Chrome extension connected', { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Refetch & update posts' })).toBeEnabled({ timeout: 10_000 });
    await page.getByRole('button', { name: 'Refetch & update posts' }).click();
    await expect.poll(async () => page.evaluate(() => (window as unknown as { __dcardExtMock: { batchSyncCount: number } }).__dcardExtMock.batchSyncCount)).toBeGreaterThanOrEqual(1);

    // Clear feed posts with inline confirmation (Keep pinned and saved posts checked by default).
    await page.getByRole('button', { name: 'Clear feed posts…' }).click();
    const clearConfirm = page.getByRole('region', { name: 'Confirm clear feed posts' });
    await expect(clearConfirm).toBeVisible();
    await expect(clearConfirm.getByLabel('Keep pinned and saved posts')).toBeChecked();
    await clearConfirm.getByRole('button', { name: 'Clear posts' }).click();
    await expect(clearConfirm).toHaveCount(0, { timeout: 10_000 });
    await expect(page.locator('.toast')).toContainText(/Cleared \d+ feed post/, { timeout: 10_000 });

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (id) => {
          await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test('Short-media links (lurl.cc / myppt.cc): preserves post content, click-to-load with date password & manual unlock, Light/Dark/768px/Mobile invariants', async ({ page }) => {
  const guard = watchPageErrors(page, {
    allowHttp: (url, status) => status === 403 && url.endsWith('demo-date-unlocked.png'),
    allowConsole: (text) => text.includes('status of 403'),
  });
  const stamp = Date.now().toString(36).slice(-5);
  const spaceName = `Dcard ShortMedia ${stamp}`;
  const postTitle = `隨拍心得與連結整理 ${stamp}`;
  let vaultId = '';

  // 1x1 valid PNG (synthetic local fixture — zero real external URLs touched).
  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );

  try {
    await signInDemo(page);

    // Intercept synthetic resolved image URLs locally so the browser never hits any real external host.
    // Simulate `demo-date-unlocked.png` being Referer-protected (direct <img> gets 403 -> falls back to POST /api/fetch-image -> works in BOTH card & PhotoViewer!).
    let proxiedShortImgCount = 0;
    await page.route(/^https:\/\/img\.(?:lurl|myppt)\.cc\/demo-.*\.png$/i, async (route) => {
      if (route.request().url().endsWith('demo-date-unlocked.png')) {
        await route.fulfill({ status: 403, body: 'Forbidden' });
        return;
      }
      await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
    });
    await page.route('**/api/fetch-image', async (route) => {
      const body = (route.request().postDataJSON() ?? {}) as { url?: string };
      if (body.url === 'https://img.lurl.cc/demo-date-unlocked.png') {
        proxiedShortImgCount++;
        await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
        return;
      }
      await route.continue();
    });

    const resolveCalls: Array<{ url?: string; password?: string; candidatePasswords?: string[] }> = [];
    await page.route('**/api/feeds/resolve-short-media', async (route) => {
      const body = (route.request().postDataJSON() ?? {}) as {
        url?: string;
        password?: string;
        candidatePasswords?: string[];
      };
      resolveCalls.push(body);
      if (body.url === 'https://lurl.cc/Demo01') {
        const pickedDate = body.candidatePasswords?.[0] ?? '1221';
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'ok',
            url: 'https://lurl.cc/Demo01',
            host: 'lurl.cc',
            images: ['https://img.lurl.cc/demo-date-unlocked.png'],
            unlockedWith: pickedDate,
            title: 'Demo Photo 1',
          }),
        });
        return;
      }
      if (body.url === 'https://myppt.cc/Demo02') {
        if (body.password === 'custom88') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              status: 'ok',
              url: 'https://myppt.cc/Demo02',
              host: 'myppt.cc',
              images: ['https://img.myppt.cc/demo-manual-unlocked.png'],
              unlockedWith: 'custom88',
              title: 'Demo Photo 2',
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'password_required',
            url: 'https://myppt.cc/Demo02',
            host: 'myppt.cc',
            triedPasswords: body.candidatePasswords ?? ['1221'],
            wrongPassword: Boolean(body.password),
            message: `Tried date password (${(body.candidatePasswords ?? ['1221']).join(', ')}) — enter the password to unlock.`,
          }),
        });
        return;
      }
      await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Unexpected URL' }) });
    });

    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name,
          chat: { feed: { enabled: true, retentionDays: 14, defaultView: 'for-you', dcardBoards: ['talk'] } },
        }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      return ((await res.json()) as { id: string }).id;
    }, spaceName);

    // Push a Dcard post whose excerpt was first truncated, then upgraded with lurl.cc + myppt.cc links & a polluted `images` entry.
    await page.evaluate(
      async ({ vid, title, s }) => {
        const createRes = await fetch(`/api/vaults/${encodeURIComponent(vid)}/feeds`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard ShortMedia Bridge' }),
        });
        if (!createRes.ok) throw new Error(`bridge create failed: ${createRes.status}`);
        const { token } = (await createRes.json()) as { token: string };
        const push1 = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [
              {
                externalId: `dcard:262990${s}`,
                platform: 'dcard',
                dcardForum: 'talk',
                dcardForumName: '閒聊',
                author: '國立臺灣大學',
                title,
                text: '第一段心得分享...',
                url: 'https://www.dcard.tw/f/talk/p/262990111',
                publishedAt: Date.now() - 60_000,
                images: ['https://lurl.cc/Demo01'],
                dcardLikeCount: 42,
                dcardCommentCount: 1,
                dcardCollectionCount: 10,
              },
            ],
          }),
        });
        if (!push1.ok) throw new Error(`push1 failed: ${push1.status}`);
        const push2 = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [
              {
                externalId: `dcard:262990${s}`,
                platform: 'dcard',
                dcardForum: 'talk',
                dcardForumName: '閒聊',
                author: '國立臺灣大學',
                title,
                text: '第一段心得分享，照片放在下面連結（密碼今天日期）：\nhttps://lurl.cc/Demo01\n\n另外一張有設自訂密碼：\nhttps://myppt.cc/Demo02，密碼在留言區',
                url: 'https://www.dcard.tw/f/talk/p/262990111',
                publishedAt: Date.now() - 60_000,
                dcardLikeCount: 42,
                dcardCommentCount: 1,
                dcardCollectionCount: 10,
                dcardComments: [
                  {
                    floor: 1,
                    author: '原PO',
                    isHost: true,
                    content: '第二張密碼是 custom88',
                    likeCount: 5,
                    createdAt: Date.now() - 30_000,
                  },
                ],
              },
            ],
          }),
        });
        if (!push2.ok) throw new Error(`push2 failed: ${push2.status}`);
      },
      { vid: vaultId, title: postTitle, s: stamp },
    );

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const card = page.locator('.newsroom-card', { hasText: postTitle });
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.click();

    const postPage = page.locator('.feed-post-page');
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    // 1. All surrounding prose content is present (never dropped when post contains lurl.cc links!)
    await expect(postPage).toContainText('第一段心得分享，照片放在下面連結（密碼今天日期）：');
    await expect(postPage).toContainText('另外一張有設自訂密碼：');
    await expect(postPage).toContainText('，密碼在留言區');
    // 2. Opening the post automatically tries date passwords & loads both short-media cards (zero extra clicks needed)!
    const shortCards = postPage.locator('.short-media-card');
    await expect(shortCards).toHaveCount(2);

    // 3. lurl.cc auto-unlocks with Taiwan MMDD date candidate on post open, falls back via /api/fetch-image on simulated 403 hotlink block,
    //    opens cleanly in PhotoViewer using the cached blob, and supports Hide/Show with 0 extra network calls.
    const lurlCard = shortCards.nth(0);
    const lurlImg = lurlCard.locator('.short-media-card__img');
    await expect(lurlImg).toBeVisible({ timeout: 10_000 });
    await expect(lurlImg).toHaveAttribute('src', /^blob:/, { timeout: 10_000 });
    expect(proxiedShortImgCount).toBe(1);
    const lurlResolveCall = resolveCalls.find((c) => c.url === 'https://lurl.cc/Demo01');
    expect(lurlResolveCall?.candidatePasswords?.[0]).toMatch(/^\d{4}$/);
    await expect(lurlCard.locator('.short-media-card__badge')).toContainText(/^Unlocked · \d{4}$/);

    // Clicking the proxied image opens PhotoViewer cleanly using the cached blob (0 extra proxy requests!).
    await lurlCard.locator('.short-media-card__img-btn').click();
    const viewer = page.locator('.viewer[role="dialog"]');
    await expect(viewer).toBeVisible({ timeout: 10_000 });
    await expect(viewer.locator('.viewer__img')).toHaveAttribute('src', /^blob:/);
    expect(proxiedShortImgCount).toBe(1);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);

    // Hide & Show without triggering another network call for lurl.cc/Demo01 or redundant direct-image failure.
    const lurlCallsBeforeToggle = resolveCalls.filter((c) => c.url === 'https://lurl.cc/Demo01').length;
    await lurlCard.getByRole('button', { name: 'Hide' }).click();
    await expect(lurlCard.locator('.short-media-card__img')).toHaveCount(0);
    await lurlCard.getByRole('button', { name: 'Show media' }).click();
    await expect(lurlCard.locator('.short-media-card__img')).toHaveAttribute('src', /^blob:/);
    expect(resolveCalls.filter((c) => c.url === 'https://lurl.cc/Demo01')).toHaveLength(lurlCallsBeforeToggle);
    expect(proxiedShortImgCount).toBe(1);

    // 4. myppt.cc also auto-tried date hints on open -> date hint failed -> already prompts with plain text input (never type="password"!) -> manual unlock succeeds.
    const mypptCard = shortCards.nth(1);
    const pwdInput = mypptCard.getByLabel('Password for myppt.cc/Demo02');
    await expect(pwdInput).toBeVisible({ timeout: 10_000 });
    await expect(pwdInput).toHaveAttribute('type', 'text');

    await assertLayoutInvariants(page, 'ShortMedia Post Desktop Light');

    // Switch to Dark theme, check invariants, unlock myppt.cc manually, then check 768px seam & Mobile 390px Dark!
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await assertLayoutInvariants(page, 'ShortMedia Post Desktop Dark', { expectDark: true });

    await pwdInput.fill('custom88');
    await mypptCard.getByRole('button', { name: 'Unlock' }).click();
    await expect(mypptCard.locator('.short-media-card__img')).toBeVisible({ timeout: 10_000 });
    expect(resolveCalls.at(-1)).toMatchObject({ url: 'https://myppt.cc/Demo02', password: 'custom88' });

    await page.setViewportSize({ width: 768, height: 900 });
    await assertLayoutInvariants(page, 'ShortMedia Post 768px Dark', { expectDark: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await assertLayoutInvariants(page, 'ShortMedia Post Mobile 390px Dark', { expectDark: true });

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (id) => {
          await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test('Dcard v0.9.0: bare megapx image hide+show, gender initial vs custom avatars, unified click-to-load subcomments, instant comments jump, space-switch post+scroll persistence, myppt.cc thumbnail suppression, and hot-post prefetch', async ({
  page,
}) => {
  const BARE_MEGAPX = 'https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076';
  const COMMENT_MEGAPX = 'https://megapx-assets.dcard.tw/images/a11b22c3-d44e-4f55-966a-777888999000';
  const CUSTOM_AVATAR = 'https://megapx-assets.dcard.tw/images/custom-persona-09.jpg';
  const guard = watchPageErrors(page, {
    allowHttp: (url, status) => status === 404 && url === `${BARE_MEGAPX}/full.jpeg`,
    allowConsole: (text) => text.includes('status of 404'),
  });
  const stamp = Date.now().toString(36).slice(-5);
  const spaceName = `Dcard v09 ${stamp}`;
  const otherSpaceName = `Notes Switch ${stamp}`;
  let vaultId = '';
  let otherVaultId = '';

  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64',
  );

  let fullJpegHits = 0;
  let origJpegHits = 0;
  let mypptThumbHits = 0;

  await page.route('https://megapx-assets.dcard.tw/**', async (route) => {
    const url = route.request().url();
    if (url === `${BARE_MEGAPX}/full.jpeg`) {
      fullJpegHits++;
      // Simulate /full.jpeg 404 to verify automatic fallback cascade to /orig.jpeg!
      await route.fulfill({ status: 404, body: 'Not Found' });
      return;
    }
    if (url === `${BARE_MEGAPX}/orig.jpeg`) {
      origJpegHits++;
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
  });
  await page.route('https://myppt.cc/**', async (route) => {
    mypptThumbHits++;
    await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
  });
  await page.route('**/api/feeds/resolve-short-media', async (route) => {
    const body = (route.request().postDataJSON() ?? {}) as { url?: string };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'password_required',
        url: body.url ?? 'https://myppt.cc/Demo09',
        host: 'myppt.cc',
        passwordProtected: true,
        message: 'Tried date password — enter the password to unlock.',
      }),
    });
  });

  // Install synthetic extension bridge before page load so PING / SYNC_DCARD_CONFIG / FETCH_DCARD_SUBCOMMENTS work locally.
  await page.addInitScript(() => {
    const win = window as unknown as {
      __dcardExtEvents?: Array<{ action: string; payload: Record<string, unknown> }>;
      __dcardBoundVaultId?: string;
    };
    win.__dcardExtEvents = [];
    window.addEventListener('message', (ev) => {
      const msg = ev.data as { channel?: string; direction?: string; requestId?: string; action?: string; payload?: Record<string, unknown> } | null;
      if (!msg || msg.channel !== 'notes-feed-bridge' || msg.direction !== 'web-to-ext') return;
      win.__dcardExtEvents?.push({ action: msg.action || '', payload: msg.payload || {} });
      const reply = (body: Record<string, unknown>) => {
        window.postMessage(
          { channel: 'notes-feed-bridge', direction: 'ext-to-web', requestId: msg.requestId, ...body },
          window.location.origin,
        );
      };
      if (msg.action === 'PING') {
        reply({
          ok: true,
          installed: true,
          version: '0.9.0',
          hasDcardToken: true,
          dcardVaultId: win.__dcardBoundVaultId || null,
          dcardSpaceName: 'Dcard',
          dcardBoards: ['tech_job'],
          postsPerBoard: 20,
          autoSyncMinutes: 0,
          hotPrefetchLimit: 10,
          lastSyncedAt: Date.now() - 60_000,
          needsVerification: false,
        });
      } else if (msg.action === 'SYNC_DCARD_CONFIG') {
        reply({
          ok: true,
          dcardBoards: msg.payload?.boards ?? ['tech_job'],
          postsPerBoard: msg.payload?.postsPerBoard ?? 20,
          autoSyncMinutes: msg.payload?.autoSyncMinutes ?? 0,
          hotPrefetchLimit: msg.payload?.hotPrefetchLimit ?? 10,
        });
      } else if (msg.action === 'FETCH_DCARD_SUBCOMMENTS') {
        window.setTimeout(() => {
          reply({
            ok: true,
            floor: msg.payload?.floor ?? 1,
            commentId: msg.payload?.commentId ?? 'cid-b1',
            subComments: [
              { subFloor: 1, author: '國立清華大學', content: '動態載入的子留言一', gender: 'M', likeCount: 4 },
              { subFloor: 2, author: '國立政治大學', content: '動態載入的子留言二', gender: 'F', likeCount: 2 },
              { subFloor: 3, author: '原PO', isHost: true, content: '感謝大家回覆！', gender: 'F', likeCount: 7 },
            ],
          });
        }, 250);
      } else if (msg.action === 'SYNC_DCARD_POST') {
        reply({ ok: true, skipped: 1, commentCount: 1 });
      }
    });
  });

  try {
    await signInDemo(page);

    const setup = await page.evaluate(
      async ({ sName, oName, s, bareMegapx, commentMegapx, customAvatar }) => {
        const mkVault = async (name: string, feed: boolean) => {
          const r = await fetch('/api/vaults', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name,
              ...(feed ? { chat: { feed: { enabled: true, dcardBoards: ['tech_job'], dcardPostsPerBoard: 20 } } } : {}),
            }),
          });
          if (!r.ok) throw new Error(`create vault failed: ${r.status}`);
          return ((await r.json()) as { id: string }).id;
        };
        const vid = await mkVault(sName, true);
        const ovid = await mkVault(oName, false);

        const cf = await fetch(`/api/vaults/${encodeURIComponent(vid)}/feeds`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Bridge' }),
        });
        if (!cf.ok) throw new Error(`create feed failed: ${cf.status}`);
        const feedData = (await cf.json()) as { token?: string };
        const token = feedData.token ?? '';

        const fillerParagraph = '這是一段用來測試長文捲動與直接跳轉到留言區的模擬心得內容。'.repeat(18);
        const items: Array<Record<string, unknown>> = [
          {
            externalId: `dcard:2710001${s}`,
            platform: 'dcard',
            dcardForum: 'tech_job',
            dcardForumName: '科技業',
            author: '國立政治大學',
            dcardAuthorGender: 'F',
            title: `裸圖與子留言測試 ${s}`,
            text: `前面正文段落：\n${bareMegapx}\n\n${fillerParagraph}\n\n${fillerParagraph}\n\n${fillerParagraph}\n\n分享連結：https://myppt.cc/Demo09`,
            url: 'https://www.dcard.tw/f/tech_job/p/271000101',
            publishedAt: Date.now() - 60_000,
            images: ['https://myppt.cc/images/link-preview.png'],
            dcardLikeCount: 188,
            dcardCommentCount: 18,
            dcardCollectionCount: 24,
            dcardComments: [
              {
                floor: 1,
                commentId: 'cid-b1',
                author: '工程師阿明',
                gender: 'M',
                content: `一樓附裸圖連結：\n${commentMegapx}`,
                likeCount: 19,
                subCommentCount: 3,
                createdAt: Date.now() - 30_000,
              },
              {
                floor: 2,
                commentId: 'cid-b2',
                author: '設計小幫手',
                gender: 'F',
                avatar: customAvatar,
                authorKey: 'persona:design_helper',
                content: '二樓自訂頭貼測試',
                likeCount: 12,
                createdAt: Date.now() - 20_000,
              },
            ],
          },
          {
            externalId: `dcard:2710002${s}`,
            platform: 'dcard',
            dcardForum: 'tech_job',
            dcardForumName: '科技業',
            author: '工程師阿明',
            dcardAuthorGender: 'M',
            title: `男生頭貼縮寫測試 ${s}`,
            text: '沒有自訂大頭貼的男生作者，應該顯示「工」字在藍色底上。',
            url: 'https://www.dcard.tw/f/tech_job/p/271000102',
            publishedAt: Date.now() - 120_000,
            dcardLikeCount: 45,
            dcardCommentCount: 2,
          },
          {
            externalId: `dcard:2710003${s}`,
            platform: 'dcard',
            dcardForum: 'tech_job',
            dcardForumName: '科技業',
            author: '設計小幫手',
            dcardAuthorGender: 'F',
            dcardAuthorAvatar: customAvatar,
            title: `自訂頭貼保留測試 ${s}`,
            text: '有自訂頭貼的創作者應該繼續顯示真實頭貼圖片。',
            url: 'https://www.dcard.tw/f/tech_job/p/271000103',
            publishedAt: Date.now() - 180_000,
            dcardLikeCount: 62,
            dcardCommentCount: 3,
          },
        ];
        // Add 10 more filler posts so the feed list scrolls past 700px for space-switch scroll persistence testing.
        for (let i = 4; i <= 13; i++) {
          items.push({
            externalId: `dcard:27100${String(i).padStart(2, '0')}${s}`,
            platform: 'dcard',
            dcardForum: 'tech_job',
            dcardForumName: '科技業',
            author: '國立臺灣大學',
            dcardAuthorGender: i % 2 === 0 ? 'M' : 'F',
            title: `捲動定位測試文章 #${i} ${s}`,
            text: `第 ${i} 篇模擬長貼文。\n\n${fillerParagraph}\n\n${fillerParagraph}`,
            url: `https://www.dcard.tw/f/tech_job/p/2710001${String(i).padStart(2, '0')}`,
            publishedAt: Date.now() - i * 60_000,
            dcardLikeCount: 20 - i,
            dcardCommentCount: 1,
          });
        }

        const pushRes = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ items }),
        });
        if (!pushRes.ok) throw new Error(`push failed: ${pushRes.status}`);
        return { vid, ovid };
      },
      {
        sName: spaceName,
        oName: otherSpaceName,
        s: stamp,
        bareMegapx: BARE_MEGAPX,
        commentMegapx: COMMENT_MEGAPX,
        customAvatar: CUSTOM_AVATAR,
      },
    );
    vaultId = setup.vid;
    otherVaultId = setup.ovid;

    await page.evaluate((vid) => {
      (window as unknown as { __dcardBoundVaultId?: string }).__dcardBoundVaultId = vid;
    }, vaultId);

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(page.locator('.newsroom-card')).toHaveCount(13, { timeout: 15_000 });

    // 1. Gender-color initial avatars vs custom photo avatar, AND bare megapx URL & myppt.cc thumbnail hidden on card!
    const mainCard = page.locator('.newsroom-card', { hasText: `裸圖與子留言測試 ${stamp}` });
    await expect(mainCard).toBeVisible();
    await expect(mainCard).not.toContainText(BARE_MEGAPX);
    await expect(mainCard.locator('.bubble__feed-img')).toHaveCount(0);
    expect(mypptThumbHits).toBe(0);

    const femaleAvatar = mainCard.locator('.feed-post__avatar[data-gender="F"]');
    await expect(femaleAvatar).toHaveText('國');
    await expect(femaleAvatar.locator('svg')).toHaveCount(0);

    const maleCard = page.locator('.newsroom-card', { hasText: `男生頭貼縮寫測試 ${stamp}` });
    const maleAvatar = maleCard.locator('.feed-post__avatar[data-gender="M"]');
    await expect(maleAvatar).toHaveText('工');
    await expect(maleAvatar.locator('svg')).toHaveCount(0);

    const customCard = page.locator('.newsroom-card', { hasText: `自訂頭貼保留測試 ${stamp}` });
    await expect(customCard.locator('.feed-post__avatar[data-has-custom-avatar="true"] .feed-avatar__img')).toBeVisible();

    // 2. Click Comments button -> opens post and JUMPS DIRECTLY to comments (scrollTop > 0 immediately)!
    await mainCard.getByRole('button', { name: 'Comments (18)' }).click();
    const postPage = page.locator('.feed-post-page');
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    const commentsSection = postPage.locator('.feed-comments');
    await expect(commentsSection).toBeVisible();
    const jumpedScrollTop = await postPage.evaluate((el) => el.scrollTop);
    expect(jumpedScrollTop).toBeGreaterThan(150);

    // 3. Bare megapx image in post body & comment renders inline (with /full.jpeg 404 -> /orig.jpeg cascade!) and hides raw link text!
    await expect(postPage).not.toContainText(BARE_MEGAPX);
    await expect(postPage).not.toContainText(COMMENT_MEGAPX);
    await expect(postPage.locator('.feed-inline-img__img')).toHaveCount(1, { timeout: 10_000 });
    await expect(postPage.locator('.feed-inline-img__img')).toHaveAttribute('src', `${BARE_MEGAPX}/orig.jpeg`, {
      timeout: 10_000,
    });
    expect(fullJpegHits).toBeGreaterThanOrEqual(1);
    expect(origJpegHits).toBeGreaterThanOrEqual(1);
    await expect(postPage.locator('.feed-comment__thumb')).toHaveCount(1, { timeout: 10_000 });
    // myppt.cc link-card thumbnail is suppressed (zero FeedMedia images), only the ShortMediaLinkCard renders!
    await expect(postPage.locator('.bubble__feed-img')).toHaveCount(0);
    await expect(postPage.locator('.short-media-card')).toHaveCount(1);

    // 4. Unified click-to-load Dcard subcomments with waiting hint!
    const b1Comment = postPage.locator('.feed-comment[data-floor="1"]');
    await expect(b1Comment).toBeVisible();
    // Single unified expand button (NO separate "3 replies on Dcard" link!)
    const expandRepliesBtn = b1Comment.getByRole('button', { name: /View 3 replies/ });
    await expect(expandRepliesBtn).toBeVisible({ timeout: 10_000 });
    await expect(expandRepliesBtn).toContainText('loads from Dcard');
    await expect(b1Comment.locator('.feed-comment__replies-more')).toHaveCount(0);

    await expandRepliesBtn.click();
    // Waiting hint appears while extension fetches!
    await expect(b1Comment.locator('.feed-comment__replies-loading')).toContainText('Loading replies from Dcard');
    // Subcomments render in-app and button flips to Hide replies!
    await expect(b1Comment.locator('.feed-subcomment')).toHaveCount(3, { timeout: 10_000 });
    await expect(b1Comment).toContainText('動態載入的子留言一');
    await expect(b1Comment).toContainText('動態載入的子留言二');
    await expect(b1Comment).toContainText('感謝大家回覆！');
    await expect(b1Comment.getByRole('button', { name: 'Hide replies' })).toBeVisible();

    // Check comment avatars too: M initial on B1, custom photo on B2!
    await expect(b1Comment.locator('.feed-comment__avatar[data-gender="M"]')).toHaveText('工');
    const b2Comment = postPage.locator('.feed-comment[data-floor="2"]');
    await expect(b2Comment.locator('.feed-comment__avatar[data-has-custom-avatar="true"] .feed-avatar__img')).toBeVisible();

    await assertLayoutInvariants(page, 'Dcard v0.9.0 Post Desktop Light');

    // Close post back to feed list
    await postPage.getByRole('button', { name: 'Back' }).click();
    await expect(postPage).toHaveCount(0);

    // 5. Space-switch persistence: scroll down feed -> open post #9 -> scroll inside post -> switch to other space -> return -> stay in post #9 -> click Back -> feed scroll position preserved!
    const targetCard = page.locator('.newsroom-card', { hasText: `捲動定位測試文章 #9 ${stamp}` });
    await targetCard.scrollIntoViewIfNeeded();
    await expect.poll(() => page.evaluate(() => window.scrollY), { timeout: 5_000 }).toBeGreaterThan(250);

    await targetCard.click();
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await expect(postPage).toContainText(`捲動定位測試文章 #9 ${stamp}`);
    await postPage.evaluate((el) => {
      el.scrollTop = 260;
      el.dispatchEvent(new Event('scroll'));
    });

    // Switch to the other space via desktop sidebar!
    await page.locator('.sidebar .nav-chat', { hasText: otherSpaceName }).click();
    await expect(postPage).toHaveCount(0, { timeout: 10_000 });
    await expect(page).toHaveURL(new RegExp(`vault=${otherVaultId}`));

    // Return to the Dcard Feed Space via desktop sidebar -> must stay directly inside post #9 with its scroll preserved!
    await page.locator('.sidebar .nav-chat', { hasText: spaceName }).click();
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await expect(postPage).toContainText(`捲動定位測試文章 #9 ${stamp}`);
    const restoredPostScroll = await postPage.evaluate((el) => el.scrollTop);
    expect(restoredPostScroll).toBeGreaterThanOrEqual(200);

    // Click Back -> returns to the Dcard Feed Space (NOT back to otherSpaceName!) AND preserves feed scroll position!
    await postPage.getByRole('button', { name: 'Back' }).click();
    await expect(postPage).toHaveCount(0, { timeout: 10_000 });
    await expect(page).toHaveURL(new RegExp(`vault=${vaultId}`));
    await expect.poll(() => page.evaluate(() => window.scrollY), { timeout: 5_000 }).toBeGreaterThan(200);

    // 6. Hot-post prefetch setting in Space Settings -> Sources & sync defaults to 0 (Off · Passive capture only) and persists 10/30 to extension!
    await page.goto(`/vault/${encodeURIComponent(vaultId)}/feeds`);
    const prefetchSelect = page.getByLabel('Dcard hot-post prefetch');
    await expect(prefetchSelect).toBeVisible({ timeout: 10_000 });
    await expect(prefetchSelect).toHaveValue('0');
    await prefetchSelect.selectOption('10');
    await page.getByRole('button', { name: 'Save Dcard settings' }).click();
    await expect(page.getByText(/Dcard settings saved/)).toBeVisible({ timeout: 10_000 });

    const syncedHotLimit = await page.evaluate(() => {
      const events = (window as unknown as { __dcardExtEvents?: Array<{ action: string; payload: Record<string, unknown> }> })
        .__dcardExtEvents ?? [];
      return events.filter((e) => e.action === 'SYNC_DCARD_CONFIG').at(-1)?.payload?.hotPrefetchLimit;
    });
    expect(syncedHotLimit).toBe(10);

    // Dark theme + 768px seam + Mobile 390px Dark layout invariants
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await assertLayoutInvariants(page, 'Dcard v0.9.0 Settings Desktop Dark', { expectDark: true });
    await page.setViewportSize({ width: 768, height: 900 });
    await assertLayoutInvariants(page, 'Dcard v0.9.0 Settings 768px Dark', { expectDark: true });
    await page.setViewportSize({ width: 390, height: 844 });
    await assertLayoutInvariants(page, 'Dcard v0.9.0 Settings Mobile 390px Dark', { expectDark: true });

    guard.assertClean();
  } finally {
    for (const id of [vaultId, otherVaultId]) {
      if (!id) continue;
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, id)
        .catch(() => undefined);
    }
  }
});

test('Global short-media (personal notes): auto-loads date-unlocked video + rich metadata, shares manual password across sibling links, marks expired cleanly, and avoids /api/unfurl in stream', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36).slice(-5);
  const spaceName = `Personal Links ${stamp}`;
  const noteTitle = `收藏連結清單 ${stamp}`;
  let vaultId = '';

  const TINY_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );

  let unfurlCalls = 0;
  const resolveCalls: Array<{ url?: string; password?: string; candidatePasswords?: string[] }> = [];

  await page.route('**/api/unfurl', async (route) => {
    unfurlCalls++;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ url: '' }) });
  });
  await page.route(/^https:\/\/(?:img|cdn)\.(?:lurl|myppt)\.cc\/.*/i, async (route) => {
    const u = route.request().url();
    if (u.endsWith('.mp4')) {
      // Hold video fetch cleanly or serve minimal valid WebM? Just check direct link / video element cleanly.
      await route.fulfill({
        status: 200,
        contentType: 'video/mp4',
        headers: { 'content-length': '0' },
        body: Buffer.alloc(0),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG });
  });
  await page.route('**/api/feeds/resolve-short-media', async (route) => {
    const body = (route.request().postDataJSON() ?? {}) as {
      url?: string;
      password?: string;
      candidatePasswords?: string[];
    };
    resolveCalls.push(body);
    if (body.url === 'https://lurl.cc/AutoVid1') {
      const pickedDate = body.candidatePasswords?.[0] ?? '1221';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ok',
          url: body.url,
          host: 'lurl.cc',
          videos: ['https://cdn.lurl.cc/demo-clip.mp4'],
          poster: 'https://img.lurl.cc/demo-poster.png',
          mediaKind: 'video',
          title: '合歡山日出縮時',
          description: '清晨五點拍攝的雲海日出',
          uploadDate: '2026-12-21 05:30',
          fileSize: '6.4 MB',
          passwordProtected: true,
          unlockedWith: pickedDate,
        }),
      });
      return;
    }
    if (body.url === 'https://lurl.cc/Expired1') {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'external_only',
          url: body.url,
          host: 'lurl.cc',
          reason: 'expired',
          message: 'Expired',
        }),
      });
      return;
    }
    if (body.url === 'https://myppt.cc/LockedA' || body.url === 'https://myppt.cc/LockedB') {
      if (body.password === 'team88') {
        const idx = body.url.endsWith('A') ? 'a' : 'b';
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'ok',
            url: body.url,
            host: 'myppt.cc',
            images: [`https://img.myppt.cc/demo-${idx}.png`],
            mediaKind: 'image',
            title: `簡報附圖 ${idx.toUpperCase()}`,
            uploadDate: '2026-12-20',
            fileSize: '1.8 MB',
            passwordProtected: true,
            unlockedWith: 'team88',
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'password_required',
          url: body.url,
          host: 'myppt.cc',
          title: body.url.endsWith('A') ? '加密附圖 A' : '加密附圖 B',
          uploadDate: '2026-12-20',
          passwordProtected: true,
          triedPasswords: body.candidatePasswords ?? [],
          wrongPassword: !!body.password,
          message: 'Tried date password — enter the password to unlock.',
        }),
      });
      return;
    }
    await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Unexpected URL' }) });
  });

  try {
    await signInDemo(page);

    vaultId = await page.evaluate(
      async ({ sName, title, s }) => {
        const vRes = await fetch('/api/vaults', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: sName }),
        });
        if (!vRes.ok) throw new Error(`vault create failed: ${vRes.status}`);
        const { id: vid } = (await vRes.json()) as { id: string };

        const cardId = `personal-sm-${s}`;
        const now = Date.now();
        const payload = {
          id: cardId,
          type: 'note',
          vaultId: vid,
          title,
          content: {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'text',
                    text: '影片：https://lurl.cc/AutoVid1\n附圖A：https://myppt.cc/LockedA\n附圖B：https://myppt.cc/LockedB\n舊檔：https://lurl.cc/Expired1',
                  },
                ],
              },
            ],
          },
          tags: [],
          createdAt: now,
          updatedAt: now,
          deleted: false,
          seq: 0,
        };
        const pushRes = await fetch('/api/sync/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            records: [{ id: cardId, vault_id: vid, updated_at: now, deleted: false, seq: 0, payload: JSON.stringify(payload) }],
          }),
        });
        if (!pushRes.ok) throw new Error(`sync push failed: ${pushRes.status}`);
        return vid;
      },
      { sName: spaceName, title: noteTitle, s: stamp },
    );

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const entryBubble = page.locator('[role="article"]', { hasText: noteTitle });
    await expect(entryBubble).toBeVisible({ timeout: 15_000 });
    // Stream bubble renders compact ShortMediaLinkCards (capped at MAX_LINKS=3 + "and 1 more links") with ZERO /api/unfurl calls and ZERO auto-resolves before clicking in!
    await expect(entryBubble.locator('.short-media-card')).toHaveCount(3);
    await expect(entryBubble).toContainText('and 1 more links');
    expect(unfurlCalls).toBe(0);
    expect(resolveCalls).toHaveLength(0);

    // Open the personal note sheet (double-click bubble title) -> auto-loads ALL 4 links immediately!
    await entryBubble.locator('.bubble__title').dblclick();
    const sheet = page.locator('.note-sheet[role="dialog"]');
    await expect(sheet).toBeVisible({ timeout: 10_000 });
    const cards = sheet.locator('.note-sheet__short-media .short-media-card');
    await expect(cards).toHaveCount(4);

    // 1. AutoVid1 auto-unlocked with date password -> shows rich metadata (title, date, size, description), video/fallback (0-byte mock triggers fallback), NO broken Direct video link, and a single header ↗ open link!
    const vidCard = cards.nth(0);
    await expect(vidCard).toContainText('合歡山日出縮時', { timeout: 10_000 });
    await expect(vidCard).toContainText('2026-12-21 05:30');
    await expect(vidCard).toContainText('6.4 MB');
    await expect(vidCard).toContainText('清晨五點拍攝的雲海日出');
    await expect(vidCard.locator('.short-media-card__video, .short-media-card__video-fallback')).toBeVisible();
    await expect(vidCard.locator('a[href="https://cdn.lurl.cc/demo-clip.mp4"]')).toHaveCount(0);
    await expect(vidCard.locator('a[target="_blank"]')).toHaveCount(1);

    // 2. Expired1 cleanly shows "Expired" badge with NO Load button!
    const expCard = cards.nth(3);
    await expect(expCard.locator('.short-media-card__expired-badge')).toHaveText('Expired', { timeout: 10_000 });
    await expect(expCard.locator('.short-media-card__load')).toHaveCount(0);

    // 3. LockedA & LockedB share the same entry password -> both show "Unlock all (2)" and typing ONCE unlocks BOTH!
    const cardA = cards.nth(1);
    const cardB = cards.nth(2);
    await expect(cardA).toContainText('加密附圖 A', { timeout: 10_000 });
    await expect(cardB).toContainText('加密附圖 B', { timeout: 10_000 });
    await expect(cardA.getByRole('button', { name: 'Unlock all (2)' })).toBeVisible({ timeout: 10_000 });
    await expect(cardA).toContainText('Applies the same password to all 2 locked links in this entry.');

    const pwdA = cardA.getByLabel('Password for myppt.cc/LockedA');
    await expect(pwdA).toHaveAttribute('type', 'text');
    await pwdA.fill('team88');
    await cardA.getByRole('button', { name: 'Unlock all (2)' }).click();

    // BOTH LockedA AND LockedB unlock from that single password entry!
    await expect(cardA.locator('.short-media-card__img')).toBeVisible({ timeout: 10_000 });
    await expect(cardB.locator('.short-media-card__img')).toBeVisible({ timeout: 10_000 });
    await expect(cardA).toContainText('簡報附圖 A');
    await expect(cardB).toContainText('簡報附圖 B');

    await assertLayoutInvariants(page, 'Global ShortMedia Personal Note Desktop Light');

    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await assertLayoutInvariants(page, 'Global ShortMedia Personal Note Desktop Dark', { expectDark: true });

    await page.setViewportSize({ width: 768, height: 900 });
    await assertLayoutInvariants(page, 'Global ShortMedia Personal Note 768px Dark', { expectDark: true });

    await page.setViewportSize({ width: 390, height: 844 });
    await assertLayoutInvariants(page, 'Global ShortMedia Personal Note Mobile 390px Dark', { expectDark: true });

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test('Feed text selection right-click menu works across Newsroom cards, feed bubbles, post detail body, links, and comments', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const spaceName = `Dcard Reader Menu ${stamp}`;
  const postTitle = `Evening coffee notes ${stamp}`;
  const bodyHighlight = `Pour-over extraction ratio ${stamp}`;
  const commentHighlight = `Try grinding slightly finer ${stamp}`;
  const articleLink = 'https://example.com/coffee-guide';
  let vaultId = '';
  let startSeq = 0;

  const selectTextIn = async (locator: Locator, needle: string) => {
    await locator.evaluate((el, text) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const val = node.nodeValue ?? '';
        const idx = val.indexOf(text);
        if (idx !== -1) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + text.length);
          const sel = window.getSelection();
          sel?.removeAllRanges();
          sel?.addRange(range);
          return;
        }
      }
      throw new Error(`Could not find text "${text}" inside element`);
    }, needle);
  };

  try {
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    await page.route('https://feed-img.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: TINY_PNG }),
    );
    await page.route('**/api/unfurl*', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ url: articleLink }) }),
    );
    await signInDemo(page);
    startSeq = await latestSeq(page);

    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, chat: { feed: { enabled: true, defaultMode: 'for-you' } } }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      const data = (await res.json()) as { id: string };
      return data.id;
    }, spaceName);

    await page.goto(`/vault/${encodeURIComponent(vaultId)}/feeds`);
    await expect(page.getByRole('heading', { name: 'Feed sources' })).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: '+ Add feed source' }).click();
    await page.getByRole('tab', { name: 'Advanced / Import' }).click();
    await page.getByLabel('Feed label').fill('Dcard Coffee Bridge');
    await page.getByLabel('Platform').selectOption('dcard');
    await page.getByRole('button', { name: 'Create bridge' }).click();

    const tokenBox = page.getByRole('region', { name: 'Bridge token' });
    await expect(tokenBox).toBeVisible();
    const token = (await tokenBox.getByTestId('feed-bridge-token').textContent())?.trim() ?? '';
    expect(token.length).toBeGreaterThan(16);

    const pushed = await page.evaluate(
      async ({ tok, title, body, comment, link, s }) => {
        const res = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: [
              {
                externalId: `dcard:menu-${s}`,
                platform: 'dcard',
                author: '@barista',
                title,
                text: `${body}\nReference guide ${link} is worth a read\n${link}/card\nhttps://feed-img.test/pour-over.png`,
                url: `https://www.dcard.tw/f/coffee/p/99001122`,
                dcardForum: 'coffee',
                dcardForumName: '咖啡',
                dcardLikeCount: 12,
                dcardCommentCount: 6,
                dcardDetailSyncedAt: Date.now(),
                dcardComments: [
                  {
                    id: `c-${s}-1`,
                    floor: 1,
                    author: '國立臺灣大學',
                    gender: 'M',
                    content: comment,
                    likeCount: 3,
                    createdAt: Date.now() - 60_000,
                  },
                  ...Array.from({ length: 5 }, (_, idx) => ({
                    id: `c-${s}-${idx + 2}`,
                    floor: idx + 2,
                    author: `咖啡同好 ${idx + 2}`,
                    gender: idx % 2 === 0 ? 'F' : 'M',
                    content: `Filter seed comment #${idx + 2} ${s}`,
                    likeCount: 1,
                    createdAt: Date.now() - (50 - idx * 5) * 1000,
                  })),
                ],
              },
            ],
          }),
        });
        return res.json();
      },
      { tok: token, title: postTitle, body: bodyHighlight, comment: commentHighlight, link: articleLink, s: stamp },
    );
    expect(pushed).toMatchObject({ imported: 1 });

    // 1. Newsroom card: mouse-dragging to select text in the title button must NOT open the post,
    // and right-clicking the selection opens TextMenu.
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const newsCard = page.locator('.newsroom-card__inner', { hasText: postTitle });
    await expect(newsCard).toBeVisible({ timeout: 15_000 });

    const titleBtn = newsCard.locator('.newsroom-card__title-btn');
    const titleBox = await titleBtn.boundingBox();
    expect(titleBox).not.toBeNull();
    await page.mouse.move(titleBox!.x + 4, titleBox!.y + titleBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(titleBox!.x + Math.min(120, titleBox!.width - 4), titleBox!.y + titleBox!.height / 2, { steps: 6 });
    await page.mouse.up();
    // Drag-selecting text in the title must keep the text selected and NOT accidentally open the post page.
    await expect(page.locator('.feed-post-page')).toHaveCount(0);
    const draggedTitle = await page.evaluate(() => String(window.getSelection() ?? '').trim());
    expect(draggedTitle.length).toBeGreaterThan(2);
    await page.mouse.click(titleBox!.x + 40, titleBox!.y + titleBox!.height / 2, { button: 'right' });
    const textMenu = page.getByRole('menu', { name: 'Selected text' });
    await expect(textMenu).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'New note from selection' })).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: /Search Google for/ })).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'Translate with Google' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(textMenu).toHaveCount(0);

    // 1b. Chronological feed bubble (`.bubble--feed` in Latest mode): selecting text and right-clicking opens TextMenu.
    await pickMenu(page, /^Feed view/, 'Latest');
    const feedBubble = page.locator('.bubble--feed', { hasText: postTitle });
    await expect(feedBubble).toBeVisible({ timeout: 10_000 });
    await selectTextIn(feedBubble, bodyHighlight);
    await feedBubble.getByText(bodyHighlight).click({ button: 'right' });
    await expect(textMenu).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'New note from selection' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(textMenu).toHaveCount(0);

    // 2. Open the full-page Feed Post Detail view (`.feed-post-page`).
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await feedBubble.locator('.bubble__title').click();
    const postPage = page.locator('.feed-post-page');
    await expect(postPage).toBeVisible({ timeout: 10_000 });

    const rightClickSelection = async () => {
      const pt = await page.evaluate(() => {
        const sel = window.getSelection();
        if (!sel || sel.rangeCount === 0) throw new Error('No active selection');
        const r = sel.getRangeAt(0).getClientRects()[0] ?? sel.getRangeAt(0).getBoundingClientRect();
        return { x: r.left + Math.min(24, r.width / 2), y: r.top + r.height / 2 };
      });
      await page.mouse.click(pt.x, pt.y, { button: 'right' });
    };

    // 2a. Select text in the post prose (`FeedReaderBody`) and right-click -> TextMenu opens!
    const prose = postPage.locator('.feed-reader-prose');
    await expect(prose).toContainText(bodyHighlight);
    await selectTextIn(prose, bodyHighlight);
    await rightClickSelection();
    await expect(textMenu).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'New note from selection' })).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: /Search Google for/ })).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'Translate with Google' })).toBeVisible();

    // Check Light & Dark layout invariants while TextMenu is open over `.feed-post-page`.
    await assertLayoutInvariants(page, 'Feed Post TextMenu Desktop Light');
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    await assertLayoutInvariants(page, 'Feed Post TextMenu Desktop Dark', { expectDark: true });
    await page.evaluate(() => {
      document.documentElement.dataset.theme = '';
    });

    // Click "New note from selection" -> creates the note in the user's writable default space (NOT the read-only Feed Space!).
    await textMenu.getByRole('menuitem', { name: 'New note from selection' }).click();
    await expect(page.getByText('Made a new note from the selection')).toBeVisible({ timeout: 10_000 });
    await expect(textMenu).toHaveCount(0);

    // Wait for the created note to sync and verify it does NOT live inside the read-only Feed Space.
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ needle, feedVaultId, after }) => {
              let cursor = after;
              for (let i = 0; i < 20; i++) {
                const res = await fetch(`/api/sync/pull?since=${cursor}`);
                if (!res.ok) return null;
                const data = (await res.json()) as {
                  records: { id: string; vault_id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                const match = data.records.find(
                  (r) => !r.deleted && r.vault_id !== feedVaultId && r.payload.includes(needle),
                );
                if (match) return match.vault_id;
                cursor = data.next;
                if (!data.more) break;
              }
              return null;
            },
            { needle: bodyHighlight, feedVaultId: vaultId, after: startSeq },
          ),
        { timeout: 10_000 },
      )
      .not.toBeNull();

    // 2b. Selecting text overlapping a link and right-clicking the link shows BOTH LinkItems and TextMenu actions!
    const linkEl = prose.locator(`a[href="${articleLink}"]`);
    await expect(linkEl).toBeVisible();
    await selectTextIn(prose, articleLink);
    await linkEl.click({ button: 'right' });
    await expect(textMenu).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'Open link' })).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'Copy link address' })).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(textMenu).toHaveCount(0);

    // 2c. Right-clicking an unselected link opens Link menu (Open link / Copy link address).
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await linkEl.click({ button: 'right' });
    const linkMenu = page.getByRole('menu', { name: 'Link' });
    await expect(linkMenu).toBeVisible();
    await expect(linkMenu.getByRole('menuitem', { name: 'Open link' })).toBeVisible();
    await expect(linkMenu.getByRole('menuitem', { name: 'Copy link address' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(linkMenu).toHaveCount(0);

    // A link shown as its card has the same menu.
    await prose.locator(`a.link-card[href="${articleLink}/card"]`).click({ button: 'right' });
    await expect(linkMenu.getByRole('menuitem', { name: 'Copy link address' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(linkMenu).toHaveCount(0);

    // 2d. Right-clicking unselected prose, an unrelated link, or an external inline feed image does NOT hijack with a stale selection.
    await selectTextIn(prose, bodyHighlight);
    const inlineImg = postPage.locator('.feed-inline-img__img');
    await expect(inlineImg).toBeVisible();
    await inlineImg.click({ button: 'right' });
    await expect(page.locator('.context-menu')).toHaveCount(0);

    // Right-clicking an unrelated link while prose is selected opens Link menu (not TextMenu with stale prose!).
    await selectTextIn(prose, bodyHighlight);
    const origLink = postPage.locator('.feed-post-page__original');
    await origLink.click({ button: 'right' });
    await expect(linkMenu).toBeVisible();
    await expect(textMenu).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(linkMenu).toHaveCount(0);

    // Right-clicking unselected distant comment text while prose is selected does NOT hijack with stale prose.
    const commentsSection = postPage.locator('.feed-comments');
    await expect(commentsSection).toContainText(commentHighlight);
    await selectTextIn(prose, bodyHighlight);
    await commentsSection.getByText(commentHighlight).click({ button: 'right' });
    await expect(page.locator('.context-menu')).toHaveCount(0);

    // 2e. Shift + right-click on selected text preserves browser default (does NOT open custom menu).
    await selectTextIn(prose, bodyHighlight);
    const selPt = await page.evaluate(() => {
      const sel = window.getSelection();
      const r = sel!.getRangeAt(0).getClientRects()[0] ?? sel!.getRangeAt(0).getBoundingClientRect();
      return { x: r.left + Math.min(24, r.width / 2), y: r.top + r.height / 2 };
    });
    await page.keyboard.down('Shift');
    try {
      await page.mouse.click(selPt.x, selPt.y, { button: 'right' });
    } finally {
      await page.keyboard.up('Shift');
    }
    await expect(page.locator('.context-menu')).toHaveCount(0);

    // 2e2. Keyboard ContextMenu / Shift+F10 dispatched on `.feed-post-page` (focus container) opens TextMenu!
    await selectTextIn(prose, bodyHighlight);
    await postPage.evaluate((el) => {
      el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 0, clientY: 0 }));
    });
    await expect(textMenu).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(textMenu).toHaveCount(0);

    // 2f. Selecting text inside Dcard comments and right-clicking opens TextMenu (not swallowed by stopBubblePropagation).
    await selectTextIn(commentsSection, commentHighlight);
    await rightClickSelection();
    await expect(textMenu).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: 'Copy', exact: true })).toBeVisible();
    await expect(textMenu.getByRole('menuitem', { name: /Search Google for/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(textMenu).toHaveCount(0);

    // 2g. Comment search <input>: selecting URL text inside it must NOT hijack right-click (on input or prose) or Ctrl+C copy!
    await commentsSection.getByRole('button', { name: 'Search comments' }).click();
    const commentSearch = commentsSection.locator('input[type="search"]');
    await expect(commentSearch).toBeVisible();
    await commentSearch.fill('https://example.com/search');
    await commentSearch.selectText();
    await commentSearch.click({ button: 'right' });
    await expect(page.locator('.context-menu')).toHaveCount(0);
    await commentSearch.press('ControlOrMeta+c');
    await expect(page.locator('.clip-choice-float')).toHaveCount(0);
    // Also verify stale selection inside the <input> doesn't open TextMenu on prose click.
    await prose.locator('p').first().click({ button: 'right' });
    await expect(page.locator('.context-menu')).toHaveCount(0);

    // 3. Narrow viewports with TextMenu open pass layout invariants cleanly.
    const resizeTo = async (width: number, height: number) => {
      const resized = page.evaluate(
        () => new Promise<void>((done) => addEventListener('resize', () => requestAnimationFrame(() => done()), { once: true })),
      );
      await page.setViewportSize({ width, height });
      // A menu closes on resize, so one arriving after it opened would take it away.
      await resized;
    };
    await resizeTo(768, 900);
    await selectTextIn(prose, bodyHighlight);
    await rightClickSelection();
    await expect(textMenu).toBeVisible();
    await assertLayoutInvariants(page, 'Feed Post TextMenu 768px Light');
    await page.keyboard.press('Escape');

    await resizeTo(390, 844);
    await selectTextIn(prose, bodyHighlight);
    await rightClickSelection();
    await expect(textMenu).toBeVisible();
    await assertLayoutInvariants(page, 'Feed Post TextMenu Mobile 390px Light');
    await page.keyboard.press('Escape');

    guard.assertClean();
  } finally {
    await cleanupDemoCardsContaining(page, bodyHighlight, startSeq).catch(() => undefined);
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test('Dcard gender filter, anonymous silhouette avatar, column post images, post refetch + last synced time, fetch log, and filter-preserving navigation', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  const marker = `v011-${Date.now().toString(36)}`;
  let vaultId = '';
  let bridgeToken = '';

  await signInDemo(page, 'demo');

  try {
    // 1. Create a Dcard Feed Space + push bridge and push 3 Dcard posts (Male 匿名 with 2 images, Female named, Neutral/unspecified).
    const setupRes = await page.evaluate(async (m) => {
      const vRes = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Dcard ${m}`,
          chat: { feed: { enabled: true, dcardBoards: ['tech_job'] } },
        }),
      });
      const v = (await vRes.json()) as { id: string };
      const fRes = await fetch(`/api/vaults/${encodeURIComponent(v.id)}/feeds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Bridge' }),
      });
      const f = (await fRes.json()) as { token: string };
      const now = Date.now();
      const png1 = 'https://images.example.test/photo-1.png';
      const png2 = 'https://images.example.test/photo-2.png';
      const pushRes = await fetch('/api/feeds/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${f.token}`,
        },
        body: JSON.stringify({
          items: [
            {
              externalId: `dcard:269910001-${m}`,
              platform: 'dcard',
              dcardForum: 'tech_job',
              dcardForumName: '科技業',
              title: `Male Anon Post ${m}`,
              text: 'Excerpt with two photos attached via feed.images',
              url: 'https://www.dcard.tw/f/tech_job/p/269910001',
              author: '匿名',
              dcardAuthorGender: 'M',
              dcardLikeCount: 42,
              dcardCommentCount: 5,
              dcardDetailSyncedAt: now - 120_000,
              images: [png1, png2],
              publishedAt: now - 3_600_000,
            },
            {
              externalId: `dcard:269910002-${m}`,
              platform: 'dcard',
              dcardForum: 'tech_job',
              dcardForumName: '科技業',
              title: `Female Named Post ${m}`,
              text: 'Sharing my interview prep notes.',
              url: 'https://www.dcard.tw/f/tech_job/p/269910002',
              author: '國立臺灣大學',
              dcardAuthorGender: 'F',
              dcardLikeCount: 15,
              dcardCommentCount: 2,
              dcardDetailSyncedAt: now - 60_000,
              publishedAt: now - 1_800_000,
            },
            {
              externalId: `dcard:269910003-${m}`,
              platform: 'dcard',
              dcardForum: 'tech_job',
              dcardForumName: '科技業',
              title: `Other Gender Post ${m}`,
              text: 'Neutral Dcard official announcement.',
              url: 'https://www.dcard.tw/f/tech_job/p/269910003',
              author: 'Dcard',
              dcardAuthorGender: 'D',
              dcardLikeCount: 8,
              dcardCommentCount: 0,
              dcardDetailSyncedAt: now - 30_000,
              publishedAt: now - 600_000,
            },
          ],
        }),
      });
      return { vaultId: v.id, token: f.token, pushOk: pushRes.ok };
    }, marker);

    expect(setupRes.pushOk).toBe(true);
    vaultId = setupRes.vaultId;
    bridgeToken = setupRes.token;

    // Mock tiny PNGs for synthetic image URLs & mock extension bridge for Refetch + Fetch Log.
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    );
    await page.route('https://images.example.test/**', (route) =>
      route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng }),
    );
    await page.addInitScript(
      ({ targetVaultId }) => {
        window.addEventListener('message', (ev) => {
          const msg = ev.data;
          if (!msg || msg.channel !== 'notes-feed-bridge' || msg.direction !== 'web-to-ext') return;
          if (msg.action === 'PING') {
            window.postMessage(
              {
                channel: 'notes-feed-bridge',
                direction: 'ext-to-web',
                requestId: msg.requestId,
                ok: true,
                installed: true,
                version: '0.11.0',
                hasDcardToken: true,
                dcardVaultId: targetVaultId,
                dcardSpaceName: 'Dcard',
                dcardBoards: ['tech_job'],
              },
              window.location.origin,
            );
          } else if (msg.action === 'SYNC_DCARD_POST') {
            window.postMessage(
              {
                channel: 'notes-feed-bridge',
                direction: 'ext-to-web',
                requestId: msg.requestId,
                ok: true,
                source: 'spa-passive',
                updated: 1,
                commentCount: 5,
              },
              window.location.origin,
            );
          } else if (msg.action === 'GET_DCARD_FETCH_LOG') {
            window.postMessage(
              {
                channel: 'notes-feed-bridge',
                direction: 'ext-to-web',
                requestId: msg.requestId,
                ok: true,
                logs: [
                  {
                    id: 'ext-log-1',
                    at: Date.now() - 5_000,
                    vaultId: targetVaultId,
                    kind: 'comments',
                    target: 'Post #269910001 B1 replies',
                    source: 'passive',
                    status: 'ok',
                    count: 4,
                  },
                ],
              },
              window.location.origin,
            );
          } else if (msg.action === 'CLEAR_DCARD_FETCH_LOG') {
            window.postMessage(
              {
                channel: 'notes-feed-bridge',
                direction: 'ext-to-web',
                requestId: msg.requestId,
                ok: true,
              },
              window.location.origin,
            );
          }
        });
      },
      { targetVaultId: vaultId },
    );

    // 2. Open the Dcard Feed Space and verify anonymous gender silhouette vs named gender initial avatars.
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const main = page.locator('main.main');
    const visualDir = process.env.CAPTURE_VISUAL_DIR || '';
    await expect(main.getByText(`Male Anon Post ${marker}`)).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText(`Female Named Post ${marker}`)).toBeVisible();
    await expect(main.getByText(`Other Gender Post ${marker}`)).toBeVisible();

    const maleCard = main.locator('.newsroom-card, .bubble--feed', { hasText: `Male Anon Post ${marker}` }).first();
    const femaleCard = main.locator('.newsroom-card, .bubble--feed', { hasText: `Female Named Post ${marker}` }).first();
    await expect(maleCard.locator('[data-gender="M"][data-avatar-style="silhouette"] svg')).toHaveCount(1);
    await expect(femaleCard.locator('[data-gender="F"][data-avatar-style="initial"]')).toContainText('國');

    // 3. Apply Latest + Sort: Hot + Gender: Male (藍頭) -> verifies filtering AND URL persistence.
    await pickMenu(page, /^Feed view/, /^Latest$/);
    await pickMenu(page, /^Sort posts/, /^Hot$/);
    await pickMenu(page, /^Filter by author gender/, /Male/);
    await expect(main.getByText(`Male Anon Post ${marker}`)).toBeVisible();
    await expect(main.getByText(`Female Named Post ${marker}`)).toHaveCount(0);
    await expect(main.getByText(`Other Gender Post ${marker}`)).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('gender')).toBe('M');
    expect(new URL(page.url()).searchParams.get('fsort')).toBe('hot');
    if (visualDir) {
      await page.screenshot({ path: `${visualDir}/01-gender-filter-desktop-light.png` });
    }

    // 4. Open Male Anon Post -> verify images are stacked vertically in a single column from the start,
    //    Synced date/time is visible, and Refetch button works!
    await main.getByText(`Male Anon Post ${marker}`).click();
    const postPage = page.locator('.feed-post-page');
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await expect(postPage.locator('.feed-post-page__synced')).toContainText('Synced');

    const postImgs = postPage.locator('.bubble__feed-media .bubble__feed-img');
    await expect(postImgs).toHaveCount(2);
    const [box0, box1] = await Promise.all([postImgs.nth(0).boundingBox(), postImgs.nth(1).boundingBox()]);
    expect(box0).toBeTruthy();
    expect(box1).toBeTruthy();
    expect(box1!.y).toBeGreaterThanOrEqual(box0!.y + box0!.height - 1);

    const refetchBtn = postPage.getByRole('button', { name: 'Refetch' });
    await expect(refetchBtn).toBeVisible();
    await refetchBtn.click();
    await expect(page.locator('.toast', { hasText: /Synced post/i })).toBeVisible({ timeout: 10_000 });
    await assertLayoutInvariants(page, 'v011 Post Page Refetch & Column Images Desktop');
    if (visualDir) {
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await page.screenshot({ path: `${visualDir}/02-post-refetch-column-desktop-dark.png` });
      await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    }

    // 5. Close post via Back button -> applied filters & sort (`gender=M`, `fsort=hot`, `mode=stream`) MUST survive!
    await postPage.getByRole('button', { name: 'Back' }).click();
    await expect(postPage).toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('gender')).toBe('M');
    expect(new URL(page.url()).searchParams.get('fsort')).toBe('hot');
    expect(new URL(page.url()).searchParams.get('mode')).toBe('stream');
    await expect(main.getByText(`Male Anon Post ${marker}`)).toBeVisible();
    await expect(main.getByText(`Female Named Post ${marker}`)).toHaveCount(0);

    // 6. Switch to Quick notes in desktop sidebar, then switch back to Dcard Space -> filters & sort STILL preserved,
    //    and desktop space switching replaced history rather than stacking previous spaces!
    const quickNotesNav = page.locator('.sidebar').getByRole('link', { name: /Quick notes/i }).first();
    await quickNotesNav.click();
    await page.waitForURL((u) => u.searchParams.get('vault') === 'notes-u-demo', { timeout: 10_000 });
    const dcardNav = page.locator('.sidebar').getByRole('link', { name: new RegExp(`Dcard ${marker}`) }).first();
    await dcardNav.click();
    await page.waitForURL((u) => u.searchParams.get('vault') === vaultId, { timeout: 10_000 });
    expect(new URL(page.url()).searchParams.get('gender')).toBe('M');
    expect(new URL(page.url()).searchParams.get('fsort')).toBe('hot');
    await assertLayoutInvariants(page, 'v011 Dcard Gender Filter Desktop');

    // Clear all filters atomically restores all 3 posts.
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(main.getByText(`Female Named Post ${marker}`)).toBeVisible();
    await expect(main.getByText(`Other Gender Post ${marker}`)).toBeVisible();

    // 7. Open Space Settings -> Sources & sync -> Fetch log shows both server push + extension comments log and filters cleanly.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}/feeds`);
    await expect(page.getByRole('heading', { name: 'Fetch log' })).toBeVisible({ timeout: 15_000 });
    const logList = page.getByRole('list', { name: 'Recent feed fetches' });
    await expect(logList).toBeVisible({ timeout: 10_000 });
    await expect(logList).toContainText('Post #269910001 B1 replies');
    await expect(logList).toContainText('科技業');

    const logTabs = page.getByRole('tablist', { name: 'Filter fetch log by type' });
    await logTabs.getByRole('tab', { name: 'Comments' }).click();
    await expect(logList).toContainText('Post #269910001 B1 replies');
    await expect(logList).not.toContainText('科技業');
    await logTabs.getByRole('tab', { name: 'All' }).click();
    await assertLayoutInvariants(page, 'v011 Fetch Log Desktop Light');

    // Narrow & mobile dark layout checks on Fetch log.
    await page.setViewportSize({ width: 768, height: 1024 });
    await assertLayoutInvariants(page, 'v011 Fetch Log Compact 768px');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'v011 Fetch Log Mobile 390px Dark', { expectDark: true });
    if (visualDir) {
      await page.getByRole('heading', { name: 'Fetch log' }).scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${visualDir}/03-fetch-log-mobile-dark.png` });
    }
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await page.setViewportSize({ width: 1280, height: 800 });

    guard.assertClean();
  } finally {
    void bridgeToken;
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test('feed title keeps steady color on hover, sensitive board setting hides/toggles sensitive posts, and sidebar shows top post', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  const marker = `sens-${Date.now().toString(36)}`;
  const visualDir = process.env.CAPTURE_VISUAL_DIR || '';
  let vaultId = '';

  await signInDemo(page, 'demo');

  try {
    const setupRes = await page.evaluate(async (m) => {
      const vRes = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Feed ${m}`,
          chat: { feed: { enabled: true, dcardBoards: ['tech_job', 'sex'] } },
        }),
      });
      const v = (await vRes.json()) as { id: string };
      const fRes = await fetch(`/api/vaults/${encodeURIComponent(v.id)}/feeds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Bridge' }),
      });
      const f = (await fRes.json()) as { token: string };
      const now = Date.now();
      const pushRes = await fetch('/api/feeds/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${f.token}`,
        },
        body: JSON.stringify({
          items: [
            {
              externalId: `dcard:279910001-${m}`,
              platform: 'dcard',
              dcardForum: 'tech_job',
              dcardForumName: '科技業',
              title: `Top Viral Story ${m}`,
              text: 'High engagement top post.',
              url: 'https://www.dcard.tw/f/tech_job/p/279910001',
              author: '工程師',
              dcardAuthorGender: 'M',
              dcardLikeCount: 500,
              dcardCommentCount: 120,
              dcardDetailSyncedAt: now - 300_000,
              publishedAt: now - 25 * 60_000,
            },
            {
              externalId: `dcard:279910002-${m}`,
              platform: 'dcard',
              dcardForum: 'tech_job',
              dcardForumName: '科技業',
              title: `Latest Quiet Story ${m}`,
              text: 'Brand new zero-engagement post.',
              url: 'https://www.dcard.tw/f/tech_job/p/279910002',
              author: '新鮮人',
              dcardAuthorGender: 'F',
              dcardLikeCount: 0,
              dcardCommentCount: 0,
              dcardDetailSyncedAt: now - 60_000,
              publishedAt: now - 2 * 60_000,
            },
            {
              externalId: `dcard:279910003-${m}`,
              platform: 'dcard',
              dcardForum: 'sex',
              dcardForumName: '西斯',
              title: `Sensitive Board Story ${m}`,
              text: 'Post from a board marked sensitive.',
              url: 'https://www.dcard.tw/f/sex/p/279910003',
              author: '匿名',
              dcardAuthorGender: 'F',
              dcardLikeCount: 950,
              dcardCommentCount: 240,
              dcardDetailSyncedAt: now - 30_000,
              publishedAt: now - 60_000,
            },
          ],
        }),
      });
      return { vaultId: v.id, pushOk: pushRes.ok };
    }, marker);

    expect(setupRes.pushOk).toBe(true);
    vaultId = setupRes.vaultId;

    // 1. Mark `dcard:sex` as sensitive in Space Settings -> Sources & sync.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}/feeds`);
    const sensBtn = page.getByRole('button', { name: /Mark Dcard.*as sensitive/i }).last();
    await expect(sensBtn).toBeVisible({ timeout: 15_000 });
    await sensBtn.click();
    await expect(sensBtn).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await assertLayoutInvariants(page, 'Sensitive board setting Desktop Light');
    if (visualDir) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await sensBtn.scrollIntoViewIfNeeded();
      await assertLayoutInvariants(page, 'Sensitive board setting Mobile 390px Dark', { expectDark: true });
      await page.screenshot({ path: `${visualDir}/04-sensitive-board-settings-mobile-dark.png` });
      await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
      await page.setViewportSize({ width: 1280, height: 800 });
    }

    // 2. Open the Feed Space:
    //    - Sidebar preview MUST show `Top Viral Story` (NOT `Latest Quiet Story` and NEVER `Sensitive Board Story`)!
    //    - `Sensitive Board Story` is hidden by default; `Sensitive (1)` toggle chip is shown.
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const main = page.locator('main.main');
    await expect(main.getByText(`Top Viral Story ${marker}`)).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText(`Latest Quiet Story ${marker}`)).toBeVisible();
    await expect(main.getByText(`Sensitive Board Story ${marker}`)).toHaveCount(0);

    const sidebarRow = page.locator('.sidebar .nav-chat', { hasText: `Feed ${marker}` }).first();
    await expect(sidebarRow).toContainText(`Top Viral Story ${marker}`);
    await expect(sidebarRow).not.toContainText(`Latest Quiet Story ${marker}`);
    await expect(sidebarRow).not.toContainText(`Sensitive Board Story ${marker}`);

    // 3. Hovering on a post title does NOT change its color.
    const titleBtn = main.locator('.newsroom-card__title-btn', { hasText: `Top Viral Story ${marker}` }).first();
    const colorBefore = await titleBtn.evaluate((el) => getComputedStyle(el).color);
    await titleBtn.hover();
    const colorHover = await titleBtn.evaluate((el) => getComputedStyle(el).color);
    expect(colorHover).toBe(colorBefore);

    if (visualDir) {
      await page.screenshot({ path: `${visualDir}/05-top-preview-and-sensitive-hidden-desktop-light.png` });
    }

    // 4. Toggle `Sensitive (1)` ON -> sensitive post appears with `Sensitive` badge and persists via `?sensitive=1`.
    const sensToggle = page.locator('.filter-bar__chips').getByRole('button', { name: /^Sensitive/ });
    await expect(sensToggle).toBeVisible();
    await expect(sensToggle).toHaveAttribute('aria-pressed', 'false');
    await sensToggle.click();
    await expect(sensToggle).toHaveAttribute('aria-pressed', 'true');
    expect(new URL(page.url()).searchParams.get('sensitive')).toBe('1');
    await expect(main.getByText(`Sensitive Board Story ${marker}`)).toBeVisible();
    const sensCard = main.locator('.newsroom-card', { hasText: `Sensitive Board Story ${marker}` }).first();
    await expect(sensCard.locator('.feed-sensitive-badge')).toHaveText('Sensitive');
    await assertLayoutInvariants(page, 'Sensitive toggle ON Desktop Light');

    if (visualDir) {
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await assertLayoutInvariants(page, 'Sensitive toggle ON Desktop Dark', { expectDark: true });
      await page.screenshot({ path: `${visualDir}/06-sensitive-shown-desktop-dark.png` });
      await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    }

    // Clear all hides sensitive posts again.
    await page.getByRole('button', { name: 'Clear all' }).click();
    await expect(main.getByText(`Sensitive Board Story ${marker}`)).toHaveCount(0);
    await expect(sensToggle).toHaveAttribute('aria-pressed', 'false');

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test('Dcard post-first then comments two-phase loading and multi-link myppt.cc auto-unlock without direct video link', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  const marker = `p1p2-${Date.now().toString(36)}`;
  const visualDir = process.env.CAPTURE_VISUAL_DIR || '';
  let vaultId = '';
  let bridgeToken = '';

  await signInDemo(page, 'demo');

  try {
    const setupRes = await page.evaluate(async (m) => {
      const vRes = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `TwoPhase ${m}`,
          chat: { feed: { enabled: true, dcardBoards: ['tech_job'] } },
        }),
      });
      const v = (await vRes.json()) as { id: string };
      const fRes = await fetch(`/api/vaults/${encodeURIComponent(v.id)}/feeds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Bridge' }),
      });
      const f = (await fRes.json()) as { token: string };
      const now = Date.now();
      const pushRes = await fetch('/api/feeds/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${f.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: `dcard:279955001`,
              platform: 'dcard',
              dcardForum: 'tech_job',
              dcardForumName: '科技業',
              title: `Post First Demo ${m}`,
              text: 'Short board excerpt...',
              url: 'https://www.dcard.tw/f/tech_job/p/279955001',
              author: '匿名',
              dcardAuthorGender: 'M',
              dcardLikeCount: 10,
              dcardCommentCount: 2,
              publishedAt: now - 300_000,
            },
            {
              externalId: `dcard:279955002`,
              platform: 'dcard',
              dcardForum: 'tech_job',
              dcardForumName: '科技業',
              title: `Multi MyPPT Links ${m}`,
              text: 'Check all three links:\nhttps://myppt.cc/Multi01\nhttps://myppt.cc/Multi02\nhttps://myppt.cc/MultiVid03',
              url: 'https://www.dcard.tw/f/tech_job/p/279955002',
              author: '工程師',
              dcardAuthorGender: 'F',
              dcardLikeCount: 40,
              dcardCommentCount: 0,
              dcardDetailSyncedAt: now - 60_000,
              publishedAt: now - 120_000,
            },
          ],
        }),
      });
      return { vaultId: v.id, token: f.token, pushOk: pushRes.ok };
    }, marker);

    expect(setupRes.pushOk).toBe(true);
    vaultId = setupRes.vaultId;
    bridgeToken = setupRes.token;

    // 1. Mock `/api/feeds/resolve-short-media` for ALL 3 myppt.cc links (2 images + 1 video).
    const resolvedShortUrls: string[] = [];
    const tinyPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';
    await page.route('**/api/feeds/resolve-short-media', async (route) => {
      const body = JSON.parse(route.request().postData() || '{}') as { url?: string };
      const u = body.url || '';
      resolvedShortUrls.push(u);
      if (u.includes('Multi01')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'ok',
            url: u,
            host: 'myppt.cc',
            title: 'First Photo',
            images: ['https://i.myppt.cc/mock-1.jpg'],
            unlockedWith: '1223',
            mediaKind: 'image',
          }),
        });
        return;
      }
      if (u.includes('Multi02')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'ok',
            url: u,
            host: 'myppt.cc',
            title: 'Second Photo',
            images: ['https://i.myppt.cc/mock-2.jpg'],
            unlockedWith: '1223',
            mediaKind: 'image',
          }),
        });
        return;
      }
      if (u.includes('MultiVid03')) {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'ok',
            url: u,
            host: 'myppt.cc',
            title: 'Third Video',
            videos: ['https://cdn.myppt.cc/mock-video.mp4'],
            unlockedWith: '1223',
            mediaKind: 'video',
          }),
        });
        return;
      }
      await route.continue();
    });
    await page.route('https://i.myppt.cc/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: Buffer.from(tinyPng.split(',')[1], 'base64'),
      });
    });

    // Open the Multi MyPPT Links post -> ALL 3 links must auto-unlock sequentially, and video card must NOT show Direct video link!
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const main = page.locator('main.main');
    await expect(main.getByText(`Multi MyPPT Links ${marker}`)).toBeVisible({ timeout: 15_000 });
    await main.getByText(`Multi MyPPT Links ${marker}`).click();

    await expect(page.getByText('First Photo')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Second Photo')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText('Third Video')).toBeVisible({ timeout: 15_000 });
    expect(resolvedShortUrls).toContain('https://myppt.cc/Multi01');
    expect(resolvedShortUrls).toContain('https://myppt.cc/Multi02');
    expect(resolvedShortUrls).toContain('https://myppt.cc/MultiVid03');
    // myppt.cc video card must show `Open & unlock (1223) ↗` and NEVER `Direct video ↗` / `Direct video link ↗`.
    await expect(page.getByRole('button', { name: /Open & unlock \(1223\)/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Direct video/i })).toHaveCount(0);
    await assertLayoutInvariants(page, 'Multi myppt.cc Desktop Light');
    if (visualDir) {
      await page.screenshot({ path: `${visualDir}/07-multi-myppt-no-direct-video-desktop-light.png` });
    }

    // 2. Test two-phase Dcard post-first -> then comments via simulated Chrome extension bridge.
    await page.addInitScript(
      ({ vid, tok, m }) => {
        const actions: string[] = [];
        (window as unknown as { __e2eBridgeActions: string[]; __releasePhase2?: () => void }).__e2eBridgeActions = actions;
        window.addEventListener('message', (ev) => {
          if (ev.source !== window) return;
          const d = ev.data as { channel?: string; direction?: string; requestId?: string; action?: string; payload?: Record<string, unknown> } | null;
          if (!d || d.channel !== 'notes-feed-bridge' || d.direction !== 'web-to-ext' || !d.requestId) return;
          actions.push(String(d.action || ''));
          const reply = (body: Record<string, unknown>) => {
            window.postMessage(
              { channel: 'notes-feed-bridge', direction: 'ext-to-web', requestId: d.requestId, ...body },
              window.location.origin,
            );
          };
          if (d.action === 'PING') {
            reply({ ok: true, installed: true, version: '0.12.0', hasDcardToken: true, dcardVaultId: vid, dcardBoards: ['tech_job'] });
            return;
          }
          if (d.action === 'SYNC_DCARD_POST') {
            void fetch('/api/feeds/push', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
              body: JSON.stringify({
                items: [
                  {
                    externalId: 'dcard:279955001',
                    platform: 'dcard',
                    dcardForum: 'tech_job',
                    title: `Post First Demo ${m}`,
                    text: 'Full Phase-1 article body rendered immediately BEFORE comments finish loading!',
                    url: 'https://www.dcard.tw/f/tech_job/p/279955001',
                    author: '國立臺灣大學',
                    dcardAuthorGender: 'M',
                    dcardLikeCount: 88,
                    dcardCollectionCount: 15,
                    dcardCommentCount: 2,
                  },
                ],
              }),
            }).then(() => {
              reply({
                ok: true,
                source: 'api',
                imported: 0,
                updated: 1,
                commentsIncluded: false,
                expectedComments: 2,
                commentCount: 0,
              });
            });
            return;
          }
          if (d.action === 'SYNC_DCARD_POST_COMMENTS') {
            (window as unknown as { __releasePhase2?: () => void }).__releasePhase2 = () => {
              void fetch('/api/feeds/push', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
                body: JSON.stringify({
                  items: [
                    {
                      externalId: 'dcard:279955001',
                      platform: 'dcard',
                      commentsOnly: true,
                      title: `Post First Demo ${m}`,
                      url: 'https://www.dcard.tw/f/tech_job/p/279955001',
                      dcardForum: 'tech_job',
                      dcardComments: [
                        { floor: 1, author: '國立清華大學', content: 'Phase-2 comment arrived smoothly!' },
                      ],
                      dcardCommentCount: 2,
                      dcardDetailSyncedAt: Date.now(),
                    },
                  ],
                }),
              }).then(() => {
                reply({ ok: true, source: 'api', updated: 1, commentCount: 1 });
              });
            };
          }
        });
      },
      { vid: vaultId, tok: bridgeToken, m: marker },
    );

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(main.getByText(`Post First Demo ${marker}`)).toBeVisible({ timeout: 15_000 });
    await main.getByText(`Post First Demo ${marker}`).click();

    // Phase 1 completes immediately -> full article body is ALREADY visible while Phase 2 comments are still loading!
    const postPage = page.locator('.feed-post-page');
    await expect(
      postPage.getByText('Full Phase-1 article body rendered immediately BEFORE comments finish loading!'),
    ).toBeVisible({ timeout: 15_000 });
    await expect(postPage.getByText('Loading comments from Dcard…')).toBeVisible({ timeout: 10_000 });
    if (visualDir) {
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await assertLayoutInvariants(page, 'Post-first Phase 2 loading Desktop Dark');
      await page.screenshot({ path: `${visualDir}/08-post-first-loading-comments-desktop-dark.png` });
      await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    }

    // Release Phase 2 -> comments arrive and render cleanly!
    await page.evaluate(() => (window as unknown as { __releasePhase2?: () => void }).__releasePhase2?.());
    await expect(postPage.getByText('Phase-2 comment arrived smoothly!')).toBeVisible({ timeout: 15_000 });
    await expect(postPage.getByText('Loading comments from Dcard…')).toHaveCount(0);

    const actions = await page.evaluate(
      () => (window as unknown as { __e2eBridgeActions: string[] }).__e2eBridgeActions,
    );
    expect(actions.indexOf('SYNC_DCARD_POST')).toBeGreaterThan(-1);
    expect(actions.indexOf('SYNC_DCARD_POST_COMMENTS')).toBeGreaterThan(actions.indexOf('SYNC_DCARD_POST'));

    if (visualDir) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await assertLayoutInvariants(page, 'Post-first comments loaded Mobile 390px Dark');
      await page.screenshot({ path: `${visualDir}/09-post-first-comments-loaded-mobile-dark.png` });
      await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
      await page.setViewportSize({ width: 1280, height: 800 });
    }

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test("A pause in Dcard syncing goes from a post once it's opened on Dcard, and doesn't show on one that has loaded", async ({ page }) => {
  const guard = watchPageErrors(page);
  const marker = `pause-${Date.now().toString(36)}`;
  let vaultId = '';
  await signInDemo(page, 'demo');
  try {
    const setup = await page.evaluate(async (m) => {
      const post = async (url: string, body: unknown, token?: string) =>
        (
          await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify(body),
          })
        ).json();
      const space = (await post('/api/vaults', { name: `Pause ${m}`, chat: { feed: { enabled: true, defaultMode: 'latest' } } })) as { id: string };
      const feed = (await post(`/api/vaults/${space.id}/feeds`, { kind: 'push', platform: 'dcard', title: 'Dcard' })) as { token: string };
      const item = (n: number) => ({
        externalId: `dcard:27995600${n}`,
        platform: 'dcard',
        dcardForum: 'tech_job',
        title: `Post ${n} ${m}`,
        text: `Words of post ${n}`,
        url: `https://www.dcard.tw/f/tech_job/p/27995600${n}`,
        author: '國立臺灣大學',
        dcardCommentCount: 1,
      });
      await post('/api/feeds/push', { items: [item(1), item(2)] }, feed.token);
      return { vaultId: space.id, token: feed.token, opened: item(1) };
    }, marker);
    vaultId = setup.vaultId;

    // An extension that Dcard has just refused.
    await page.addInitScript((vid) => {
      const until = Date.now() + 44.5 * 60_000;
      window.addEventListener('message', (ev) => {
        const d = ev.data as { channel?: string; direction?: string; requestId?: string; action?: string } | null;
        if (ev.source !== window || d?.channel !== 'notes-feed-bridge' || d.direction !== 'web-to-ext') return;
        const reply = (body: object) =>
          window.postMessage({ channel: d.channel, direction: 'ext-to-web', requestId: d.requestId, ...body }, location.origin);
        if (d.action === 'PING') {
          reply({ ok: true, installed: true, version: '0.15.6', hasDcardToken: true, dcardVaultId: vid, dcardBoards: ['tech_job'], rateLimitedUntil: until });
        } else {
          reply({ ok: false, rateLimited: true, rateLimitedUntil: until, error: 'Dcard rate-limited requests (429)' });
        }
      });
    }, vaultId);

    const list = page.locator('main.main');
    const sheet = page.locator('.feed-post-page');
    const bar = sheet.locator('.dcard-verify-bar--post');
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await list.getByText(`Post 1 ${marker}`).click();
    await expect(bar).toContainText(/syncing is paused for about 4\d min\. Posts you open on Dcard still load here\./);
    await expect(bar.getByRole('link', { name: 'Open on Dcard ↗' })).toBeVisible();
    await expect(bar.getByRole('button', { name: 'Retry' })).toHaveCount(0);

    // Opened on Dcard, the post and its comments come from there.
    await page.evaluate(
      ({ token, opened }) =>
        fetch('/api/feeds/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            items: [{ ...opened, dcardComments: [{ floor: 1, author: '國立清華大學', content: 'Came from the open tab' }], dcardDetailSyncedAt: Date.now() }],
          }),
        }),
      setup,
    );
    await expect(sheet.getByText('Came from the open tab')).toBeVisible({ timeout: 15_000 });
    await expect(bar).toHaveCount(0);

    const loadedPost = page.url();

    // Opened again, it says nothing of the pause, which another post still does.
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await list.getByText(`Post 2 ${marker}`).click();
    await expect(bar).toBeVisible();
    await assertLayoutInvariants(page, 'Dcard syncing paused');
    await page.goto(loadedPost);
    await expect(sheet.getByText('Came from the open tab')).toBeVisible();
    // Long enough for the extension's answer, which brought the bar on the other post.
    await page.waitForTimeout(1_000);
    await expect(bar).toHaveCount(0);

    // Asked for again and refused, it says why.
    await page.getByRole('button', { name: 'Refetch' }).click();
    await expect(bar).toContainText('syncing is paused for about 4');
    await expect(bar.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    guard.assertClean();
  } finally {
    if (vaultId) await page.evaluate((vid) => fetch(`/api/vaults/${vid}`, { method: 'DELETE' }), vaultId).catch(() => undefined);
  }
});

test('Feed UX polish: no AI Digest btn, matching Sensitive chip + auto-show on sensitive board, compact Gender icon, Like & Save bookmarks synced across views', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  const marker = `uxls-${Date.now().toString(36)}`;
  const visualDir = process.env.CAPTURE_VISUAL_DIR || '';
  let vaultId = '';

  await signInDemo(page, 'demo');

  const tinyPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await page.route('https://megapx-assets.dcard.tw/images/demo-board-avatar-01/**', (route) =>
    route.fulfill({ status: 200, contentType: 'image/png', body: tinyPng }),
  );

  try {
    const setup = await page.evaluate(async (m) => {
      const vRes = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `Dcard UX ${m}`,
          chat: {
            kind: 'feed',
            feed: {
              enabled: true,
              defaultMode: 'for-you',
              sensitiveSources: ['dcard:relationship'],
            },
          },
        }),
      });
      if (!vRes.ok) throw new Error(`Create vault failed: ${vRes.status}`);
      const vault = (await vRes.json()) as { id: string };
      await fetch(`/api/vaults/${encodeURIComponent(vault.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cloud_translate: true }),
      });

      const fRes = await fetch(`/api/vaults/${encodeURIComponent(vault.id)}/feeds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Push' }),
      });
      if (!fRes.ok) throw new Error(`Create push feed failed: ${fRes.status}`);
      const feed = (await fRes.json()) as { token: string };
      const now = Date.now();
      const pRes = await fetch('/api/feeds/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${feed.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: 'dcard:288800101',
              platform: 'dcard',
              dcardForum: 'tech_job',
              dcardForumName: '科技業',
              author: '工程師小王',
              dcardAuthorGender: 'M',
              dcardAuthorAvatar: 'https://megapx-assets.dcard.tw/images/demo-board-avatar-01/full.jpeg',
              title: `Tech Like Save Post ${m}`,
              text: '分享刷題與系統設計準備筆記',
              url: 'https://www.dcard.tw/f/tech_job/p/288800101',
              dcardLikeCount: 88,
              dcardCommentCount: 16,
              dcardCollectionCount: 24,
              dcardImpressions: 120_000,
              dcardImpressionLabel: '12萬+次曝光',
              dcardTopics: ['面試', '科技業'],
              publishedAt: now - 30 * 60_000,
            },
            {
              externalId: 'dcard:288800102',
              platform: 'dcard',
              dcardForum: 'relationship',
              dcardForumName: '感情',
              author: '匿名',
              dcardAuthorGender: 'F',
              title: `Sensitive Direct Board Post ${m}`,
              text: '感情版測試文章內容',
              url: 'https://www.dcard.tw/f/relationship/p/288800102',
              dcardLikeCount: 55,
              dcardCommentCount: 12,
              publishedAt: now - 15 * 60_000,
            },
          ],
        }),
      });
      if (!pRes.ok) throw new Error(`Push failed: ${pRes.status}`);
      return { vaultId: vault.id };
    }, marker);
    vaultId = setup.vaultId;

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const main = page.locator('main.main');
    const chipsBar = page.locator('.filter-bar__chips');
    await expect(main.getByText(`Tech Like Save Post ${marker}`)).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText(`Sensitive Direct Board Post ${marker}`)).toHaveCount(0);

    await expect(page.getByRole('button', { name: /AI Digest/ })).toHaveCount(0);

    const sensBtn = chipsBar.getByRole('button', { name: 'Sensitive', exact: true });
    await expect(sensBtn).toBeVisible();
    await expect(sensBtn).toHaveText('Sensitive');
    const readBtn = chipsBar.getByRole('button', { name: /^Read status/ });
    const [sensBox, readBox] = await Promise.all([sensBtn.boundingBox(), readBtn.boundingBox()]);
    expect(sensBox && readBox).toBeTruthy();
    expect(Math.abs(sensBox!.height - readBox!.height)).toBeLessThanOrEqual(2);

    const genderBtn = chipsBar.getByRole('button', { name: /^Filter by author gender/ });
    await expect(genderBtn).toBeVisible();
    await expect(genderBtn).toHaveText('');
    const genderBox = await genderBtn.boundingBox();
    expect(genderBox!.width).toBeLessThan(56);

    await assertLayoutInvariants(page, 'Feed UX Polish Desktop Light');
    if (visualDir) {
      await page.screenshot({ path: `${visualDir}/10-feed-ux-polish-desktop-light.png` });
    }

    // Selecting the sensitive board (`感情 · Sensitive`) directly hides `Sensitive` chip and shows its posts immediately!
    await pickMenu(page, /^Filter by source/, /感情/);
    await expect(chipsBar.getByRole('button', { name: 'Sensitive', exact: true })).toHaveCount(0);
    await expect(main.getByText(`Sensitive Direct Board Post ${marker}`)).toBeVisible({ timeout: 10_000 });
    await chipsBar.getByRole('button', { name: 'Clear all' }).click();
    await expect(main.getByText(`Sensitive Direct Board Post ${marker}`)).toHaveCount(0);
    await expect(sensBtn).toBeVisible();

    // Like (heart) & Save (bookmark) on the feed card -> verify filled active states, sync into Post Detail (`EntrySheet`),
    // persistence across reload, and `Saved` filter chip showing saved posts even after being marked read!
    const techCard = main.locator('.newsroom-card', { hasText: `Tech Like Save Post ${marker}` }).first();
    const cardLikeBtn = techCard.getByRole('button', { name: /^Like\b/ });
    const cardSaveBtn = techCard.getByRole('button', { name: /^Save\b/ });
    await expect(cardLikeBtn).toHaveAttribute('aria-pressed', 'false');
    await expect(cardSaveBtn).toHaveAttribute('aria-pressed', 'false');

    await cardLikeBtn.click();
    await expect(techCard.getByRole('button', { name: /^Unlike\b/ })).toHaveAttribute('aria-pressed', 'true');
    await cardSaveBtn.click();
    await expect(techCard.getByRole('button', { name: /^Remove saved\b/ })).toHaveAttribute('aria-pressed', 'true');

    const savedFilterBtn = chipsBar.getByRole('button', { name: 'Saved', exact: true });
    await expect(savedFilterBtn).toBeVisible();

    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'Feed Liked & Saved Desktop Dark', { expectDark: true });
    if (visualDir) {
      await page.screenshot({ path: `${visualDir}/11-feed-liked-saved-desktop-dark.png` });
    }
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));

    await techCard.getByText(`Tech Like Save Post ${marker}`).click();
    const postPage = page.locator('.feed-post-page');
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await expect(postPage.getByRole('button', { name: 'Liked', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(postPage.getByRole('button', { name: 'Saved', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(postPage.locator('.feed-post-page__actions').getByRole('button', { name: 'Save to Space…' })).toHaveCount(0);

    await page.setViewportSize({ width: 768, height: 900 });
    await assertLayoutInvariants(page, 'Feed Post Liked & Saved 768px Light');
    if (visualDir) {
      await page.screenshot({ path: `${visualDir}/12-feed-post-liked-saved-768-light.png` });
    }
    await page.setViewportSize({ width: 1280, height: 800 });

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(chipsBar.getByRole('button', { name: 'Saved', exact: true })).toBeVisible({ timeout: 15_000 });
    await chipsBar.getByRole('button', { name: 'Saved', exact: true }).click();
    expect(new URL(page.url()).searchParams.get('saved')).toBe('1');
    const savedCard = main.locator('.newsroom-card', { hasText: `Tech Like Save Post ${marker}` }).first();
    await expect(savedCard).toBeVisible({ timeout: 10_000 });
    await expect(savedCard.getByRole('button', { name: /^Unlike\b/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(savedCard.getByRole('button', { name: /^Remove saved\b/ })).toHaveAttribute('aria-pressed', 'true');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'Feed Saved Filter Mobile 390px Dark', { expectDark: true });
    if (visualDir) {
      await page.screenshot({ path: `${visualDir}/13-feed-saved-mobile-390-dark.png` });
    }
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await page.setViewportSize({ width: 1280, height: 800 });

    guard.assertClean();
  } finally {
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test('Space-scoped Back/Forward history isolation, SWR per-space Feed cache, progressive 1-line -> fuller AI summary, and 36-card windowed rendering', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);
  const marker = Math.random().toString(36).slice(2, 8);
  let vaultA = '';
  let vaultB = '';

  try {
    // 1. Create two Feed Spaces: Space A (45 PTT posts -> tests windowed 36-card rendering + AI summary cache) and Space B (Dcard).
    const setup = await page.evaluate(async (m) => {
      const mkVault = async (name: string) => {
        const r = await fetch('/api/vaults', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name, chat: { feed: { enabled: true, defaultMode: 'for-you' } } }),
        });
        if (!r.ok) throw new Error(`POST /api/vaults failed: ${r.status}`);
        return ((await r.json()) as { id: string }).id;
      };
      const vA = await mkVault(`NavCache PTT ${m}`);
      const vB = await mkVault(`NavCache Dcard ${m}`);

      const mkPush = async (vid: string, platform: 'ptt' | 'dcard', title: string) => {
        const r = await fetch(`/api/vaults/${encodeURIComponent(vid)}/feeds`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ kind: 'push', platform, title }),
        });
        if (!r.ok) throw new Error(`create push failed: ${r.status}`);
        return ((await r.json()) as { token: string }).token;
      };
      const tokA = await mkPush(vA, 'ptt', 'PTT Push');
      const tokB = await mkPush(vB, 'dcard', 'Dcard Push');

      const now = Date.now();
      const itemsA1 = Array.from({ length: 25 }, (_, i) => ({
        externalId: `nav-ptt-${m}-${i}`,
        platform: 'ptt',
        pttBoard: 'Stock',
        author: `pttuser${i}`,
        title: `[新聞] SpaceA PTT Post ${i} ${m}`,
        text: `Detailed PTT market analysis post #${i} ${m} with enough body text for summary testing.`,
        url: `https://www.ptt.cc/bbs/Stock/M.${1766500000 + i}.A.${String(i).padStart(3, '0')}.html`,
        publishedAt: now - i * 60_000,
        pttPushScore: 80 - i,
        pttPushLabel: String(80 - i),
        pttCommentCount: 20,
      }));
      const itemsA2 = Array.from({ length: 20 }, (_, j) => {
        const i = 25 + j;
        return {
          externalId: `nav-ptt-${m}-${i}`,
          platform: 'ptt',
          pttBoard: 'Stock',
          author: `pttuser${i}`,
          title: `[新聞] SpaceA PTT Post ${i} ${m}`,
          text: `Detailed PTT market analysis post #${i} ${m} with enough body text for summary testing.`,
          url: `https://www.ptt.cc/bbs/Stock/M.${1766500000 + i}.A.${String(i).padStart(3, '0')}.html`,
          publishedAt: now - i * 60_000,
          pttPushScore: 80 - i,
          pttPushLabel: String(80 - i),
          pttCommentCount: 15,
        };
      });
      const pushA1 = await fetch('/api/feeds/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokA}` },
        body: JSON.stringify({ items: itemsA1 }),
      });
      if (!pushA1.ok) throw new Error(`pushA1 failed: ${pushA1.status}`);
      const cardIdsA1 = ((await pushA1.json()) as { cardIds: string[] }).cardIds;
      const cardA0 = cardIdsA1[0]!;
      const cardA1 = cardIdsA1[1]!;
      const pushA2 = await fetch('/api/feeds/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokA}` },
        body: JSON.stringify({ items: itemsA2 }),
      });
      if (!pushA2.ok) throw new Error(`pushA2 failed: ${pushA2.status}`);

      const pushB = await fetch('/api/feeds/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${tokB}` },
        body: JSON.stringify({
          items: [
            {
              externalId: `nav-dc-${m}-0`,
              platform: 'dcard',
              dcardForum: 'tech_job',
              dcardForumName: '科技業',
              author: '科技業匿名',
              title: `SpaceB Dcard Post 0 ${m}`,
              text: `Space B Dcard engineering post body ${m}.`,
              url: `https://www.dcard.tw/f/tech_job/p/260999001`,
              publishedAt: now - 30_000,
              dcardLikeCount: 42,
              dcardCommentCount: 9,
            },
          ],
        }),
      });
      if (!pushB.ok) throw new Error(`pushB failed: ${pushB.status}`);
      return { vA, vB, cardA0, cardA1 };
    }, marker);

    vaultA = setup.vA;
    vaultB = setup.vB;
    const summaryText = `即時快取摘要：SpaceA 外商面試重點 ${marker}`;
    const summaryTextUnread = `未讀貼文快取摘要：SpaceA 台積電法說重點 ${marker}`;
    const detailText = `• 第一點：系統設計聚焦高併發排程與分片策略\n• 第二點：整體薪資結構包含底薪與股票分紅 ${marker}`;
    let digestHitsA = 0;
    let delayDigestMs = 0;
    let pttCommentsHitsA0 = 0;
    const expandSignalsSent: Array<{ cardId: string; signal: string }> = [];

    await page.route(/\/api\/feeds\/feedback\/batch(?:\?.*)?$/, async (route) => {
      const payload = route.request().postDataJSON() as { events?: Array<{ cardId: string; signal: string }> } | null;
      for (const ev of payload?.events ?? []) {
        if (ev.signal === 'expand_summary') expandSignalsSent.push(ev);
      }
      await route.continue();
    });

    await page.route(/\/api\/feeds\/ptt\/comments(?:\?.*)?$/, async (route) => {
      const reqUrl = new URL(route.request().url());
      if (reqUrl.searchParams.get('cardId') === setup.cardA0) pttCommentsHitsA0++;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          comments: [
            { tag: '推', userId: 'dev1', content: '這篇架構分析非常清楚！', time: '12/24 18:55', floor: 1 },
            { tag: '→', userId: 'dev2', content: '推一個，分片策略寫得很好懂。', time: '12/24 18:56', floor: 2 },
          ],
          pushCount: 1,
          booCount: 0,
          arrowCount: 1,
          pushScore: 80,
          totalComments: 2,
          fetchedAt: Date.now(),
          cached: true,
        }),
      });
    });

    await page.route(/\/api\/feeds\/digest(?:\?.*)?$/, async (route) => {
      const url = new URL(route.request().url());
      const reqVault = url.searchParams.get('vaultId');
      if (reqVault === vaultA) digestHitsA++;
      if (delayDigestMs > 0 && reqVault === vaultA) {
        await new Promise((r) => setTimeout(r, delayDigestMs));
      }
      const upstream = await route.fetch();
      const json = (await upstream.json()) as {
        enrichments: Array<Record<string, unknown>>;
        [k: string]: unknown;
      };
      if (!reqVault || reqVault === vaultA) {
        json.enrichments = [
          ...json.enrichments.filter((e) => e.cardId !== setup.cardA0 && e.cardId !== setup.cardA1),
          {
            cardId: setup.cardA0,
            vaultId: vaultA,
            lang: 'zh-Hant',
            summary: summaryText,
            detailSummary: detailText,
            labels: ['半導體'],
            clusterKey: '',
            clusterTitle: '',
            kind: 'news',
            quality: 5,
            entities: [],
            updatedAt: Date.now(),
          },
          {
            cardId: setup.cardA1,
            vaultId: vaultA,
            lang: 'zh-Hant',
            summary: summaryTextUnread,
            detailSummary: detailText,
            labels: ['半導體'],
            clusterKey: '',
            clusterTitle: '',
            kind: 'news',
            quality: 5,
            entities: [],
            updatedAt: Date.now(),
          },
        ];
      }
      await route.fulfill({ response: upstream, json });
    });

    // Replace current document so sidebar & Dexie sync both new spaces cleanly without leaving signInDemo as a separate prior document.
    await page.evaluate((u) => window.location.replace(u), `/journal?vault=${encodeURIComponent(vaultA)}`);
    await page.waitForLoadState('domcontentloaded');
    const main = page.locator('main.main');
    const tldrBtn = main.locator('.newsroom-card__tldr', { hasText: summaryText }).first();
    await expect(tldrBtn).toBeVisible({ timeout: 15_000 });
    await expect(tldrBtn).toHaveAttribute('aria-expanded', 'false');
    await expect(main.getByText('第一點：系統設計聚焦高併發排程與分片策略')).toHaveCount(0);

    // 2. Progressive AI summary UX:
    //    Step 1: full 1-line summary is shown unclamped before expanding (no ellipsis cut-off) and keeps steady weight.
    const tldrTextBefore = await tldrBtn.locator('.newsroom-card__tldr-text').evaluate((el) => {
      const s = window.getComputedStyle(el);
      return { textOverflow: s.textOverflow, webkitLineClamp: s.webkitLineClamp, fontWeight: s.fontWeight };
    });
    expect(tldrTextBefore.textOverflow).not.toBe('ellipsis');
    expect(tldrTextBefore.webkitLineClamp === 'none' || tldrTextBefore.webkitLineClamp === '' || tldrTextBefore.webkitLineClamp === '0').toBe(true);

    //    Step 2: click 1-line summary -> expands inline fuller summary WITHOUT opening the post, WITHOUT turning bold,
    //            WITHOUT showing a hand pointer on the non-clickable detail body, WITHOUT `Read full post →`,
    //            and queues a deduplicated `expand_summary` ranking signal!
    await tldrBtn.click();
    await expect(tldrBtn).toHaveAttribute('aria-expanded', 'true');
    const postPage = page.locator('.feed-post-page');
    await expect(postPage).toHaveCount(0);
    const expandedCard = main.locator('.newsroom-card', { hasText: summaryText }).first();
    const detailBody = expandedCard.locator('.newsroom-card__tldr-detail-body');
    await expect(detailBody).toContainText('第一點：系統設計聚焦高併發排程與分片策略');
    await expect(detailBody).toContainText(`第二點：整體薪資結構包含底薪與股票分紅 ${marker}`);
    await expect(main.getByRole('button', { name: 'Read full post →' })).toHaveCount(0);

    const expandedStyles = await expandedCard.evaluate((cardEl) => {
      const tldrText = cardEl.querySelector('.newsroom-card__tldr-text')!;
      const detail = cardEl.querySelector('.newsroom-card__tldr-detail')!;
      const body = cardEl.querySelector('.newsroom-card__tldr-detail-body')!;
      return {
        tldrWeight: window.getComputedStyle(tldrText).fontWeight,
        detailCursor: window.getComputedStyle(detail).cursor,
        bodyCursor: window.getComputedStyle(body).cursor,
      };
    });
    expect(expandedStyles.tldrWeight).toBe(tldrTextBefore.fontWeight);
    expect(expandedStyles.detailCursor).toBe('default');
    expect(expandedStyles.bodyCursor).toBe('text');
    // Opening the summary marks the post read, where it stands; clicking its text does NOT open the post, and collapsing + re-expanding does NOT double-emit `expand_summary`.
    await detailBody.click();
    await expect(postPage).toHaveCount(0);
    await expect(expandedCard.locator('.feed-read-mark')).toHaveCount(1);
    await tldrBtn.click();
    await expect(tldrBtn).toHaveAttribute('aria-expanded', 'false');
    await tldrBtn.click();
    await expect(tldrBtn).toHaveAttribute('aria-expanded', 'true');
    await expect
      .poll(() => expandSignalsSent.filter((ev) => ev.cardId === setup.cardA0).length, { timeout: 10_000 })
      .toBe(1);

    // Ranking explanation panel (`.newsroom-why`) also avoids inherited pointer cursor & never opens the post on click.
    const scorePill = expandedCard.locator('.newsroom-score-pill');
    await scorePill.click();
    const whyPanel = expandedCard.locator('.newsroom-why');
    await expect(whyPanel).toBeVisible();
    const whyCursors = await whyPanel.evaluate((el) => ({
      panel: window.getComputedStyle(el).cursor,
      btn: window.getComputedStyle(el.querySelector('.newsroom-why__quick button')!).cursor,
    }));
    expect(whyCursors.panel).toBe('default');
    expect(whyCursors.btn).toBe('pointer');
    await whyPanel.locator('.newsroom-why__reasons').click();
    await expect(postPage).toHaveCount(0);
    await scorePill.click();
    await expect(whyPanel).toHaveCount(0);

    // Verify windowed rendering: only 36 cards mount initially out of 45 posts, with `Show more posts` button!
    await expect(main.locator('.newsroom-card')).toHaveCount(36);
    const showMoreBtn = main.getByRole('button', { name: /Show more posts \(9 more\)/ });
    await expect(showMoreBtn).toBeAttached();
    // Clicking (or scrolling to) the load-more footer expands the remaining 9 cards via button/IntersectionObserver.
    await showMoreBtn.evaluate((el) => (el as HTMLButtonElement).click());
    await expect(main.locator('.newsroom-card')).toHaveCount(45);
    await assertLayoutInvariants(page, 'Feed Windowed Render & Expandable Summary Desktop Light');

    const hitsAfterFirstLoadA = digestHitsA;
    expect(hitsAfterFirstLoadA).toBeGreaterThanOrEqual(1);

    // Step 3: click the post title directly -> opens post page showing BOTH 1-line & fuller summary,
    //         with Refetch & Open original on the sticky pinned top header bar and NO Pin/Remind in the bottom bar!
    await main.locator('.newsroom-card', { hasText: summaryText }).first().locator('.newsroom-card__title-btn').click();
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(new RegExp(`/journal/${setup.cardA0}$`));
    const postSummaryBox = postPage.getByRole('region', { name: 'AI post summary' });
    await expect(postSummaryBox).toContainText(summaryText);
    await expect(postSummaryBox).toContainText('第一點：系統設計聚焦高併發排程與分片策略');
    const postHead = postPage.locator('.feed-post-page__head');
    await expect(postHead.getByRole('button', { name: 'Refetch' })).toBeVisible();
    await expect(postHead.getByRole('link', { name: 'Open original' })).toBeVisible();
    await expect(postPage.locator('.feed-post-page__actions').getByRole('button', { name: /^Pin/ })).toHaveCount(0);
    await expect(postPage.locator('.feed-post-page__actions').getByRole('button', { name: /Remind/ })).toHaveCount(0);
    await expect(postPage.locator('.feed-post-page__actions').getByRole('button', { name: 'Refetch' })).toHaveCount(0);
    await expect(postPage.locator('.feed-post-page__actions').getByRole('button', { name: 'Summarize post' })).toHaveCount(0);
    await expect(postPage.locator('.feed-post-page__actions').getByRole('button', { name: 'Save to Space…' })).toHaveCount(0);
    // Comments load once and comment header bar buttons include matching icons (sparkle + sync) alongside labels!
    const commentsRegion = postPage.getByRole('region', { name: 'Comments' });
    await expect(commentsRegion.getByText('這篇架構分析非常清楚！')).toBeVisible({ timeout: 10_000 });
    await expect(commentsRegion.getByRole('button', { name: 'Summarize' }).locator('svg')).toHaveCount(1);
    await expect(commentsRegion.getByRole('button', { name: 'Refresh' }).locator('svg')).toHaveCount(1);
    const commentsHitsAfterFirstOpen = pttCommentsHitsA0;
    expect(commentsHitsAfterFirstOpen).toBeGreaterThanOrEqual(1);

    // 3. Space-scoped Back/Forward history isolation:
    //    While Post A0 is open in Space A -> click Space B in desktop sidebar -> Space A & Post A0 are unwound to idx=0,
    //    and browser Back & Forward MUST stay strictly in Space B!
    const sidebar = page.locator('aside.sidebar');
    await sidebar.getByRole('link', { name: new RegExp(`NavCache Dcard ${marker}`) }).click();
    await expect(page).toHaveURL(new RegExp(`vault=${vaultB}`));
    await expect(main.getByText(`SpaceB Dcard Post 0 ${marker}`)).toBeVisible({ timeout: 15_000 });
    // Space A & Post A0 were completely unwound to idx=0 (no in-app Back entry exists behind Space B!).
    await expect
      .poll(() => page.evaluate(() => (window.history.state as { idx?: number } | null)?.idx ?? 0))
      .toBe(0);

    // Browser Forward from Space B MUST NOT jump into Space A's stale Post A0 (idx=1 from previous epoch)!
    await page.goForward().catch(() => undefined);
    await page.waitForTimeout(300);
    expect(page.url()).toContain(`vault=${vaultB}`);
    await expect(postPage).toHaveCount(0);

    // Non-zero rootIdx boundary guard: Space B (idx=0) -> Global Settings (idx=1) -> sidebar switch to Space A (rootIdx=1)
    // -> browser Back from Space A MUST bounce back to Space A and NEVER leak into Space B at idx=0!
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await sidebar.getByRole('link', { name: new RegExp(`NavCache PTT ${marker}`) }).click();
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(new RegExp(`/journal/${setup.cardA0}$`));
    // Returning to Space A with Post A0 already open hydrates cached PTT comments at 0ms with ZERO extra `/api/feeds/ptt/comments` requests!
    await expect(commentsRegion.getByText('這篇架構分析非常清楚！')).toBeVisible({ timeout: 3_000 });
    expect(pttCommentsHitsA0).toBe(commentsHitsAfterFirstOpen);
    // Explicit Refresh in comments bar bypasses cache and triggers a fresh `/api/feeds/ptt/comments?refresh=1` request.
    await commentsRegion.getByRole('button', { name: 'Refresh' }).click();
    await expect.poll(() => pttCommentsHitsA0).toBe(commentsHitsAfterFirstOpen + 1);
    // First Back from restored Post A0 returns to Space A's feed list (rootIdx=1), NEVER Space B!
    await page.goBack();
    await expect(postPage).toHaveCount(0);
    expect(page.url()).toContain(`vault=${vaultA}`);
    // Second Back from Space A's root (idx=1 -> idx=0 Space B) MUST be blocked and stay on Space A!
    await page.goBack().catch(() => undefined);
    await page.waitForTimeout(300);
    expect(page.url()).toContain(`vault=${vaultA}`);
    await expect(postPage).toHaveCount(0);
    await expect(main.getByText(summaryTextUnread)).toBeVisible({ timeout: 5_000 });
    // Fresh SWR cache served Space A with ZERO redundant `/api/feeds/digest?vaultId=<vaultA>` requests!
    expect(digestHitsA).toBe(hitsAfterFirstLoadA);

    // Within Space B: switch back to Space B -> open Post B0 -> browser Back returns to Space B feed -> browser Forward returns to Post B0!
    await sidebar.getByRole('link', { name: new RegExp(`NavCache Dcard ${marker}`) }).click();
    await expect(page).toHaveURL(new RegExp(`vault=${vaultB}`));
    await main.getByText(`SpaceB Dcard Post 0 ${marker}`).first().click();
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await page.goBack();
    await expect(postPage).toHaveCount(0);
    expect(page.url()).toContain(`vault=${vaultB}`);
    await page.goForward();
    await expect(postPage).toBeVisible({ timeout: 10_000 });

    // Switch back to Space A, then verify Space A -> Global Settings -> browser Back -> Post A2 -> browser Back NEVER traps in Post A2!
    await sidebar.getByRole('link', { name: new RegExp(`NavCache PTT ${marker}`) }).click();
    await expect(page).toHaveURL(new RegExp(`vault=${vaultA}`));
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await page.goBack();
    expect(page.url()).toContain(`vault=${vaultA}`);
    await main.getByText(`SpaceA PTT Post 2 ${marker}`).first().click();
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await page.goBack();
    await expect(postPage).toHaveCount(0);
    expect(page.url()).toContain(`vault=${vaultA}`);

    // 4. Fresh reload onto Space A while `/api/feeds/digest` is delayed 4s -> persisted localStorage cache renders
    //    the AI summary immediately BEFORE the delayed network response arrives!
    delayDigestMs = 4000;
    await page.goto(`/journal?vault=${encodeURIComponent(vaultA)}`);
    await expect(main.getByText(summaryTextUnread)).toBeVisible({ timeout: 2500 });
    delayDigestMs = 0;

    // Verify 390px Dark mobile layout invariants on the windowed feed list with expanded summary AND sticky post header!
    await main.locator('.newsroom-card__tldr', { hasText: summaryTextUnread }).first().click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'Feed Windowed Expandable Summary Mobile 390px Dark', { expectDark: true });

    // Open unread post #3 (no summary yet -> shows Summarize post + Refetch + Open original as compact icon buttons on 390px sticky top bar!).
    await main.getByRole('button', { name: new RegExp(`SpaceA PTT Post 3 ${marker}`) }).first().click();
    await expect(postPage).toBeVisible({ timeout: 10_000 });
    await expect(postPage.locator('.feed-post-page__head').getByRole('button', { name: 'Summarize post' })).toBeVisible();
    await expect(postPage.locator('.feed-post-page__head').getByRole('button', { name: 'Refetch' })).toBeVisible();
    await expect(postPage.locator('.feed-post-page__head').getByRole('link', { name: 'Open original' })).toBeVisible();
    await assertLayoutInvariants(page, 'Feed Post Sticky Top Bar Actions Mobile 390px Dark', { expectDark: true });
    // Also verify mid-width tablet compact seam (768px) on the sticky post top bar.
    await page.setViewportSize({ width: 768, height: 1024 });
    await assertLayoutInvariants(page, 'Feed Post Sticky Top Bar Actions Tablet 768px Dark', { expectDark: true });
    await page.setViewportSize({ width: 390, height: 844 });

    // 5. Per-Space AI summary language in Space Settings -> Feed algorithm:
    //    PTT space defaults to `Auto (繁體中文)`, switches cleanly to `English` (`en`), persists across reload,
    //    and invalidates the previously cached `zh-Hant` summary when returning to Space A!
    await page.goto(`/vault/${encodeURIComponent(vaultA)}/algorithm`);
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    const spaceLangSelect = page.getByLabel('Space summary language');
    await expect(spaceLangSelect).toBeVisible({ timeout: 15_000 });
    await expect(spaceLangSelect).toHaveValue('');
    await expect(spaceLangSelect.locator('option[value=""]')).toContainText('繁體中文');
    await assertLayoutInvariants(page, 'Feed Space Summary Language Mobile 390px Dark', { expectDark: true });
    await spaceLangSelect.selectOption('en');
    await expect(page.getByText(/Summary language set to English/)).toBeVisible({ timeout: 10_000 });
    await page.reload();
    await expect(page.getByLabel('Space summary language')).toHaveValue('en', { timeout: 15_000 });
    await page.setViewportSize({ width: 1280, height: 800 });

    // Verify switching summaryLang invalidated Space A's cached digest (triggers a fresh fetch instead of stale cache).
    const hitsBeforeReturnA = digestHitsA;
    await page.goto(`/journal?vault=${encodeURIComponent(vaultA)}`);
    await expect.poll(() => digestHitsA, { timeout: 10_000 }).toBeGreaterThan(hitsBeforeReturnA);

    guard.assertClean();
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    for (const vid of [vaultA, vaultB]) {
      if (vid) {
        await page
          .evaluate(async (id) => {
            await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
          }, vid)
          .catch(() => undefined);
      }
    }
  }
});

test('Wave B sensitive-board privacy: hides sensitive posts from Search, Command Palette, unread badges, sidebar previews, Latest & All Feeds until opted in', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const guard = watchPageErrors(page);
  const marker = `wb-sens-${Date.now().toString(36)}`;
  const spaceName = `PrivFeed ${marker}`;
  const sensTitle = `Sensitive Secret Story ${marker}`;
  const sensTitle2 = `Sensitive Second Story ${marker}`;
  const sensBody = `sensbodytoken${marker}`;
  const pubTitle = `Public Tech Story ${marker}`;
  const pubBody = `pubbodytoken${marker}`;
  let vaultId = '';

  await signInDemo(page, 'demo');

  try {
    // 1. Create a Feed Space with `dcard:sex` marked sensitive (calmMode off so unread badges activate once seen.at > 0).
    const created = await page.evaluate(
      async ({ name }) => {
        const vRes = await fetch('/api/vaults', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            chat: {
              feed: {
                enabled: true,
                calmMode: false,
                dcardBoards: ['tech_job', 'sex'],
                sensitiveSources: ['dcard:sex'],
              },
            },
          }),
        });
        if (!vRes.ok) throw new Error(`Create vault failed: ${vRes.status}`);
        const vault = (await vRes.json()) as { id: string };
        const fRes = await fetch(`/api/vaults/${encodeURIComponent(vault.id)}/feeds`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Bridge' }),
        });
        if (!fRes.ok) throw new Error(`Create feed bridge failed: ${fRes.status}`);
        const feed = (await fRes.json()) as { token: string };
        return { vaultId: vault.id, token: feed.token };
      },
      { name: spaceName },
    );
    vaultId = created.vaultId;

    // Wait for initial cold-boot sync to complete on Quick notes before pushing cards.
    await page.goto('/journal?vault=notes-u-demo');
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 45_000 });

    // 2. Push ONLY a sensitive post (`dcard:sex`) -> sidebar preview must show "Sensitive posts hidden" (never leaking title).
    const pushSensOk = await page.evaluate(
      async ({ token, m, title, body }) => {
        const now = Date.now();
        const res = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            items: [
              {
                externalId: `dcard:290001-${m}`,
                platform: 'dcard',
                dcardForum: 'sex',
                dcardForumName: '西斯',
                title,
                text: body,
                url: `https://www.dcard.tw/f/sex/p/290001`,
                author: '匿名',
                dcardAuthorGender: 'F',
                dcardLikeCount: 880,
                dcardCommentCount: 140,
                publishedAt: now,
              },
            ],
          }),
        });
        return res.ok;
      },
      { token: created.token, m: marker, title: sensTitle, body: sensBody },
    );
    expect(pushSensOk).toBe(true);

    // Pull the sensitive card into the client and verify sidebar preview masks it cleanly.
    await page.reload();
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });
    const sidebarRow = page.locator('.sidebar .nav-chat', { hasText: spaceName }).first();
    await expect(sidebarRow).toBeVisible({ timeout: 15_000 });
    await expect(sidebarRow).toContainText('Sensitive posts hidden', { timeout: 15_000 });
    await expect(sidebarRow).not.toContainText(sensTitle);

    // 3. Global Search (`/search`) MUST exclude sensitive posts by title and body.
    await page.goto(`/search?q=${encodeURIComponent(sensTitle)}`);
    await expect(page.getByText(`No results for “${sensTitle}”.`)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.search-results')).toHaveCount(0);
    await page.goto(`/search?q=${encodeURIComponent(sensBody)}`);
    await expect(page.getByText(`No results for “${sensBody}”.`)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.search-results')).toHaveCount(0);

    // 4. Command Palette (`Ctrl+K`) MUST exclude sensitive posts from `Notes` search hits (`#palette-card-*`).
    await page.keyboard.press('ControlOrMeta+k');
    const palette = page.getByRole('dialog', { name: 'Commands' });
    await expect(palette).toBeVisible({ timeout: 10_000 });
    await palette.locator('.palette__input').fill(sensTitle);
    await expect(palette.locator('.palette__item[id^="palette-card-"]')).toHaveCount(0);
    await expect(palette.locator('#palette-search-all-results')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    // Wait for CommandPalette's `useBackToClose` `history.back()` unwind to settle before calling `page.goto`.
    await expect
      .poll(() =>
        page.evaluate(() => !!(window.history.state as { usr?: { overlay?: boolean } } | null)?.usr?.overlay),
      )
      .toBe(false);

    // 5. Opening the Feed Space (with a card present) also persists `seen[vaultId].at > 0` for unread badge tracking.
    //    For You and Latest hide the sensitive post and offer "Show sensitive"; `?sensitive=1` survives reload.
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const main = page.locator('main.main');
    await expect(main.locator('.newsroom-empty')).toContainText(/sensitive/i, { timeout: 15_000 });
    await expect(main.getByRole('button', { name: 'Show sensitive' })).toBeVisible();
    await expect(main.getByText(sensTitle)).toHaveCount(0);

    await pickMenu(page, /^Feed view/, 'Latest');
    await expect(main.getByRole('button', { name: 'Show sensitive' })).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText(sensTitle)).toHaveCount(0);

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}&sensitive=1`);
    await expect(main.getByText(sensTitle)).toBeVisible({ timeout: 15_000 });
    await expect(main.locator('.feed-sensitive-badge').first()).toHaveText('Sensitive');
    await page.reload();
    await expect(main.getByText(sensTitle)).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });

    // 6. Now that `seen[vaultId].at > 0` is genuinely persisted, leave the space and push a NEW sensitive post (`sensTitle2`)
    //    strictly newer than BOTH `seen.at` AND the upcoming `pubTitle` (using a single monotonic timestamp pair so CI reload
    //    latency can never invert `sensTitle2 > pubTitle > seen.at`).
    await page.goto('/journal?vault=notes-u-demo');
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });

    const monotonicBase = Date.now();
    const pubPublishedAt = monotonicBase + 20_000;
    const sens2PublishedAt = monotonicBase + 35_000;

    const pushSens2Ok = await page.evaluate(
      async ({ token, m, title, publishedAt }) => {
        const res = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            items: [
              {
                externalId: `dcard:290003-${m}`,
                platform: 'dcard',
                dcardForum: 'sex',
                dcardForumName: '西斯',
                title,
                text: 'Second unread sensitive post strictly newer than seen.at.',
                url: 'https://www.dcard.tw/f/sex/p/290003',
                author: '匿名',
                dcardAuthorGender: 'F',
                dcardLikeCount: 990,
                dcardCommentCount: 210,
                publishedAt,
              },
            ],
          }),
        });
        return res.ok;
      },
      { token: created.token, m: marker, title: sensTitle2, publishedAt: sens2PublishedAt },
    );
    expect(pushSens2Ok).toBe(true);

    await page.reload();
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });
    const sidebarAfterSens2 = page.locator('.sidebar .nav-chat', { hasText: spaceName }).first();
    await expect(sidebarAfterSens2).toContainText('Sensitive posts hidden', { timeout: 15_000 });
    await expect(sidebarAfterSens2).not.toContainText(sensTitle2);
    await expect(sidebarAfterSens2.locator('.nav-item__badge')).toHaveCount(0);

    // Push ONE non-sensitive post (`pubTitle`, guaranteed older than `sensTitle2` and strictly newer than `seen.at`) ->
    // unread badge MUST be exact `1` (never `2`, since both `sensTitle2` and `pubTitle` are newer than `seen.at`!),
    // and sidebar preview MUST show `pubTitle` (never the strictly newer `sensTitle2`).
    const pushPubOk = await page.evaluate(
      async ({ token, m, title, body, publishedAt }) => {
        const res = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            items: [
              {
                externalId: `dcard:290002-${m}`,
                platform: 'dcard',
                dcardForum: 'tech_job',
                dcardForumName: '科技業',
                title,
                text: body,
                url: `https://www.dcard.tw/f/tech_job/p/290002`,
                author: '工程師',
                dcardAuthorGender: 'M',
                dcardLikeCount: 120,
                dcardCommentCount: 18,
                publishedAt,
              },
            ],
          }),
        });
        return res.ok;
      },
      { token: created.token, m: marker, title: pubTitle, body: pubBody, publishedAt: pubPublishedAt },
    );
    expect(pushPubOk).toBe(true);

    await page.reload();
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });
    const sidebarRowAfter = page.locator('.sidebar .nav-chat', { hasText: spaceName }).first();
    await expect(sidebarRowAfter).toContainText(pubTitle, { timeout: 15_000 });
    await expect(sidebarRowAfter).not.toContainText(sensTitle);
    await expect(sidebarRowAfter).not.toContainText(sensTitle2);
    await expect(sidebarRowAfter.locator('.nav-item__badge')).toHaveText('1', { timeout: 10_000 });

    // Direct sensitive-board filter (now that >=2 boards have posts) auto-shows sensitive post and hides the `Sensitive` toggle chip.
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(main.getByText(pubTitle)).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText(sensTitle)).toHaveCount(0);
    await pickMenu(page, /^Filter by source/, /Dcard sex · Sensitive/);
    await expect(page.locator('.filter-bar__chips').getByRole('button', { name: 'Sensitive', exact: true })).toHaveCount(0);
    await expect(main.getByText(sensTitle)).toBeVisible({ timeout: 15_000 });
    await page.locator('.filter-bar__chips').getByRole('button', { name: 'Clear all' }).click();
    await expect(main.getByText(sensTitle)).toHaveCount(0);

    // Positive control on Search and Command Palette: non-sensitive post IS found, sensitive post remains hidden.
    await page.goto(`/search?q=${encodeURIComponent(pubTitle)}`);
    await expect(page.locator('.search-results')).toContainText(pubTitle, { timeout: 15_000 });
    await expect(page.locator('.search-results')).not.toContainText(sensTitle);

    await page.keyboard.press('ControlOrMeta+k');
    await expect(palette).toBeVisible({ timeout: 10_000 });
    await palette.locator('.palette__input').fill(pubTitle);
    await expect(palette.locator('.palette__item[id^="palette-card-"]', { hasText: pubTitle }).first()).toBeVisible({ timeout: 10_000 });
    await palette.locator('.palette__input').fill(sensTitle);
    await expect(palette.locator('.palette__item[id^="palette-card-"]')).toHaveCount(0);
    await expect(palette.locator('#palette-search-all-results')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(palette).toHaveCount(0);
    // Wait for CommandPalette's `useBackToClose` `history.back()` unwind to settle before calling `page.goto`.
    await expect
      .poll(() =>
        page.evaluate(() => !!(window.history.state as { usr?: { overlay?: boolean } } | null)?.usr?.overlay),
      )
      .toBe(false);

    // 7. All Feeds (`/journal?feeds=1`) hides sensitive post by default and shows it with `?sensitive=1`.
    await page.goto('/journal?feeds=1');
    await expect(main.getByText(pubTitle)).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText(sensTitle)).toHaveCount(0);
    await page.goto('/journal?feeds=1&sensitive=1');
    await expect(main.getByText(sensTitle)).toBeVisible({ timeout: 15_000 });

    // Layout invariants across Desktop Light, 768px Tablet, and 390px Dark Mobile.
    await assertLayoutInvariants(page, 'Sensitive Privacy All Feeds Desktop Light');
    await page.setViewportSize({ width: 768, height: 1024 });
    await assertLayoutInvariants(page, 'Sensitive Privacy All Feeds 768px Tablet');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(page, 'Sensitive Privacy All Feeds Mobile 390px Dark', { expectDark: true });
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1280, height: 800 });

    guard.assertClean();
  } finally {
    await page.goto('/settings').catch(() => undefined);
    if (vaultId) {
      await page
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
  }
});

test('Wave B Like & Save bookmarks: reload persistence, For You / Latest / EntrySheet sync, ?saved=1 filter, and Demo vs Sam cross-account isolation', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const demoCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const samCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  const marker = `wb-save-${Date.now().toString(36)}`;
  const alphaTitle = `Alpha Bookmark Story ${marker}`;
  const betaTitle = `Beta Bookmark Story ${marker}`;
  let vaultId = '';

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');

    // 1. Demo creates a shared Feed Space, invites Sam as editor, and pushes 2 posts.
    const setup = await demoPage.evaluate(
      async ({ m, alpha, beta }) => {
        const vRes = await fetch('/api/vaults', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: `Feed ${m.slice(-4)}`,
            chat: { feed: { enabled: true, defaultMode: 'for-you', dcardBoards: ['tech_job'] } },
          }),
        });
        if (!vRes.ok) throw new Error(`Create vault failed: ${vRes.status}`);
        const vault = (await vRes.json()) as { id: string };

        const mRes = await fetch(`/api/vaults/${encodeURIComponent(vault.id)}/members`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'sam@demo.test', role: 'editor' }),
        });
        if (!mRes.ok) throw new Error(`Add Sam member failed: ${mRes.status}`);

        const fRes = await fetch(`/api/vaults/${encodeURIComponent(vault.id)}/feeds`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Bridge' }),
        });
        if (!fRes.ok) throw new Error(`Create feed bridge failed: ${fRes.status}`);
        const feed = (await fRes.json()) as { token: string };

        const now = Date.now();
        const pRes = await fetch('/api/feeds/push', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${feed.token}` },
          body: JSON.stringify({
            items: [
              {
                externalId: `dcard:291001-${m}`,
                platform: 'dcard',
                dcardForum: 'tech_job',
                dcardForumName: '科技業',
                title: alpha,
                text: 'Alpha post body for Like and Save sync verification.',
                url: 'https://www.dcard.tw/f/tech_job/p/291001',
                author: '國立臺灣大學',
                dcardAuthorGender: 'M',
                dcardLikeCount: 150,
                dcardCommentCount: 22,
                dcardCollectionCount: 40,
                publishedAt: now - 5 * 60_000,
              },
              {
                externalId: `dcard:291002-${m}`,
                platform: 'dcard',
                dcardForum: 'tech_job',
                dcardForumName: '科技業',
                title: beta,
                text: 'Beta post body for cross-account isolation verification.',
                url: 'https://www.dcard.tw/f/tech_job/p/291002',
                author: '國立清華大學',
                dcardAuthorGender: 'F',
                dcardLikeCount: 95,
                dcardCommentCount: 11,
                dcardCollectionCount: 20,
                publishedAt: now - 3 * 60_000,
              },
            ],
          }),
        });
        if (!pRes.ok) throw new Error(`Push failed: ${pRes.status}`);
        return { vaultId: vault.id };
      },
      { m: marker, alpha: alphaTitle, beta: betaTitle },
    );
    vaultId = setup.vaultId;

    // 2. Demo Likes & Saves Alpha in For You -> verifies sync into Latest (`mode=stream`) & toggling in Latest ->
    //    verifies sync into EntrySheet -> verifies full page reload persistence on `?saved=1` (For You + Latest).
    await demoPage.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    const demoMain = demoPage.locator('main.main');
    const demoChips = demoPage.locator('.filter-bar__chips');
    const alphaCard = demoMain.locator('.newsroom-card', { hasText: alphaTitle }).first();
    await expect(alphaCard).toBeVisible({ timeout: 15_000 });

    await Promise.all([
      demoPage.waitForResponse((r) => r.url().includes('/api/feeds/feedback') && r.request().method() === 'POST' && r.ok()),
      alphaCard.getByRole('button', { name: /^Like\b/ }).click(),
    ]);
    await expect(alphaCard.getByRole('button', { name: /^Unlike\b/ })).toHaveAttribute('aria-pressed', 'true');

    await Promise.all([
      demoPage.waitForResponse((r) => r.url().includes('/api/feeds/feedback') && r.request().method() === 'POST' && r.ok()),
      alphaCard.getByRole('button', { name: /^Save\b/ }).click(),
    ]);
    await expect(alphaCard.getByRole('button', { name: /^Remove saved\b/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(demoChips.getByRole('button', { name: 'Saved', exact: true })).toBeVisible();

    // Switch to Latest (`mode=stream`) -> verify `.bubble--feed` shows synced Like & Save active states,
    // and test toggling Like OFF and back ON directly from Latest mode.
    await pickMenu(demoPage, /^Feed view/, 'Latest');
    const alphaBubble = demoMain.locator('.bubble--feed', { hasText: alphaTitle }).first();
    await expect(alphaBubble).toBeVisible({ timeout: 15_000 });
    await expect(alphaBubble.locator('.bubble__feed-action--like')).toHaveAttribute('aria-pressed', 'true');
    await expect(alphaBubble.locator('.bubble__feed-action--save')).toHaveAttribute('aria-pressed', 'true');

    await Promise.all([
      demoPage.waitForResponse((r) => r.url().includes('/api/feeds/feedback') && r.request().method() === 'POST' && r.ok()),
      alphaBubble.locator('.bubble__feed-action--like').click(),
    ]);
    await expect(alphaBubble.locator('.bubble__feed-action--like')).toHaveAttribute('aria-pressed', 'false');

    await Promise.all([
      demoPage.waitForResponse((r) => r.url().includes('/api/feeds/feedback') && r.request().method() === 'POST' && r.ok()),
      alphaBubble.locator('.bubble__feed-action--like').click(),
    ]);
    await expect(alphaBubble.locator('.bubble__feed-action--like')).toHaveAttribute('aria-pressed', 'true');

    // Open Alpha in Post Detail (`EntrySheet` / `.feed-post-page`), verify Liked & Saved, mark read implicitly.
    await pickMenu(demoPage, /^Feed view/, 'For You');
    await demoMain.locator('.newsroom-card', { hasText: alphaTitle }).first().getByText(alphaTitle).click();
    const postPage = demoPage.locator('.feed-post-page');
    await expect(postPage).toBeVisible({ timeout: 15_000 });
    await expect(postPage.getByRole('button', { name: 'Liked', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(postPage.getByRole('button', { name: 'Saved', exact: true })).toHaveAttribute('aria-pressed', 'true');

    const encodedVaultId = encodeURIComponent(vaultId);
    const coldGotoAndAwaitDigest = async (targetPage: import('@playwright/test').Page, url: string) => {
      // Tear down the current document first so no stale pre-navigation /api/feeds/digest
      // (e.g. from background warmup) can satisfy waitForResponse on the fresh load.
      await targetPage.goto('about:blank');
      const [digestRes] = await Promise.all([
        targetPage.waitForResponse(
          (r) =>
            r.request().method() === 'GET' &&
            /\/api\/feeds\/digest(?:\?.*)?$/.test(r.url()) &&
            r.url().includes(encodedVaultId) &&
            r.ok(),
        ),
        targetPage.goto(url),
      ]);
      const payload = (await digestRes.json()) as {
        votes?: Record<string, number>;
        saved?: Record<string, number>;
      };
      // Wait for React to commit hydrated votes/saved state from the freshly received digest payload.
      await targetPage.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );
      return payload;
    };

    // Reload directly on `?saved=1` -> read + saved Alpha still appears with Liked & Saved active in For You & Latest!
    const demoSavedDigest = await coldGotoAndAwaitDigest(demoPage, `/journal?vault=${encodedVaultId}&saved=1`);
    const demoSavedIds = Object.keys(demoSavedDigest.saved ?? {});
    expect(demoSavedIds).toHaveLength(1);
    const alphaCardId = demoSavedIds[0]!;
    expect(demoSavedDigest.votes?.[alphaCardId]).toBe(1);
    expect(demoSavedDigest.saved?.[alphaCardId]).toBeGreaterThan(0);
    await expect(demoMain.locator('.newsroom-card', { hasText: alphaTitle }).first()).toBeVisible({ timeout: 15_000 });
    await expect(demoMain.locator('.newsroom-card', { hasText: betaTitle })).toHaveCount(0);
    await expect(demoMain.locator('.newsroom-card', { hasText: alphaTitle }).first().getByRole('button', { name: /^Unlike\b/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(demoMain.locator('.newsroom-card', { hasText: alphaTitle }).first().getByRole('button', { name: /^Remove saved\b/ })).toHaveAttribute('aria-pressed', 'true');

    await pickMenu(demoPage, /^Feed view/, 'Latest');
    await expect(demoMain.locator('.bubble--feed', { hasText: alphaTitle }).first().locator('.bubble__feed-action--like')).toHaveAttribute('aria-pressed', 'true');
    await expect(demoMain.locator('.bubble--feed', { hasText: alphaTitle }).first().locator('.bubble__feed-action--save')).toHaveAttribute('aria-pressed', 'true');

    // Layout invariants on Demo (Desktop Light, 768px Tablet, 390px Dark Mobile).
    await assertLayoutInvariants(demoPage, 'Like Save Latest Saved Desktop Light');
    await demoPage.setViewportSize({ width: 768, height: 1024 });
    await assertLayoutInvariants(demoPage, 'Like Save Latest Saved 768px Tablet');
    await demoPage.setViewportSize({ width: 390, height: 844 });
    await demoPage.emulateMedia({ colorScheme: 'dark' });
    await demoPage.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(demoPage, 'Like Save Latest Saved Mobile 390px Dark', { expectDark: true });
    await demoPage.evaluate(() => document.documentElement.removeAttribute('data-theme'));
    await demoPage.emulateMedia({ colorScheme: 'light' });
    await demoPage.setViewportSize({ width: 1280, height: 800 });

    // 3. Sam (different account) opens the SAME shared Feed Space -> verify both the server `/api/feeds/digest` payload
    //    and hydrated DOM enforce strict cross-account isolation: Demo's Like & Save on Alpha MUST NOT leak to Sam!
    const samInitialDigest = await coldGotoAndAwaitDigest(samPage, `/journal?vault=${encodedVaultId}`);
    expect(samInitialDigest.votes?.[alphaCardId]).toBeUndefined();
    expect(samInitialDigest.saved?.[alphaCardId]).toBeUndefined();
    expect(Object.keys(samInitialDigest.votes ?? {})).toHaveLength(0);
    expect(Object.keys(samInitialDigest.saved ?? {})).toHaveLength(0);
    const samMain = samPage.locator('main.main');
    const samChips = samPage.locator('.filter-bar__chips');
    const samAlpha = samMain.locator('.newsroom-card', { hasText: alphaTitle }).first();
    const samBeta = samMain.locator('.newsroom-card', { hasText: betaTitle }).first();
    await expect(samAlpha).toBeVisible({ timeout: 15_000 });
    await expect(samBeta).toBeVisible({ timeout: 15_000 });

    await expect(samAlpha.getByRole('button', { name: /^Like\b/ })).toHaveAttribute('aria-pressed', 'false');
    await expect(samAlpha.getByRole('button', { name: /^Save\b/ })).toHaveAttribute('aria-pressed', 'false');
    await expect(samChips.getByRole('button', { name: 'Saved', exact: true })).toHaveCount(0);

    // Sam independently Likes & Saves Beta and reloads on `?saved=1`.
    await Promise.all([
      samPage.waitForResponse((r) => r.url().includes('/api/feeds/feedback') && r.request().method() === 'POST' && r.ok()),
      samBeta.getByRole('button', { name: /^Like\b/ }).click(),
    ]);
    await Promise.all([
      samPage.waitForResponse((r) => r.url().includes('/api/feeds/feedback') && r.request().method() === 'POST' && r.ok()),
      samBeta.getByRole('button', { name: /^Save\b/ }).click(),
    ]);
    const samSavedDigest = await coldGotoAndAwaitDigest(samPage, `/journal?vault=${encodedVaultId}&saved=1`);
    const samSavedIds = Object.keys(samSavedDigest.saved ?? {});
    expect(samSavedIds).toHaveLength(1);
    const betaCardId = samSavedIds[0]!;
    expect(betaCardId).not.toBe(alphaCardId);
    expect(samSavedDigest.votes?.[betaCardId]).toBe(1);
    expect(samSavedDigest.votes?.[alphaCardId]).toBeUndefined();
    expect(samSavedDigest.saved?.[alphaCardId]).toBeUndefined();
    await expect(samMain.locator('.newsroom-card', { hasText: betaTitle }).first()).toBeVisible({ timeout: 15_000 });
    await expect(samMain.locator('.newsroom-card', { hasText: alphaTitle })).toHaveCount(0);

    // 4. Demo reloads All posts -> verify both the server payload and hydrated DOM keep Alpha liked & saved while
    //    Beta remains unliked & unsaved for Demo, then unlike & unsave Alpha from EntrySheet and verify persistence.
    const demoAfterSamDigest = await coldGotoAndAwaitDigest(demoPage, `/journal?vault=${encodedVaultId}&read=all`);
    expect(demoAfterSamDigest.votes?.[alphaCardId]).toBe(1);
    expect(demoAfterSamDigest.saved?.[alphaCardId]).toBeGreaterThan(0);
    expect(demoAfterSamDigest.votes?.[betaCardId]).toBeUndefined();
    expect(demoAfterSamDigest.saved?.[betaCardId]).toBeUndefined();
    const demoAlphaAfter = demoMain.locator('.newsroom-card', { hasText: alphaTitle }).first();
    const demoBeta = demoMain.locator('.newsroom-card', { hasText: betaTitle }).first();
    await expect(demoAlphaAfter).toBeVisible({ timeout: 15_000 });
    await expect(demoAlphaAfter.getByRole('button', { name: /^Unlike\b/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(demoAlphaAfter.getByRole('button', { name: /^Remove saved\b/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(demoBeta).toBeVisible({ timeout: 15_000 });
    await expect(demoBeta.getByRole('button', { name: /^Like\b/ })).toHaveAttribute('aria-pressed', 'false');
    await expect(demoBeta.getByRole('button', { name: /^Save\b/ })).toHaveAttribute('aria-pressed', 'false');

    await demoMain.locator('.newsroom-card', { hasText: alphaTitle }).first().getByText(alphaTitle).click();
    await expect(postPage).toBeVisible({ timeout: 15_000 });
    await Promise.all([
      demoPage.waitForResponse((r) => r.url().includes('/api/feeds/feedback') && r.request().method() === 'POST' && r.ok()),
      postPage.getByRole('button', { name: 'Liked', exact: true }).click(),
    ]);
    await expect(postPage.getByRole('button', { name: 'Like', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await Promise.all([
      demoPage.waitForResponse((r) => r.url().includes('/api/feeds/feedback') && r.request().method() === 'POST' && r.ok()),
      postPage.getByRole('button', { name: 'Saved', exact: true }).click(),
    ]);
    await expect(postPage.getByRole('button', { name: 'Save', exact: true })).toHaveAttribute('aria-pressed', 'false');

    const demoUnsavedDigest = await coldGotoAndAwaitDigest(demoPage, `/journal?vault=${encodedVaultId}&saved=1`);
    expect(Object.keys(demoUnsavedDigest.votes ?? {})).toHaveLength(0);
    expect(Object.keys(demoUnsavedDigest.saved ?? {})).toHaveLength(0);
    await expect(demoMain.locator('.newsroom-empty')).toBeVisible({ timeout: 15_000 });
    await expect(demoMain.locator('.newsroom-card', { hasText: alphaTitle })).toHaveCount(0);

    const demoAllAfterUnlikeDigest = await coldGotoAndAwaitDigest(demoPage, `/journal?vault=${encodedVaultId}&read=all`);
    expect(Object.keys(demoAllAfterUnlikeDigest.votes ?? {})).toHaveLength(0);
    expect(Object.keys(demoAllAfterUnlikeDigest.saved ?? {})).toHaveLength(0);
    const demoAlphaUnliked = demoMain.locator('.newsroom-card', { hasText: alphaTitle }).first();
    await expect(demoAlphaUnliked).toBeVisible({ timeout: 15_000 });
    await expect(demoAlphaUnliked.getByRole('button', { name: /^Like\b/ })).toHaveAttribute('aria-pressed', 'false');
    await expect(demoAlphaUnliked.getByRole('button', { name: /^Save\b/ })).toHaveAttribute('aria-pressed', 'false');

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    await samPage.goto('/settings').catch(() => undefined);
    await demoPage.goto('/settings').catch(() => undefined);
    await samPage
      .evaluate(async () => {
        await fetch('/api/feeds/taste', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resetLearned: true }),
        });
      })
      .catch(() => undefined);
    await demoPage
      .evaluate(async () => {
        await fetch('/api/feeds/taste', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ resetLearned: true }),
        });
      })
      .catch(() => undefined);
    if (vaultId) {
      await demoPage
        .evaluate(async (vid) => {
          await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' });
        }, vaultId)
        .catch(() => undefined);
    }
    await samCtx.close().catch(() => undefined);
    await demoCtx.close().catch(() => undefined);
  }
});

test('Wave B unified per-board AI summary settings: Dcard + RSS comment gating, Space scoping, Cloud-AI-off gate, and Desktop/768px/390px Dark invariants', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const guard = watchPageErrors(page);
  const marker = `wb-ai-${Date.now().toString(36)}`;
  const createdVaultIds: string[] = [];

  // Ensure `aiAvailable: true` so the unified Per-board AI summaries UI renders deterministically on CI runners without remote Workers AI.
  const digestRoutePattern = /\/api\/feeds\/digest(?:\?.*)?$/;
  const digestRouteHandler = async (route: import('@playwright/test').Route) => {
    try {
      const res = await route.fetch();
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!json || typeof json !== 'object') return await route.fulfill({ response: res });
      return await route.fulfill({
        response: res,
        contentType: 'application/json',
        body: JSON.stringify({ ...json, aiAvailable: true }),
      });
    } catch {
      return await route.abort().catch(() => undefined);
    }
  };
  await page.route(digestRoutePattern, digestRouteHandler);

  await signInDemo(page, 'demo');

  try {
    // 1. Create 3 Feed Spaces: Dcard multi-board (Cloud AI on), RSS (non-comment source, Cloud AI on), and Dcard with Cloud AI OFF.
    const setup = await page.evaluate(async (m) => {
      const mkVault = async (name: string, feed: Record<string, unknown>, cloudTranslate: boolean) => {
        const res = await fetch('/api/vaults', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, chat: { feed } }),
        });
        if (!res.ok) throw new Error(`Create vault ${name} failed: ${res.status}`);
        const v = (await res.json()) as { id: string };
        if (!cloudTranslate) {
          const pRes = await fetch(`/api/vaults/${encodeURIComponent(v.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cloud_translate: false }),
          });
          if (!pRes.ok) throw new Error(`Disable cloud_translate failed: ${pRes.status}`);
        }
        return v.id;
      };

      const dcardVaultId = await mkVault(
        `DcardAI ${m}`,
        { enabled: true, dcardBoards: ['tech_job', 'stock'] },
        true,
      );
      const rssVaultId = await mkVault(`RssAI ${m}`, { enabled: true }, true);
      const rssFeedRes = await fetch(`/api/vaults/${encodeURIComponent(rssVaultId)}/feeds`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'push',
          platform: 'rss',
          title: `BlogRSS ${m}`,
          url: `https://rss-${m}.example.test/feed.xml`,
        }),
      });
      if (!rssFeedRes.ok) throw new Error(`Create RSS feed failed: ${rssFeedRes.status}`);
      const rssFeed = (await rssFeedRes.json()) as { token: string };
      const rssPushRes = await fetch('/api/feeds/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rssFeed.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: `rss:item-${m}`,
              platform: 'rss',
              title: `RSS Post ${m}`,
              text: 'Non-comment RSS article.',
              url: `https://rss-${m}.example.test/post-1`,
              publishedAt: Date.now() - 60_000,
            },
          ],
        }),
      });
      if (!rssPushRes.ok) throw new Error(`Push RSS item failed: ${rssPushRes.status}`);

      const noAiVaultId = await mkVault(
        `NoCloudAI ${m}`,
        { enabled: true, dcardBoards: ['tech_job'] },
        false,
      );

      // Reset per-board AI summary toggles cleanly before assertions.
      const tasteResetRes = await fetch('/api/feeds/taste', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          autoDigest: false,
          autoDigestSources: [],
          autoSummarizePosts: false,
          autoSummarizePostSources: [],
          autoSummarizeComments: false,
          autoSummarizeSources: [],
        }),
      });
      if (!tasteResetRes.ok) throw new Error(`Reset taste failed: ${tasteResetRes.status}`);

      return { dcardVaultId, rssVaultId, noAiVaultId };
    }, marker);
    createdVaultIds.push(setup.dcardVaultId, setup.rssVaultId, setup.noAiVaultId);

    const checkResponsiveInvariants = async (prefix: string) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.emulateMedia({ colorScheme: 'light' });
      await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
      await assertLayoutInvariants(page, `${prefix} Desktop 1280px Light`);

      await page.setViewportSize({ width: 768, height: 1024 });
      await assertLayoutInvariants(page, `${prefix} Tablet 768px Light`);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
      await assertLayoutInvariants(page, `${prefix} Mobile 390px Dark`, { expectDark: true });

      await page.evaluate(() => document.documentElement.removeAttribute('data-theme'));
      await page.emulateMedia({ colorScheme: 'light' });
      await page.setViewportSize({ width: 1280, height: 800 });
    };

    // 2. Dcard Space Settings -> Sources & sync (`/vault/:id/feeds`): toggle per-board Auto-digest & Comments on open
    //    (awaiting each server `PUT /api/feeds/taste` so optimistic UI flips persist before navigation).
    await page.goto(`/vault/${encodeURIComponent(setup.dcardVaultId)}/feeds`);
    const dcardAiBlock = page.locator('.feed-cfg__dcard-ai');
    await expect(dcardAiBlock).toBeVisible({ timeout: 15_000 });
    const techGroup = dcardAiBlock.getByRole('group', { name: /Board settings for Dcard 科技業/ });
    await expect(techGroup).toBeVisible();
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      techGroup.getByRole('button', { name: /Background auto-digest for Dcard 科技業/ }).click(),
    ]);
    await expect(techGroup.getByRole('button', { name: /Background auto-digest for Dcard 科技業/ })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      techGroup.getByRole('button', { name: /Auto-summarize comments on open for Dcard 科技業/ }).click(),
    ]);
    await expect(techGroup.getByRole('button', { name: /Auto-summarize comments on open for Dcard 科技業/ })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await checkResponsiveInvariants('Dcard Sources & sync');

    // 3. Dcard Space Settings -> Feed algorithm (`/vault/:id/algorithm`): strictly scoped to Dcard boards (zero RSS bleed),
    //    inherits `/feeds` state, and batch toggles `Post on open` & `Comments on open` persist across reload!
    await page.goto(`/vault/${encodeURIComponent(setup.dcardVaultId)}/algorithm`);
    const algoRegion = page.getByRole('region', { name: 'Per-board AI summaries' });
    await expect(algoRegion).toBeVisible({ timeout: 15_000 });
    await expect(algoRegion).toContainText('Dcard 科技業');
    await expect(algoRegion).toContainText('Dcard 股票');
    await expect(algoRegion).not.toContainText(`rss-${marker}`);

    const algoTechGroup = algoRegion.getByRole('group', { name: 'AI summaries for Dcard 科技業' });
    await expect(algoTechGroup.getByRole('button', { name: 'Background auto-digest for Dcard 科技業' })).toHaveAttribute('aria-pressed', 'true');
    await expect(algoTechGroup.getByRole('button', { name: 'Auto-summarize comments on open for Dcard 科技業' })).toHaveAttribute('aria-pressed', 'true');

    const spaceBatch = algoRegion.getByRole('group', { name: 'Toggle AI summaries for all boards shown' });
    await expect(algoRegion).toContainText('All in this space (2)');
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      spaceBatch.getByRole('button', { name: 'Auto-summarize post on open for all boards in this space' }).click(),
    ]);
    await expect(spaceBatch.getByRole('button', { name: 'Auto-summarize post on open for all boards in this space' })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/feeds/taste') && r.request().method() === 'PUT' && r.ok()),
      spaceBatch.getByRole('button', { name: 'Auto-summarize comments on open for all boards in this space' }).click(),
    ]);
    await expect(spaceBatch.getByRole('button', { name: 'Auto-summarize comments on open for all boards in this space' })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });

    await page.reload();
    await expect(algoRegion).toBeVisible({ timeout: 15_000 });
    await expect(algoRegion.getByRole('group', { name: 'AI summaries for Dcard 股票' }).getByRole('button', { name: 'Auto-summarize post on open for Dcard 股票' })).toHaveAttribute('aria-pressed', 'true');
    await expect(algoRegion.getByRole('group', { name: 'AI summaries for Dcard 股票' }).getByRole('button', { name: 'Auto-summarize comments on open for Dcard 股票' })).toHaveAttribute('aria-pressed', 'true');
    await checkResponsiveInvariants('Dcard Space Algorithm');

    // 4. Cloud-AI-off Space (`/vault/:id/algorithm`): hides Per-board AI summaries and shows Privacy & AI guidance.
    await page.goto(`/vault/${encodeURIComponent(setup.noAiVaultId)}/algorithm`);
    await expect(page.getByText(/Enable Cloud AI in Privacy & AI to turn on per-board auto-digest/i)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('region', { name: 'Per-board AI summaries' })).toHaveCount(0);

    // 5. Global Settings -> Feeds (`/settings/feeds`): shows `All boards (N)` batch row, Dcard rows have `Comments on open`,
    //    and non-comment RSS row omits `Comments on open` (`sourceKeySupportsComments === false`).
    await page.goto('/settings/feeds');
    const globalRegion = page.getByRole('region', { name: 'Per-board AI summaries' });
    await expect(globalRegion).toBeVisible({ timeout: 15_000 });
    await expect(globalRegion).toContainText(/All boards \(\d+\)/);
    const globalDcardRow = globalRegion.locator('.newsroom-board-ai__row', { hasText: 'Dcard 科技業' }).first();
    await expect(globalDcardRow).toBeVisible({ timeout: 15_000 });
    await expect(globalDcardRow.getByRole('button', { name: /Auto-summarize comments on open/ })).toBeVisible();
    const rssRow = globalRegion.locator('.newsroom-board-ai__row', { hasText: `rss-${marker}.example.test` }).first();
    await expect(rssRow).toBeVisible({ timeout: 15_000 });
    await expect(rssRow.getByRole('button', { name: /Background auto-digest/ })).toBeVisible();
    await expect(rssRow.getByRole('button', { name: /Auto-summarize post on open/ })).toBeVisible();
    await expect(rssRow.getByRole('button', { name: /Auto-summarize comments on open/ })).toHaveCount(0);
    await checkResponsiveInvariants('Global Settings Feeds');

    guard.assertClean();
  } finally {
    await page.unroute(digestRoutePattern, digestRouteHandler).catch(() => undefined);
    await page.goto('/settings').catch(() => undefined);
    await page
      .evaluate(async () => {
        await fetch('/api/feeds/taste', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            autoDigest: false,
            autoDigestSources: [],
            autoSummarizePosts: false,
            autoSummarizePostSources: [],
            autoSummarizeComments: false,
            autoSummarizeSources: [],
          }),
        });
      })
      .catch(() => undefined);
    for (const vid of createdVaultIds) {
      await page
        .evaluate(async (id) => {
          await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' });
        }, vid)
        .catch(() => undefined);
    }
  }
});

/** A Feed Space made over the API, with a push bridge that `pushPosts` sends its posts through. */
async function makeFeedSpace(page: Page, name: string, platform: 'ptt' | 'dcard' = 'ptt') {
  return page.evaluate(
    async ({ n, p }) => {
      const json = { 'content-type': 'application/json' };
      const made = await fetch('/api/vaults', { method: 'POST', headers: json, body: JSON.stringify({ name: n, chat: { feed: { enabled: true, defaultMode: 'for-you' } } }) });
      if (!made.ok) throw new Error(`POST /api/vaults failed: ${made.status}`);
      const { id } = (await made.json()) as { id: string };
      const bridge = await fetch(`/api/vaults/${encodeURIComponent(id)}/feeds`, { method: 'POST', headers: json, body: JSON.stringify({ kind: 'push', platform: p, title: 'Bridge' }) });
      if (!bridge.ok) throw new Error(`create push bridge failed: ${bridge.status}`);
      return { id, token: ((await bridge.json()) as { token: string }).token };
    },
    { n: name, p: platform },
  );
}

async function pushPosts(page: Page, token: string, items: Record<string, unknown>[]) {
  await page.evaluate(
    async ({ t, i }) => {
      const res = await fetch('/api/feeds/push', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, body: JSON.stringify({ items: i }) });
      if (!res.ok) throw new Error(`push failed: ${res.status}`);
    },
    { t: token, i: items },
  );
}

const pttPost = (marker: string, n: number, minutesAgo: number, over: Record<string, unknown> = {}) => ({
  externalId: `ptt:Stock:M.${1766700000 + n}.A.${marker}`,
  platform: 'ptt',
  pttBoard: 'Stock',
  author: `writer${n}`,
  title: `[新聞] Post ${n} ${marker}`,
  text: `Body of post ${n} ${marker}.`,
  url: `https://www.ptt.cc/bbs/Stock/M.${1766700000 + n}.A.${String(n).padStart(3, '0')}.html`,
  publishedAt: Date.now() - minutesAgo * 60_000,
  pttPushScore: 10,
  pttPushLabel: '10',
  ...over,
});

test('For You puts posts scrolled past unopened below ones not seen yet, at the next refresh and on other devices', async ({ browser }) => {
  test.setTimeout(120_000);
  const marker = `ps${Date.now().toString(36)}`;
  const phoneCtx = await browser.newContext({ viewport: { width: 390, height: 780 }, colorScheme: 'dark' });
  const laptopCtx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const [phone, laptop] = [await phoneCtx.newPage(), await laptopCtx.newPage()];
  const guards = [watchPageErrors(phone), watchPageErrors(laptop)];
  let feedId = '';
  await laptop.route(/\/api\/feeds\/ptt\/comments(?:\?.*)?$/, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ comments: [], pushCount: 0, booCount: 0, arrowCount: 0, pushScore: 0, totalComments: 0, fetchedAt: Date.now(), cached: true }),
    }),
  );

  const order = (p: Page) =>
    p.locator('.newsroom-story-list .newsroom-card__title').evaluateAll((els) => els.map((el) => Number(/Post (\d+)/.exec(el.textContent ?? '')?.[1])));
  const refresh = async (p: Page) => {
    const answered = p.waitForResponse((res) => res.url().includes('/api/feeds/digest') && res.ok());
    await p.getByRole('button', { name: 'Refresh feed' }).first().click();
    await (await answered).finished();
    await expect(p.locator('.newsroom-story-list')).toBeVisible();
  };
  /** Reads what's on screen, then scrolls until `n` posts have gone off the top. */
  const scrollPast = async (p: Page, n: number) => {
    for (let i = 0; i < n; i++) {
      await p.waitForTimeout(1_700);
      await p.locator('.newsroom-story-list > .newsroom-card').nth(i).evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().bottom + 2));
    }
    await p.waitForTimeout(300);
  };

  try {
    await Promise.all([signInDemo(phone), signInDemo(laptop)]);
    const feed = await makeFeedSpace(laptop, `Passed ${marker}`);
    feedId = feed.id;
    const count = 12;
    await pushPosts(laptop, feed.token, Array.from({ length: count }, (_, i) => pttPost(marker, i + 1, 5 + i, { author: `w${i + 1}${marker}`, text: `Body of post ${i + 1} ${marker}. `.repeat(12) })));
    const inOrder = Array.from({ length: count }, (_, i) => i + 1);
    await laptop.goto(`/journal?vault=${encodeURIComponent(feed.id)}`);
    await expect.poll(() => order(laptop), { timeout: 20_000 }).toHaveLength(count);
    const before = await order(laptop);
    expect([...before].sort((a, b) => a - b)).toEqual(inOrder);

    // Nothing moves while scrolling. Passed ones go below the unseen at the next refresh, in the order they had.
    const passed = before.slice(0, 3);
    await scrollPast(laptop, 3);
    expect(await order(laptop)).toEqual(before);
    await refresh(laptop);
    await expect.poll(async () => (await order(laptop)).slice(-3)).toEqual(passed);
    const lowered = await order(laptop);
    expect([...lowered].sort((a, b) => a - b)).toEqual(inOrder);

    // The score says why.
    const lowest = laptop.locator('.newsroom-story-list > .newsroom-card', { hasText: `Post ${passed[2]} ${marker}` });
    await lowest.getByRole('button', { name: /★/ }).first().click();
    await expect(lowest.getByText('Scrolled past once')).toBeVisible();
    await assertLayoutInvariants(laptop, 'Scrolled past 1280px Light');

    // Opened again, the page still has them there, and so does another device.
    await laptop.reload();
    await expect.poll(() => order(laptop), { timeout: 20_000 }).toEqual(lowered);
    await phone.goto(`/journal?vault=${encodeURIComponent(feed.id)}`);
    await expect.poll(() => order(phone), { timeout: 20_000 }).toEqual(lowered);
    await assertLayoutInvariants(phone, 'Scrolled past 390px Dark');

    // Another view neither lowers them nor says so.
    const explain = async (n: number) => {
      const card = laptop.locator('.newsroom-story-list > .newsroom-card', { hasText: `Post ${n} ${marker}` });
      await card.getByRole('button', { name: /★/ }).first().click();
      await expect(card.getByText(/^Why ranked/)).toBeVisible();
      return card;
    };
    await expect((await explain(passed[0])).getByText('Scrolled past once')).toBeVisible();
    await pickMenu(laptop.locator('main.main'), /^Feed view/, 'Explore');
    await expect.poll(() => order(laptop)).toHaveLength(count);
    expect((await order(laptop)).slice(-3)).not.toEqual(passed);
    await expect((await explain(passed[1])).getByText('Scrolled past once')).toHaveCount(0);
    await pickMenu(laptop.locator('main.main'), /^Feed view/, 'For You');
    await expect.poll(async () => (await order(laptop)).slice(-3)).toEqual(passed);

    // Someone who starts reading before a refresh is answered keeps the order they have, until the next one.
    const refreshSlowly = async (meanwhile: () => Promise<void>, changeAnswer = (json: Record<string, unknown>) => json) => {
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      await laptop.route(/\/api\/feeds\/digest/, async (route) => {
        await held;
        const res = await route.fetch();
        await route.fulfill({ response: res, json: changeAnswer((await res.json()) as Record<string, unknown>) });
      });
      await laptop.locator('main.main').getByRole('button', { name: 'Refresh feed' }).first().click();
      await laptop.waitForTimeout(500);
      const shown = await order(laptop);
      await meanwhile();
      const answered = laptop.waitForResponse((res) => res.url().includes('/api/feeds/digest') && res.ok());
      release();
      await (await answered).finished();
      await laptop.waitForTimeout(800);
      expect(await order(laptop)).toEqual(shown);
      await laptop.unroute(/\/api\/feeds\/digest/);
      return shown;
    };
    // The same with the first post opened meanwhile, though the answer says another device passed the next two.
    const nextIds = await laptop.locator('.newsroom-story-list > .newsroom-card').evaluateAll((els) => els.slice(1, 3).map((el) => el.getAttribute('data-feed-anchor-id') ?? ''));
    await refreshSlowly(
      async () => {
        await laptop.locator('.newsroom-story-list .newsroom-card__title').first().click();
        await expect(laptop.locator('.feed-post-page')).toBeVisible();
      },
      (json) => ({ ...json, passes: { ...(json.passes as object), ...Object.fromEntries(nextIds.map((id) => [id, { times: 3, comments: null }])) } }),
    );
    await laptop.keyboard.press('Escape');
    await expect(laptop.locator('.feed-post-page')).toHaveCount(0);
    await refresh(laptop);
    await expect.poll(() => order(laptop)).toHaveLength(count - 1);
    expect((await order(laptop)).slice(-3)).toEqual(passed);

    const shown = await refreshSlowly(() => scrollPast(laptop, 2));
    await refresh(laptop);
    await expect.poll(async () => (await order(laptop)).slice(-5).sort((x, y) => x - y)).toEqual([...passed, ...shown.slice(0, 2)].sort((x, y) => x - y));

    // Once the space has a PIN, the browser's storage names none of its posts.
    const stored = () => laptop.evaluate((id) => Object.entries(localStorage).some(([k, v]) => k.startsWith('notes.feedPasses') && v.includes(id)), feed.id);
    expect(await stored()).toBe(true);
    const pinned = await laptop.evaluate(
      async ({ id, pin }) =>
        (await fetch(`/api/vaults/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lock: 'pin', pin }) })).status,
      { id: feed.id, pin: await hashPin('1234') },
    );
    expect(pinned).toBe(200);
    await laptop.reload();
    await expect.poll(stored, { timeout: 15_000 }).toBe(false);

    for (const guard of guards) guard.assertClean();
  } finally {
    if (feedId) await laptop.evaluate((v) => fetch(`/api/vaults/${encodeURIComponent(v)}`, { method: 'DELETE' }).then(() => undefined), feedId).catch(() => undefined);
    await phoneCtx.close();
    await laptopCtx.close();
  }
});

test('A Feed Space counts the posts that came since its last visit, and read status follows the account to its other devices', async ({ browser }) => {
  test.setTimeout(120_000);
  const marker = `rs${Date.now().toString(36)}`;
  const feedName = `Unread feed ${marker}`;
  const homeName = `Personal ${marker}`;
  const device = () => browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
  const [phoneCtx, laptopCtx] = [await device(), await device()];
  const [phone, laptop] = [await phoneCtx.newPage(), await laptopCtx.newPage()];
  const guards = [watchPageErrors(phone), watchPageErrors(laptop)];
  const noComments = (p: Page) =>
    p.route(/\/api\/feeds\/ptt\/comments(?:\?.*)?$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ comments: [], pushCount: 0, booCount: 0, arrowCount: 0, pushScore: 0, totalComments: 0, fetchedAt: Date.now(), cached: true }),
      }),
    );
  await Promise.all([noComments(phone), noComments(laptop)]);
  const row = (p: Page, name: string) => p.locator('.nav-chat', { hasText: name }).first();
  const badge = (p: Page, name = feedName) => row(p, name).locator('.nav-item__badge');
  const post = (p: Page, n: number) => p.locator('.newsroom-card__inner', { hasText: `Post ${n} ${marker}` }).first();
  const synced = (p: Page) => expect(p.locator('.sync-badge[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 20_000 });
  const created: string[] = [];

  try {
    await Promise.all([signInDemo(phone), signInDemo(laptop)]);
    const feed = await makeFeedSpace(phone, feedName);
    created.push(feed.id);
    const homeId = await phone.evaluate(async (name) => {
      const res = await fetch('/api/vaults', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }) });
      return ((await res.json()) as { id: string }).id;
    }, homeName);
    created.push(homeId);
    await pushPosts(phone, feed.token, [pttPost(marker, 1, 30)]);

    // The laptop visits the feed once, then both devices sit in another space.
    await laptop.goto(`/journal?vault=${encodeURIComponent(feed.id)}`);
    await expect(post(laptop, 1)).toBeVisible({ timeout: 15_000 });
    await synced(laptop);
    await row(laptop, homeName).click();
    await phone.goto(`/journal?vault=${encodeURIComponent(homeId)}`);
    await synced(phone);
    await expect(row(phone, feedName)).toBeVisible();
    await expect(badge(phone)).toHaveCount(0);

    // Posts that come later count, though published before the newest one seen (30 minutes ago).
    await pushPosts(phone, feed.token, [pttPost(marker, 2, 300), pttPost(marker, 3, 200), pttPost(marker, 4, 1)]);
    await expect(badge(phone)).toHaveText('3', { timeout: 15_000 });
    await expect(badge(laptop)).toHaveText('3', { timeout: 15_000 });

    // Opening the space on one clears both, within seconds.
    await row(laptop, feedName).click();
    await expect(badge(laptop)).toHaveCount(0);
    await expect(badge(phone)).toHaveCount(0, { timeout: 15_000 });

    // Left open past its visit, it doesn't take what comes next as seen; clicking it again does.
    await laptop.evaluate(() => {
      const now = Date.now.bind(Date);
      Date.now = () => now() + 20_000;
    });
    await pushPosts(phone, feed.token, [pttPost(marker, 5, 400), pttPost(marker, 6, 2)]);
    await expect(badge(phone)).toHaveText('2', { timeout: 15_000 });
    await expect(badge(laptop)).toHaveText('2', { timeout: 15_000 });

    // A post read on one is read on both, and no longer counted.
    await expect(post(laptop, 6)).toBeVisible({ timeout: 15_000 });
    await post(laptop, 6).locator('.newsroom-card__title').click();
    await expect(laptop.locator('.feed-post-page')).toBeVisible();
    await expect(badge(laptop)).toHaveText('1');
    await expect(badge(phone)).toHaveText('1', { timeout: 15_000 });
    await laptop.keyboard.press('Escape');
    await expect(laptop.locator('.feed-post-page')).toHaveCount(0);

    await row(laptop, feedName).click();
    await expect(badge(laptop)).toHaveCount(0);
    await expect(badge(phone)).toHaveCount(0, { timeout: 15_000 });

    // What comes with a visit, seconds after it, is part of it.
    const pulled = laptop.waitForResponse((res) => res.url().includes('/api/sync/pull') && res.ok());
    await pushPosts(phone, feed.token, [pttPost(marker, 7, 500)]);
    await (await pulled).finished();
    await expect(laptop.locator('main.main h1 .page__count')).toHaveText('7');
    await expect(badge(laptop)).toHaveCount(0);
    // Refreshing the feed is a visit as well.
    await laptop.evaluate(() => {
      const now = Date.now.bind(Date);
      Date.now = () => now() + 20_000;
    });
    await pushPosts(phone, feed.token, [pttPost(marker, 8, 600)]);
    await expect(badge(laptop)).toHaveText('1', { timeout: 15_000 });
    await laptop.locator('main.main').getByRole('button', { name: 'Refresh feed' }).first().click();
    await expect(badge(laptop)).toHaveCount(0);
    await expect(badge(phone)).toHaveCount(0, { timeout: 15_000 });
    await phone.reload();
    await synced(phone);
    await expect(row(phone, feedName)).toBeVisible();
    await expect(badge(phone)).toHaveCount(0);

    // The phone opens the feed with that post out of its unread ones, as if it had been read there.
    await row(phone, feedName).click();
    await expect(post(phone, 5)).toBeVisible({ timeout: 15_000 });
    await expect(post(phone, 6)).toHaveCount(0);
    await pickMenu(phone.locator('main.main'), /^Read status/, /^All posts/);
    await pickMenu(laptop.locator('main.main'), /^Read status/, /^All posts/);
    await expect(post(phone, 6)).toHaveClass(/is-read/);
    await expect(post(phone, 4)).not.toHaveClass(/is-read/);
    // And back: marked unread on the phone, it's unread on the laptop, where the feed is open.
    await expect(post(laptop, 6)).toHaveClass(/is-read/);
    await post(phone, 6).click({ button: 'right' });
    await phone.getByRole('menuitem', { name: 'Mark as unread' }).click();
    await expect(post(phone, 6)).not.toHaveClass(/is-read/);
    await expect(post(laptop, 6)).not.toHaveClass(/is-read/, { timeout: 15_000 });

    // A personal space marked unread by hand follows too, and so does opening it.
    await row(laptop, homeName).click({ button: 'right' });
    await laptop.getByRole('menuitem', { name: 'Mark as unread' }).click();
    await expect(badge(laptop, homeName)).toHaveText('1');
    await expect(badge(phone, homeName)).toHaveText('1', { timeout: 15_000 });
    await row(phone, homeName).click();
    await expect(badge(phone, homeName)).toHaveCount(0);
    await expect(badge(laptop, homeName)).toHaveCount(0, { timeout: 15_000 });
    await assertLayoutInvariants(laptop, 'Read status 1280px Light');

    for (const guard of guards) guard.assertClean();
  } finally {
    for (const id of created) await phone.evaluate((v) => fetch(`/api/vaults/${encodeURIComponent(v)}`, { method: 'DELETE' }).then(() => undefined), id).catch(() => undefined);
    await phoneCtx.close();
    await laptopCtx.close();
  }
});

test('Expanded AI summary offers Summarize comments: error and retry, one request, kept on the post page, and Dcard without comments yet', async ({ page }) => {
  test.setTimeout(90_000);
  const isSummarize = (url: string) => url.includes('/api/feeds/ptt/comments/summarize');
  const guard = watchPageErrors(page, { allowHttp: (url, status) => status === 503 && isSummarize(url), allowConsole: (text) => text.includes('503') });
  const marker = `sc${Date.now().toString(36)}`;
  const created: string[] = [];

  try {
    await signInDemo(page);
    const ptt = await makeFeedSpace(page, `Summaries ${marker}`);
    created.push(ptt.id);
    await pushPosts(page, ptt.token, [
      pttPost(marker, 1, 5, { pttCommentCount: 12 }),
      {
        externalId: `dcard:29${Date.now()}`,
        platform: 'dcard',
        dcardForum: 'tech_job',
        dcardForumName: '科技業',
        title: `Dcard story ${marker}`,
        text: 'Dcard body.',
        url: 'https://www.dcard.tw/f/tech_job/p/2910099',
        author: '國立臺灣大學',
        dcardLikeCount: 5,
        dcardCommentCount: 8,
        publishedAt: Date.now() - 10 * 60_000,
      },
    ]);
    const cards = await page.evaluate(async (vid) => {
      const found: Record<string, string> = {};
      let cursor = 0;
      for (;;) {
        const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as { records: { id: string; vault_id: string; payload: string }[]; next: number; more: boolean };
        for (const r of pull.records) if (r.vault_id === vid) found[(JSON.parse(r.payload) as { feed?: { platform?: string } }).feed?.platform ?? ''] = r.id;
        cursor = pull.next;
        if (!pull.more) return found;
      }
    }, ptt.id);

    const enrichment = (cardId: string, summary: string) => ({
      cardId, vaultId: ptt.id, lang: 'en', summary, detailSummary: `${summary} In full: what happened, why, and what comes next.`,
      labels: [], clusterKey: '', clusterTitle: '', kind: 'news', quality: 5, entities: [], updatedAt: Date.now(),
    });
    await page.route(/\/api\/feeds\/digest(?:\?.*)?$/, async (route) => {
      const upstream = await route.fetch();
      const json = (await upstream.json()) as Record<string, unknown>;
      await route.fulfill({ response: upstream, json: { ...json, enrichments: [enrichment(cards.ptt, `PTT one-liner ${marker}`), enrichment(cards.dcard, `Dcard one-liner ${marker}`)] } });
    });
    await page.route(/\/api\/feeds\/ptt\/comments(?:\?.*)?$/, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          comments: [{ tag: '推', userId: 'dev1', content: 'Clear write-up', time: '12/24 18:55', floor: 1 }],
          pushCount: 1, booCount: 0, arrowCount: 0, pushScore: 1, totalComments: 12, fetchedAt: Date.now(), cached: true,
        }),
      }),
    );
    const asked: string[] = [];
    await page.route('**/api/feeds/ptt/comments/summarize', async (route) => {
      asked.push((route.request().postDataJSON() as { cardId: string }).cardId);
      if (asked.length === 1) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'The summary service is busy' }) });
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          summary: `Most agree with the author ${marker}.`, highlights: ['alice adds the figures', 'bob links the source'], contrarian: 'carol doubts the timing', commentCount: 12,
          usage: { used: 1, limit: 100, remaining: 99, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
        }),
      });
    });

    await page.goto(`/journal?vault=${encodeURIComponent(ptt.id)}`);
    const card = page.locator('.newsroom-card', { hasText: `Post 1 ${marker}` }).first();
    const oneLiner = card.locator('.newsroom-card__tldr');
    await expect(oneLiner).toContainText('PTT one-liner', { timeout: 15_000 });
    const button = card.getByRole('button', { name: 'Summarize comments' });
    await expect(button).toHaveCount(0);

    // Opening the summary is reading the post; it stays where it is until the next refresh.
    await expect(card.locator('.feed-read-mark')).toHaveCount(0);
    await oneLiner.click();
    await expect(card.locator('.feed-read-mark')).toBeVisible();
    await button.click();
    await expect(card.getByRole('alert')).toHaveText('The summary service is busy');
    await assertLayoutInvariants(page, 'Summarize comments error 1280px');
    await button.click();
    const result = card.getByRole('region', { name: 'AI comment summary' });
    await expect(result).toContainText(`Most agree with the author ${marker}.`);
    await expect(result).toContainText('carol doubts the timing');
    // The keyboard's place is where the button was, not back at the top of the page.
    await expect(result).toBeFocused();
    await expect(card.getByRole('alert')).toHaveCount(0);
    await expect(button).toHaveCount(0);
    expect(asked).toEqual([cards.ptt, cards.ptt]);
    // It's still the feed: nothing opened the post.
    await expect(page.locator('.feed-post-page')).toHaveCount(0);

    await assertLayoutInvariants(page, 'Comment summary in feed 1280px Light');
    await page.setViewportSize({ width: 768, height: 900 });
    await assertLayoutInvariants(page, 'Comment summary in feed 768px');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await assertLayoutInvariants(page, 'Comment summary in feed 390px Dark', { expectDark: true });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: 'light' });

    // Closed and opened again, and on the post's own page, it's there without asking again.
    await oneLiner.click();
    await expect(result).toHaveCount(0);
    await oneLiner.click();
    await expect(result).toContainText(`Most agree with the author ${marker}.`);
    await card.locator('.newsroom-card__title').click();
    await expect(page.locator('.feed-post-page')).toContainText(`Most agree with the author ${marker}.`);
    expect(asked).toHaveLength(2);
    await page.keyboard.press('Escape');
    await expect(page.locator('.feed-post-page')).toHaveCount(0);

    // Dcard's comments are only read as the post is opened, so that's what its summary offers.
    const dcard = page.locator('.newsroom-card', { hasText: `Dcard story ${marker}` }).first();
    await dcard.locator('.newsroom-card__tldr').click();
    await expect(dcard.getByRole('button', { name: 'Summarize comments' })).toHaveCount(0);
    await dcard.getByRole('button', { name: 'Open post to load comments' }).click();
    await expect(page.locator('.feed-post-page')).toContainText(`Dcard story ${marker}`);
    guard.assertClean();
  } finally {
    for (const id of created) await page.evaluate((v) => fetch(`/api/vaults/${encodeURIComponent(v)}`, { method: 'DELETE' }).then(() => undefined), id).catch(() => undefined);
  }
});

test('a feed space given a PIN leaves no AI summaries in the browser, and opens its short-media links only once unlocked', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const words = `Kept summary ${stamp}`;
  let vaultId = '';
  let resolved = 0;
  await page.route('**/api/feeds/resolve-short-media', (route) => {
    resolved++;
    return route.fulfill({ json: { ok: false, url: 'https://lurl.cc/Demo1', host: 'lurl.cc', status: 'locked' } });
  });
  const stored = () => page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith('notes.feedDigestCache.')).map(([, v]) => v).join(''));

  try {
    await signInDemo(page);
    const made = await page.evaluate(async (name) => {
      const post = async (path: string, body: unknown, headers: Record<string, string> = {}) =>
        (await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })).json();
      const vault = (await post('/api/vaults', { name, chat: { feed: { enabled: true } } })) as { id: string };
      const bridge = (await post(`/api/vaults/${vault.id}/feeds`, { kind: 'push', platform: 'x', title: 'X' })) as { token: string };
      const pushed = (await post(
        '/api/feeds/push',
        { items: [{ externalId: `x:${name}`, platform: 'x', title: name, text: 'See https://lurl.cc/Demo1', url: `https://x.com/a/status/${name}` }] },
        { authorization: `Bearer ${bridge.token}` },
      )) as { cardIds: string[] };
      const me = (await (await fetch('/api/me')).json()) as { user?: { id: string }; id?: string };
      return { vaultId: vault.id, cardId: pushed.cardIds[0], accountId: me.user?.id ?? me.id ?? '' };
    }, `Private feed ${stamp}`);
    vaultId = made.vaultId;
    expect(made.accountId).not.toBe('');

    // The app has to know of the space first: it drops what it kept of any it doesn't have.
    await page.goto('/settings');
    await expect(page.locator('.sidebar').getByText(`Private feed ${stamp}`)).toBeVisible({ timeout: 15_000 });
    await page.evaluate(
      ({ accountId, vaultId: v, cardId, words: summary }) => {
        const card = { cardId, vaultId: v, lang: 'en', summary, labels: [], clusterKey: '', clusterTitle: '', kind: 'news', quality: 3, entities: [], updatedAt: Date.now() };
        const scope = { lang: 'en', spaceSummaryLang: '', fetchedAt: Date.now(), aiAvailable: true, enrichments: [card], votes: {} };
        localStorage.setItem(`notes.feedDigestCache.v1:${accountId}`, JSON.stringify({ scopes: { [v]: scope, __all__: scope } }));
      },
      { ...made, words },
    );
    // Kept while the space is open to AI, and the link is opened.
    await page.goto(`/journal/${made.cardId}`);
    await expect(page.locator('.feed-post-page')).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => resolved).toBeGreaterThan(0);
    expect(await stored()).toContain(words);

    // Given a PIN, as another device would: what was kept goes, though no feed is open.
    const status = await page.evaluate(
      async ({ id, pin }) =>
        (await fetch(`/api/vaults/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lock: 'pin', pin }) })).status,
      { id: vaultId, pin: await hashPin('1234') },
    );
    expect(status).toBe(200);
    await page.goto('/settings');
    await expect.poll(stored, { timeout: 15_000 }).not.toContain(words);

    // Locked, its link stays here. Unlocked, it opens by itself, as in any space.
    resolved = 0;
    await page.goto(`/journal/${made.cardId}`);
    const pinInput = page.locator('.pin-input').first();
    await expect(pinInput).toBeVisible();
    // Longer than a card waits before it opens a link by itself.
    await page.waitForTimeout(1500);
    expect(resolved).toBe(0);
    await pinInput.fill('1234');
    await pinInput.press('Enter');
    await expect(pinInput).toHaveCount(0);
    const post = page.locator('.feed-post-page');
    await expect(post.locator('.short-media-card')).toContainText('lurl.cc/Demo1', { timeout: 15_000 });
    await expect.poll(() => resolved).toBeGreaterThan(0);
    guard.assertClean();
  } finally {
    if (vaultId) await page.evaluate((id) => fetch(`/api/vaults/${id}`, { method: 'DELETE' }), vaultId).catch(() => undefined);
  }
});

test('A link in a feed post shows once, as its card where it was written: not again at the foot, nor the text moving as the preview comes', async ({ page }) => {
  test.setTimeout(90_000);
  const guard = watchPageErrors(page);
  const marker = `lk${Date.now().toString(36)}`;
  const thread = `https://www.threads.com/@someone/post/${marker}`;
  const official = `https://official-${marker}.example/notes`;
  const plain = `https://nothing-${marker}.example/a/page`;
  let vaultId = '';

  try {
    await signInDemo(page);
    const feed = await makeFeedSpace(page, `Links ${marker}`);
    vaultId = feed.id;
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    const asked: string[] = [];
    await page.route('**/api/unfurl', async (route) => {
      const { url } = route.request().postDataJSON() as { url: string };
      asked.push(url);
      await held;
      const preview = url.startsWith(thread)
        ? { url, title: 'Someone (@someone) on Threads', description: '今天的發表會重點整理，還有現場照片跟大家分享。'.repeat(4), site: 'Threads' }
        : { url };
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(preview) });
    });
    await pushPosts(page, feed.token, [
      {
        externalId: `dcard:28${Date.now()}`,
        platform: 'dcard',
        dcardForum: 'tech_job',
        dcardForumName: '科技業',
        title: `Thread story ${marker}`,
        // As a source gives it: the thread, a link within a sentence, and then both again at the end with what sharing adds.
        text: [
          '有人看到這串嗎',
          `${thread}?xmt=AQF0abcdefghijklmnop&slof=1`,
          '留言也很精彩',
          `官方說明 ${official} 寫得很清楚`,
          `也有人貼這個：${plain}`,
          '以上分享',
          `${thread.replace('threads.com', 'threads.net')} ${official}?utm_source=share`,
          `- ${thread}\n- ${official}`,
        ].join('\n\n'),
        url: `https://www.dcard.tw/f/tech_job/p/28${Date.now()}`,
        author: '國立臺灣大學',
        dcardCommentCount: 0,
        publishedAt: Date.now() - 5 * 60_000,
      },
    ]);
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await page.locator('.newsroom-card', { hasText: `Thread story ${marker}` }).locator('.newsroom-card__title-btn').click();
    const body = page.locator('.feed-post-page .note-sheet__feed-body');
    const cards = body.locator('.link-card');
    const after = body.getByText('留言也很精彩');
    await expect(cards).toHaveCount(2, { timeout: 15_000 });
    await expect.poll(() => asked.length).toBe(2);
    const waitingTop = (await after.boundingBox())!.y;
    const last = body.getByText('以上分享');
    const waitingLast = (await last.boundingBox())!.y;

    answer();
    const card = cards.first();
    await expect(card).toContainText('Someone (@someone) on Threads');
    expect((await after.boundingBox())!.y).toBe(waitingTop);
    // Under the card of a page that had nothing to show, too.
    expect((await last.boundingBox())!.y).toBe(waitingLast);
    expect((await body.boundingBox())!.y + (await body.boundingBox())!.height - waitingLast, 'nothing after the last words, not even empty bullets').toBeLessThan(60);
    await expect(body.locator('li')).toHaveCount(0);
    // Where it was written, between the lines it was between.
    const box = (await card.boundingBox())!;
    expect(box.y).toBeGreaterThan((await body.getByText('有人看到這串嗎').boundingBox())!.y);
    expect(box.y + box.height).toBeLessThanOrEqual(waitingTop);
    // No address of it in the text, and nothing at the foot.
    await expect(body).not.toContainText('threads.com/@someone');
    await expect(body).not.toContainText('threads.net');
    await expect(body.getByRole('link', { name: official })).toHaveCount(1);
    await expect(body.locator(`a[href^="${official}"]`)).toHaveCount(1);
    // One with no preview says its address.
    await expect(cards.nth(1)).toContainText('/a/page');
    await expect(cards.nth(1)).toHaveAttribute('href', plain);
    expect([...asked].sort()).toEqual([`${thread}?xmt=AQF0abcdefghijklmnop&slof=1`, plain].sort());

    await assertLayoutInvariants(page, 'Link in its place 1280px Light');
    await page.setViewportSize({ width: 768, height: 900 });
    await assertLayoutInvariants(page, 'Link in its place 768px');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await assertLayoutInvariants(page, 'Link in its place 390px Dark', { expectDark: true });

    // Latest has its cards under the text, as a chat does, so an address on its own there isn't written as well.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await pickMenu(page.locator('main.main'), /^Feed view/, 'Latest');
    await pickMenu(page.locator('main.main'), /^Read status/, /^All posts/);
    const bubble = page.locator('.bubble--feed', { hasText: `Thread story ${marker}` });
    await expect(bubble.locator('.link-card')).toHaveCount(3, { timeout: 15_000 });
    await expect(bubble.locator('.link-card', { hasText: 'Someone (@someone) on Threads' })).toHaveCount(1);
    await expect(bubble).toContainText('有人看到這串嗎');
    await expect(bubble).not.toContainText('threads.com/@someone');
    await expect(bubble).not.toContainText('threads.net');
    await expect(bubble).not.toContainText('?utm_source=share');

    // With previews off the addresses stay, once each still.
    await page.evaluate(() => localStorage.setItem('notes-app:display', JSON.stringify({ links: 'off' })));
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await pickMenu(page.locator('main.main'), /^Feed view/, 'For You');
    await pickMenu(page.locator('main.main'), /^Read status/, /^All posts/);
    await page.locator('.newsroom-card', { hasText: `Thread story ${marker}` }).locator('.newsroom-card__title-btn').click();
    await expect(last).toBeVisible({ timeout: 15_000 });
    await expect(cards).toHaveCount(0);
    await expect(body.locator(`a[href^="${thread}"]`)).toHaveCount(1);
    await expect(body.locator(`a[href^="${official}"]`)).toHaveCount(1);
    await expect(body).not.toContainText('threads.net');
    guard.assertClean();
  } finally {
    if (vaultId) await page.evaluate((v) => fetch(`/api/vaults/${encodeURIComponent(v)}`, { method: 'DELETE' }).then(() => undefined), vaultId).catch(() => undefined);
  }
});
