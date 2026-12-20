import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: repeating todo advances on tick + URL appears in /links + Board, Calendar, Timeline, Files & Day views render cleanly', async ({
  page,
}) => {
  const guard = watchPageErrors(page);
  await signInDemo(page);

  const stamp = Date.now();
  const todoMarker = `e2e-repeat-${stamp}`;
  const linkSlug = `e2e-link-${stamp}`;
  const linkUrl = `https://example.com/${linkSlug}`;
  const since = await latestSeq(page);

  try {
    // 1. Create a repeating due-dated todo (`TODO ... @today @weekly`) and a note with a URL in Quick notes.
    await page.goto('/journal?vault=notes-u-demo');
    const composer = page.locator('.ProseMirror').first();
    await expect(composer).toBeVisible();
    await composer.click();
    await page.keyboard.type(`TODO ${todoMarker} @today @weekly`);
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    const todoBubble = page.getByRole('article').filter({ hasText: todoMarker });
    await expect(todoBubble).toBeVisible();

    let todoId = '';
    let initialDue = '';
    await expect
      .poll(
        async () => {
          const hit = await page.evaluate(
            async ({ after, needle }) => {
              let cursor = after;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                const found = pull.records.find((r) => !r.deleted && r.payload.includes(needle));
                if (found) return found;
                cursor = pull.next;
                if (!pull.more) break;
              }
              return null;
            },
            { after: since, needle: todoMarker },
          );
          if (!hit) return false;
          const parsed = JSON.parse(hit.payload) as { due?: string | null; repeat?: unknown };
          if (!parsed.due || !parsed.repeat) return false;
          todoId = hit.id;
          initialDue = parsed.due;
          return true;
        },
        { timeout: 15_000, message: 'repeating todo should sync with due date and repeat rule' },
      )
      .toBe(true);

    // Tick the repeating todo -> it should remain open and advance its due date forward by 1 week!
    await todoBubble.getByRole('checkbox').click();
    await expect
      .poll(
        async () =>
          page.evaluate(
            async ({ after, cid, prevDue }) => {
              let cursor = after;
              let latest: { payload: string } | null = null;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; payload: string }[];
                  next: number;
                  more: boolean;
                };
                for (const r of pull.records) if (r.id === cid) latest = r;
                cursor = pull.next;
                if (!pull.more) break;
              }
              if (!latest) return false;
              const parsed = JSON.parse(latest.payload) as { status?: string; due?: string };
              return parsed.status === 'open' && !!parsed.due && parsed.due > prevDue;
            },
            { after: since, cid: todoId, prevDue: initialDue },
          ),
        { timeout: 15_000, message: 'ticking a repeating todo should keep it open and advance its due date' },
      )
      .toBe(true);

    // 2. Create a note containing a URL and verify it appears in /links.
    await composer.click();
    await page.keyboard.type(`Check out ${linkUrl}`);
    await page.keyboard.press('Enter');
    await expect(page.locator('.bubble__lines', { hasText: linkSlug })).toBeVisible();

    await page.goto('/links');
    await expect(page.locator('.boot')).toHaveCount(0);
    await expect(page.getByRole('main').getByText(new RegExp(linkSlug)).first()).toBeVisible({ timeout: 15_000 });

    // 3. Exercise all remaining major views/layouts with zero console/page/HTTP errors.
    const today = new Date().toISOString().slice(0, 10);
    // Invalid ?m=2026-99 must fall back cleanly to the current month instead of rolling into 2034.
    await page.goto('/calendar?m=2026-99');
    await expect(page.locator('.boot')).toHaveCount(0);
    await expect(page.locator('.date-nav__label')).toContainText(String(new Date().getFullYear()));
    await expect(page.locator('.date-nav__label')).not.toContainText('2034');

    for (const route of ['/calendar', '/timeline', '/files', '/journal?vault=notes-u-demo&board=state', `/day/${today}`]) {
      await page.goto(route);
      await expect(page.locator('.boot')).toHaveCount(0);
      await expect(page.getByRole('main')).toBeVisible();
      if (route === '/timeline') {
        const zoom = page.locator('[aria-label="Timeline zoom"]');
        await expect(zoom).toBeVisible();
        await zoom.getByRole('button', { name: 'Compact' }).click();
        await expect(zoom.getByRole('button', { name: 'Compact' })).toHaveAttribute('aria-pressed', 'true');
        await expect(page.locator('.timeline')).toHaveCSS('--day', '24px');
        await zoom.getByRole('button', { name: 'Wide' }).click();
        await expect(page.locator('.timeline')).toHaveCSS('--day', '48px');
      }
      if (route.includes('board=state')) {
        // Keyboard board move emits a working Undo toast (not "Nothing to undo").
        const openCol = page.locator('.board__column[data-column="open"]');
        const grip = openCol.locator('.board__card', { hasText: todoMarker }).locator('.board__grip');
        await expect(grip).toBeVisible({ timeout: 15_000 });
        await grip.focus();
        await page.keyboard.press('ArrowRight');
        const undoBtn = page.locator('.toast').getByRole('button', { name: 'Undo', exact: true });
        await expect(undoBtn).toBeVisible({ timeout: 10_000 });
        await undoBtn.click();
        await expect(page.locator('.toast')).toContainText(/Undid:/, { timeout: 10_000 });
      }
    }
  } finally {
    await cleanupDemoCardsContaining(page, todoMarker, since).catch(() => {});
    await cleanupDemoCardsContaining(page, linkSlug, since).catch(() => {});
  }

  guard.assertClean();
});
