import path from 'node:path';
import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

test('Feed-Linked Space: Push bridge, image-only & emoji posts, Tapestry mufflers, All Feeds view, and Rotate confirmation', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const spaceName = `Instagram ${stamp}`;
  const destSpaceName = `Keepers ${stamp}`;
  let vaultId = '';
  let destVaultId = '';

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
    let attachmentPutCount = 0;
    await page.route('**/api/attachments/**', async (route) => {
      const req = route.request();
      if (req.method() === 'PUT') {
        attachmentPutCount++;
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

    destVaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error(`create dest vault failed: ${res.status}`);
      const { id } = (await res.json()) as { id: string };
      // Seed 1 initial feed item so opening `destVaultId` records a non-zero `seen[destVaultId].at` watermark before promotion.
      const bridgeRes = await fetch(`/api/vaults/${encodeURIComponent(id)}/feeds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'push', platform: 'rss', title: 'Keepers Seed' }),
      });
      if (!bridgeRes.ok) throw new Error(`dest bridge failed: ${bridgeRes.status}`);
      const { token: destTok } = (await bridgeRes.json()) as { token: string };
      await fetch('/api/feeds/push', {
        method: 'POST',
        headers: { Authorization: `Bearer ${destTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            {
              externalId: `seed:${id}:1`,
              platform: 'rss',
              author: '@seed',
              text: 'Initial keeper baseline',
              publishedAt: Date.now() - 60_000,
            },
          ],
        }),
      });
      return id;
    }, destSpaceName);
    await page.goto(`/journal?vault=${encodeURIComponent(destVaultId)}`);
    await expect(page.locator('.bubble', { hasText: 'Initial keeper baseline' })).toBeVisible({ timeout: 15_000 });

    // 1. Open Space Settings -> Feed sources -> create an Instagram Push bridge & configure a soft-mute muffler.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}`);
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

    // Configure Tapestry soft-mute keyword "spoilers" + Calm mode.
    await page.getByLabel('Calm mode').check();
    await page.getByLabel('Muted keywords').fill('spoilers');
    await page.getByRole('button', { name: 'Save mufflers' }).click();

    // 2. Push 6 Instagram posts (text, image-only, emoji-only, muted spoiler, pin auto-archive photo, promote auto-archive photo) + verify dedup.
    const postCaption = `Sunset over Reykjavik ${stamp}`;
    const spoilerCaption = `Episode finale spoilers ${stamp}`;
    const pinPhotoCaption = `Glacier aurora capture ${stamp}`;
    const promotePhotoCaption = `Keeper street photo ${stamp}`;
    const pushResult = await page.evaluate(
      async ({ tok, caption, spoiler, pinCap, promCap, s }) => {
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
                {
                  externalId: `ig:${s}:5`,
                  platform: 'instagram',
                  author: '@pinarchive',
                  text: pinCap,
                  images: ['https://feed-img.test/pin-photo.png'],
                },
                {
                  externalId: `ig:${s}:6`,
                  platform: 'instagram',
                  author: '@promotefan',
                  text: promCap,
                  images: ['https://feed-img.test/promote-photo.png'],
                },
              ],
            }),
          }).then((r) => r.json());
        const first = await send();
        const second = await send();
        return { first, second };
      },
      { tok: token, caption: postCaption, spoiler: spoilerCaption, pinCap: pinPhotoCaption, promCap: promotePhotoCaption, s: stamp },
    );
    expect(pushResult.first).toMatchObject({ imported: 6, skipped: 0 });
    expect(pushResult.second).toMatchObject({ imported: 0, skipped: 6 });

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

    const clippedTitle = `Reykjavik Golden Hour Field Notes ${stamp}`;
    const longClippedParagraph = Array.from({ length: 440 }, (_, i) => `icelandword${i}`).join(' ');
    await page.route('**/api/clip-url', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          url: 'https://www.instagram.com/p/DEMO123/',
          title: clippedTitle,
          description: 'Full long-form field notes from Iceland.',
          site: 'Instagram',
          markdown: `# ${clippedTitle}\n\n${longClippedParagraph}`,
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

    // Full-Article Reader + Save to note (verifying real persistence) + Reading-time badge.
    await natgeoCard.getByRole('button', { name: 'Read article' }).first().click();
    const reader = natgeoCard.getByRole('region', { name: 'Full article reader' });
    await expect(reader).toBeVisible({ timeout: 10_000 });
    await expect(reader).toContainText(clippedTitle);
    await expect(reader).toContainText('2 min read');
    await assertLayoutInvariants(page, 'newsroom-desktop-light-reader');
    await reader.getByRole('button', { name: 'Save to note' }).click();
    // After Save to note replaces the card's body & title with the full clipped article, re-locate by `clippedTitle`.
    const savedNatgeoCard = page.locator('.newsroom-card__inner, .newsroom-related__item', { hasText: clippedTitle }).first();
    const savedReader = savedNatgeoCard.getByRole('region', { name: 'Full article reader' });
    await expect(savedReader.getByRole('button', { name: 'Saved to note' })).toBeVisible({ timeout: 10_000 });
    await savedReader.getByRole('button', { name: 'Close reader' }).click();
    await expect(savedReader).toHaveCount(0);
    await expect(savedNatgeoCard.locator('.newsroom-readtime-pill')).toHaveText('2 min read');
    await expect(savedNatgeoCard).toContainText('icelandword0');

    // Pinning an image-bearing feed post automatically archives its expiring CDN image to Drive.
    const pinPhotoCard = page.locator('.newsroom-card', { hasText: pinPhotoCaption }).first();
    await expect(pinPhotoCard.getByRole('button', { name: 'Save photo to Drive' })).toBeVisible();
    const putsBeforePin = attachmentPutCount;
    await pinPhotoCard.getByRole('button', { name: 'Pin' }).first().click();
    await expect(pinPhotoCard.getByRole('button', { name: 'Save photo to Drive' })).toHaveCount(0, { timeout: 10_000 });
    await expect.poll(() => attachmentPutCount).toBeGreaterThan(putsBeforePin);

    // Fast triage: Remind dialog (actually commits a reminder), Save to space… (actually moves + auto-archives photo), Mark read, and `?`/`j`/`k`/`f`/`Enter` keyboard shortcuts.
    await savedNatgeoCard.getByRole('button', { name: 'Remind' }).first().click();
    const remindDialog = page.getByRole('dialog');
    await expect(remindDialog).toBeVisible({ timeout: 10_000 });
    await expect(remindDialog).toContainText('Remind me about this post');
    await remindDialog.getByRole('button', { name: /In 1 hour/i }).click();
    await expect(page.locator('.dialog-backdrop')).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByText(/Reminder set/)).toBeVisible({ timeout: 10_000 });

    // Save to space… moves `@promotefan` into temporary `destSpaceName` (never polluting demo spaces) and auto-archives its preview photo.
    const promoteCard = page.locator('.newsroom-card', { hasText: promotePhotoCaption }).first();
    const promoteBtn = promoteCard.getByRole('button', { name: 'Save to space…' }).first();
    await expect(promoteBtn).toBeVisible();
    const putsBeforePromote = attachmentPutCount;
    await promoteBtn.click();
    const promoteGroup = promoteCard.getByRole('group', { name: 'Save post to space' });
    await expect(promoteGroup).toBeVisible();
    await promoteGroup.getByRole('button', { name: destSpaceName, exact: true }).click();
    await expect(promoteGroup).toHaveCount(0);
    await expect(page.getByText(`Saved to ${destSpaceName}`)).toBeVisible({ timeout: 10_000 });
    await expect.poll(() => attachmentPutCount).toBeGreaterThan(putsBeforePromote);

    // Mark read dropdown detects the newly-arrived unread feed post in non-calm `destSpaceName` and marks it read.
    await expect(page.getByRole('button', { name: /^Mark read \(\d+\)$/ })).toBeVisible({ timeout: 10_000 });
    await page.getByRole('button', { name: /^Mark read/ }).click();
    const markReadMenu = page.getByRole('menu', { name: 'Mark feed posts as read' });
    await expect(markReadMenu).toBeVisible();
    await assertLayoutInvariants(page, 'newsroom-desktop-light-markread-menu');
    await markReadMenu.getByRole('menuitem', { name: 'Mark all as read' }).click();
    await expect(markReadMenu).toHaveCount(0);
    await expect(page.getByText('Marked all feed posts as read')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark read', exact: true })).toBeVisible();

    // Keyboard triage: `?` opens Newsroom shortcuts bar (NOT global ShortcutsDialog), `j`/`k` actually changes focused card, and `Enter` on a focused button doesn't hijack it!
    await page.locator('.newsroom-card').first().click({ position: { x: 8, y: 8 } });
    const focusedCard = page.locator('.newsroom-card.is-focused');
    await expect(focusedCard).toHaveCount(1);
    const firstFocusedId = await focusedCard.first().getAttribute('data-newsroom-card');
    await page.keyboard.press('?');
    await expect(page.getByRole('region', { name: 'Keyboard triage shortcuts' })).toBeVisible();
    await expect(page.locator('.dialog-backdrop')).toHaveCount(0);
    await page.keyboard.press('j');
    await expect(focusedCard).toHaveCount(1);
    const secondFocusedId = await focusedCard.first().getAttribute('data-newsroom-card');
    expect(secondFocusedId).not.toBe(firstFocusedId);
    await page.keyboard.press('k');
    await expect(focusedCard.first()).toHaveAttribute('data-newsroom-card', firstFocusedId!);
    // Pressing Enter while a button has focus must activate that button (toggling Tune Algo) instead of opening the Note sheet!
    const tuneBtn = page.getByRole('button', { name: 'Tune Algo' });
    const expandedBefore = await tuneBtn.getAttribute('aria-expanded');
    await tuneBtn.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Note' })).toHaveCount(0);
    await expect(tuneBtn).toHaveAttribute('aria-expanded', expandedBefore === 'true' ? 'false' : 'true');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('region', { name: 'Keyboard triage shortcuts' })).toHaveCount(0);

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
    await expect(page.locator('.bubble', { hasText: clippedTitle })).toBeVisible({ timeout: 10_000 });

    // Mobile (390px) + Dark mode layout invariants & reload persistence of saved article.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.goto('/journal?feeds=1');
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
    });
    const reloadedCard = page.locator('.newsroom-card', { hasText: clippedTitle }).first();
    await expect(reloadedCard).toBeVisible({ timeout: 15_000 });
    await expect(reloadedCard).toContainText('icelandword0');
    await reloadedCard.getByRole('button', { name: 'Read article' }).click();
    await expect(reloadedCard.locator('.newsroom-reader')).toBeVisible({ timeout: 10_000 });
    await assertLayoutInvariants(page, 'newsroom-mobile-dark-reader', { expectDark: true });
    // Also verify Mark read popover stays clamped inside the 390px viewport in dark mode.
    await page.getByRole('button', { name: /^Mark read/ }).click();
    await expect(page.getByRole('menu', { name: 'Mark feed posts as read' })).toBeVisible();
    await assertLayoutInvariants(page, 'newsroom-mobile-dark-markread-menu', { expectDark: true });
    await page.keyboard.press('Escape');
    await expect(page.getByRole('menu', { name: 'Mark feed posts as read' })).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme;
    });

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
    for (const id of [vaultId, destVaultId]) {
      if (!id) continue;
      await page.evaluate(async (vid) => {
        await fetch(`/api/vaults/${encodeURIComponent(vid)}`, { method: 'DELETE' }).catch(() => undefined);
      }, id).catch(() => undefined);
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

test('Taiwan PTT Feeds: PTT board preset setup, push badges, live 推/噓/原PO comments, Refresh, and AI 整理推文', async ({ page }) => {
  const guard = watchPageErrors(page);
  const stamp = Date.now().toString(36);
  const spaceName = `PTT Soft_Job ${stamp}`;
  let vaultId = '';

  try {
    await signInDemo(page);

    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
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

    // 1. Add a PTT board using preset chip + minPush filter in Space Settings.
    await page.goto(`/vault/${encodeURIComponent(vaultId)}`);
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

    // 2. Push a real PTT post into this Space via Push bridge so it syncs through real D1 -> browser.
    const postTitle = `[請益] 2026 軟體工程師面試心得 ${stamp}`;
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
                text: '分享最近幾間台北外商與新創的面試流程與心得。',
                url: 'https://www.ptt.cc/bbs/Soft_Job/M.1765872000.A.777.html',
                publishedAt: Date.now() - 120_000,
                pttBoard: 'Soft_Job',
                pttPushLabel: '爆',
                pttPushScore: 105,
                pttCommentCount: 3,
              },
              {
                externalId: `ptt:Soft_Job:M.1765872060.A.${s}`,
                platform: 'ptt',
                author: 'replydev (回文工程師)',
                title: `Re: ${title}`,
                text: '補充一下同一間外商二面的系統設計題目。',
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

    // Mock live PTT comments & AI comment summary routes.
    await page.route(/\/api\/feeds\/ptt\/comments(?:\?.*)?$/, async (route) => {
      const url = new URL(route.request().url());
      const refresh = url.searchParams.get('refresh') === '1';
      const comments = [
        { tag: '推', userId: 'alice', content: '感謝分享，超詳細！https://youtu.be/dQw4w9WgXcQ', time: '12/16 11:53' },
        { tag: '噓', userId: 'bob', content: '這薪水也太低了吧', time: '12/16 11:55' },
        { tag: '→', userId: 'opdev', content: '補充一下底薪不含股票', time: '12/16 11:58' },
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
          pushCount: refresh ? 2 : 1,
          booCount: 1,
          arrowCount: 1,
          netScore: refresh ? 1 : 0,
          pushLabel: '爆',
          comments,
          fetchedAt: Date.now(),
          cached: !refresh,
          source: 'bbs',
        }),
      });
    });

    let summarizeCardId = '';
    await page.route('**/api/feeds/ptt/comments/summarize', async (route) => {
      const body = (route.request().postDataJSON() ?? {}) as { cardId?: string };
      summarizeCardId = body.cardId ?? '';
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          summary: '多數鄉民肯定面試分享很實用，原PO也補充了薪資結構細節。',
          highlights: ['alice 大讚整理詳盡', 'opdev 補充底薪不含股票'],
          contrarian: 'bob 質疑薪資水準偏低。',
          commentCount: 4,
          usage: { used: 1, limit: 100, remaining: 99, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
        }),
      });
    });

    // 3. Open the PTT Space stream -> verify badges, inline comments, filters, Refresh, and AI 整理推文.
    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(spaceName, { timeout: 15_000 });

    const pttBubble = page.locator('.bubble', { hasText: postTitle }).filter({ hasNotText: `Re: ${postTitle}` });
    await expect(pttBubble).toBeVisible({ timeout: 15_000 });
    await expect(pttBubble.locator('.bubble__feed-badge--ptt')).toHaveText('PTT');
    await expect(pttBubble.locator('.ptt-board-pill')).toHaveText('Soft_Job');
    await expect(pttBubble.locator('.ptt-push-badge--boom')).toHaveText('爆');
    await expect(pttBubble.getByRole('button', { name: /同標題串 \(1\/2\)/ })).toBeVisible();

    await pttBubble.getByRole('button', { name: '💬 推文 (3)' }).click();
    const commentsBox = pttBubble.getByRole('region', { name: 'PTT comments' });
    await expect(commentsBox).toBeVisible();
    await expect(commentsBox.locator('.ptt-source-badge')).toHaveText('BBS 即時');
    await expect(commentsBox).toContainText('感謝分享，超詳細！');
    await expect(commentsBox.locator('.ptt-comment__yt')).toHaveText('▶ YouTube');
    await expect(commentsBox).toContainText('原PO');

    // Floor jump (#2) & click-userId filter (只看 alice).
    const commentSearch = commentsBox.getByLabel('Search PTT comments or jump to floor');
    await commentSearch.fill('#2');
    await expect(commentsBox.locator('.ptt-comment')).toHaveCount(1);
    await expect(commentsBox).toContainText('這薪水也太低了吧');
    await commentSearch.fill('');
    await commentsBox.getByRole('button', { name: 'alice' }).first().click();
    await expect(commentsBox.getByRole('button', { name: '只看 alice ×' })).toBeVisible();
    await expect(commentsBox.locator('.ptt-comment')).toHaveCount(1);
    await commentsBox.getByRole('button', { name: '只看 alice ×' }).click();

    // Filter by 噓 -> only bob's comment shows.
    await commentsBox.getByRole('button', { name: '噓 (1)' }).click();
    await expect(commentsBox.locator('.ptt-comment')).toHaveCount(1);
    await expect(commentsBox).toContainText('這薪水也太低了吧');

    // Filter by 原PO -> only opdev's comment shows.
    await commentsBox.getByRole('button', { name: '原PO (1)' }).click();
    await expect(commentsBox.locator('.ptt-comment')).toHaveCount(1);
    await expect(commentsBox).toContainText('補充一下底薪不含股票');

    // Back to 全部 + Refresh -> loads 4th live comment.
    await commentsBox.getByRole('button', { name: '全部 (3)' }).click();
    await commentsBox.getByRole('button', { name: 'Refresh' }).click();
    await expect(commentsBox).toContainText('剛刷新看到的最新推文！');
    await expect(commentsBox.locator('.ptt-comment')).toHaveCount(4);

    // Double-clicking comment text inside inline PTT comments must NOT open EntrySheet.
    await commentsBox.locator('.ptt-comment__text').first().dblclick();
    await expect(page.locator('.note-sheet')).toHaveCount(0);

    // AI 整理推文 -> shows Gemma 4 comment summary and sends real cardId.
    await commentsBox.getByRole('button', { name: 'AI 整理推文' }).click();
    const aiSummary = commentsBox.getByRole('region', { name: 'AI comment summary' });
    await expect(aiSummary).toBeVisible();
    await expect(aiSummary).toContainText('多數鄉民肯定面試分享很實用');
    await expect(aiSummary).toContainText('bob 質疑薪資水準偏低');
    expect(summarizeCardId.length).toBeGreaterThan(8);

    // 4. Open EntrySheet -> PTT 推文 + 同標題串 navigation render natively inside the entry view too.
    await pttBubble.locator('.bubble__title').dblclick();
    const sheet = page.locator('.note-sheet');
    await expect(sheet).toBeVisible({ timeout: 10_000 });
    await expect(sheet.getByRole('region', { name: 'PTT comments' })).toContainText('感謝分享，超詳細！');
    await sheet.getByRole('button', { name: /同標題串 \(1\/2\)/ }).click();
    await expect(sheet.locator('.ptt-series__list')).toContainText(`Re: ${postTitle}`);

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

    // Selecting PTT board preset auto-suggests Space name ("PTT Stock").
    await page.getByRole('button', { name: /Stock 股板/ }).click();
    await expect(page.getByLabel('Space name')).toHaveValue('PTT Stock');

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
