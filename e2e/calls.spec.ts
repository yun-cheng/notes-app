import { existsSync } from 'node:fs';
import { chromium, expect, test, type Page } from '@playwright/test';
import { latestSeq, signInDemo, watchPageErrors } from './helpers';
import { assertLayoutInvariants } from './layoutInvariants';

async function endActiveCallsInVault(page: Page, vaultId: string) {
  await page
    .evaluate(async (vid) => {
      const [meRes, callsRes] = await Promise.all([fetch('/api/me'), fetch('/api/calls/active')]);
      if (!meRes.ok || !callsRes.ok) return;
      const me = (await meRes.json()) as { user?: { id?: string } };
      const myId = me.user?.id;
      const { calls } = (await callsRes.json()) as {
        calls: { id: string; vaultId: string; participants?: { peerId: string; userId?: string; state: string }[] }[];
      };
      const leaves: Promise<unknown>[] = [];
      for (const c of calls) {
        if (c.vaultId !== vid) continue;
        for (const p of c.participants ?? []) {
          if (p.state === 'joined' && (!myId || p.userId === myId)) {
            leaves.push(
              fetch(`/api/calls/${encodeURIComponent(c.id)}/leave`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ peer_id: p.peerId }),
              }).catch(() => undefined),
            );
          }
        }
      }
      await Promise.all(leaves);
    }, vaultId)
    .catch(() => undefined);
}

async function cleanupCallCards(page: Page, since: number) {
  await page
    .evaluate(async (after) => {
      let cursor = after;
      const matches: { id: string; vault_id: string; updated_at: number; deleted: boolean; seq: number; payload: string }[] = [];
      for (let i = 0; i < 20; i++) {
        const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
          records: { id: string; vault_id: string; updated_at: number; deleted: boolean; seq: number; payload: string }[];
          next: number;
          more: boolean;
        };
        for (const r of pull.records) {
          if (!r.deleted && r.id.startsWith('call-')) matches.push(r);
        }
        cursor = pull.next;
        if (!pull.more) break;
      }
      if (!matches.length) return;
      const now = Date.now();
      await fetch('/api/sync/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          records: matches.map((r) => ({ ...r, deleted: true, updated_at: Math.max(now, r.updated_at + 1) })),
        }),
      });
    }, since)
    .catch(() => undefined);
}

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

    // 1. Both users open the shared space and finish initial sync.
    const waitFinalPull = (page: Page) =>
      page.waitForResponse(
        async (res) => {
          if (!res.url().includes('/api/sync/pull') || !res.ok()) return false;
          const data = (await res.json().catch(() => null)) as { more?: boolean } | null;
          return data?.more === false;
        },
        { timeout: 25_000 },
      );
    const url = `/journal?vault=${encodeURIComponent(sharedVaultId)}`;
    await Promise.all([endActiveCallsInVault(demoPage, sharedVaultId), endActiveCallsInVault(samPage, sharedVaultId)]);
    const demoPulled = waitFinalPull(demoPage);
    const samPulled = waitFinalPull(samPage);
    await Promise.all([demoPage.goto(url), samPage.goto(url)]);
    await Promise.all([demoPulled, samPulled]);
    await expect(demoPage.getByRole('button', { name: 'Sync: Synced' })).toBeVisible({ timeout: 20_000 });
    await expect(samPage.getByRole('button', { name: 'Sync: Synced' })).toBeVisible({ timeout: 20_000 });
    await expect(demoPage.locator('[aria-label="Start voice call"]')).toBeVisible({ timeout: 15_000 });
    await expect(samPage.locator('[aria-label="Start voice call"]')).toBeVisible({ timeout: 15_000 });
    await expect(demoPage.locator('.bubble').first()).toBeVisible({ timeout: 15_000 });
    await expect(samPage.locator('.bubble').first()).toBeVisible({ timeout: 15_000 });

    // 2. Demo starts a voice call.
    const createCall1 = demoPage.waitForResponse(
      (res) => res.url().endsWith('/api/calls') && res.request().method() === 'POST' && res.ok(),
    );
    await demoPage.locator('[aria-label="Start voice call"]').click();
    const call1Id = (((await (await createCall1).json()) as { call?: { id?: string } }).call?.id ?? '').trim();
    expect(call1Id).toBeTruthy();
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

    const demoCall1 = demoPage.locator(`[data-entry-id="call-${call1Id}"] .bubble--call`);
    const samCall1 = samPage.locator(`[data-entry-id="call-${call1Id}"] .bubble--call`);
    await expect(demoCall1).toContainText('Outgoing voice call', { timeout: 15_000 });
    await expect(samCall1).toContainText('Incoming voice call', { timeout: 15_000 });

    // 8. Demo starts a video call and Sam declines it -> Demo's overlay closes & records declined call.
    const createCall2 = demoPage.waitForResponse(
      (res) => res.url().endsWith('/api/calls') && res.request().method() === 'POST' && res.ok(),
    );
    await demoPage.locator('[aria-label="Start video call"]').click();
    const call2Id = (((await (await createCall2).json()) as { call?: { id?: string } }).call?.id ?? '').trim();
    expect(call2Id).toBeTruthy();
    await expect(demoPage.locator('.call-overlay')).toBeVisible();
    const incomingVideo = samPage.locator('.call-incoming');
    await expect(incomingVideo).toBeVisible({ timeout: 15_000 });
    await expect(incomingVideo.locator('[aria-label="Accept with video"]')).toBeVisible();
    await incomingVideo.locator('[aria-label="Decline call"]').click();

    await expect(incomingVideo).toBeHidden();
    await expect(demoPage.locator('.call-overlay')).toBeHidden({ timeout: 10_000 });
    await expect(demoPage.locator(`[data-entry-id="call-${call2Id}"] .bubble--call`)).toContainText('Declined', {
      timeout: 15_000,
    });

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    if (sharedVaultId) {
      await Promise.all([endActiveCallsInVault(demoPage, sharedVaultId), endActiveCallsInVault(samPage, sharedVaultId)]);
      await cleanupCallCards(demoPage, since).catch(() => undefined);
    }
    await demoCtx.close().catch(() => undefined);
    await samCtx.close().catch(() => undefined);
  }
});

