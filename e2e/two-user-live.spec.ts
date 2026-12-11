import { expect, test } from '@playwright/test';
import { cleanupDemoCardsContaining, latestSeq, signInDemo, watchPageErrors } from './helpers';

test('compound: two-user live collaboration (Demo creates in shared space -> Sam receives live via SSE -> Sam comments -> Demo sees comment)', async ({
  browser,
}) => {
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  const stamp = Date.now();
  const noteMarker = `e2e-live-collab-${stamp}`;
  const replyMarker = `e2e-sam-reply-${stamp}`;
  let since = 0;

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');

    // Find a plaintext, unlocked, writable space shared by both Demo and Sam (e.g. Family).
    const [demoVaults, samVaults] = await Promise.all([
      demoPage.evaluate(async () => {
        const me = (await (await fetch('/api/me')).json()) as {
          vaults: { id: string; name: string; role?: string; members?: number; encryption?: unknown; lock?: string; withheld?: boolean }[];
        };
        return me.vaults;
      }),
      samPage.evaluate(async () => {
        const me = (await (await fetch('/api/me')).json()) as {
          vaults: { id: string; name: string; role?: string; members?: number; encryption?: unknown; lock?: string; withheld?: boolean }[];
        };
        return me.vaults;
      }),
    ]);

    const writable = (role?: string) => !role || role === 'owner' || role === 'admin' || role === 'editor';
    const samWritable = new Set(
      samVaults.filter((v) => !v.encryption && v.lock !== 'pin' && !v.withheld && writable(v.role)).map((v) => v.id),
    );
    const shared = demoVaults.find(
      (v) => (v.members ?? 1) > 1 && !v.encryption && v.lock !== 'pin' && !v.withheld && writable(v.role) && samWritable.has(v.id),
    );
    expect(shared, 'expected a shared plaintext writable space between Demo and Sam').toBeTruthy();

    since = await latestSeq(demoPage);

    // 1. Open the shared space in both users' browsers.
    const url = `/journal?vault=${encodeURIComponent(shared!.id)}`;
    await Promise.all([demoPage.goto(url), samPage.goto(url)]);
    await expect(demoPage.locator('.ProseMirror').first()).toBeVisible();
    await expect(samPage.locator('.ProseMirror').first()).toBeVisible();

    // 2. Demo creates a note; Sam must receive it live via SSE without reloading.
    await demoPage.locator('.ProseMirror').first().click();
    await demoPage.keyboard.type(noteMarker);
    await demoPage.keyboard.press('Enter');
    await expect(demoPage.locator('.bubble__lines', { hasText: noteMarker })).toBeVisible();
    await expect(samPage.locator('.bubble__lines', { hasText: noteMarker })).toBeVisible({ timeout: 20_000 });

    // Resolve the card ID from server pull.
    let cardId = '';
    await expect
      .poll(
        async () => {
          cardId = await demoPage.evaluate(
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
            { after: since, needle: noteMarker },
          );
          return cardId.length > 0;
        },
        { timeout: 15_000 },
      )
      .toBe(true);

    // 3. Sam opens the note and posts a comment; Demo opens the note and sees Sam's comment.
    await samPage.goto(`/journal/${encodeURIComponent(cardId)}`);
    const samCommentBox = samPage.locator('.comments textarea');
    await expect(samCommentBox).toBeVisible();
    await samCommentBox.fill(replyMarker);
    await samPage.locator('.comment-form button[type="submit"]').click();
    await expect(samPage.locator('.comment', { hasText: replyMarker })).toBeVisible();

    await demoPage.goto(`/journal/${encodeURIComponent(cardId)}`);
    await expect(demoPage.locator('.comment', { hasText: replyMarker })).toBeVisible({ timeout: 15_000 });
  } finally {
    if (since > 0) await cleanupDemoCardsContaining(demoPage, noteMarker, since).catch(() => {});
    await samCtx.close();
    await demoCtx.close();
  }

  demoGuard.assertClean();
  samGuard.assertClean();
});
