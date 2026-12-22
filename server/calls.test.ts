import { describe, expect, it } from 'vitest';
import type { CallSession, CallSummaryResponse, CallTranscribeResponse, CallTranslateResponse, PublicCallSession } from '../src/calls/protocol';
import { wavBytes } from '../src/domain/voice';
import { CALL_INVITE_RING_TIMEOUT_MS, CALL_RING_TIMEOUT_MS, CALL_STALE_PEER_MS, STREAM_TRANSCRIBE_MODEL } from './calls';
import { removeExpired } from './cleanup';
import { people, setup } from './testHarness';
import { TRANSCRIBE_MODEL } from './transcribe';
import { TRANSLATE_MODEL, type AiBinding } from './translate';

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

  it('supports live caption signaling, Whisper chunk transcription, live translation, and AI summary', async () => {
    const aiCalls: string[] = [];
    const streamInputs: { input: unknown; options: unknown }[] = [];
    const ai: AiBinding = {
      run: async (model, input, options) => {
        aiCalls.push(model);
        if (model === STREAM_TRANSCRIBE_MODEL) {
          streamInputs.push({ input, options });
          const wsRes = new Response(null, { status: 200 });
          Object.defineProperty(wsRes, 'status', { value: 101 });
          return wsRes;
        }
        if (model === TRANSCRIBE_MODEL) {
          return { text: '今天下午三点开会', transcription_info: { language: 'zh' } };
        }
        const req = input as { response_format?: { json_schema?: { name?: string } }; messages?: { content: string }[] };
        if (req.response_format?.json_schema?.name === 'call_summary') {
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'Confirmed the 3pm sync.',
                    keyPoints: ['Meeting at 3pm today'],
                    actionItems: ['Ann to share slides'],
                  }),
                },
              },
            ],
          };
        }
        const pieces = JSON.parse(req.messages![1].content) as string[];
        return {
          choices: [{ message: { content: JSON.stringify({ from: 'zh', pieces: pieces.map(() => 'Meeting at 3pm today') }) } }],
        };
      },
    };

    const t = setup({ ai });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const shared = (await (
      await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Global Team' }) }, ann.cookie)
    ).json()) as { id: string };
    await t.call(`/api/vaults/${shared.id}/members`, { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'editor' }) }, ann.cookie);

    const started = (await (
      await t.call(
        '/api/calls',
        { method: 'POST', body: JSON.stringify({ vault_id: shared.id, kind: 'voice', peer_id: 'p-ann', invite: true }) },
        ann.cookie,
      )
    ).json()) as { call: CallSession };
    const callId = started.call.id;
    const token = started.call.inviteToken!;
    await t.call(`/api/calls/${callId}/join`, { method: 'POST', body: JSON.stringify({ peer_id: 'p-ben', video: false }) }, ben.cookie);

    // 1. Caption broadcast signal delivers to peers over SSE.
    const sseRes = await t.call(`/api/calls/${callId}/events?peer=p-ben&after=0&timeout=2500`, {}, ben.cookie);
    const ssePromise = readStreamText(sseRes);
    await new Promise((r) => setTimeout(r, 20));
    const capRes = await t.call(
      `/api/calls/${callId}/signal`,
      {
        method: 'POST',
        body: JSON.stringify({
          from_peer: 'p-ann',
          kind: 'caption',
          payload: { id: 'c1', text: '今天下午三点开会', lang: 'zh', final: true, at: Date.now() },
        }),
      },
      ann.cookie,
    );
    expect(capRes.status).toBe(201);

    // 2. Live WAV chunk transcription works for joined member.
    const wav = wavBytes(new Float32Array(1600));
    const trRes = await t.call(`/api/calls/${callId}/transcribe`, { method: 'POST', body: wav }, ann.cookie);
    expect(trRes.status).toBe(200);
    expect(await trRes.json()).toEqual<CallTranscribeResponse>({ text: '今天下午三点开会', language: 'zh' });

    // 3. Live translation translates zh -> en, and short-circuits zh -> zh without AI call.
    const tlRes = await t.call(
      `/api/calls/${callId}/translate`,
      { method: 'POST', body: JSON.stringify({ text: '今天下午三点开会', from: 'zh', to: 'en' }) },
      ben.cookie,
    );
    expect(tlRes.status).toBe(200);
    expect(await tlRes.json()).toEqual<CallTranslateResponse>({
      text: 'Meeting at 3pm today',
      from: 'zh',
      to: 'en',
      unchanged: false,
    });
    const beforeShortCircuit = aiCalls.length;
    const sameRes = await t.call(
      `/api/calls/${callId}/translate`,
      { method: 'POST', body: JSON.stringify({ text: '今天下午三点开会', from: 'zh-CN', to: 'zh' }) },
      ben.cookie,
    );
    expect(sameRes.status).toBe(200);
    expect(await sameRes.json()).toEqual<CallTranslateResponse>({
      text: '今天下午三点开会',
      from: 'zh-CN',
      to: 'zh',
      unchanged: true,
    });
    expect(aiCalls.length).toBe(beforeShortCircuit);

    // 4. Guest can also transcribe and translate when joined via invite link.
    await t.call(`/api/public/calls/${token}/join`, {
      method: 'POST',
      body: JSON.stringify({ peer_id: 'g-guest', name: 'Carlos', video: false }),
    });
    const gTr = await t.call(`/api/public/calls/${token}/transcribe?peer=g-guest`, { method: 'POST', body: wav });
    expect(gTr.status).toBe(200);
    const gTl = await t.call(`/api/public/calls/${token}/translate`, {
      method: 'POST',
      body: JSON.stringify({ peer_id: 'g-guest', text: '今天下午三点开会', from: 'zh', to: 'en' }),
    });
    expect(gTl.status).toBe(200);

    // 5. AI meeting summary works for vault member.
    const sumRes = await t.call(
      `/api/calls/${callId}/summarize`,
      {
        method: 'POST',
        body: JSON.stringify({
          lines: [{ speaker: 'Ann', text: '今天下午三点开会' }],
          language: 'en',
        }),
      },
      ann.cookie,
    );
    expect(sumRes.status).toBe(200);
    expect(await sumRes.json()).toEqual<CallSummaryResponse>({
      summary: 'Confirmed the 3pm sync.',
      keyPoints: ['Meeting at 3pm today'],
      actionItems: ['Ann to share slides'],
    });
    expect(aiCalls).toContain(TRANSCRIBE_MODEL);
    expect(aiCalls).toContain(TRANSLATE_MODEL);

    // 5b. Real-time streaming WebSocket captions via Deepgram Nova-3 (member + ?account= + zh-Hant + guest + 426 + 101 untouched).
    expect((await t.call(`/api/calls/${callId}/transcribe/stream`, {}, ann.cookie)).status).toBe(426);
    const wsMember = await t.call(
      `/api/calls/${callId}/transcribe/stream?account=${encodeURIComponent(ann.user.id)}&lang=zh-Hant`,
      { headers: { Upgrade: 'websocket' } },
      ann.cookie,
    );
    expect(wsMember.status).toBe(101);
    expect(wsMember.headers.get('Cache-Control')).toBeNull();
    const wsGuest = await t.call(`/api/public/calls/${token}/transcribe/stream?peer=g-guest`, {
      headers: { Upgrade: 'websocket' },
    });
    expect(wsGuest.status).toBe(101);
    expect(streamInputs).toEqual([
      {
        input: expect.objectContaining({
          encoding: 'linear16',
          sample_rate: '16000',
          interim_results: 'true',
          smart_format: 'true',
          language: 'zh-TW',
        }),
        options: { websocket: true },
      },
      {
        input: expect.objectContaining({
          encoding: 'linear16',
          sample_rate: '16000',
          interim_results: 'true',
          smart_format: 'true',
          language: 'multi',
        }),
        options: { websocket: true },
      },
    ]);

    // Leave to finish SSE stream and confirm caption signal arrived.
    await t.call(`/api/calls/${callId}/leave`, { method: 'POST', body: JSON.stringify({ peer_id: 'p-ann' }) }, ann.cookie);
    await t.call(`/api/calls/${callId}/leave`, { method: 'POST', body: JSON.stringify({ peer_id: 'p-ben' }) }, ben.cookie);
    const sseOut = await ssePromise;
    expect(sseOut).toContain('"kind":"caption"');
    expect(sseOut).toContain('今天下午三点开会');

    // 6. Encrypted space calls never send speech or text to server AI (403).
    const encVault = (await (
      await t.call(
        '/api/vaults',
        {
          method: 'POST',
          body: JSON.stringify({
            name: 'Secret Room',
            pin: { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 },
            encryption: {
              version: 1,
              kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 },
              wrapped: 'd3JhcHBlZA==',
              recovery: 'cmVjb3Zlcnk=',
            },
          }),
        },
        ann.cookie,
      )
    ).json()) as { id: string };
    const encCall = (await (
      await t.call(
        '/api/calls',
        { method: 'POST', body: JSON.stringify({ vault_id: encVault.id, kind: 'voice', peer_id: 'p-enc-ann', drop_in: true }) },
        ann.cookie,
      )
    ).json()) as { call: CallSession };
    expect((await t.call(`/api/calls/${encCall.call.id}/transcribe`, { method: 'POST', body: wav }, ann.cookie)).status).toBe(403);
    expect(
      (await t.call(`/api/calls/${encCall.call.id}/transcribe/stream`, { headers: { Upgrade: 'websocket' } }, ann.cookie)).status,
    ).toBe(403);
    expect(
      (await t.call(`/api/calls/${encCall.call.id}/translate`, { method: 'POST', body: JSON.stringify({ text: 'secret', to: 'en' }) }, ann.cookie)).status,
    ).toBe(403);
    expect(
      (
        await t.call(
          `/api/calls/${encCall.call.id}/summarize`,
          { method: 'POST', body: JSON.stringify({ lines: [{ speaker: 'Ann', text: 'secret' }] }) },
          ann.cookie,
        )
      ).status,
    ).toBe(403);
  });

  it('host controls: waiting room knock/admit/deny, room lock, mute & mute-all, co-host handoff, and waiting privacy', async () => {
    const { ann, ben, send, call: rawCall, json, signIn } = await people();
    const cara = await signIn('cara');
    const { id: vaultId } = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Design Team' }));
    await send(ann.cookie, 'POST', `/api/vaults/${vaultId}/members`, { email: ben.user.email, role: 'editor' });
    await send(ann.cookie, 'POST', `/api/vaults/${vaultId}/members`, { email: cara.user.email, role: 'editor' });

    // 1. Ann starts an invite call with guest waiting room enabled and starts muted (Green Room preference).
    const startRes = await send(ann.cookie, 'POST', '/api/calls', {
      vault_id: vaultId,
      kind: 'video',
      peer_id: 'p-ann',
      invite: true,
      waiting_room: true,
      muted: true,
    });
    expect(startRes.status).toBe(201);
    const { call } = (await startRes.json()) as { call: CallSession };
    expect(call.waitingRoom).toBe(true);
    expect(call.inviteToken).toBeTruthy();
    expect(call.participants.find((p) => p.peerId === 'p-ann')?.muted).toBe(true);
    const token = call.inviteToken!;

    // 2. Public lobby redacts room roster while waiting room is enabled, but keeps accurate joinedCount.
    const lobbyRes = await rawCall(`/api/public/calls/${token}`);
    expect(lobbyRes.status).toBe(200);
    const lobby = (await lobbyRes.json()) as { call: PublicCallSession };
    expect(lobby.call.waitingRoom).toBe(true);
    expect(lobby.call.joinedCount).toBe(1);
    expect(lobby.call.participants).toEqual([]);

    // 3. Guest 1 ("Eve") knocks -> enters state='waiting', call stays ringing, cannot post signals.
    const eveJoin = await rawCall(`/api/public/calls/${token}/join`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Eve', peer_id: 'g-eve', video: false }),
    });
    expect(eveJoin.status).toBe(200);
    const eveSess = ((await eveJoin.json()) as { call: PublicCallSession }).call;
    expect(eveSess.state).toBe('ringing');
    expect(eveSess.participants).toHaveLength(1);
    expect(eveSess.participants[0]).toMatchObject({ peerId: 'g-eve', state: 'waiting' });

    const eveSigAttempt = await rawCall(`/api/public/calls/${token}/signal`, {
      method: 'POST',
      body: JSON.stringify({ from_peer: 'g-eve', kind: 'offer', payload: { type: 'offer', sdp: 'v=0' } }),
    });
    expect(eveSigAttempt.status).toBe(403);

    // 4. Ben joins as signed-in member -> active call, cannot use host endpoints yet.
    const benJoin = await send(ben.cookie, 'POST', `/api/calls/${call.id}/join`, { peer_id: 'p-ben', video: false });
    expect(benJoin.status).toBe(200);
    expect((await send(ben.cookie, 'POST', `/api/calls/${call.id}/admit`, { peer_id: 'g-eve' })).status).toBe(403);
    expect((await send(ben.cookie, 'PATCH', `/api/calls/${call.id}/settings`, { locked: true })).status).toBe(403);
    expect((await send(ben.cookie, 'POST', `/api/calls/${call.id}/mute`, { all: true })).status).toBe(403);

    // Raw clients cannot forge 'control' signals directly.
    const forged = await send(ben.cookie, 'POST', `/api/calls/${call.id}/signal`, {
      from_peer: 'p-ben',
      to_peer: 'p-ann',
      kind: 'control',
      payload: { action: 'mute' },
    });
    expect(forged.status).toBe(400);

    // 5. While Eve is still waiting, room SDP signals must NOT leak to Eve's SSE stream, while a deny control DOES arrive.
    const eveSsePromise = Promise.resolve(rawCall(`/api/public/calls/${token}/events?peer=g-eve&after=0&timeout=400`)).then((r) => readStreamText(r));
    await new Promise((r) => setTimeout(r, 20));
    await send(ann.cookie, 'POST', `/api/calls/${call.id}/signal`, {
      from_peer: 'p-ann',
      kind: 'offer',
      payload: { sdp: 'secret-sdp-for-room' },
    });

    // 6. Ann promotes Ben to co-host (cannot promote waiting guest Eve).
    expect((await send(ann.cookie, 'POST', `/api/calls/${call.id}/cohost`, { user_id: 'guest:g-eve', co_host: true })).status).toBe(400);
    const promoteRes = await send(ann.cookie, 'POST', `/api/calls/${call.id}/cohost`, { user_id: ben.user.id, co_host: true });
    expect(promoteRes.status).toBe(200);
    expect(((await promoteRes.json()) as { call: CallSession }).call.coHosts).toEqual([ben.user.id]);

    // 7. Co-host Ben denies Eve -> Eve receives 'denied' control signal and NEVER saw 'secret-sdp-for-room'.
    const denyRes = await send(ben.cookie, 'POST', `/api/calls/${call.id}/deny`, { peer_id: 'g-eve' });
    expect(denyRes.status).toBe(200);
    const eveSse = await eveSsePromise;
    expect(eveSse).toContain('"action":"denied"');
    expect(eveSse).not.toContain('secret-sdp-for-room');

    // Co-host cannot kick original host Ann or manage co-hosts.
    expect((await send(ben.cookie, 'POST', `/api/calls/${call.id}/kick`, { peer_id: 'p-ann' })).status).toBe(403);
    expect((await send(ben.cookie, 'POST', `/api/calls/${call.id}/cohost`, { user_id: cara.user.id, co_host: true })).status).toBe(403);

    // 8. Guest 2 ("Dan") knocks and co-host Ben admits him -> state='joined' and Dan can post WebRTC signals.
    await rawCall(`/api/public/calls/${token}/join`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Dan', peer_id: 'g-dan', video: false }),
    });
    const admitRes = await send(ben.cookie, 'POST', `/api/calls/${call.id}/admit`, { peer_id: 'g-dan' });
    expect(admitRes.status).toBe(200);
    expect(((await admitRes.json()) as { call: CallSession }).call.participants.find((p) => p.peerId === 'g-dan')?.state).toBe('joined');
    const danSig = await rawCall(`/api/public/calls/${token}/signal`, {
      method: 'POST',
      body: JSON.stringify({ from_peer: 'g-dan', kind: 'offer', payload: { type: 'offer', sdp: 'v=0' } }),
    });
    expect(danSig.status).toBe(201);

    // 9. Ann locks the room -> Cara (member) and Frank (guest) are blocked with 423 Locked.
    const lockRes = await send(ann.cookie, 'PATCH', `/api/calls/${call.id}/settings`, { locked: true });
    expect(lockRes.status).toBe(200);
    expect(((await lockRes.json()) as { call: CallSession }).call.locked).toBe(true);

    expect((await send(cara.cookie, 'POST', `/api/calls/${call.id}/join`, { peer_id: 'p-cara' })).status).toBe(423);
    expect((await send(cara.cookie, 'POST', '/api/calls', { vault_id: vaultId, kind: 'voice', peer_id: 'p-cara' })).status).toBe(423);
    expect(
      (
        await rawCall(`/api/public/calls/${token}/join`, {
          method: 'POST',
          body: JSON.stringify({ name: 'Frank', peer_id: 'g-frank' }),
        })
      ).status,
    ).toBe(423);

    // Unlocking allows Cara to join again.
    await send(ben.cookie, 'PATCH', `/api/calls/${call.id}/settings`, { locked: false });
    expect((await send(cara.cookie, 'POST', `/api/calls/${call.id}/join`, { peer_id: 'p-cara' })).status).toBe(200);

    // 10. Mute all by Ann mutes Ben, Cara, and Dan (not Ann) and delivers 'control' { action: 'mute' } over SSE.
    const benSsePromise = Promise.resolve(rawCall(`/api/calls/${call.id}/events?peer=p-ben&after=0&timeout=400`, {}, ben.cookie)).then((r) => readStreamText(r));
    await new Promise((r) => setTimeout(r, 20));
    const muteAllRes = await send(ann.cookie, 'POST', `/api/calls/${call.id}/mute`, { all: true });
    expect(muteAllRes.status).toBe(200);
    const afterMute = ((await muteAllRes.json()) as { call: CallSession }).call;
    expect(afterMute.participants.find((p) => p.peerId === 'p-ben')?.muted).toBe(true);
    expect(afterMute.participants.find((p) => p.peerId === 'p-cara')?.muted).toBe(true);
    expect(afterMute.participants.find((p) => p.peerId === 'g-dan')?.muted).toBe(true);
    const benSse = await benSsePromise;
    expect(benSse).toContain('"kind":"control"');
    expect(benSse).toContain('"action":"mute"');

    // 11. Ann demotes Ben -> Ben loses moderator powers.
    const demoteRes = await send(ann.cookie, 'POST', `/api/calls/${call.id}/cohost`, { user_id: ben.user.id, co_host: false });
    expect(demoteRes.status).toBe(200);
    expect(((await demoteRes.json()) as { call: CallSession }).call.coHosts).toBeUndefined();
    expect((await send(ben.cookie, 'PATCH', `/api/calls/${call.id}/settings`, { locked: true })).status).toBe(403);
  });

  it('hardens guest peer impersonation, invite revocation/rotation, waiting caption isolation, and SSE auth', async () => {
    const { ann, ben, send, call, json, advance } = await people();
    const { id: vaultId } = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Team Room' }));
    await send(ann.cookie, 'POST', `/api/vaults/${vaultId}/members`, { email: ben.user.email, role: 'editor' });

    const started = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', {
        vault_id: vaultId,
        kind: 'voice',
        peer_id: 'p-ann',
        invite: true,
        waiting_room: true,
      }),
    );
    const callId = started.call.id;
    const token1 = started.call.inviteToken!;

    // Pre-join lobby redacts participant roster (no peerId scraping) while returning joinedCount.
    const lobby = await json<{ call: PublicCallSession }>(call(`/api/public/calls/${token1}`));
    expect(lobby.call.joinedCount).toBe(1);
    expect(lobby.call.participants).toEqual([]);

    // Non-joined member Ben cannot open member SSE (or spoof host peerId).
    expect((await call(`/api/calls/${callId}/events?peer=p-ann&after=0&timeout=200`, {}, ben.cookie)).status).toBe(403);
    expect((await call(`/api/calls/${callId}/events?peer=p-ben&after=0&timeout=200`, {}, ben.cookie)).status).toBe(403);

    // Public guest SSE rejects spoofing host peerId with 403.
    expect((await call(`/api/public/calls/${token1}/events?peer=p-ann&after=0&timeout=200`)).status).toBe(403);

    // Guest 1 ("G1") knocks (waiting). Host posts a private broadcast caption BEFORE admitting G1.
    const g1Join = await json<{ call: PublicCallSession }>(
      call(`/api/public/calls/${token1}/join`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Guest One', peer_id: 'g-one', video: false }),
      }),
    );
    expect(g1Join.call.participants).toHaveLength(1);
    expect(g1Join.call.participants[0].state).toBe('waiting');

    await send(ann.cookie, 'POST', `/api/calls/${callId}/signal`, {
      from_peer: 'p-ann',
      kind: 'caption',
      payload: { text: 'SECRET_BEFORE_ADMIT', final: true },
    });
    advance(500);

    // Host admits G1 -> G1 opens SSE from after=0 and must NOT receive SECRET_BEFORE_ADMIT, only post-admission captions.
    expect((await send(ann.cookie, 'POST', `/api/calls/${callId}/admit`, { peer_id: 'g-one' })).status).toBe(200);
    const g1SsePromise = Promise.resolve(call(`/api/public/calls/${token1}/events?peer=g-one&after=0&timeout=300`)).then(readStreamText);
    await new Promise((r) => setTimeout(r, 20));
    await send(ann.cookie, 'POST', `/api/calls/${callId}/signal`, {
      from_peer: 'p-ann',
      kind: 'caption',
      payload: { text: 'PUBLIC_AFTER_ADMIT', final: true },
    });
    const g1SseText = await g1SsePromise;
    expect(g1SseText).not.toContain('SECRET_BEFORE_ADMIT');
    expect(g1SseText).toContain('PUBLIC_AFTER_ADMIT');

    // Attacker trying to hijack g-one's peer_id (or bypass room lock / waiting room) is rejected with 409.
    await send(ann.cookie, 'PATCH', `/api/calls/${callId}/settings`, { locked: true });
    const hijack = await call(`/api/public/calls/${token1}/join`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Attacker', peer_id: 'g-one', video: false }),
    });
    expect(hijack.status).toBe(409);

    // Host revokes invite link -> new guests get 404, while already-joined G1 stays connected (/state, /signal, /events).
    const revoked = await json<{ call: CallSession }>(send(ann.cookie, 'DELETE', `/api/calls/${callId}/invite`));
    expect(revoked.call.inviteToken).toBeUndefined();
    expect((await call(`/api/public/calls/${token1}`)).status).toBe(404);
    expect(
      (
        await call(`/api/public/calls/${token1}/join`, {
          method: 'POST',
          body: JSON.stringify({ name: 'Blocked New Guest', peer_id: 'g-new' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(`/api/public/calls/${token1}/state`, {
          method: 'POST',
          body: JSON.stringify({ peer_id: 'g-one', muted: true }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await call(`/api/public/calls/${token1}/signal`, {
          method: 'POST',
          body: JSON.stringify({ from_peer: 'g-one', to_peer: 'p-ann', kind: 'ice', payload: { candidate: 'c1' } }),
        })
      ).status,
    ).toBe(201);

    // Host rotates link (creates token2) -> token1 still works for existing G1, token2 works for new guests.
    await send(ann.cookie, 'PATCH', `/api/calls/${callId}/settings`, { locked: false, waiting_room: false });
    const rotated = await json<{ inviteToken: string }>(send(ann.cookie, 'POST', `/api/calls/${callId}/invite`));
    expect(rotated.inviteToken).toBeTruthy();
    expect(rotated.inviteToken).not.toBe(token1);
    expect(
      (
        await call(`/api/public/calls/${token1}/state`, {
          method: 'POST',
          body: JSON.stringify({ peer_id: 'g-one', muted: false }),
        })
      ).status,
    ).toBe(200);
    expect((await call(`/api/public/calls/${rotated.inviteToken}`)).status).toBe(200);
    expect((await call(`/api/public/calls/${token1}`)).status).toBe(404);
  });

  it('enforces kicked co-host revocation, host-leave co-host handoff, orphaned guest-only call cleanup, and atomic concurrent starts', async () => {
    const { ann, ben, send, call, json, signIn, advance } = await people();
    const cara = await signIn('cara');
    const { id: vaultId } = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Mod Room' }));
    await send(ann.cookie, 'POST', `/api/vaults/${vaultId}/members`, { email: ben.user.email, role: 'editor' });
    await send(ann.cookie, 'POST', `/api/vaults/${vaultId}/members`, { email: cara.user.email, role: 'editor' });

    // Atomic concurrent POST /calls resolves to a single call ID (no duplicate active calls).
    const [r1, r2] = await Promise.all([
      send(ann.cookie, 'POST', '/api/calls', { vault_id: vaultId, kind: 'voice', peer_id: 'p-ann', invite: true }),
      send(ben.cookie, 'POST', '/api/calls', { vault_id: vaultId, kind: 'voice', peer_id: 'p-ben' }),
    ]);
    const c1 = (await r1.json()) as { call: CallSession };
    const c2 = (await r2.json()) as { call: CallSession };
    expect(c1.call.id).toBe(c2.call.id);
    const callId = c1.call.id;
    const host = c1.call.createdBy === ann.user.id ? ann : ben;
    const other = host === ann ? ben : ann;
    const hostPeer = host === ann ? 'p-ann' : 'p-ben';
    const otherPeer = host === ann ? 'p-ben' : 'p-ann';
    const inv = await json<{ inviteToken: string }>(send(host.cookie, 'POST', `/api/calls/${callId}/invite`));
    await send(cara.cookie, 'POST', `/api/calls/${callId}/join`, { peer_id: 'p-cara' });

    // Promote other to co-host, then kick other and lock room -> kicked co-host loses co-host & is blocked 423.
    expect((await send(host.cookie, 'POST', `/api/calls/${callId}/cohost`, { user_id: other.user.id, co_host: true })).status).toBe(200);
    const afterKick = await json<{ call: CallSession }>(send(host.cookie, 'POST', `/api/calls/${callId}/kick`, { peer_id: otherPeer }));
    expect(afterKick.call.coHosts).toBeUndefined();
    await send(host.cookie, 'PATCH', `/api/calls/${callId}/settings`, { locked: true });
    expect((await send(other.cookie, 'POST', `/api/calls/${callId}/join`, { peer_id: 'p-other-2' })).status).toBe(423);
    expect((await send(other.cookie, 'PATCH', `/api/calls/${callId}/settings`, { locked: false })).status).toBe(403);

    // Unlock and let a guest join, then host leaves -> Cara auto-promoted to co-host so room stays moderatable.
    await send(host.cookie, 'PATCH', `/api/calls/${callId}/settings`, { locked: false });
    expect(
      (
        await call(`/api/public/calls/${inv.inviteToken}/join`, {
          method: 'POST',
          body: JSON.stringify({ name: 'Solo Guest', peer_id: 'g-solo' }),
        })
      ).status,
    ).toBe(200);
    const afterHostLeft = await json<{ call: CallSession }>(send(host.cookie, 'POST', `/api/calls/${callId}/leave`, { peer_id: hostPeer }));
    expect(afterHostLeft.call.state).toBe('active');
    expect(afterHostLeft.call.coHosts).toContain(cara.user.id);
    expect((await send(cara.cookie, 'PATCH', `/api/calls/${callId}/settings`, { locked: true })).status).toBe(200);

    // Last space member (Cara) leaves -> call ends immediately (no orphaned guest-only room) and ended decline returns 409.
    const afterCaraLeft = await json<{ call: CallSession }>(send(cara.cookie, 'POST', `/api/calls/${callId}/leave`, { peer_id: 'p-cara' }));
    expect(afterCaraLeft.call.state).toBe('ended');
    expect(afterCaraLeft.call.participants.find((p) => p.peerId === 'g-solo')?.state).toBe('left');
    expect((await send(other.cookie, 'POST', `/api/calls/${callId}/decline`, { peer_id: 'p-other-dec' })).status).toBe(409);

    // Orphaned guest-only call also ends via pruneStaleCalls if last member drops silently while guest keeps heartbeating.
    const started2 = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: vaultId, kind: 'voice', peer_id: 'p-ann-2', invite: true }),
    );
    const tok2 = started2.call.inviteToken!;
    await call(`/api/public/calls/${tok2}/join`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Heartbeating Guest', peer_id: 'g-hb' }),
    });
    advance(CALL_STALE_PEER_MS + 1000);
    await call(`/api/public/calls/${tok2}/state`, {
      method: 'POST',
      body: JSON.stringify({ peer_id: 'g-hb', muted: false }),
    });
    const list = await json<{ calls: CallSession[] }>(send(ann.cookie, 'GET', '/api/calls/active'));
    expect(list.calls.find((c) => c.id === started2.call.id)).toBeUndefined();
  });

  it('blocks private caption signals, member PIN / cloud_translate=0 AI, viewer summarize, and hidden/archived pushes', async () => {
    const pushed: { endpoint: string; payload: unknown }[] = [];
    const aiCalls: string[] = [];
    const t = setup({
      sendPush: async (sub, payload) => {
        pushed.push({ endpoint: sub.endpoint, payload });
        return 'sent';
      },
      ai: {
        run: async (model) => {
          aiCalls.push(model);
          return {
            choices: [{ message: { content: JSON.stringify({ summary: 'ok', keyPoints: [], actionItems: [] }) } }],
            response: JSON.stringify({ from: 'en', translations: ['hola'] }),
          };
        },
      },
    });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const cara = await t.signIn('cara');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, cookie);

    // 1. Hidden & archived spaces must NOT receive incoming call pushes.
    const hiddenVault = (await (
      await send(ann.cookie, 'POST', '/api/vaults', {
        name: 'Secret Club',
        pin: { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 },
        hidden: true,
      })
    ).json()) as { id: string };
    await send(ann.cookie, 'POST', `/api/vaults/${hiddenVault.id}/members`, { email: ben.user.email, role: 'editor' });
    await t.db
      .prepare(`UPDATE vault_members SET hidden = 1, pin_hash = 'hash' WHERE vault_id = ? AND user_id = ?`)
      .bind(hiddenVault.id, ben.user.id)
      .run();
    await t.db
      .prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, time_zone, created_at) VALUES (?, ?, ?, 'k', 'a', 'UTC', 1)`)
      .bind('sub-ben', ben.user.id, 'https://push.example/ben')
      .run();

    const privCall = (await (
      await send(ann.cookie, 'POST', '/api/calls', { vault_id: hiddenVault.id, kind: 'voice', peer_id: 'p-ann-h' })
    ).json()) as { call: CallSession };
    expect(pushed).toHaveLength(0);

    // Private/PIN space rejects plaintext caption signals over /signal (403).
    const privCap = await send(ann.cookie, 'POST', `/api/calls/${privCall.call.id}/signal`, {
      from_peer: 'p-ann-h',
      kind: 'caption',
      payload: { text: 'should not be stored in D1', final: true },
    });
    expect(privCap.status).toBe(403);

    // 2. Normal space with cloud_translate = 0, personal member PIN, viewer role, and archived member push.
    const normalVault = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Open Team' })).json()) as { id: string };
    await send(ann.cookie, 'POST', `/api/vaults/${normalVault.id}/members`, { email: ben.user.email, role: 'editor' });
    await send(ann.cookie, 'POST', `/api/vaults/${normalVault.id}/members`, { email: cara.user.email, role: 'viewer' });

    // Archive Ben's space -> Ben must not receive call push.
    await t.db
      .prepare(`UPDATE vault_members SET archived_at = 1000 WHERE vault_id = ? AND user_id = ?`)
      .bind(normalVault.id, ben.user.id)
      .run();

    const openCall = (await (
      await send(ann.cookie, 'POST', '/api/calls', { vault_id: normalVault.id, kind: 'voice', peer_id: 'p-ann-o' })
    ).json()) as { call: CallSession };
    expect(pushed).toHaveLength(0);

    // Viewer Cara joins, cannot summarize (403); non-participant Ben cannot summarize (403).
    await send(cara.cookie, 'POST', `/api/calls/${openCall.call.id}/join`, { peer_id: 'p-cara-v' });
    expect(
      (
        await send(cara.cookie, 'POST', `/api/calls/${openCall.call.id}/summarize`, {
          lines: [{ speaker: 'Ann', text: 'Hello' }],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send(ben.cookie, 'POST', `/api/calls/${openCall.call.id}/summarize`, {
          lines: [{ speaker: 'Ann', text: 'Hello' }],
        })
      ).status,
    ).toBe(403);

    // Disabling cloud_translate blocks /translate and /summarize (403).
    await t.db.prepare(`UPDATE vaults SET cloud_translate = 0 WHERE id = ?`).bind(normalVault.id).run();
    expect(
      (
        await send(ann.cookie, 'POST', `/api/calls/${openCall.call.id}/translate`, {
          text: 'Hello world',
          to: 'es',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await send(ann.cookie, 'POST', `/api/calls/${openCall.call.id}/summarize`, {
          lines: [{ speaker: 'Ann', text: 'Hello' }],
        })
      ).status,
    ).toBe(403);
    expect(aiCalls).toHaveLength(0);

    // Member personal PIN (vault_members.pin_hash) blocks guest invite creation for that member.
    await t.db.prepare(`UPDATE vaults SET cloud_translate = 1 WHERE id = ?`).bind(normalVault.id).run();
    await t.db
      .prepare(`UPDATE vault_members SET pin_hash = 'personal-pin' WHERE vault_id = ? AND user_id = ?`)
      .bind(normalVault.id, ann.user.id)
      .run();
    expect((await send(ann.cookie, 'POST', `/api/calls/${openCall.call.id}/invite`)).status).toBe(403);
  });

  it('allows member and guest SSE reconnect after call end or kick without leaking room signals and keeps /leave idempotent', async () => {
    const { ann, ben, send, call, json } = await people();
    const shared = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Team Room' }));
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });

    const started = await json<{ call: CallSession }>(
      send(ann.cookie, 'POST', '/api/calls', { vault_id: shared.id, kind: 'voice', peer_id: 'p-ann-sse', invite: true }),
    );
    const callId = started.call.id;
    const token = started.call.inviteToken!;

    // Ben and guest Gus join.
    expect((await send(ben.cookie, 'POST', `/api/calls/${callId}/join`, { peer_id: 'p-ben-sse' })).status).toBe(200);
    expect(
      (
        await call(`/api/public/calls/${token}/join`, {
          method: 'POST',
          body: JSON.stringify({ name: 'Gus', peer_id: 'p-gus-sse' }),
        })
      ).status,
    ).toBe(200);

    // Ann kicks Gus, then sends a private room caption signal afterwards.
    expect(
      (
        await send(ann.cookie, 'POST', `/api/calls/${callId}/kick`, {
          peer_id: 'p-gus-sse',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await send(ann.cookie, 'POST', `/api/calls/${callId}/signal`, {
          from_peer: 'p-ann-sse',
          kind: 'caption',
          payload: { text: 'post-kick secret', final: true },
        })
      ).status,
    ).toBe(201);

    // Kicked guest reconnecting to SSE receives 200 with terminal state (and own kick control), never room captions, and closes immediately.
    const gusSse = await call(`/api/public/calls/${token}/events?peer=p-gus-sse&after=0&timeout=2000`);
    expect(gusSse.status).toBe(200);
    const gusBody = await readStreamText(gusSse);
    expect(gusBody).toContain('event: state');
    expect(gusBody).toContain('"state":"left"');
    expect(gusBody).not.toContain('post-kick secret');
    expect(gusBody).not.toContain('"peerId":"p-ben-sse"');

    // Ann ends the call by leaving; duplicate /leave is idempotent (no duplicate bye signal).
    expect((await send(ben.cookie, 'POST', `/api/calls/${callId}/leave`, { peer_id: 'p-ben-sse' })).status).toBe(200);
    expect((await send(ben.cookie, 'POST', `/api/calls/${callId}/leave`, { peer_id: 'p-ben-sse' })).status).toBe(200);
    expect((await send(ann.cookie, 'POST', `/api/calls/${callId}/leave`, { peer_id: 'p-ann-sse' })).status).toBe(200);

    // Member reconnecting to SSE after call ended receives 200 with ended state and closes cleanly (no 403 retry loop).
    const benSse = await call(`/api/calls/${callId}/events?peer=p-ben-sse&after=0&timeout=2000`, {}, ben.cookie);
    expect(benSse.status).toBe(200);
    const benBody = await readStreamText(benSse);
    expect(benBody).toContain('event: state');
    expect(benBody).toContain('"state":"ended"');
    expect(benBody).not.toContain('post-kick secret');

    // Unrelated peerId that was never in the call still receives 403.
    const fakeBenSse = await call(`/api/calls/${callId}/events?peer=p-never-joined&after=0&timeout=2000`, {}, ben.cookie);
    expect(fakeBenSse.status).toBe(403);
  });

  it('prevents read-only viewers from co-host promotion/auto-promotion, bounds transcribe WAV bodies, and enforces daily AI quotas', async () => {
    const fakeAi: AiBinding = {
      run: async (model) => {
        if (model === TRANSCRIBE_MODEL) return { text: 'Hello world', transcription_info: { language: 'en' } };
        if (model === TRANSLATE_MODEL) return { response: JSON.stringify({ from: 'en', pieces: ['Hola mundo'] }) };
        return {};
      },
    };
    const t = setup({ ai: fakeAi });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const send = (cookie: string, method: string, path: string, body?: unknown) =>
      t.call(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, cookie);

    const shared = (await (await send(ann.cookie, 'POST', '/api/vaults', { name: 'Lecture' })).json()) as { id: string };
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'viewer' });

    const started = (await (
      await send(ann.cookie, 'POST', '/api/calls', { vault_id: shared.id, kind: 'voice', peer_id: 'p-ann-q', invite: true })
    ).json()) as { call: CallSession };
    const callId = started.call.id;
    const token = started.call.inviteToken!;
    expect((await send(ben.cookie, 'POST', `/api/calls/${callId}/join`, { peer_id: 'p-ben-viewer' })).status).toBe(200);

    // 1. Host cannot promote read-only viewer Ben to co-host (403).
    expect((await send(ann.cookie, 'POST', `/api/calls/${callId}/cohost`, { user_id: ben.user.id, co_host: true })).status).toBe(403);

    // 2. Oversized transcribe body is rejected with 413 via readBoundedBody (both member & guest routes).
    const bigHeader = { 'content-length': String(2 * 1024 * 1024), 'content-type': 'audio/wav' };
    expect((await t.call(`/api/calls/${callId}/transcribe`, { method: 'POST', headers: bigHeader, body: wavBytes(new Float32Array(1600)) as BodyInit }, ann.cookie)).status).toBe(413);

    expect((await t.call(`/api/public/calls/${token}/join`, { method: 'POST', body: JSON.stringify({ name: 'Guest', peer_id: 'p-gus-q' }) })).status).toBe(200);
    expect((await t.call(`/api/public/calls/${token}/transcribe?peer=p-gus-q`, { method: 'POST', headers: bigHeader, body: wavBytes(new Float32Array(1600)) as BodyInit })).status).toBe(413);

    // 3. Exhaust Ann's daily transcription & translation quotas -> both Ann and her guest receive 429.
    const day = new Date(t.advance(0)).toISOString().slice(0, 10);
    await t.db.prepare(`INSERT OR REPLACE INTO transcription_seconds (user_id, day, seconds) VALUES (?, ?, 3600)`).bind(ann.user.id, day).run();
    await t.db.prepare(`INSERT OR REPLACE INTO translation_counts (user_id, day, count) VALUES (?, ?, 200)`).bind(ann.user.id, day).run();

    const tinyWav = wavBytes(new Float32Array(1600)) as BodyInit;
    expect((await t.call(`/api/calls/${callId}/transcribe`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: tinyWav }, ann.cookie)).status).toBe(429);
    expect((await t.call(`/api/public/calls/${token}/transcribe?peer=p-gus-q`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: tinyWav })).status).toBe(429);
    expect((await send(ann.cookie, 'POST', `/api/calls/${callId}/translate`, { text: 'Hello', to: 'es' })).status).toBe(429);
    expect((await t.call(`/api/public/calls/${token}/translate`, { method: 'POST', body: JSON.stringify({ peer_id: 'p-gus-q', text: 'Hello', to: 'es' }) })).status).toBe(429);
    expect((await send(ann.cookie, 'POST', `/api/calls/${callId}/summarize`, { lines: [{ speaker: 'Ann', text: 'Ship it' }] })).status).toBe(429);

    // 4. When host Ann leaves while only viewer Ben remains joined, viewer Ben must NOT be auto-promoted to co-host.
    const left = (await (await send(ann.cookie, 'POST', `/api/calls/${callId}/leave`, { peer_id: 'p-ann-q' })).json()) as { call: CallSession };
    expect(left.call.coHosts ?? []).not.toContain(ben.user.id);
  });
});
