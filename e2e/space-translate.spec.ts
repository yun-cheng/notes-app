import { expect, test } from '@playwright/test';
import { signInDemo, watchPageErrors } from './helpers';

test('whole-space translation: SpaceMenu toggle, bilingual & replace modes, language switch, persistence, and clean turn-off', async ({ page }) => {
  const guard = watchPageErrors(page, {
    allowHttp: (url, status) => status === 502 && url.includes('/api/translate/text'),
    allowConsole: (text) => text.includes('status of 502'),
  });
  const stamp = Date.now().toString(36);
  const spaceName = `Translate ${stamp}`;
  let vaultId: string | null = null;

  const batchCalls: { to: string; count: number }[] = [];
  await page.route('**/api/translate/batch', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}') as {
      to: string;
      items: { cardId: string; pieces: string[] }[];
    };
    batchCalls.push({ to: body.to, count: body.items.length });
    const results = body.items.map((item) => {
      const joined = item.pieces.join(' ');
      if (joined.includes('Already English') && body.to === 'en') {
        return { cardId: item.cardId, kind: 'same', from: 'en' };
      }
      return {
        cardId: item.cardId,
        kind: 'done',
        from: 'ja',
        to: body.to,
        pieces: item.pieces.map((p) => (p.trim() ? `[${body.to}] ${p}` : '')),
      };
    });
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ results, usage: { used: batchCalls.length, limit: 200, day: '2026-12-15' } }),
    });
  });

  try {
    await signInDemo(page, 'demo');

    vaultId = await page.evaluate(async (name) => {
      const res = await fetch('/api/vaults', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error(`create vault failed: ${res.status}`);
      return ((await res.json()) as { id: string }).id;
    }, spaceName);

    await page.goto(`/journal?vault=${encodeURIComponent(vaultId)}`);
    await expect(page.locator('.boot')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: spaceName })).toBeVisible({ timeout: 10_000 });

    const post = async (text: string) => {
      const composer = page.locator('.composer__prose');
      await composer.click();
      await composer.fill(text);
      await composer.press('ControlOrMeta+Enter');
      await expect(page.locator('.bubble', { hasText: text })).toBeVisible();
    };

    // Add two Japanese entries and one English entry.
    await post(`おはよう ${stamp}`);
    await post(`駅はどこですか ${stamp}`);
    await post(`Already English ${stamp}`);

    // 1. Open Space ⋯ menu and turn on "Translate space".
    await page.getByRole('button', { name: `More in ${spaceName}` }).click();
    await page.getByRole('menuitemcheckbox', { name: /Translate space/ }).click();

    const bar = page.getByRole('region', { name: 'Space translation' });
    await expect(bar).toBeVisible();
    await expect(bar.getByRole('button', { name: 'Bilingual' })).toHaveAttribute('aria-pressed', 'true');

    // 2. Bilingual mode shows BOTH original text and translated text below inside the foreign bubbles (with no extra header row), skipping same-language.
    const firstBubble = page.locator('.bubble', { hasText: `おはよう ${stamp}` });
    await expect(firstBubble.locator('.bubble__bilingual')).toContainText(`[en] おはよう ${stamp}`);
    await expect(firstBubble.locator('.bubble__translated')).toHaveCount(0);
    await expect(firstBubble.locator('.bubble__bilingual-head')).toHaveCount(0);
    // Translation actions and engine indicator live cleanly inside the click-to-open translate icon in BubbleMeta AND right-click context menu.
    await firstBubble.locator('.bubble__tr-btn').click();
    await expect(firstBubble.locator('.bubble__tr-menu')).toContainText('From Japanese → English');
    await expect(firstBubble.locator('.bubble__tr-menu')).toContainText('Translated by Gemma 4');
    await expect(firstBubble.locator('.bubble__tr-menu').getByRole('menuitem', { name: 'Show original' })).toBeVisible();
    await expect(firstBubble.locator('.bubble__tr-menu').getByRole('menuitem', { name: 'Save as a page' })).toBeVisible();
    await page.keyboard.press('Escape');
    await firstBubble.click({ button: 'right' });
    await expect(page.getByRole('menuitem', { name: /Show original \(Japanese · Gemma 4\)/ })).toBeVisible();
    await expect(page.getByRole('menuitem', { name: 'Save translation as page' })).toBeVisible();
    await page.keyboard.press('Escape');
    const secondBubble = page.locator('.bubble', { hasText: `駅はどこですか ${stamp}` });
    await expect(secondBubble.locator('.bubble__bilingual')).toContainText(`[en] 駅はどこですか ${stamp}`);
    const englishBubble = page.locator('.bubble', { hasText: `Already English ${stamp}` });
    await expect(englishBubble.locator('.bubble__bilingual')).toHaveCount(0);

    // 2a. Replying to a translated message shows the translated text in both the composer reply bar and the bubble quote header.
    await firstBubble.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Reply', exact: true }).click();
    await expect(page.locator('.composer__reply-preview')).toContainText(`[en] おはよう ${stamp}`);
    await post(`Already English reply ${stamp}`);
    const replyBubble = page.locator('.bubble', { hasText: `Already English reply ${stamp}` });
    await expect(replyBubble.locator('.bubble__reply-text')).toContainText(`[en] おはよう ${stamp}`);

    // 2b. Secondary options (Translate all, Translate on send, Do not auto-translate, and daily usage meter) live inside the compact More (⋯) menu.
    await bar.getByRole('button', { name: 'More translation options' }).click();
    const moreDialog = page.getByRole('dialog', { name: 'More translation options' });
    await expect(moreDialog).toBeVisible();
    await expect(moreDialog.getByRole('button', { name: 'Translate all messages' })).toBeVisible();
    await expect(moreDialog).toContainText('Daily server limit');
    await expect(moreDialog).toContainText('/ 200');
    await moreDialog.getByRole('button', { name: /Do not auto-translate/ }).click();
    // Account-wide skip list always shows all languages including Traditional Chinese (繁體中文) and the current target.
    await expect(moreDialog.getByLabel(/繁體中文/)).toBeVisible();
    await expect(moreDialog.getByLabel(/English/)).toBeVisible();
    await moreDialog.getByLabel(/Japanese/).check();
    await page.keyboard.press('Escape');
    await expect(page.locator('.bubble__bilingual')).toHaveCount(0);

    // Right-click a skipped entry → Translate still shows its translation manually.
    await secondBubble.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Translate', exact: true }).click();
    await expect(secondBubble.locator('.bubble__bilingual')).toContainText(`[en] 駅はどこですか ${stamp}`);

    // Uncheck Japanese so auto-translation resumes for the rest of the test.
    await bar.getByRole('button', { name: 'More translation options' }).click();
    await page.getByRole('dialog', { name: 'More translation options' }).getByLabel(/Japanese/).uncheck();
    await page.keyboard.press('Escape');
    await expect(page.locator('.bubble__bilingual')).toHaveCount(2);

    // 2c. Sidebar last-message preview for this space reflects the translated text when space translation is active.
    const sidebarRow = page.locator('.nav-chat__row', { hasText: spaceName });
    if (await sidebarRow.isVisible()) {
      // Latest message is English ("Already English reply") until we switch to French below; verify after switching to French too.
      await expect(sidebarRow.locator('.nav-chat__preview')).toContainText(`Already English reply ${stamp}`);
    }

    // 3. Switch to Translated (replace) mode: inline text becomes translated and bilingual block hides.
    await bar.getByRole('button', { name: 'Translated' }).click();
    await expect(bar.getByRole('button', { name: 'Translated' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.bubble__bilingual')).toHaveCount(0);
    await expect(page.locator('.bubble', { hasText: `[en] おはよう ${stamp}` }).first()).toBeVisible();

    // 4. Switch target language to French (fr): automatically re-translates into French (and updates sidebar preview).
    await bar.getByLabel('Translate space to').selectOption('fr');
    await expect(page.locator('.bubble', { hasText: `[fr] おはよう ${stamp}` }).first()).toBeVisible();
    await expect(page.locator('.bubble', { hasText: `[fr] Already English ${stamp}` })).toBeVisible();
    await expect(replyBubble.locator('.bubble__reply-text')).toContainText(`[fr] おはよう ${stamp}`);
    if (await sidebarRow.isVisible()) {
      await expect(sidebarRow.locator('.nav-chat__preview')).toContainText(`[fr] Already English reply ${stamp}`);
    }
    expect(batchCalls.some((c) => c.to === 'fr')).toBe(true);

    // 5. Reload page: whole-space setting (enabled, fr, replace) persists immediately with ZERO re-translate API calls.
    const callsBeforeReload = batchCalls.length;
    await page.reload();
    await expect(page.locator('.boot')).toHaveCount(0);
    const reloadedBar = page.getByRole('region', { name: 'Space translation' });
    await expect(reloadedBar).toBeVisible();
    await expect(reloadedBar.getByLabel('Translate space to')).toHaveValue('fr');
    await expect(reloadedBar.getByRole('button', { name: 'Translated' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.bubble', { hasText: `[fr] おはよう ${stamp}` }).first()).toBeVisible();
    await expect(page.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });
    expect(batchCalls.length).toBe(callsBeforeReload);

    // 6. Turn off space translation: bar disappears and originals return immediately (including quoted reply).
    await reloadedBar.getByRole('button', { name: 'Turn off space translation' }).click();
    await expect(reloadedBar).toHaveCount(0);
    await expect(page.locator('.bubble', { hasText: `おはよう ${stamp}` }).first()).toBeVisible();
    await expect(page.locator('.bubble__reply-text')).toContainText(`おはよう ${stamp}`);
    await expect(page.locator('.bubble', { hasText: `[fr] おはよう ${stamp}` })).toHaveCount(0);

    // 7. Turrit-style "Translate on send": stub /api/translate/text and turn on via composer `+` menu.
    let failNextSend = false;
    await page.route('**/api/translate/text', async (route) => {
      if (failNextSend) {
        failNextSend = false;
        await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'temporary' }) });
        return;
      }
      const body = JSON.parse(route.request().postData() ?? '{}') as { pieces: string[]; to: string };
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          kind: 'done',
          from: 'en',
          to: body.to,
          pieces: body.pieces.map((p) => (p.trim() ? `[sent:${body.to}] ${p}` : '')),
        }),
      });
    });

    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByRole('menuitemcheckbox', { name: /Translate on send/ }).click();

    const sendBar = page.getByRole('region', { name: 'Translate on send' });
    await expect(sendBar).toBeVisible();
    // Smart default: Auto detects Japanese from the space's Japanese messages without needing manual selection.
    const sendSelect = sendBar.getByLabel('Translate outgoing message to');
    await expect(sendSelect).toHaveValue('auto');
    await expect(sendSelect.locator('option[value="auto"]')).toContainText(/Auto \(Japanese\)/);

    // Type English and hit send → keeps original text on the card and shows translated text natively in-app.
    const composer = page.locator('.composer__prose');
    await composer.click();
    await composer.fill(`See you at 5 ${stamp}`);
    await composer.press('ControlOrMeta+Enter');
    const sentBubble = page.locator('.bubble', { hasText: `See you at 5 ${stamp}` });
    await expect(sentBubble).toBeVisible();
    await expect(sentBubble.locator('.bubble__bilingual')).toContainText(`[sent:ja] See you at 5 ${stamp}`);

    // Preview button previews translation without overwriting the original draft in the composer.
    await composer.click();
    await composer.fill(`Preview me ${stamp}`);
    await sendBar.getByRole('button', { name: 'Preview' }).click();
    await expect(page.getByRole('status', { name: 'Translation preview' })).toContainText(`[sent:ja] Preview me ${stamp}`);
    await expect(page.getByRole('status', { name: 'Translation preview' })).toContainText('Gemma 4');
    await expect(composer).toContainText(`Preview me ${stamp}`);
    await composer.fill('');

    // Failure keeps draft intact and lets user click "Send as written".
    failNextSend = true;
    await composer.click();
    await composer.fill(`Keep draft ${stamp}`);
    await composer.press('ControlOrMeta+Enter');
    await expect(composer).toContainText(`Keep draft ${stamp}`);
    await page.getByRole('button', { name: 'Send as written' }).click();
    await expect(page.locator('.bubble', { hasText: `Keep draft ${stamp}` })).toBeVisible();

    // Turn off Translate on send.
    await sendBar.getByRole('button', { name: 'Turn off translate on send' }).click();
    await expect(sendBar).toHaveCount(0);

    guard.assertClean();
  } finally {
    // Reset account-wide translate skip-language preferences via PUT /api/drafts tombstone so mid-test failures never leak `skipLangs: ['ja']`.
    await page
      .evaluate(async () => {
        await fetch('/api/drafts', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ drafts: [{ kind: 'translate', key: '_prefs', value: null }] }),
        }).catch(() => undefined);
      })
      .catch(() => undefined);
    if (vaultId) {
      await page.evaluate(async (id) => {
        await fetch(`/api/vaults/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined);
      }, vaultId).catch(() => undefined);
    }
  }
});
