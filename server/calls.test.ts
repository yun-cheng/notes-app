import { describe, expect, it } from 'vitest';
import type { CallSession, PublicCallSession } from '../src/calls/protocol';
import { CALL_INVITE_RING_TIMEOUT_MS, CALL_RING_TIMEOUT_MS, CALL_STALE_PEER_MS } from './calls';
import { removeExpired } from './cleanup';
import { people, setup } from './testHarness';

async function readStreamText(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

describe('calls signaling & lifecycle API', () => {
  it('runs a full 1-on-1 call lifecycle with live wakeups and SSE signaling', async () => {
    const { ann, ben, send, call, json } = await people();
    const shared = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });

    // Ben is listening on /api/sync/events for live changes.
    const liveRes = await call('/api/sync/events?since=0&timeout=4000', {}, ben.cookie);
    const liveBody = readStreamText(liveRes);
    await new Promise((r) => setTimeout(r, 20));

    // Ann starts a video call.
    const started = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: shared.id, kind: 'video', peer_id: 'peer-ann' }),
    );
    expect(started.call.state).toBe('ringing');
    expect(started.call.mode).toBe('direct');
    expect(started.call.kind).toBe('video');
    expect(started.call.participants).toHaveLength(1);
    expect(started.call.participants[0]).toMatchObject({ userId: ann.user.id, peerId: 'peer-ann', video: true, muted: false });

    // Ben's live stream woke up immediately.
    expect(await liveBody).toContain('"changed":true');

    // Ben sees the ringing call in /api/calls/active.
    const active = await json<{ calls: CallSession[] }>(send(ben.cookie, 'GET', '/api/calls/active'));
    expect(active.calls.map((c) => c.id)).toEqual([started.call.id]);

    // Ann opens her call SSE stream; Ben joins and sends an SDP offer, then hangs up.
    const sseRes = await call(`/api/calls/${started.call.id}/events?peer=peer-ann&after=0&timeout=4000`, {}, ann.cookie);
    const sseText = readStreamText(sseRes);
    await new Promise((r) => setTimeout(r, 20));

    const joined = await json<{ call: CallSession }>(
      send(ben.cookie, 'POST', `/api/calls/${started.call.id}/join`, { peer_id: 'peer-ben', video: true }),
    );
    expect(joined.call.state).toBe('active');
    expect(joined.call.answeredAt).toBeTypeOf('number');
    expect(joined.call.participants.filter((p) => p.state === 'joined')).toHaveLength(2);

    const sigRes = await send(ben.cookie, 'POST', `/api/calls/${started.call.id}/signal`, {
      from_peer: 'peer-ben',
      to_peer: 'peer-ann',
      kind: 'offer',
      payload: { type: 'offer', sdp: 'v=0\r\na=fingerprint:sha-256 AA:BB' },
    });
    expect(sigRes.status).toBe(201);

    await send(ben.cookie, 'POST', `/api/calls/${started.call.id}/state`, {
      peer_id: 'peer-ben',
      muted: true,
      screen: true,
    });

    // When Ben leaves a direct 1-on-1 call, it ends cleanly for both sides.
    const left = await json<{ call: CallSession }>(
      send(ben.cookie, 'POST', `/api/calls/${started.call.id}/leave`, { peer_id: 'peer-ben' }),
    );
    expect(left.call.state).toBe('ended');
    expect(left.call.endReason).toBe('ended');

    const stream = await sseText;
    expect(stream).toContain('event: state');
    expect(stream).toContain('event: signal');
    expect(stream).toContain('"kind":"offer"');
    expect(stream).toContain('"endReason":"ended"');
  });

  it('rejects private spaces and non-members', async () => {
    const { ann, ben, send } = await people();
    // Ann's personal space has only 1 member -> 400.
    const solo = await send(ann.cookie, 'POST', '/api/calls', { vault_id: ann.vault, kind: 'voice', peer_id: 'p1' });
    expect(solo.status).toBe(400);

    // Ben cannot call Ann's personal space -> 404.
    const forbidden = await send(ben.cookie, 'POST', '/api/calls', { vault_id: ann.vault, kind: 'voice', peer_id: 'p2' });
    expect(forbidden.status).toBe(404);
  });

  it('handles decline and caller cancel on direct calls', async () => {
    const { ann, ben, send, json } = await people();
    const shared = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Duo' }));
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });

    const c1 = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: shared.id, kind: 'voice', peer_id: 'p-ann-1' }),
    );
    const declined = await json<{ call: CallSession }>(
      send(ben.cookie, 'POST', `/api/calls/${c1.call.id}/decline`, { peer_id: 'p-ben-1' }),
    );
    expect(declined.call.state).toBe('ended');
    expect(declined.call.endReason).toBe('declined');

    const c2 = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: shared.id, kind: 'voice', peer_id: 'p-ann-2' }),
    );
    const cancelled = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', `/api/calls/${c2.call.id}/leave`, { peer_id: 'p-ann-2' }),
    );
    expect(cancelled.call.state).toBe('ended');
    expect(cancelled.call.endReason).toBe('cancelled');
  });

  it('supports group calls, deduplicates concurrent starts, and keeps running until the last peer leaves', async () => {
    const { ann, ben, signIn, send, json } = await people();
    const cal = await signIn('cal');
    const group = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Crew' }));
    await send(ann.cookie, 'POST', `/api/vaults/${group.id}/members`, { email: ben.user.email, role: 'editor' });
    await send(ann.cookie, 'POST', `/api/vaults/${group.id}/members`, { email: cal.user.email, role: 'editor' });

    const started = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: group.id, kind: 'voice', peer_id: 'p-ann' }),
    );
    expect(started.call.mode).toBe('group');

    // Cal declines: group call keeps ringing for Ben.
    const calDeclined = await json<{ call: CallSession }>(
      send(cal.cookie, 'POST', `/api/calls/${started.call.id}/decline`, { peer_id: 'p-cal' }),
    );
    expect(calDeclined.call.state).toBe('ringing');

    // Ben starts a call in the same group space -> joins Ann's existing call instead of creating a second one.
    const benJoined = await json<{ call: CallSession }>(
      send(ben.cookie, 'POST', '/api/calls', { vault_id: group.id, kind: 'video', peer_id: 'p-ben' }),
    );
    expect(benJoined.call.id).toBe(started.call.id);
    expect(benJoined.call.state).toBe('active');

    // Ann leaves, Ben is still in -> group call stays active.
    const annLeft = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', `/api/calls/${started.call.id}/leave`, { peer_id: 'p-ann' }),
    );
    expect(annLeft.call.state).toBe('active');

    // Ben leaves -> now 0 joined -> ends.
    const benLeft = await json<{ call: CallSession }>(
      send(ben.cookie, 'POST', `/api/calls/${started.call.id}/leave`, { peer_id: 'p-ben' }),
    );
    expect(benLeft.call.state).toBe('ended');
    expect(benLeft.call.endReason).toBe('ended');
  });

  it('expires unanswered rings, drops stale peers, cleans up old rows, and returns STUN servers', async () => {
    const { ann, ben, db, send, json, advance } = await people();
    const shared = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Team' }));
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });

    const ice = await json<{ iceServers: { urls: string | string[] }[] }>(send(ann.cookie, 'GET', '/api/calls/ice'));
    expect(ice.iceServers.length).toBeGreaterThan(0);

    // 1. Unanswered ring times out after 45s -> missed.
    const missedCall = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: shared.id, kind: 'voice', peer_id: 'p-1' }),
    );
    advance(CALL_RING_TIMEOUT_MS + 1000);
    const checked = await json<{ call: CallSession }>(send(ann.cookie, 'GET', `/api/calls/${missedCall.call.id}`));
    expect(checked.call.state).toBe('ended');
    expect(checked.call.endReason).toBe('missed');

    // 2. Active call where both peers stop heartbeating -> ends after 35s.
    const activeCall = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: shared.id, kind: 'voice', peer_id: 'p-a' }),
    );
    await send(ben.cookie, 'POST', `/api/calls/${activeCall.call.id}/join`, { peer_id: 'p-b' });
    advance(CALL_STALE_PEER_MS + 1000);
    const stale = await json<{ call: CallSession }>(send(ann.cookie, 'GET', `/api/calls/${activeCall.call.id}`));
    expect(stale.call.state).toBe('ended');
    expect(stale.call.endReason).toBe('ended');

    // 3. Daily cleanup deletes ended calls older than 24h.
    const nowAtCleanup = advance(86_400_000 + 1000);
    await removeExpired(db, nowAtCleanup);
    const afterCleanup = await send(ann.cookie, 'GET', `/api/calls/${missedCall.call.id}`);
    expect(afterCleanup.status).toBe(404);
  });

  it('supports invite-to-call guest links from a 1-member space without exposing space internals', async () => {
    const { ann, send, call, json, advance } = await people();

    // Ann starts an invite-link call from her solo personal vault.
    const started = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: ann.vault, kind: 'video', peer_id: 'host-1', invite: true }),
    );
    expect(started.call.state).toBe('ringing');
    expect(started.call.inviteToken).toBeTruthy();
    const token = started.call.inviteToken!;

    // Invite calls stay open past the 45s direct-ring timeout as long as host is heartbeating.
    advance(CALL_RING_TIMEOUT_MS + 1000);
    await send(ann.cookie, 'POST', `/api/calls/${started.call.id}/state`, { peer_id: 'host-1', muted: false });

    // Unauthenticated guest fetches lobby info: no cookie, no vaultId/userId leaked.
    const lobby = await json<{ call: PublicCallSession; iceServers: unknown[] }>(
      call(`/api/public/calls/${encodeURIComponent(token)}`),
    );
    expect(lobby.call.state).toBe('ringing');
    expect(lobby.call.hostName).toBe(ann.user.name);
    expect('vaultId' in lobby.call).toBe(false);
    expect('createdBy' in lobby.call).toBe(false);
    expect(lobby.iceServers.length).toBeGreaterThan(0);

    // Guest joins with display name -> call becomes active.
    const joined = await json<{ call: PublicCallSession }>(
      call(`/api/public/calls/${encodeURIComponent(token)}/join`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Alex Guest', peer_id: 'guest-1', video: true }),
      }),
    );
    expect(joined.call.state).toBe('active');
    expect(joined.call.participants.find((p) => p.peerId === 'guest-1')).toMatchObject({
      name: 'Alex Guest',
      isGuest: true,
      state: 'joined',
    });

    // Guest sends an SDP offer and host receives it over SSE.
    const hostSse = await call(`/api/calls/${started.call.id}/events?peer=host-1&after=0&timeout=4000`, {}, ann.cookie);
    const hostStream = readStreamText(hostSse);
    await new Promise((r) => setTimeout(r, 20));

    const sigRes = await call(`/api/public/calls/${encodeURIComponent(token)}/signal`, {
      method: 'POST',
      body: JSON.stringify({ from_peer: 'guest-1', to_peer: 'host-1', kind: 'offer', payload: { type: 'offer', sdp: 'v=0' } }),
    });
    expect(sigRes.status).toBe(201);

    // Guest leaves briefly -> room stays open for rejoin while host is still in.
    const afterGuestLeft = await json<{ call: PublicCallSession }>(
      call(`/api/public/calls/${encodeURIComponent(token)}/leave`, {
        method: 'POST',
        body: JSON.stringify({ peer_id: 'guest-1' }),
      }),
    );
    expect(afterGuestLeft.call.state).toBe('active');

    // Guest rejoins, then host leaves -> call ends cleanly for everyone.
    await call(`/api/public/calls/${encodeURIComponent(token)}/join`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Alex Guest', peer_id: 'guest-2', video: false }),
    });
    const ended = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', `/api/calls/${started.call.id}/leave`, { peer_id: 'host-1' }),
    );
    expect(ended.call.state).toBe('ended');
    expect(ended.call.endReason).toBe('ended');

    const hostSseText = await hostStream;
    expect(hostSseText).toContain('"kind":"offer"');
    expect(hostSseText).toContain('"endReason":"ended"');

    // Guest cannot join after call ended (409).
    const lateJoin = await call(`/api/public/calls/${encodeURIComponent(token)}/join`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Late', peer_id: 'guest-3' }),
    });
    expect(lateJoin.status).toBe(409);

    // Unanswered invite call expires after 15 minutes.
    const c2 = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: ann.vault, kind: 'voice', peer_id: 'host-2', invite: true }),
    );
    advance(CALL_INVITE_RING_TIMEOUT_MS + 1000);
    const expired = await json<{ call: CallSession }>(send(ann.cookie, 'GET', `/api/calls/${c2.call.id}`));
    expect(expired.call.state).toBe('ended');
    expect(expired.call.endReason).toBe('cancelled');
  });

  it('lets the host revoke an invite link and remove a guest participant', async () => {
    const { ann, ben, send, call, json } = await people();
    const shared = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Studio' }));
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });

    const started = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: shared.id, kind: 'voice', peer_id: 'host-a', invite: true }),
    );
    const token = started.call.inviteToken!;

    // Guest joins via invite link.
    await call(`/api/public/calls/${encodeURIComponent(token)}/join`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Guest One', peer_id: 'guest-one', video: false }),
    });

    // Non-host (Ben) cannot revoke invite link or kick participants.
    const benRevoke = await send(ben.cookie, 'DELETE', `/api/calls/${started.call.id}/invite`);
    expect(benRevoke.status).toBe(403);
    const benKick = await send(ben.cookie, 'POST', `/api/calls/${started.call.id}/kick`, { peer_id: 'guest-one' });
    expect(benKick.status).toBe(403);

    // Host kicks guest -> guest marked left.
    const kicked = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', `/api/calls/${started.call.id}/kick`, { peer_id: 'guest-one' }),
    );
    expect(kicked.call.participants.find((p) => p.peerId === 'guest-one')?.state).toBe('left');

    // Host revokes invite link -> token no longer resolves.
    const revoked = await json<{ call: CallSession }>(
      send(ann.cookie, 'DELETE', `/api/calls/${started.call.id}/invite`),
    );
    expect(revoked.call.inviteToken).toBeUndefined();
    const afterRevoke = await call(`/api/public/calls/${encodeURIComponent(token)}`);
    expect(afterRevoke.status).toBe(404);

    // Ended calls reject revoke and kick with 409.
    await send(ann.cookie, 'POST', `/api/calls/${started.call.id}/leave`, { peer_id: 'host-a' });
    expect((await send(ann.cookie, 'DELETE', `/api/calls/${started.call.id}/invite`)).status).toBe(409);
    expect((await send(ann.cookie, 'POST', `/api/calls/${started.call.id}/kick`, { peer_id: 'guest-one' })).status).toBe(409);
  });

  it('registers, dispatches FCM native call pushes, and prunes stale 410 tokens', async () => {
    const sent: { url: string; body: Record<string, unknown> }[] = [];
    const t = setup({
      webFetch: async (url, init) => {
        sent.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
        // Simulate stale token on the first recipient token to verify automatic pruning.
        return new Response('UNREGISTERED', { status: 410 });
      },
    });
    (t.env as Record<string, unknown>).FCM_PROJECT_ID = 'demo-proj';
    (t.env as Record<string, unknown>).FCM_ACCESS_TOKEN = 'secret-fcm-token';

    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);

    const bad = await send(ann.cookie, 'POST', '/api/calls/push-token', { platform: 'web', token: 'abc' });
    expect(bad.status).toBe(400);

    expect((await send(ben.cookie, 'POST', '/api/calls/push-token', { platform: 'android_fcm', token: 'fcm-ben-1' })).status).toBe(200);
    expect((await send(ann.cookie, 'POST', '/api/calls/push-token', { platform: 'ios_voip', token: 'voip-ann-1' })).status).toBe(200);

    const shared = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Mobile' })).json()) as { id: string };
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });

    // Starting a call dispatches FCM high-priority push to Ben (and prunes his 410 token).
    const res = await send(ann.cookie, 'POST', '/api/calls', { vault_id: shared.id, kind: 'video', peer_id: 'p-ann' });
    expect(res.status).toBe(201);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toContain('fcm.googleapis.com/v1/projects/demo-proj/messages:send');
    expect((sent[0].body.message as Record<string, unknown>).token).toBe('fcm-ben-1');

    // Stale token was deleted from D1.
    const left = await t.db.prepare(`SELECT COUNT(*) AS n FROM device_push_tokens WHERE token = 'fcm-ben-1'`).first<{ n: number }>();
    expect(left?.n).toBe(0);

    // Explicit delete removes Ann's token.
    expect((await send(ann.cookie, 'DELETE', '/api/calls/push-token', { platform: 'ios_voip', token: 'voip-ann-1' })).status).toBe(200);
  });

  it('supports Discord-style drop-in voice rooms (no ringing push) and deafened state sync', async () => {
    let pushes = 0;
    const t = setup({
      webFetch: async () => {
        pushes++;
        return new Response('{}', { status: 200 });
      },
    });
    (t.env as Record<string, unknown>).FCM_PROJECT_ID = 'demo-proj';
    (t.env as Record<string, unknown>).FCM_ACCESS_TOKEN = 'secret-fcm-token';

    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);

    await send(ben.cookie, 'POST', '/api/calls/push-token', { platform: 'android_fcm', token: 'fcm-ben-room' });
    const shared = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Team' })).json()) as { id: string };
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });

    // Ann opens a drop-in voice room named "Lounge" -> immediately active, never sends ringing push.
    const loungeRes = await send(ann.cookie, 'POST', '/api/calls', {
      vault_id: shared.id,
      kind: 'voice',
      peer_id: 'peer-ann-lounge',
      drop_in: true,
      room_name: 'Lounge',
    });
    expect(loungeRes.status).toBe(201);
    const lounge = ((await loungeRes.json()) as { call: CallSession }).call;
    expect(lounge.state).toBe('active');
    expect(lounge.dropIn).toBe(true);
    expect(lounge.roomName).toBe('Lounge');
    expect(lounge.mode).toBe('group');
    expect(pushes).toBe(0);

    // Ben drops into the same room by name (case-insensitive) -> joins existing room.
    const benJoin = ((await (
      await send(ben.cookie, 'POST', '/api/calls', {
        vault_id: shared.id,
        kind: 'voice',
        peer_id: 'peer-ben-lounge',
        drop_in: true,
        room_name: 'lounge',
      })
    ).json()) as { call: CallSession }).call;
    expect(benJoin.id).toBe(lounge.id);
    expect(benJoin.participants.filter((p) => p.state === 'joined')).toHaveLength(2);

    // Distinct room name spawns a second concurrent voice room in the same space.
    const standupRes = await send(ann.cookie, 'POST', '/api/calls', {
      vault_id: shared.id,
      kind: 'voice',
      peer_id: 'peer-ann-standup',
      drop_in: true,
      room_name: 'Standup',
    });
    expect(standupRes.status).toBe(201);
    const standup = ((await standupRes.json()) as { call: CallSession }).call;
    expect(standup.id).not.toBe(lounge.id);
    expect(standup.roomName).toBe('Standup');

    // Deafening forces muted=true, and unmuting alone (muted=false) clears deafened cleanly.
    await send(ben.cookie, 'POST', `/api/calls/${lounge.id}/state`, { peer_id: 'peer-ben-lounge', deafened: true });
    let snap = ((await (await send(ann.cookie, 'GET', `/api/calls/${lounge.id}`)).json()) as { call: CallSession }).call;
    expect(snap.participants.find((p) => p.peerId === 'peer-ben-lounge')).toMatchObject({ deafened: true, muted: true });

    await send(ben.cookie, 'POST', `/api/calls/${lounge.id}/state`, {
      peer_id: 'peer-ben-lounge',
      muted: false,
    });
    snap = ((await (await send(ann.cookie, 'GET', `/api/calls/${lounge.id}`)).json()) as { call: CallSession }).call;
    expect(snap.participants.find((p) => p.peerId === 'peer-ben-lounge')?.deafened).toBeUndefined();
    expect(snap.participants.find((p) => p.peerId === 'peer-ben-lounge')?.muted).toBe(false);

    // Enforces max 5 concurrent drop-in rooms per space.
    for (const extra of ['Room 3', 'Room 4', 'Room 5']) {
      expect(
        (
          await send(ann.cookie, 'POST', '/api/calls', {
            vault_id: shared.id,
            kind: 'voice',
            peer_id: `peer-ann-${extra.replace(/\s+/g, '')}`,
            drop_in: true,
            room_name: extra,
          })
        ).status,
      ).toBe(201);
    }
    const sixth = await send(ann.cookie, 'POST', '/api/calls', {
      vault_id: shared.id,
      kind: 'voice',
      peer_id: 'peer-ann-6',
      drop_in: true,
      room_name: 'Room 6',
    });
    expect(sixth.status).toBe(400);

    // Leaving leaves room open while 1 participant stays, and ends cleanly once last participant leaves.
    const afterAnn = ((await (
      await send(ann.cookie, 'POST', `/api/calls/${lounge.id}/leave`, { peer_id: 'peer-ann-lounge' })
    ).json()) as { call: CallSession }).call;
    expect(afterAnn.state).toBe('active');
    const afterBen = ((await (
      await send(ben.cookie, 'POST', `/api/calls/${lounge.id}/leave`, { peer_id: 'peer-ben-lounge' })
    ).json()) as { call: CallSession }).call;
    expect(afterBen.state).toBe('ended');
  });
});