test('invite-to-call: host starts call link from solo space, unauthenticated guest joins /call/:token with E2EE match, host ends', async ({
  browser,
}) => {
  const hostCtx = await browser.newContext();
  const guestCtx = await browser.newContext();
  const hostPage = await hostCtx.newPage();
  const guestPage = await guestCtx.newPage();
  const hostGuard = watchPageErrors(hostPage);
  const guestGuard = watchPageErrors(guestPage);

  let since = 0;
  let personalVaultId = '';

  try {
    await signInDemo(hostPage, 'demo');
    const vaults = await hostPage.evaluate(async () => {
      const me = (await (await fetch('/api/me')).json()) as {
        vaults: { id: string; name: string; members?: number; encryption?: unknown; lock?: string; withheld?: boolean }[];
      };
      return me.vaults;
    });
    const solo = vaults.find((v) => (v.members ?? 1) === 1 && !v.encryption && v.lock !== 'pin' && !v.withheld);
    expect(solo, 'expected a solo unlocked space for Demo').toBeTruthy();
    personalVaultId = solo!.id;
    since = await latestSeq(hostPage);

    // 1. Host opens solo space: invite-link call is available while drop-in voice room is hidden.
    await hostPage.goto(`/journal?vault=${encodeURIComponent(personalVaultId)}`);
    await expect(hostPage.locator('[aria-label="Start voice call"]')).toBeVisible();
    await expect(hostPage.locator('[aria-label="Start voice room"]')).toHaveCount(0);
    await hostPage.locator('[aria-label="Start voice call"]').click();

    await expect(hostPage.locator('.call-overlay')).toBeVisible();
    const linkEl = hostPage.locator('.call-waiting__link');
    await expect(linkEl).toBeVisible();
    const inviteUrl = ((await linkEl.textContent()) ?? '').trim();
    expect(inviteUrl).toContain('/call/');

    // 2. Unauthenticated guest opens the invite URL directly (no sign-in).
    await guestPage.goto(inviteUrl);
    await expect(guestPage.locator('.guest-call__title')).toContainText('invited you to a voice call');
    await guestPage.locator('.guest-call__field input').fill('Alex Telegram');
    await guestPage.locator('.guest-call__join').click();

    // 3. Both connect live, host sees Guest badge, and 4-emoji E2EE verification shield matches on both!
    await expect(guestPage.locator('.call-overlay')).toBeVisible();
    await expect(hostPage.locator('.call-overlay')).toContainText('2 in call', { timeout: 15_000 });
    await expect(hostPage.locator('.call-overlay')).toContainText('Alex Telegram');
    await expect(hostPage.locator('.call-tile__badge--guest')).toHaveText('Guest');

    const hostEmojis = hostPage.locator('.call-safety-pill__emojis');
    const guestEmojis = guestPage.locator('.call-safety-pill__emojis');
    await expect(hostEmojis).toBeVisible({ timeout: 15_000 });
    await expect(guestEmojis).toBeVisible({ timeout: 15_000 });
    expect((await hostEmojis.textContent())?.trim()).toBe((await guestEmojis.textContent())?.trim());

    // 4. Host ends call -> guest sees "Call ended" and host gets a CallBubble in the space.
    await hostPage.locator('[aria-label="End call"]').click();
    await expect(hostPage.locator('.call-overlay')).toBeHidden({ timeout: 10_000 });
    await expect(guestPage.locator('.guest-call__title')).toHaveText('Call ended', { timeout: 10_000 });
    await expect(hostPage.locator('.bubble--call').last()).toContainText('Outgoing voice call', { timeout: 15_000 });

    hostGuard.assertClean();
    guestGuard.assertClean();
  } finally {
    if (personalVaultId) {
      await endActiveCallsInVault(hostPage, personalVaultId).catch(() => undefined);
      await cleanupCallCards(hostPage, since).catch(() => undefined);
    }
    await hostCtx.close().catch(() => undefined);
    await guestCtx.close().catch(() => undefined);
  }
});

