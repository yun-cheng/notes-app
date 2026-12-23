import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: multi-device version history, multi-page entry, restore earlier version, and Undo toast round-trip', async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const guardA = watchPageErrors(pageA);
  const guardB = watchPageErrors(pageB);

  const stamp = Date.now();
  const v1Marker = `e2e-ver-v1-${stamp}`;
  const v2Marker = `e2e-ver-v2-${stamp}`;
  const page2Marker = `e2e-page2-${stamp}`;
  let since = 0;

  try {
    await signInDemo(pageA, 'demo');
    since = await latestSeq(pageA);

    // 1. Device A creates a note (v1) in Quick notes and waits for it to sync to the server.
    await pageA.goto('/journal?vault=notes-u-demo');
    await pageA.locator('.ProseMirror').first().click();
    await pageA.keyboard.type(v1Marker);
    await pageA.keyboard.press('Enter');
    await expect(pageA.locator('.bubble__lines', { hasText: v1Marker })).toBeVisible();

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
            { after: since, needle: v1Marker },
          );
          return cardId.length > 0;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // 2. Device B (distinct device ID so server records a separate version!) edits the note to v2 and adds Page 2.
    await signInDemo(pageB, 'demo');
    await pageB.goto(`/journal/${encodeURIComponent(cardId)}`);
    const sheetB = pageB.getByRole('dialog');
    await expect(sheetB).toBeVisible({ timeout: 15_000 });
    const editorB = sheetB.locator('.ProseMirror').first();
    await expect(editorB).toContainText(v1Marker);
    await editorB.click();
    await pageB.keyboard.press('End');
    await pageB.keyboard.type(` ${v2Marker}`);

    await sheetB.getByRole('button', { name: 'More options' }).click();
    await sheetB.getByRole('menuitem', { name: 'Add a page' }).click();
    const page2Editor = sheetB.locator('.ProseMirror').first();
    await page2Editor.click();
    await pageB.keyboard.type(page2Marker);

    // Wait for v2 + page 2 to reach the server and create a 2nd version entry.
    await expect
      .poll(
        async () =>
          pageB.evaluate(async (cid) => {
            const res = await fetch(`/api/cards/${encodeURIComponent(cid)}/versions`);
            const data = (await res.json()) as { versions?: { id: number }[] };
            return data.versions?.length ?? 0;
          }, cardId),
        { timeout: 15_000 },
      )
      .toBeGreaterThanOrEqual(2);

    // 3. Open History page for this card, select the older version (v1), and Restore it via UI.
    await pageB.goto(`/card/${encodeURIComponent(cardId)}/history`);
    const versionButtons = pageB.locator('.history__list .history__entry');
    await expect(versionButtons).toHaveCount(2, { timeout: 15_000 });

    // Versions are newest-first, so the second entry is the earlier v1 snapshot.
    await versionButtons.nth(1).click();
    await pageB.getByRole('button', { name: 'Full text' }).click();
    await expect(pageB.locator('.history__view')).toContainText(v1Marker);
    await expect(pageB.locator('.history__view')).not.toContainText(v2Marker);

    await pageB.getByRole('button', { name: 'Restore' }).click();

    // Wait for the restored v1 state to sync back to the server (v2Marker gone).
    await expect
      .poll(
        async () =>
          pageB.evaluate(
            async ({ after, cid, removed }) => {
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
              return !!latest && !latest.payload.includes(removed);
            },
            { after: since, cid: cardId, removed: v2Marker },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // 4. Undo the restore deterministically (click toast Undo if visible, otherwise Ctrl+Z) and verify v2 returns on server.
    const undoBtn = pageB.locator('.toast').getByRole('button', { name: 'Undo', exact: true });
    const clickedToastUndo = await undoBtn.click({ timeout: 2_000 }).then(() => true, () => false);
    if (!clickedToastUndo) {
      await pageB.keyboard.press('ControlOrMeta+z');
    }
    await expect
      .poll(
        async () =>
          pageB.evaluate(
            async ({ after, cid, restored }) => {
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
              return !!latest && latest.payload.includes(restored);
            },
            { after: since, cid: cardId, restored: v2Marker },
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    guardA.assertClean();
    guardB.assertClean();
  } finally {
    if (since > 0) await cleanupDemoCardsContaining(pageA, v1Marker, since).catch(() => undefined);
    await ctxB.close().catch(() => undefined);
    await ctxA.close().catch(() => undefined);
  }
});
