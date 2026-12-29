import { expect, test, type Page } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, letGoOfRoutes, signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

test.afterEach(letGoOfRoutes);

/** Answers this page as the server answers a paused version, without pausing the web for every other test. */
async function pauseThisPage(page: Page) {
  await page.route(/\/api\/(me|sync\/(pull|push)|shared)(\?|$)/, async (route) => {
    const paused = { 'X-App-Paused': encodeURIComponent('It sent old photos again.') };
    if (route.request().method() === 'GET') {
      const res = await route.fetch();
      return route.fulfill({ response: res, headers: { ...res.headers(), ...paused } });
    }
    return route.fulfill({ status: 503, headers: paused, contentType: 'application/json', body: '{"error":"version_paused"}' });
  });
}

for (const [name, viewport, colorScheme] of [
  ['computer', { width: 1280, height: 800 }, 'light'],
  ['phone, dark', { width: 390, height: 844 }, 'dark'],
] as const) {
  test(`a paused version says so, and keeps what's written until it's let go (${name})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ colorScheme });
    const guard = watchPageErrors(page, { allowHttp: (_, status) => status === 503, allowConsole: (text) => /503|Sync failed/.test(text) });
    await signInDemo(page);
    const since = await latestSeq(page);
    const marker = `paused-${Date.now()}`;
    try {
      await pauseThisPage(page);
      await page.goto('/?vault=notes-u-demo');
      const banner = page.getByRole('alert').filter({ hasText: 'This version of Notes is paused because of a problem: It sent old photos again.' });
      await expect(banner).toBeVisible();
      await expect(banner.getByRole('button', { name: 'Update' })).toBeVisible();
      await assertLayoutInvariants(page, `paused, ${name}`);


      // A phone starts at the list of spaces.
      if (viewport.width < 860) await page.getByRole('link', { name: /^Quick notes/ }).click();
      await page.locator('.composer .ProseMirror').first().click({ timeout: 10_000 });
      // In a space too, which opens at its newest entry: whole, at the top, with the space's title under it.
      const [top, bottom, title] = await banner.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return [r.top, r.bottom, document.querySelector('.page__head')!.getBoundingClientRect().top];
      });
      expect(top).toBeGreaterThanOrEqual(0);
      expect(title).toBeGreaterThanOrEqual(bottom);
      await page.keyboard.type(marker);
      await page.locator('.composer__send').click();
      await expect(page.getByRole('article').filter({ hasText: marker }).first()).toBeVisible();
      await page.reload();
      await expect(page.getByRole('article').filter({ hasText: marker }).first()).toBeVisible();
      expect(await latestSeq(page)).toBe(since);

      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await page.reload();
      await expect.poll(() => latestSeq(page), { timeout: 15_000 }).toBeGreaterThan(since);
      await expect(banner).toHaveCount(0);
      guard.assertClean();
    } finally {
      await cleanupDemoCardsContaining(page, marker, since);
    }
  });
}

test('the owner pauses a version and lets it go again', async ({ page }) => {
  const guard = watchPageErrors(page, { allowHttp: (url, status) => status === 400 && url.includes('paused-versions'), allowConsole: (text) => text.includes('400') });
  await signInDemo(page);
  // Left by a run that was cut short.
  await page.request.delete('/api/admin/paused-versions/android');
  await page.goto('/admin');
  const section = page.locator('section', { has: page.getByRole('heading', { name: 'Paused app versions' }) });
  await expect(section.getByText('No version is paused.')).toBeVisible();

  await section.getByLabel('Last bad version').fill('newest');
  await section.getByRole('button', { name: 'Pause' }).click();
  await expect(section.getByRole('alert')).toContainText('Write a version as the releases have it');

  // Older than any release, so nothing is really paused.
  await section.getByLabel('Last bad version').fill('2020.1.2');
  await section.getByLabel('What was wrong').fill('It sent old photos again');
  await section.getByRole('button', { name: 'Pause' }).click();
  await expect(section.getByRole('cell', { name: '2020.1.2 and older' })).toBeVisible();
  await expect(section.getByText('It sent old photos again.')).toBeVisible();
  await assertLayoutInvariants(page, 'admin on a computer');
  await page.setViewportSize({ width: 390, height: 844 });
  await assertLayoutInvariants(page, 'admin on a phone');

  await section.getByRole('button', { name: 'Let Android go again' }).click();
  await expect(section.getByText('No version is paused.')).toBeVisible();
  guard.assertClean();
});