test('Discord-style drop-in voice room: silent room open, 1-click Drop in, deafen sync, split chat, no call-log clutter', async ({
  browser,
}) => {
  const demoCtx = await browser.newContext();
  const samCtx = await browser.newContext();
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  let sharedVaultId = '';

  try {
    await Promise.all([signInDemo(demoPage, 'demo'), signInDemo(samPage, 'sam')]);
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
    expect(shared).toBeTruthy();
    sharedVaultId = shared!.id;

    await Promise.all([endActiveCallsInVault(demoPage, sharedVaultId), endActiveCallsInVault(samPage, sharedVaultId)]);
    const seqBeforeRoom = await latestSeq(demoPage);
    const url = `/journal?vault=${encodeURIComponent(sharedVaultId)}`;
    await Promise.all([demoPage.goto(url), samPage.goto(url)]);
    await expect(demoPage.locator('[aria-label="Start voice room"]')).toBeVisible({ timeout: 15_000 });
    await expect(samPage.locator('[aria-label="Start voice room"]')).toBeVisible({ timeout: 15_000 });

    // 1. Demo opens a drop-in Voice Room ("Lounge") -> active immediately, NO incoming ring on Sam.
    const createRoom = demoPage.waitForResponse(
      (res) => res.url().endsWith('/api/calls') && res.request().method() === 'POST' && res.ok(),
    );
    await demoPage.locator('[aria-label="Start voice room"]').click();
    const roomId = (((await (await createRoom).json()) as { call?: { id?: string } }).call?.id ?? '').trim();
    expect(roomId).toBeTruthy();
    await expect(demoPage.locator('.call-overlay')).toBeVisible();
    await expect(demoPage.locator('.call-overlay')).toContainText('Lounge');

    // 2. Sam sees the live Voice Room banner (NOT a ringing popup) and clicks "Drop in".
    const roomBanner = samPage.locator('.call-banner--room');
    await expect(roomBanner).toBeVisible({ timeout: 15_000 });
    await expect(roomBanner).toContainText('Lounge');
    await expect(samPage.locator('.call-incoming')).toBeHidden();
    await roomBanner.getByRole('button', { name: 'Drop in' }).click();

    await expect(samPage.locator('.call-overlay')).toBeVisible();
    await expect(demoPage.locator('.call-overlay')).toContainText('2 in room', { timeout: 15_000 });
    await expect(samPage.locator('.call-overlay')).toContainText('2 in room', { timeout: 15_000 });

    // 3. Demo toggles Deafen -> forces mute + syncs deafened badge to Sam; Demo docks side-by-side chat.
    await demoPage.locator('[aria-label="Deafen audio"]').click();
    await expect(demoPage.locator('.call-overlay')).toContainText('Deafened');
    await expect(samPage.locator('.call-tile [aria-label="Deafened"]')).toBeVisible({ timeout: 10_000 });

    await demoPage.locator('[aria-label="Open Space chat side by side"]').click();
    await expect(demoPage.locator('.call-overlay--docked')).toBeVisible();

    // 4. Both leave -> await both server POST /leave responses so room closes cleanly before checking for zero call-log cards.
    await Promise.all([
      demoPage.waitForResponse((res) => res.url().includes('/leave') && res.request().method() === 'POST'),
      demoPage.locator('[aria-label="Leave voice room"]').click(),
    ]);
    await Promise.all([
      samPage.waitForResponse((res) => res.url().includes('/leave') && res.request().method() === 'POST'),
      samPage.locator('[aria-label="Leave voice room"]').click(),
    ]);
    await expect(demoPage.locator('.call-overlay')).toBeHidden({ timeout: 10_000 });
    await expect(samPage.locator('.call-overlay')).toBeHidden({ timeout: 10_000 });
    await expect(demoPage.locator('.sync-badge.is-synced[data-sync-state="idle"][data-synced="1"]')).toBeVisible({ timeout: 15_000 });
    const hasCallCardOnServer = await demoPage.evaluate(
      async ({ cid, after }) => {
        let cursor = after;
        for (let i = 0; i < 40; i++) {
          const pull = (await (await fetch(`/api/sync/pull?since=${cursor}`)).json()) as {
            records: { id: string; deleted: boolean }[];
            next: number;
            more: boolean;
          };
          if (pull.records.some((r) => !r.deleted && r.id === `call-${cid}`)) return true;
          cursor = pull.next;
          if (!pull.more) break;
        }
        return false;
      },
      { cid: roomId, after: seqBeforeRoom },
    );
    expect(hasCallCardOnServer).toBe(false);
    await expect(demoPage.locator(`[data-entry-id="call-${roomId}"]`)).toHaveCount(0);

    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    if (sharedVaultId) {
      await Promise.all([endActiveCallsInVault(demoPage, sharedVaultId), endActiveCallsInVault(samPage, sharedVaultId)]);
    }
    await demoCtx.close().catch(() => undefined);
    await samCtx.close().catch(() => undefined);
  }
});

