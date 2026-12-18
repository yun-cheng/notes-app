import { describe, expect, it } from 'vitest';
import { resolveSessions } from './auth';
import { pruneExpiredDisappearingCards } from './disappearing';
import { sendEntryReminders } from './entryReminders';
import { notifyVaultMembers } from './live';
import { sendReminders } from './reminders';
import { connectAi, rec, setup } from './testHarness';
import { b64url, type PushTarget } from './webpush';

const E2EE_VAULT = {
  version: 1,
  kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 },
  wrapped: 'd3JhcHBlZA==',
  recovery: 'cmVjb3Zlcnk=',
};

describe('server security, integrity & resilience hardening', () => {
  it('blocks cross-account and closed-vault file exfiltration via MCP read_attachment', async () => {
    let driveDownloads = 0;
    const googleFetch = async (url: string) => {
      if (url.includes('alt=media')) {
        driveDownloads++;
        return new Response('TOP SECRET FILE', { status: 200, headers: { 'content-type': 'text/plain' } });
      }
      return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 });
    };
    const t = setup({ googleFetch, clientSecret: 'shh' });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');

    // Seed Ann's Google Drive + a plain-text attachment in Ann's private/personal vault.
    await t.db
      .prepare(`INSERT INTO drive_accounts (user_id, email, refresh_token, access_token, access_expires_at, folder_id, connected_at) VALUES (?, 'ann@example.com', 'r1', 'a1', ?, 'f1', ?)`)
      .bind(ann.user.id, 5_000_000, 1_000_000)
      .run();
    await t.db
      .prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, name, sealed, created_at) VALUES (?, ?, ?, 'drive-1', 'text/plain', 15, 'secret.txt', 0, ?)`)
      .bind('att-victim-001', ann.user.id, ann.vault, 1_000_000)
      .run();

    // Ben opens his own vault to AI and forges a card referencing Ann's attachment ID using the real ProseMirror `file` node.
    await t.call(`/api/vaults/${ben.vault}`, { method: 'PATCH', body: JSON.stringify({ ai_access: 'read' }) }, ben.cookie);
    const forgedPayload = JSON.stringify({
      type: 'note',
      title: 'Forged',
      content: {
        type: 'doc',
        content: [{ type: 'file', attrs: { id: 'att-victim-001', name: 'secret.txt', mime: 'text/plain', size: 15 } }],
      },
      tags: [],
      createdAt: 1_000_000,
    });
    await t.push(ben.cookie, [rec(ben.vault, 'ben-forge-1', { payload: forgedPayload })]);

    // Authorize an MCP OAuth token for Ben using testHarness helper.
    const ai = await connectAi(t.call, ben.cookie);
    const mcpRes = await t.call('/api/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${ai.access_token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_attachment', arguments: { id: 'att-victim-001' } } }),
    });
    const body = (await mcpRes.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toContain('No readable attachment');
    expect(driveDownloads).toBe(0);
  });

  it('blocks cross-account card_translations oracle & poisoning via POST /api/translate', async () => {
    let aiCalls = 0;
    const ai = {
      run: async () => {
        aiCalls++;
        return { choices: [{ message: { content: JSON.stringify({ from: 'ja', pieces: ['Hello secret'] }) } }] };
      },
    };
    const t = setup({ ai });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');

    await t.push(ann.cookie, [rec(ann.vault, 'ann-card-1', { payload: JSON.stringify({ type: 'note', title: '秘密', content: { type: 'doc' }, tags: [], createdAt: 1 }) })]);
    const annRes = await t.call('/api/translate', { method: 'POST', body: JSON.stringify({ cardId: 'ann-card-1', pieces: ['秘密'], to: 'en' }) }, ann.cookie);
    expect(annRes.status).toBe(200);
    expect(aiCalls).toBe(1);

    // Ben tries pairing Ann's cardId with Ben's own open vaultId to probe or overwrite Ann's cached translation.
    const attack = await t.call(
      '/api/translate',
      { method: 'POST', body: JSON.stringify({ cardId: 'ann-card-1', vaultId: ben.vault, pieces: ['秘密'], to: 'en' }) },
      ben.cookie,
    );
    expect(attack.status).toBe(404);
    expect(aiCalls).toBe(1);

    // An unsynced local card (not in `cards`) with Ben's vaultId still translates, without writing into `card_translations`.
    const unsynced = await t.call(
      '/api/translate',
      { method: 'POST', body: JSON.stringify({ cardId: 'local-only-99', vaultId: ben.vault, pieces: ['こんにちは'], to: 'en' }) },
      ben.cookie,
    );
    expect(unsynced.status).toBe(200);
    const leakedRow = await t.db.prepare(`SELECT 1 AS yes FROM card_translations WHERE card_id = 'local-only-99'`).first();
    expect(leakedRow).toBeNull();
  });

  it('prevents call peer_id collision hijacking, bye spoofing, viewer call starts, invite re-minting, and post-removal access', async () => {
    const t = setup({ ai: { run: async () => ({ choices: [{ message: { content: JSON.stringify({ from: 'en', pieces: ['hola'] }) } }] }) } });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const cat = await t.signIn('cat');
    const shared = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Team' }) }, ann.cookie)).json()) as { id: string };
    await t.call(`/api/vaults/${shared.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'ben@example.com', role: 'editor' }) }, ann.cookie);
    await t.call(`/api/vaults/${shared.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'cat@example.com', role: 'viewer' }) }, ann.cookie);

    // Viewer Cat cannot start a new call.
    const viewerStart = await t.call('/api/calls', { method: 'POST', body: JSON.stringify({ vault_id: shared.id, kind: 'voice', peer_id: 'cat-1' }) }, cat.cookie);
    expect(viewerStart.status).toBe(403);

    // Ann starts an invite call with waiting room.
    const started = (await (
      await t.call('/api/calls', { method: 'POST', body: JSON.stringify({ vault_id: shared.id, kind: 'voice', peer_id: 'host-peer', invite: true, waiting_room: true }) }, ann.cookie)
    ).json()) as { call: { id: string; inviteToken: string } };
    const callId = started.call.id;
    const token = started.call.inviteToken;

    // Unauthenticated guest cannot overwrite Ann's peer_id or spoof Ann's bye signal.
    const guestHijack = await t.call(`/api/public/calls/${token}/join`, { method: 'POST', body: JSON.stringify({ name: 'Eve', peer_id: 'host-peer' }) });
    expect(guestHijack.status).toBe(409);
    await t.call(`/api/public/calls/${token}/leave`, { method: 'POST', body: JSON.stringify({ peer_id: 'host-peer' }) });
    const spoofedGuestBye = await t.db.prepare(`SELECT COUNT(*) AS n FROM call_signals WHERE call_id = ? AND kind = 'bye'`).bind(callId).first<{ n: number }>();
    expect(spoofedGuestBye?.n).toBe(0);

    // Guest knocks with own peer_id (enters waiting state).
    const guestJoin = await t.call(`/api/public/calls/${token}/join`, { method: 'POST', body: JSON.stringify({ name: 'Guest', peer_id: 'guest-wait' }) });
    expect(guestJoin.status).toBe(200);

    // Non-moderator Ben cannot hijack Ann's peer_id via /decline, cannot admit waiting guest via /join with guest's peer_id, and cannot spoof Ann's /leave.
    expect((await t.call(`/api/calls/${callId}/decline`, { method: 'POST', body: JSON.stringify({ peer_id: 'host-peer' }) }, ben.cookie)).status).toBe(409);
    expect((await t.call(`/api/calls/${callId}/join`, { method: 'POST', body: JSON.stringify({ peer_id: 'guest-wait' }) }, ben.cookie)).status).toBe(409);
    await t.call(`/api/calls/${callId}/leave`, { method: 'POST', body: JSON.stringify({ peer_id: 'host-peer' }) }, ben.cookie);
    const spoofedMemberBye = await t.db.prepare(`SELECT COUNT(*) AS n FROM call_signals WHERE call_id = ? AND kind = 'bye'`).bind(callId).first<{ n: number }>();
    expect(spoofedMemberBye?.n).toBe(0);

    // Ann revokes invite token -> non-moderator Ben cannot re-mint via /invite or POST /calls.
    expect((await t.call(`/api/calls/${callId}/invite`, { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    expect((await t.call(`/api/calls/${callId}/invite`, { method: 'POST' }, ben.cookie)).status).toBe(403);
    const benJoinViaCreate = (await (
      await t.call('/api/calls', { method: 'POST', body: JSON.stringify({ vault_id: shared.id, kind: 'voice', peer_id: 'ben-peer', invite: true }) }, ben.cookie)
    ).json()) as { call: { inviteToken?: string } };
    expect(benJoinViaCreate.call.inviteToken).toBeUndefined();

    // Removing Ben from the space marks him 'left' and blocks /state, /signal, and /translate immediately.
    expect((await t.call(`/api/vaults/${shared.id}/members/${ben.user.id}`, { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    const benRow = await t.db.prepare(`SELECT state FROM call_participants WHERE call_id = ? AND user_id = ?`).bind(callId, ben.user.id).first<{ state: string }>();
    expect(benRow?.state).toBe('left');
    expect((await t.call(`/api/calls/${callId}/state`, { method: 'POST', body: JSON.stringify({ peer_id: 'ben-peer', muted: true }) }, ben.cookie)).status).toBe(404);
    expect((await t.call(`/api/calls/${callId}/signal`, { method: 'POST', body: JSON.stringify({ from_peer: 'ben-peer', kind: 'offer', payload: {} }) }, ben.cookie)).status).toBe(403);
    expect((await t.call(`/api/calls/${callId}/translate`, { method: 'POST', body: JSON.stringify({ text: 'hello', to: 'es' }) }, ben.cookie)).status).toBe(403);

    // `onlyAdminsPost` space blocks non-admin editors from starting calls.
    await t.call(`/api/vaults/${shared.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'ben@example.com', role: 'editor' }) }, ann.cookie);
    await t.call(`/api/calls/${callId}/leave`, { method: 'POST', body: JSON.stringify({ peer_id: 'host-peer' }) }, ann.cookie);
    await t.call(`/api/vaults/${shared.id}`, { method: 'PATCH', body: JSON.stringify({ chat: { onlyAdminsPost: true } }) }, ann.cookie);
    expect((await t.call('/api/calls', { method: 'POST', body: JSON.stringify({ vault_id: shared.id, kind: 'voice', peer_id: 'ben-2' }) }, ben.cookie)).status).toBe(403);
  });

  it('masks anonymous member identities in versions, settings history, and calls', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const shared = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Anon Space' }) }, ann.cookie)).json()) as { id: string };
    await t.call(`/api/vaults/${shared.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'ben@example.com', role: 'editor' }) }, ann.cookie);
    await t.db
      .prepare(`UPDATE vault_members SET alias = 'Silver Fox', alias_id = 'anon:fox-1', is_admin = 1 WHERE vault_id = ? AND user_id = ?`)
      .bind(shared.id, ben.user.id)
      .run();

    // Ben pushes a card -> version history & recent versions must show 'Silver Fox', never 'Ben'.
    await t.push(ben.cookie, [rec(shared.id, 'anon-c1', { payload: JSON.stringify({ type: 'note', title: 'v1', content: { type: 'doc' }, tags: [], createdAt: 1 }) })]);
    t.advance(10 * 60_000);
    await t.push(ben.cookie, [rec(shared.id, 'anon-c1', { seq: 1, updated_at: 1_600_000, payload: JSON.stringify({ type: 'note', title: 'v2', content: { type: 'doc' }, tags: [], createdAt: 1 }) })]);

    const cardVersions = (await (await t.call('/api/cards/anon-c1/versions', {}, ann.cookie)).json()) as { versions: { id: number; author: string }[] };
    expect(cardVersions.versions.length).toBeGreaterThan(0);
    expect(cardVersions.versions.every((v) => v.author === 'Silver Fox')).toBe(true);

    const singleVersion = (await (await t.call(`/api/cards/anon-c1/versions/${cardVersions.versions[0].id}`, {}, ann.cookie)).json()) as { author: string };
    expect(singleVersion.author).toBe('Silver Fox');

    const recent = (await (await t.call('/api/versions', {}, ann.cookie)).json()) as { versions: { author: string }[] };
    expect(recent.versions.some((v) => v.author === 'Silver Fox')).toBe(true);
    expect(recent.versions.some((v) => v.author === 'ben')).toBe(false);

    // Settings history masks actor_name & actor_id for other viewers.
    await t.db
      .prepare(`INSERT INTO settings_changes (id, at, scope, vault_id, user_id, actor_id, field, before, after) VALUES ('sc-1', ?, 'space', ?, ?, ?, 'name', '"Old"', '"New"')`)
      .bind(1_600_000, shared.id, ben.user.id, ben.user.id)
      .run();
    const hist = (await (await t.call(`/api/settings-history?vault=${shared.id}`, {}, ann.cookie)).json()) as {
      changes: { actor_id: string; actor_name: string; user_id: string }[];
    };
    const row = hist.changes.find((c) => c.actor_name === 'Silver Fox');
    expect(row).toBeDefined();
    expect(row!.actor_id).toBe('anon:fox-1');
    expect(row!.user_id).toBe('anon:fox-1');

    // Calls mask creatorName/creatorPicture, participant userId/name/picture, and /mute & /deny signals;
    // leaving the space does not de-anonymize historical versions, settings-history, or calls.
    const started = (await (
      await t.call('/api/calls', { method: 'POST', body: JSON.stringify({ vault_id: shared.id, kind: 'voice', peer_id: 'fox-peer', invite: true, waiting_room: true }) }, ben.cookie)
    ).json()) as { call: { id: string; inviteToken: string; creatorName: string; creatorPicture?: string; participants: { name: string; picture?: string }[] } };
    expect(started.call.creatorName).toBe('Silver Fox');
    expect(started.call.creatorPicture).toBeUndefined();
    expect(started.call.participants[0].name).toBe('Silver Fox');
    expect(started.call.participants[0].picture).toBeUndefined();

    // Ann inspects the call and must see Ben's alias_id (never real user.id).
    const annView = (await (await t.call(`/api/calls/${started.call.id}`, {}, ann.cookie)).json()) as {
      call: { createdBy: string; participants: { userId: string }[] };
    };
    expect(annView.call.createdBy).toBe('anon:fox-1');
    expect(annView.call.participants[0].userId).toBe('anon:fox-1');

    // Ben denies a waiting guest -> control signal `by` and `from_peer` must use alias, never Ben's real name or user.id.
    await t.call(`/api/public/calls/${started.call.inviteToken}/join`, { method: 'POST', body: JSON.stringify({ name: 'Guest', peer_id: 'g-1' }) });
    expect((await t.call(`/api/calls/${started.call.id}/deny`, { method: 'POST', body: JSON.stringify({ peer_id: 'g-1' }) }, ben.cookie)).status).toBe(200);
    const denySig = await t.db
      .prepare(`SELECT from_peer, payload FROM call_signals WHERE call_id = ? AND kind = 'control'`)
      .bind(started.call.id)
      .first<{ from_peer: string; payload: string }>();
    expect(denySig?.from_peer).toBe('host:anon:fox-1');
    expect(JSON.parse(denySig!.payload)).toEqual({ action: 'denied', by: 'Silver Fox' });

    // Ben leaves the space -> historical versions, settings history, and call must NOT fall back to Ben's real identity!
    expect((await t.call(`/api/vaults/${shared.id}/members/${ben.user.id}`, { method: 'DELETE' }, ben.cookie)).status).toBe(200);
    const afterLeaveHist = (await (await t.call(`/api/settings-history?vault=${shared.id}`, {}, ann.cookie)).json()) as {
      changes: { actor_id: string; actor_name: string }[];
    };
    expect(afterLeaveHist.changes.some((c) => c.actor_name === 'ben' || c.actor_id === ben.user.id)).toBe(false);
    const afterLeaveVers = (await (await t.call('/api/cards/anon-c1/versions', {}, ann.cookie)).json()) as { versions: { author: string }[] };
    expect(afterLeaveVers.versions.every((v) => v.author === 'Former member')).toBe(true);
    const afterLeaveCall = (await (await t.call(`/api/calls/${started.call.id}`, {}, ann.cookie)).json()) as {
      call: { createdBy: string; creatorName: string };
    };
    expect(afterLeaveCall.call.createdBy).toBe('former');
    expect(afterLeaveCall.call.creatorName).toBe('Former member');
  });

  it('prevents private photo_places and video GPS exfiltration when moving another member’s card into a sharePlaces space', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const shared = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Shared Private GPS' }) }, ann.cookie)).json()) as { id: string };
    await t.call(`/api/vaults/${shared.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'ben@example.com', role: 'editor' }) }, ann.cookie);
    const benOpen = (await (
      await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Ben Map', chat: { sharePlaces: true } }) }, ben.cookie)
    ).json()) as { id: string };

    // Use real ProseMirror `photo` and `file` (video) nodes so `mediaIdsIn` actually matches them.
    const mediaPayload = JSON.stringify({
      type: 'note',
      title: 'Trip',
      content: {
        type: 'doc',
        content: [
          { type: 'photo', attrs: { id: 'photo-gps-001' } },
          { type: 'file', attrs: { id: 'video-gps-001', name: 'clip.mp4', mime: 'video/mp4', size: 1000 } },
        ],
      },
      tags: [],
      createdAt: 1,
    });
    await t.push(ann.cookie, [rec(shared.id, 'photo-card-1', { payload: mediaPayload })]);
    await t.db.batch([
      t.db
        .prepare(`INSERT INTO photo_places (photo_id, vault_id, user_id, data, updated_at) VALUES ('photo-gps-001', ?, ?, '{"lat":35.6,"lng":139.7}', ?)`)
        .bind(shared.id, ann.user.id, 1_000_000),
      t.db
        .prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, name, sealed, added_by, created_at) VALUES ('video-gps-001', ?, ?, 'drv-v1', 'video/mp4', 1000, 'clip.mp4', 0, ?, ?)`)
        .bind(ann.user.id, shared.id, ann.user.id, 1_000_000),
    ]);

    // Ben moves Ann's card into Ben's sharePlaces:true space.
    await t.push(ben.cookie, [rec(benOpen.id, 'photo-card-1', { seq: 1, updated_at: 1_000_010, payload: mediaPayload })]);

    // Ann's photo_places row must be deleted, NOT moved into Ben's sharePlaces vault.
    const benPlaces = (await (await t.call('/api/photo-places', {}, ben.cookie)).json()) as { places: { photo_id: string }[] };
    expect(benPlaces.places.some((p) => p.photo_id === 'photo-gps-001')).toBe(false);
    expect(await t.db.prepare(`SELECT 1 FROM photo_places WHERE photo_id = 'photo-gps-001'`).first()).toBeNull();

    // Ann's video attachment must NOT be re-homed into Ben's sharePlaces:true vault (keeping GPS blanking intact).
    const vidRow = await t.db.prepare(`SELECT vault_id FROM attachments WHERE id = 'video-gps-001'`).first<{ vault_id: string }>();
    expect(vidRow?.vault_id).toBe(shared.id);
  });

  it('handles 150-token Google Calendar callback cookies and >100 bind params in resolveSessions & notifyVaultMembers', async () => {
    const t = setup({ clientSecret: 'shh' });
    const ann = await t.signIn('ann');

    const hugeTokens = Array.from({ length: 150 }, (_, i) => `tok-${i}`);
    const cb = await t.call('/api/integrations/google-calendar/callback?state=xyz&code=abc', {}, `session=${hugeTokens.join('.')}`);
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toBe('/settings/data?gcal=error');

    const sessions = await resolveSessions(t.db, hugeTokens, 1_000_000);
    expect(sessions).toEqual([]);

    const manyVaults = Array.from({ length: 150 }, (_, i) => (i === 0 ? ann.vault : `missing-v-${i}`));
    const manyCards = Array.from({ length: 150 }, (_, i) => `missing-c-${i}`);
    await notifyVaultMembers(t.db, manyVaults, manyCards);
    const mark = await t.db.prepare(`SELECT live_mark FROM users WHERE id = ?`).bind(ann.user.id).first<{ live_mark: number }>();
    expect(mark!.live_mark).toBeGreaterThan(0);
  });

  it('isolates corrupt sealed reminders, caps pushes per cron run, and purges reminders on encryption & disappearing prune', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const diary = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Diary', encryption: E2EE_VAULT }) }, ann.cookie)).json()) as { id: string };
    await t.push(ann.cookie, [rec(diary.id, 's1', { payload: 'e1:sealed' }), rec(diary.id, 's2', { payload: 'e1:sealed' })]);
    await t.call(
      '/api/push/subscription',
      { method: 'PUT', body: JSON.stringify({ endpoint: 'https://push.example.com/ann', keys: { p256dh: 'BKey', auth: 'auth' }, timeZone: 'UTC', locale: 'en-US', remindAt: '09:00', lead: 0 }) },
      ann.cookie,
    );
    const subId = (await t.db.prepare(`SELECT id FROM push_subscriptions WHERE user_id = ?`).bind(ann.user.id).first<{ id: string }>())!.id;

    // Invalid base64url length % 4 === 1 is rejected by PUT /sealed-reminders.
    const badPut = await t.call(
      `/api/vaults/${diary.id}/sealed-reminders`,
      { method: 'PUT', body: JSON.stringify({ reminders: [{ card_id: 's1', subscription_id: subId, fire_at: 1_000_000, body: 'A' }] }) },
      ann.cookie,
    );
    expect(badPut.status).toBe(400);

    // Pre-existing corrupt row in DB does NOT abort sendReminders; it is purged and valid row delivers.
    const fireAt = Date.parse('2026-11-20T10:00:00Z');
    await t.db.batch([
      t.db.prepare(`INSERT INTO sealed_reminders (card_id, subscription_id, vault_id, fire_at, body) VALUES ('s1', ?, ?, ?, 'A')`).bind(subId, diary.id, fireAt),
      t.db.prepare(`INSERT INTO sealed_reminders (card_id, subscription_id, vault_id, fire_at, body) VALUES ('s2', ?, ?, ?, ?)`).bind(subId, diary.id, fireAt, b64url.encode(new Uint8Array([1, 2, 3]))),
    ]);
    const delivered: PushTarget[] = [];
    const count = await sendReminders(t.db, async (target) => (delivered.push(target), 'sent'), fireAt + 60_000);
    expect(count).toBe(1);
    const corruptStillThere = await t.db.prepare(`SELECT 1 FROM sealed_reminders WHERE card_id = 's1'`).first();
    expect(corruptStillThere).toBeNull();

    // Caps pushes per cron run to 25 and delivers the remaining 5 on the next run.
    const capVault = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Cap' }) }, ann.cookie)).json()) as { id: string };
    await t.db.batch(
      Array.from({ length: 30 }, (_, i) => [
        t.db
          .prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload) VALUES (?, ?, 1, 0, ?, '{}')`)
          .bind(`cap-${i}`, capVault.id, 1000 + i),
        t.db
          .prepare(`INSERT INTO reminders (card_id, vault_id, title, due, due_time) VALUES (?, ?, 'Due', '2026-11-20', '11:00')`)
          .bind(`cap-${i}`, capVault.id),
      ]).flat(),
    );
    const capAt = Date.parse('2026-11-20T11:01:00Z');
    expect(await sendReminders(t.db, async () => 'sent', capAt)).toBe(25);
    expect(await sendReminders(t.db, async () => 'sent', capAt + 60_000)).toBe(5);

    // Encrypting a vault purges plaintext reminders; disappearing card prune purges reminders and doesn't starve behind 205 pinned cards.
    const auto = (await (
      await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Auto', chat: { autoDeleteSeconds: 60 } }) }, ann.cookie)
    ).json()) as { id: string };
    const nowMs = Date.parse('2026-11-20T12:00:00Z');
    const pinStmts = Array.from({ length: 205 }, (_, i) =>
      t.db
        .prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload, expires_at) VALUES (?, ?, ?, 0, ?, ?, NULL)`)
        .bind(`pin-${i}`, auto.id, i + 1, i + 10, JSON.stringify({ type: 'note', title: `P${i}`, content: { type: 'doc' }, tags: [], pinnedAt: 1, createdAt: 1 })),
    );
    await t.db.batch([
      ...pinStmts,
      t.db
        .prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload, expires_at) VALUES ('exp-legacy', ?, 999, 0, 500, ?, NULL)`)
        .bind(auto.id, JSON.stringify({ type: 'todo', title: 'Expire me', content: { type: 'doc' }, tags: [], status: 'open', due: '2026-11-20', createdAt: nowMs - 120_000 })),
      t.db.prepare(`INSERT INTO reminders (card_id, vault_id, title, due, due_time) VALUES ('exp-legacy', ?, 'Expire me', '2026-11-20', '12:00')`).bind(auto.id),
    ]);
    const pruned = await pruneExpiredDisappearingCards(t.db, nowMs);
    expect(pruned).toBe(1);
    expect(await t.db.prepare(`SELECT 1 FROM reminders WHERE card_id = 'exp-legacy'`).first()).toBeNull();

    // Encrypting a vault purges its reminders too.
    const plain = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'ToEncrypt' }) }, ann.cookie)).json()) as { id: string };
    await t.push(ann.cookie, [
      rec(plain.id, 'todo-enc', { payload: JSON.stringify({ type: 'todo', title: 'Secret', content: { type: 'doc' }, tags: [], status: 'open', due: '2026-11-20', createdAt: 1 }) }),
    ]);
    expect(await t.db.prepare(`SELECT 1 FROM reminders WHERE card_id = 'todo-enc'`).first()).not.toBeNull();
    await t.call(`/api/vaults/${plain.id}`, { method: 'PATCH', body: JSON.stringify({ encryption: E2EE_VAULT }) }, ann.cookie);
    expect(await t.db.prepare(`SELECT 1 FROM reminders WHERE card_id = 'todo-enc'`).first()).toBeNull();
  });

  it('prevents head-of-line starvation and unhandled throws in sendEntryReminders', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    await t.call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ endpoint: 'https://push.example.com/fail', keys: { p256dh: 'BKey', auth: 'auth' } }) }, ann.cookie);
    await t.call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ endpoint: 'https://push.example.com/ok', keys: { p256dh: 'BKey', auth: 'auth' } }) }, ben.cookie);

    const base = Date.parse('2026-11-20T10:00:00Z');
    await t.push(
      ann.cookie,
      Array.from({ length: 25 }, (_, i) => rec(ann.vault, `ann-c-${i}`, { payload: JSON.stringify({ type: 'note', title: `A${i}`, content: { type: 'doc' }, tags: [], createdAt: 1 }) })),
    );
    await t.push(ben.cookie, [rec(ben.vault, 'ben-c', { payload: JSON.stringify({ type: 'note', title: 'B', content: { type: 'doc' }, tags: [], createdAt: 1 }) })]);

    // 25 failing reminders for Ann + 1 healthy reminder for Ben.
    await t.db.batch([
      ...Array.from({ length: 25 }, (_, i) =>
        t.db
          .prepare(`INSERT INTO entry_reminders (id, card_id, vault_id, user_id, scope, title, remind_at, created_at, updated_at) VALUES (?, ?, ?, ?, 'me', 'Fail', ?, ?, ?)`)
          .bind(`f-${i}`, `ann-c-${i}`, ann.vault, ann.user.id, base + i, base - 10_000, base - 10_000),
      ),
      t.db
        .prepare(`INSERT INTO entry_reminders (id, card_id, vault_id, user_id, scope, title, remind_at, created_at, updated_at) VALUES ('ok-1', 'ben-c', ?, ?, 'me', 'Good', ?, ?, ?)`)
        .bind(ben.vault, ben.user.id, base + 1000, base - 10_000, base - 10_000),
    ]);

    const deliveredEndpoints: string[] = [];
    const send = async (target: PushTarget) => {
      if (target.endpoint.endsWith('/fail')) throw new Error('upstream timeout');
      deliveredEndpoints.push(target.endpoint);
      return 'sent' as const;
    };

    // Run 1 hits the 25 failing rows (throws caught & unclaimed with updated_at = now).
    expect(await sendEntryReminders(t.db, send, base + 60_000)).toBe(0);
    // Run 2 prioritizes the fresh Ben reminder ahead of the 25 retried Ann rows!
    expect(await sendEntryReminders(t.db, send, base + 360_000)).toBe(1);
    expect(deliveredEndpoints).toEqual(['https://push.example.com/ok']);
  });

  it('guards JSON null bodies, bad report base64, Notion huge since, and invite-link join races without 500s', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');

    // JSON `null` bodies must never throw 500.
    expect((await t.call('/api/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null' })).status).toBe(400);
    expect((await t.call('/api/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null' })).status).toBe(400);
    await t.push(ann.cookie, [rec(ann.vault, 'c-null-link')]);
    expect((await t.call('/api/cards/c-null-link/links', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null' }, ann.cookie)).status).toBe(200);
    expect((await t.call('/api/attachments/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'null' }, ann.cookie)).status).toBe(200);

    // Malformed report screenshot base64 rejected with 400; corrupt DB shot returns 404 (not 500).
    const badReport = await t.call(
      '/api/reports',
      {
        method: 'POST',
        body: JSON.stringify({
          client_id: 'rep-bad-b64-1',
          kind: 'bug',
          body: 'Broken shot',
          shots: [{ mime: 'image/png', width: 10, height: 10, data: 'A' }],
        }),
      },
      ann.cookie,
    );
    expect(badReport.status).toBe(400);
    const goodReport = (await (
      await t.call('/api/reports', { method: 'POST', body: JSON.stringify({ client_id: 'rep-good-1', kind: 'bug', body: 'Hello' }) }, ann.cookie)
    ).json()) as { id: number };
    await t.db
      .prepare(`INSERT INTO report_shots (id, report_id, message_id, position, mime, width, height, data) VALUES ('corrupt-shot', ?, NULL, 0, 'image/png', 10, 10, 'A')`)
      .bind(goodReport.id)
      .run();
    expect((await t.call('/api/reports/shots/corrupt-shot', {}, ann.cookie)).status).toBe(404);

    // Invite link join does not double-burn `uses` on repeat/concurrent joins, and vault deletion yields 410.
    const shared = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'JoinTest' }) }, ann.cookie)).json()) as { id: string };
    const link = (await (
      await t.call(`/api/vaults/${shared.id}/invite-links`, { method: 'POST', body: JSON.stringify({ role: 'editor', max_uses: 2 }) }, ann.cookie)
    ).json()) as { link: { token: string } };
    const [j1, j2] = await Promise.all([
      t.call(`/api/join/${link.link.token}`, { method: 'POST', body: '{}' }, ben.cookie),
      t.call(`/api/join/${link.link.token}`, { method: 'POST', body: '{}' }, ben.cookie),
    ]);
    expect([j1.status, j2.status]).toEqual([200, 200]);
    const usesRow = await t.db.prepare(`SELECT uses FROM vault_invite_links WHERE token = ?`).bind(link.link.token).first<{ uses: number }>();
    expect(usesRow?.uses).toBe(1);

    // Notion pull with huge `since` (1e20) does not throw RangeError (500).
    const tNotion = setup({
      googleFetch: async (url) => {
        if (url.includes('/v1/users/me')) {
          return new Response(JSON.stringify({ bot: { workspace_name: 'Hub' } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ results: [], has_more: false }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const annN = await tNotion.signIn('ann');
    expect((await tNotion.call('/api/integrations/notion/connect', { method: 'POST', body: JSON.stringify({ token: 'ntn_valid_token_12345' }) }, annN.cookie)).status).toBe(200);
    const notionPull = await tNotion.call(
      '/api/integrations/notion/pull',
      { method: 'POST', body: JSON.stringify({ targetId: '1234567890abcdef1234567890abcdef', targetType: 'database', since: 1e20 }) },
      annN.cookie,
    );
    expect(notionPull.status).toBe(200);
  });

  it('refuses disabling E2EE when lowercase e1: cards exist and cancels SSE streams cleanly on reader cancel', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    const enc = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'VaultE2EE', encryption: E2EE_VAULT }) }, ann.cookie)).json()) as { id: string };
    const pushed = await t.push(ann.cookie, [rec(enc.id, 'sealed-1', { payload: 'e1:ciphertext' })]);
    const seq = pushed[0].status === 'ok' ? pushed[0].seq : 1;

    const blocked = await t.call(`/api/vaults/${enc.id}`, { method: 'PATCH', body: JSON.stringify({ encryption: null }) }, ann.cookie);
    expect(blocked.status).toBe(409);

    // After decrypting to plaintext via decrypt-cards, disabling succeeds cleanly.
    const dec = await t.call(
      `/api/vaults/${enc.id}/decrypt-cards`,
      { method: 'POST', body: JSON.stringify({ records: [{ id: 'sealed-1', seq, updated_at: 1_000_010, payload: JSON.stringify({ type: 'note', title: 'Plain', content: { type: 'doc' }, tags: [], createdAt: 1 }) }] }) },
      ann.cookie,
    );
    expect(dec.status).toBe(200);
    const ok = await t.call(`/api/vaults/${enc.id}`, { method: 'PATCH', body: JSON.stringify({ encryption: null }) }, ann.cookie);
    expect(ok.status).toBe(200);

    // SSE stream reader.cancel() resolves immediately without hanging.
    const sseRes = await t.call('/api/sync/events?since=9999&timeout=15000', {}, ann.cookie);
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel();
  });

  it('converts Drive fetch timeouts to 502 drive_failed, handles stale web cookies on native Drive callbacks, and isolates multi-subscription entry reminder throws', async () => {
    // 1. Drive timeout converts to DriveFailed (502), never unhandled 500.
    const tDrive = setup({
      clientSecret: 'shh',
      googleFetch: async () => {
        throw new DOMException('The operation timed out', 'TimeoutError');
      },
    });
    const annD = await tDrive.signIn('ann');
    await tDrive.db
      .prepare(`INSERT INTO drive_accounts (user_id, email, refresh_token, access_token, access_expires_at, folder_id, connected_at) VALUES (?, 'ann@example.com', 'r1', 'a1', ?, 'f1', 1)`)
      .bind(annD.user.id, 9_999_999)
      .run();
    const storageRes = await tDrive.call('/api/drive/storage', {}, annD.cookie);
    expect(storageRes.status).toBe(200);
    expect(await storageRes.json()).toMatchObject({ connected: true, failed: true, storage: null });

    // 2. Native Drive callback still succeeds even when Chrome Custom Tabs carries a stale web binding cookie.
    const tNative = setup({
      clientSecret: 'shh',
      googleFetch: async () =>
        new Response(
          JSON.stringify({
            access_token: 'a1',
            refresh_token: 'r1',
            expires_in: 3600,
            scope: 'openid email https://www.googleapis.com/auth/drive.file',
            id_token: `x.${btoa(JSON.stringify({ email: 'ann@gmail.com' }))}.y`,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });
    const annN = await tNative.signIn('ann');
    const bearer = annN.cookie.replace(/^session=/, '');
    const nativeStart = (await (
      await tNative.call('/api/drive/connect', { method: 'POST', body: '{"app":true}', headers: { Authorization: `Bearer ${bearer}` } })
    ).json()) as { url: string };
    const nativeState = new URL(nativeStart.url).searchParams.get('state')!;
    const cbWithStaleCookie = await tNative.call(`/api/drive/callback?code=ok&state=${nativeState}`, {}, 'notes_oauth_drive=stale-web-nonce');
    expect(cbWithStaleCookie.headers.get('location')).toBe('notesapp://drive?result=connected');

    // 3. Multi-subscription pushToTargets catches per-subscription throws so subscriber #2 still gets the push without unclaiming.
    const tSub = setup();
    const annS = await tSub.signIn('ann');
    await tSub.call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ endpoint: 'https://push.example.com/sub-1-ok', keys: { p256dh: 'BKey', auth: 'auth' } }) }, annS.cookie);
    await tSub.call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ endpoint: 'https://push.example.com/sub-2-throw', keys: { p256dh: 'BKey', auth: 'auth' } }) }, annS.cookie);
    await tSub.call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ endpoint: 'https://push.example.com/sub-3-ok', keys: { p256dh: 'BKey', auth: 'auth' } }) }, annS.cookie);
    await tSub.push(annS.cookie, [rec(annS.vault, 'multi-sub-card')]);
    const due = Date.parse('2026-11-20T10:00:00Z');
    await tSub.db
      .prepare(`INSERT INTO entry_reminders (id, card_id, vault_id, user_id, scope, title, remind_at, created_at, updated_at) VALUES ('er-multi', 'multi-sub-card', ?, ?, 'me', 'Ping', ?, ?, ?)`)
      .bind(annS.vault, annS.user.id, due, due - 1000, due - 1000)
      .run();
    const got: string[] = [];
    const sent = await sendEntryReminders(
      tSub.db,
      async (target) => {
        if (target.endpoint.includes('sub-2-throw')) throw new Error('network error');
        got.push(target.endpoint);
        return 'sent';
      },
      due + 60_000,
    );
    expect(sent).toBe(2);
    expect(got.sort()).toEqual(['https://push.example.com/sub-1-ok', 'https://push.example.com/sub-3-ok']);
    // Must stay claimed (sent_at IS NOT NULL) so sub-1 and sub-3 never receive duplicate retries.
    const row = await tSub.db.prepare(`SELECT sent_at FROM entry_reminders WHERE id = 'er-multi'`).first<{ sent_at: number | null }>();
    expect(row?.sent_at).not.toBeNull();
  });

  it('scans past >200 future/expired reminders in sendReminders without starving due reminders', async () => {
    const t = setup();
    const ann = await t.signIn('ann');
    await t.call('/api/push/subscription', { method: 'PUT', body: JSON.stringify({ endpoint: 'https://push.example.com/ann', keys: { p256dh: 'BKey', auth: 'auth' }, timeZone: 'UTC', remindAt: '09:00', lead: 0 }) }, ann.cookie);
    // Insert 220 expired reminders from earlier today (01:00) + 1 due reminder (12:00) sorted AFTER them.
    await t.db.batch([
      ...Array.from({ length: 220 }, (_, i) => [
        t.db.prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload) VALUES (?, ?, 1, 0, ?, '{}')`).bind(`a-old-${String(i).padStart(3, '0')}`, ann.vault, 10 + i),
        t.db.prepare(`INSERT INTO reminders (card_id, vault_id, title, due, due_time) VALUES (?, ?, 'Old', '2026-11-20', '01:00')`).bind(`a-old-${String(i).padStart(3, '0')}`, ann.vault),
      ]).flat(),
      t.db.prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload) VALUES ('z-due-now', ?, 1, 0, 999, '{}')`).bind(ann.vault),
      t.db.prepare(`INSERT INTO reminders (card_id, vault_id, title, due, due_time) VALUES ('z-due-now', ?, 'Now!', '2026-11-20', '12:00')`).bind(ann.vault),
    ]);
    const sent = await sendReminders(t.db, async () => 'sent', Date.parse('2026-11-20T12:05:00Z'));
    expect(sent).toBe(1);
    // Expired rows were also recorded in reminders_sent so future cron runs skip them.
    const recorded = await t.db.prepare(`SELECT COUNT(*) AS n FROM reminders_sent`).first<{ n: number }>();
    expect(recorded?.n).toBe(221);
  });
});
