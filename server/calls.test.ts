import { describe, expect, it } from 'vitest';
import type { CallSession } from '../src/calls/protocol';
import { CALL_RING_TIMEOUT_MS, CALL_STALE_PEER_MS } from './calls';
import { removeExpired } from './cleanup';
import { people } from './testHarness';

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
});