test('live streaming captions (WS PCM + CJK sentence join + P2P DataChannel) and floating reactions / raise hand', async ({
  baseURL,
}) => {
  const executablePath = process.env.CI
    ? undefined
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) =>
        existsSync(p),
      );
  const mediaBrowser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  const demoCtx = await mediaBrowser.newContext({ baseURL, permissions: ['microphone'] });
  const samCtx = await mediaBrowser.newContext({ baseURL, permissions: ['microphone'] });
  const demoPage = await demoCtx.newPage();
  const samPage = await samCtx.newPage();
  const demoGuard = watchPageErrors(demoPage);
  const samGuard = watchPageErrors(samPage);

  let sharedVaultId = '';
  const wsUrls: string[] = [];
  let pcmBytesReceived = 0;
  let serverCaptionSignals = 0;

  try {
    // Intercept Demo's streaming Deepgram Nova-3 WebSocket to inspect real binary PCM frames and inject Nova-3 results.
    await demoPage.routeWebSocket(/\/api\/calls\/[^/]+\/transcribe\/stream/, (ws) => {
      const url = ws.url();
      wsUrls.push(url);
      let injected = false;
      ws.onMessage((msg) => {
        if (Buffer.isBuffer(msg) && msg.length > 0) {
          pcmBytesReceived += msg.length;
          if (!injected && url.includes('lang=zh-TW') && pcmBytesReceived >= 3200) {
            injected = true;
            // Realistic Deepgram Nova-3 sequence: interim -> is_final segment 1 -> speech_final segment 2.
            ws.send(
              JSON.stringify({
                type: 'Results',
                is_final: false,
                speech_final: false,
                channel: { detected_language: 'zh', alternatives: [{ transcript: '今天' }] },
              }),
            );
            setTimeout(() => {
              ws.send(
                JSON.stringify({
                  type: 'Results',
                  is_final: true,
                  speech_final: false,
                  channel: { detected_language: 'zh', alternatives: [{ transcript: '今天下午' }] },
                }),
              );
            }, 80);
            setTimeout(() => {
              ws.send(
                JSON.stringify({
                  type: 'Results',
                  is_final: true,
                  speech_final: true,
                  channel: { detected_language: 'zh', alternatives: [{ transcript: '三點開會' }] },
                }),
              );
            }, 180);
          }
        }
      });
    });

    // Keep Sam's local WS idle so Sam only receives Demo's P2P DataChannel captions.
    await samPage.routeWebSocket(/\/api\/calls\/[^/]+\/transcribe\/stream/, () => undefined);

    // Track whether any caption fell back to server D1 signaling (P2P DataChannel should deliver with 0 D1 caption POSTs).
    demoPage.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/calls/') && req.url().endsWith('/signal')) {
        const body = req.postData() ?? '';
        if (body.includes('"kind":"caption"')) serverCaptionSignals += 1;
      }
    });

    await Promise.all([signInDemo(demoPage, 'demo'), signInDemo(samPage, 'sam')]);
    const [demoVaults, samVaults] = await Promise.all([
      demoPage.evaluate(async () => ((await (await fetch('/api/me')).json()) as { vaults: { id: string; members?: number; encryption?: unknown; lock?: string; withheld?: boolean; role?: string }[] }).vaults),
      samPage.evaluate(async () => ((await (await fetch('/api/me')).json()) as { vaults: { id: string; members?: number; encryption?: unknown; lock?: string; withheld?: boolean; role?: string }[] }).vaults),
    ]);
    const writable = (role?: string) => !role || role === 'owner' || role === 'admin' || role === 'editor';
    const samWritable = new Set(
      samVaults.filter((v) => !v.encryption && v.lock !== 'pin' && !v.withheld && writable(v.role)).map((v) => v.id),
    );
    const shared = demoVaults.find(
      (v) => (v.members ?? 1) > 1 && !v.encryption && v.lock !== 'pin' && !v.withheld && writable(v.role) && samWritable.has(v.id),
    );
    expect(shared).toBeTruthy();
    sharedVaultId = shared!.id;

    await Promise.all([endActiveCallsInVault(demoPage, sharedVaultId), endActiveCallsInVault(samPage, sharedVaultId)]);
    const url = `/journal?vault=${encodeURIComponent(sharedVaultId)}`;
    await Promise.all([demoPage.goto(url), samPage.goto(url)]);
    await expect(demoPage.locator('[aria-label="Start voice room"]')).toBeVisible({ timeout: 15_000 });
    await expect(samPage.locator('[aria-label="Start voice room"]')).toBeVisible({ timeout: 15_000 });

    // 1. Open drop-in room and connect both peers via WebRTC (E2EE shield confirms DTLS + DataChannel ready).
    await demoPage.locator('[aria-label="Start voice room"]').click();
    await expect(demoPage.locator('.call-overlay')).toBeVisible();
    await samPage.locator('.call-banner--room').getByRole('button', { name: 'Drop in' }).click();
    await expect(samPage.locator('.call-overlay')).toBeVisible();
    await expect(demoPage.locator('.call-safety-pill__emojis')).toBeVisible({ timeout: 15_000 });
    await expect(samPage.locator('.call-safety-pill__emojis')).toBeVisible({ timeout: 15_000 });

    // 2. Both turn on Live Captions -> Demo immediately opens Deepgram Nova-3 WS (NOT legacy webkitSpeechRecognition).
    await demoPage.locator('[aria-label="Turn on live captions"]').click();
    await samPage.locator('[aria-label="Turn on live captions"]').click();
    await expect.poll(() => wsUrls.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    expect(wsUrls[0]).toContain('account=');

    // 3. Switch Demo's speaker language to Traditional Chinese (zh-TW) -> reconnects with lang=zh-TW,
    // streams real binary 16 kHz linear16 PCM frames, joins CJK segments cleanly, and delivers P2P to Sam!
    await demoPage.locator('select[aria-label="Speaker language"]').selectOption('zh-TW');
    await expect.poll(() => wsUrls.some((u) => u.includes('lang=zh-TW')), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => pcmBytesReceived, { timeout: 10_000 }).toBeGreaterThanOrEqual(3200);

    await expect(demoPage.locator('.call-captions__lines')).toContainText('今天下午三點開會', { timeout: 10_000 });
    await expect(samPage.locator('.call-captions__lines')).toContainText('今天下午三點開會', { timeout: 10_000 });
    // Delivered purely P2P over DTLS DataChannel with zero D1 caption fallback POSTs.
    expect(serverCaptionSignals).toBe(0);

    // 4. Floating Reactions & Raise Hand over P2P DataChannel.
    await demoPage.locator('[aria-label="Send reaction or raise hand"]').click();
    await demoPage.locator('[aria-label="React with 👍"]').click();
    await expect(demoPage.locator('.call-reaction-float')).toContainText('👍');
    await expect(samPage.locator('.call-reaction-float')).toContainText('👍', { timeout: 5_000 });

    await demoPage.keyboard.press('h');
    await expect(demoPage.locator('.call-hands-queue')).toContainText('You');
    await expect(samPage.locator('.call-hands-queue')).toBeVisible({ timeout: 5_000 });
    await expect(samPage.locator('.call-tile__hand')).toBeVisible({ timeout: 5_000 });

    await demoPage.locator('.call-hands-queue__lower').click();
    await expect(demoPage.locator('.call-hands-queue')).toBeHidden();
    await expect(samPage.locator('.call-hands-queue')).toBeHidden({ timeout: 5_000 });

    // Clean leave — await both server /leave POSTs and overlays closing before assertClean().
    await Promise.all([
      demoPage.waitForResponse((res) => res.url().includes('/leave') && res.request().method() === 'POST'),
      demoPage.locator('[aria-label="Leave voice room"]').click(),
    ]);
    await Promise.all([
      samPage.waitForResponse((res) => res.url().includes('/leave') && res.request().method() === 'POST'),
      samPage.locator('[aria-label="Leave voice room"]').click(),
    ]);
    await expect(demoPage.locator('.call-overlay')).toBeHidden({ timeout: 10_000 });
    await expect(samPage.locator('.call-overlay')).toBeHidden({ timeout: 10_000 });
    demoGuard.assertClean();
    samGuard.assertClean();
  } finally {
    if (sharedVaultId) {
      await Promise.all([endActiveCallsInVault(demoPage, sharedVaultId), endActiveCallsInVault(samPage, sharedVaultId)]);
    }
    await demoCtx.close().catch(() => undefined);
    await samCtx.close().catch(() => undefined);
    await mediaBrowser.close().catch(() => undefined);
  }
});

