import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: true two-device offline conflict rescues losing edit as (conflict copy) with zero data loss', async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const guardA = watchPageErrors(pageA);
  let offlineWindow = false;
  const guardB = watchPageErrors(pageB, {
    allowConsole: (text) =>
      offlineWindow && (text.includes('ERR_INTERNET_DISCONNECTED') || text.includes('Failed to fetch') || text.includes('Failed to load resource')),
  });

  const stamp = Date.now();
  const baseMarker = `e2e-conflict-base-${stamp}`;
  const editA = `online-win-${stamp}`;
  const editB = `offline-branch-${stamp}`;
  let since = 0;

  try {
    await signInDemo(pageA, 'demo');
    since = await latestSeq(pageA);

    // 1. Device A creates the shared base note in Quick notes and waits for server sync.
    await pageA.goto('/journal?vault=notes-u-demo');
    await pageA.locator('.ProseMirror').first().click();
    await pageA.keyboard.type(baseMarker);
    await pageA.keyboard.press('Enter');
    await expect(pageA.locator('.bubble__lines', { hasText: baseMarker })).toBeVisible();

    let cardId = '';
    await expect
      .poll(
        async () => {
          cardId = await pageA.evaluate(
            async ({ after, needle }) => {
              let cursor = after;
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                const hit = pull.records.find((r) => !r.deleted && r.payload.includes(needle));
                if (hit) return hit.id;
                cursor = pull.next;
                if (!pull.more) break;
              }
              return '';
            },
            { after: since, needle: baseMarker },
          );
          return cardId.length > 0;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // 2. Device B signs in, opens Quick notes, and opens the exact same note in EntrySheet via double-click (so Escape stays in Quick notes).
    await signInDemo(pageB, 'demo');
    await pageB.goto('/journal?vault=notes-u-demo');
    const baseBubbleB = pageB.getByRole('article').filter({ hasText: baseMarker });
    await expect(baseBubbleB).toBeVisible({ timeout: 15_000 });
    await baseBubbleB.dblclick();
    const sheetB = pageB.getByRole('dialog');
    await expect(sheetB).toBeVisible({ timeout: 15_000 });
    await expect(sheetB.locator('.ProseMirror').first()).toContainText(baseMarker);

    // 3. Take Device B offline, then make diverging edits on BOTH Device A (online) and Device B (offline).
    offlineWindow = true;
    await ctxB.setOffline(true);

    await pageA.goto(`/journal/${encodeURIComponent(cardId)}`);
    const sheetA = pageA.getByRole('dialog');
    await expect(sheetA).toBeVisible();
    await sheetA.locator('.ProseMirror').first().click();
    await pageA.keyboard.press('End');
    await pageA.keyboard.type(` ${editA}`);

    // Wait for Device A's edit to land on the server while Device B is still offline.
    await expect
      .poll(
        async () =>
          pageA.evaluate(
            async ({ after, cid, needle }) => {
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
              return !!latest && latest.payload.includes(needle);
            },
            { after: since, cid: cardId, needle: editA },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // Now Device B edits the same card offline (with a later timestamp than Device A) and closes the sheet to flush IndexedDB before reconnecting.
    await sheetB.locator('.ProseMirror').first().click();
    await pageB.keyboard.press('End');
    await pageB.keyboard.type(` ${editB}`);
    await expect(sheetB.locator('.ProseMirror').first()).toContainText(editB);
    await pageB.keyboard.press('Escape');
    await expect(sheetB).toHaveCount(0);
    await expect(pageB.locator('.bubble__lines', { hasText: editB })).toBeVisible({ timeout: 10_000 });

    // 4. Bring Device B back online and verify BOTH edits converge on the server with a "(conflict copy)" rescued!
    await ctxB.setOffline(false);
    await pageB.evaluate(() => window.dispatchEvent(new Event('online')));

    await expect
      .poll(
        async () =>
          pageA.evaluate(
            async ({ after, needleA, needleB }) => {
              let cursor = after;
              const byId = new Map<string, { deleted: boolean; payload: string }>();
              for (let i = 0; i < 20; i++) {
                const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
                  records: { id: string; deleted: boolean; payload: string }[];
                  next: number;
                  more: boolean;
                };
                for (const r of pull.records) byId.set(r.id, r);
                cursor = pull.next;
                if (!pull.more) break;
              }
              const live = [...byId.values()].filter((r) => !r.deleted);
              const hasA = live.some((r) => r.payload.includes(needleA));
              const hasB = live.some((r) => r.payload.includes(needleB));
              const hasConflictCopy = live.some((r) => r.payload.includes('(conflict copy)'));
              return hasA && hasB && hasConflictCopy;
            },
            { after: since, needleA: editA, needleB: editB },
          ),
        { timeout: 20_000, message: 'both diverging edits and a (conflict copy) should exist on the server' },
      )
      .toBe(true);
    offlineWindow = false;

    // Confirm the conflict copy is visible in Quick notes UI.
    await pageA.goto('/journal?vault=notes-u-demo');
    await expect(pageA.getByRole('article').filter({ hasText: '(conflict copy)' }).filter({ hasText: baseMarker })).toBeVisible({
      timeout: 15_000,
    });
  } finally {
    if (since > 0) await cleanupDemoCardsContaining(pageA, baseMarker, since).catch(() => {});
    await ctxB.close();
    await ctxA.close();
  }

  guardA.assertClean();
  guardB.assertClean();
});
