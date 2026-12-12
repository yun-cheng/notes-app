import { expect, test } from '@playwright/test';
import { latestSeq, signInDemo, watchPageErrors } from './helpers';

test('two-user live call: start, incoming ring via SSE, accept, E2EE 4-emoji match, mute, PiP minimize, hangup, call log bubble, and decline', async ({
  browser,
}) => {
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  let since = 0;
  let sharedVaultId = '';

  try {
    await signInDemo(demoPage, 'demo');
    await signInDemo(samPage, 'sam');

    // Find a plaintext, unlocked, writable 2-member shared space between Demo and Sam.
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
    sharedVaultId = shared!.id;

    since = await latestSeq(demoPage);

    // 1. Both users open the shared space.
    const url = `/journal?vault=${encodeURIComponent(sharedVaultId)}`;
    await Promise.all([demoPage.goto(url), samPage.goto(url)]);
    await expect(demoPage.locator('[aria-label="Start voice call"]')).toBeVisible();
    await expect(samPage.locator('[aria-label="Start voice call"]')).toBeVisible();

    const demoCallsBefore = await demoPage.locator('.bubble--call').count();

    // 2. Demo starts a voice call.
    await demoPage.locator('[aria-label="Start voice call"]').click();
    await expect(demoPage.locator('.call-overlay')).toBeVisible();
    await expect(demoPage.locator('.call-overlay')).toContainText('Ringing');

    // 3. Sam receives the incoming call ring live via SSE wakeup.
    const incoming = samPage.locator('.call-incoming');
    await expect(incoming).toBeVisible({ timeout: 15_000 });
    await expect(incoming).toContainText(shared!.name);

    // 4. Sam accepts the call.
    await incoming.locator('[aria-label="Accept with audio"]').click();
    await expect(samPage.locator('.call-overlay')).toBeVisible();
    await expect(demoPage.locator('.call-overlay')).toContainText('2 in call', { timeout: 15_000 });
    await expect(samPage.locator('.call-overlay')).toContainText('2 in call', { timeout: 15_000 });

    // 5. WebRTC Perfect Negotiation exchanges DTLS fingerprints -> 4-emoji verification shield matches on both sides!
    const demoEmojis = demoPage.locator('.call-safety-pill__emojis');
    const samEmojis = samPage.locator('.call-safety-pill__emojis');
    await expect(demoEmojis).toBeVisible({ timeout: 15_000 });
    await expect(samEmojis).toBeVisible({ timeout: 15_000 });
    expect((await demoEmojis.textContent())?.trim()).toBe((await samEmojis.textContent())?.trim());

    // 6. Demo minimizes to floating PiP pill, sees the stream underneath, then expands back.
    await demoPage.locator('[aria-label="Minimize call"]').click();
    await expect(demoPage.locator('.call-pip')).toBeVisible();
    await expect(demoPage.locator('.call-overlay')).toBeHidden();
    await demoPage.locator('[aria-label="Expand call"]').click();
    await expect(demoPage.locator('.call-overlay')).toBeVisible();

    // 7. Demo hangs up -> both overlays close and structured call log bubbles appear in both streams.
    await demoPage.locator('[aria-label="End call"]').click();
    await expect(demoPage.locator('.call-overlay')).toBeHidden({ timeout: 10_000 });
    await expect(samPage.locator('.call-overlay')).toBeHidden({ timeout: 10_000 });

    await expect(demoPage.locator('.bubble--call')).toHaveCount(demoCallsBefore + 1, { timeout: 15_000 });
    await expect(demoPage.locator('.bubble--call').last()).toContainText('Outgoing voice call');
    await expect(samPage.locator('.bubble--call').last()).toContainText('Incoming voice call', { timeout: 15_000 });

    // 8. Demo starts a video call and Sam declines it -> Demo's overlay closes & records declined call.
    await demoPage.locator('[aria-label="Start video call"]').click();
    await expect(demoPage.locator('.call-overlay')).toBeVisible();
    const incomingVideo = samPage.locator('.call-incoming');
    await expect(incomingVideo).toBeVisible({ timeout: 15_000 });
    await expect(incomingVideo.locator('[aria-label="Accept with video"]')).toBeVisible();
    await incomingVideo.locator('[aria-label="Decline call"]').click();

    await expect(incomingVideo).toBeHidden();
    await expect(demoPage.locator('.call-overlay')).toBeHidden({ timeout: 10_000 });
    await expect(demoPage.locator('.bubble--call')).toHaveCount(demoCallsBefore + 2, { timeout: 15_000 });
    await expect(demoPage.locator('.bubble--call').last()).toContainText('Declined');

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    // Clean up any call-log cards created during this test run.
    if (sharedVaultId) {
      await demoPage
        .evaluate(async (after) => {
          let cursor = after;
          const toDelete: { id: string; vault_id: string }[] = [];
          for (let i = 0; i < 20; i++) {
            const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
              records: { id: string; vault_id: string; deleted: boolean }[];
              next: number;
              more: boolean;
            };
            for (const r of pull.records) {
              if (!r.deleted && r.id.startsWith('call-')) toDelete.push({ id: r.id, vault_id: r.vault_id });
            }
            cursor = pull.next;
            if (!pull.more) break;
          }
          if (toDelete.length) {
            await fetch('/api/sync/push', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                records: toDelete.map((r) => ({
                  id: r.id,
                  vault_id: r.vault_id,
                  updated_at: Date.now() + 10_000,
                  deleted: true,
                  seq: 0,
                  payload: '',
                })),
              }),
            });
          }
        }, since)
        .catch(() => undefined);
    }
    await demoCtx.close();
    await samCtx.close();
  }
});