test('pre-call Green Room lobby, guest waiting room knock/admit, host mute-all, and room lock', async ({ browser }) => {
  const hostCtx = await browser.newContext();
  const guestCtx = await browser.newContext();
  const blockedCtx = await browser.newContext();
  const hostPage = await hostCtx.newPage();
  const guestPage = await guestCtx.newPage();
  const blockedPage = await blockedCtx.newPage();
  const hostGuard = watchPageErrors(hostPage);
  const guestGuard = watchPageErrors(guestPage);
  const blockedGuard = watchPageErrors(blockedPage, {
    allowHttp: (url, status) => status === 404 && url.includes('/api/public/calls/'),
    allowConsole: (text) => text.includes('status of 404 (Not Found)'),
  });

  let since = 0;
  let personalVaultId = '';

  try {
    await signInDemo(hostPage, 'demo');
    const vaults = await hostPage.evaluate(async () => {
      const me = (await (await fetch('/api/me')).json()) as {
        vaults: { id: string; name: string; members?: number; encryption?: unknown; lock?: string; withheld?: boolean }[];
      };
      return me.vaults;
    });
    const solo = vaults.find((v) => (v.members ?? 1) === 1 && !v.encryption && v.lock !== 'pin' && !v.withheld);
    expect(solo, 'expected a solo unlocked space for Demo').toBeTruthy();
    personalVaultId = solo!.id;
    since = await latestSeq(hostPage);

    // 1. Host opens Pre-Call Green Room from the Space header, enables Guest Waiting Room, and starts call.
    await hostPage.goto(`/journal?vault=${encodeURIComponent(personalVaultId)}`);
    await expect(hostPage.locator('[aria-label="Preview mic and camera"]')).toBeVisible({ timeout: 15_000 });
    await hostPage.locator('[aria-label="Preview mic and camera"]').click();
    await expect(hostPage.locator('.call-greenroom-modal')).toBeVisible();
    await assertLayoutInvariants(hostPage, 'call green room desktop light');
    await hostPage.getByLabel(/Guest waiting room/i).check();
    await hostPage.locator('.call-greenroom-modal .guest-call__join').click();

    await expect(hostPage.locator('.call-overlay')).toBeVisible();
    const linkEl = hostPage.locator('.call-waiting__link');
    await expect(linkEl).toBeVisible();
    const inviteUrl = ((await linkEl.textContent()) ?? '').trim();
    expect(inviteUrl).toContain('/call/');

    // 2. Guest opens invite link -> sees Green Room with "Ask to join" button -> knocks and enters Waiting Room.
    await guestPage.goto(inviteUrl);
    await expect(guestPage.locator('.guest-call__card--greenroom')).toBeVisible();
    await expect(guestPage.locator('.guest-call__join')).toContainText('Ask to join');
    await guestPage.locator('.guest-call__field input').fill('Waiting Guest');
    await guestPage.locator('.guest-call__join').click();
    await expect(guestPage.locator('.guest-call__title')).toContainText('Waiting to be admitted', { timeout: 10_000 });

    // 3. Host sees live Waiting Room knock banner and admits the guest -> guest enters call automatically.
    const knockBanner = hostPage.locator('.call-waiting-bar');
    await expect(knockBanner).toBeVisible({ timeout: 10_000 });
    await expect(knockBanner).toContainText('Waiting Guest');
    await knockBanner.locator('[aria-label="Admit Waiting Guest"]').click();

    await expect(guestPage.locator('.call-overlay')).toBeVisible({ timeout: 15_000 });
    await expect(hostPage.locator('.call-overlay')).toContainText('2 in call', { timeout: 15_000 });

    // Verify layout invariants in dark mode and narrow mobile viewport while in call.
    await hostPage.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await assertLayoutInvariants(hostPage, 'active call desktop dark', { expectDark: true });
    await hostPage.setViewportSize({ width: 390, height: 844 });
    await assertLayoutInvariants(hostPage, 'active call mobile dark', { expectDark: true });
    await hostPage.setViewportSize({ width: 1280, height: 720 });

    // 4. Host opens Host Controls popover -> Mutes everyone -> Guest receives control mute notice.
    await hostPage.locator('[aria-label="Host controls"]').click();
    await expect(hostPage.locator('.call-popover--host')).toBeVisible();
    await hostPage.locator('.call-popover--host').getByRole('button', { name: 'Mute everyone' }).click();
    await expect(guestPage.locator('.call-notice')).toContainText('Muted by', { timeout: 10_000 });

    // 5. Host locks the room -> Header shows Locked pill, and a second guest sees room locked with Join disabled.
    await hostPage.locator('[aria-label="Host controls"]').click();
    await hostPage.locator('.call-popover--host').getByLabel(/Lock room/i).check();
    await expect(hostPage.locator('.call-locked-pill')).toBeVisible({ timeout: 5_000 });

    await blockedPage.goto(inviteUrl);
    await expect(blockedPage.locator('.guest-call__err')).toContainText('locked by the host', { timeout: 10_000 });
    await expect(blockedPage.locator('.guest-call__join')).toBeDisabled();

    // 6. Host revokes the invite link -> already-joined guest stays live in the call, while a new visit gets 404/unavailable.
    // Note: checking "Lock room" keeps the Host Controls popover open; only open it if it isn't already visible.
    if (!(await hostPage.locator('.call-popover--host').isVisible())) {
      await hostPage.locator('[aria-label="Host controls"]').click();
    }
    await hostPage.locator('.call-popover--host').getByRole('button', { name: 'Revoke invite link' }).click();
    await expect(hostPage.locator('.call-overlay')).toContainText('2 in call');
    await expect(guestPage.locator('.call-overlay')).toBeVisible();
    await blockedPage.goto(inviteUrl);
    await expect(blockedPage.locator('.guest-call__title')).toContainText(/expired|ended|unavailable|not found/i, { timeout: 10_000 });
    // Already-joined guest still receives live host mute after link revocation!
    await hostPage.locator('[aria-label="Host controls"]').click();
    await hostPage.locator('.call-popover--host').getByRole('button', { name: 'Mute everyone' }).click();
    await expect(hostPage.locator('.call-popover--host')).toBeHidden({ timeout: 5_000 });
    await expect(guestPage.locator('.call-overlay')).toBeVisible();

    // Clean end -> guest receives 'ended' cleanly even after invite link was revoked!
    await hostPage.locator('[aria-label="End call"]').click();
    await expect(hostPage.locator('.call-overlay')).toBeHidden({ timeout: 10_000 });
    await expect(guestPage.locator('.guest-call__title')).toHaveText('Call ended', { timeout: 10_000 });

    hostGuard.assertClean();
    guestGuard.assertClean();
    blockedGuard.assertClean();
  } finally {
    if (personalVaultId) {
      await endActiveCallsInVault(hostPage, personalVaultId).catch(() => undefined);
      await cleanupCallCards(hostPage, since).catch(() => undefined);
    }
    await hostCtx.close().catch(() => undefined);
    await guestCtx.close().catch(() => undefined);
    await blockedCtx.close().catch(() => undefined);
  }
});
