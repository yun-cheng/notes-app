import type { Hono } from 'hono';
import type { CallKind } from '../src/domain/calls';
import type {
  CallEndReason,
  CallMode,
  CallParticipant,
  CallSession,
  CallSessionState,
  CallSignalEvent,
  CallSignalKind,
  IceServerEntry,
  ParticipantState,
} from '../src/calls/protocol';
import type { Account } from '../src/sync/protocol';
import { pushSender } from './chatNotify';
import type { AppEnv, Bindings, Database } from './db';
import { wakeUsers } from './live';
import type { WebFetch } from './unfurl';
import type { SendPush } from './webpush';

/**
 * Voice, video, and group call signaling over Cloudflare Workers + D1 + SSE (no Durable Objects required).
 *
 * Within one Worker isolate (local dev and same-edge peers), signaling and state updates wake open `/api/calls/:id/events`
 * streams immediately (<10ms). Across isolates, open streams poll D1 every 350ms, and incoming calls wake all space members'
 * `/api/sync/events` streams immediately via `wakeUsers`.
 */

export const CALL_RING_TIMEOUT_MS = 45_000;
export const CALL_STALE_PEER_MS = 35_000;
const SSE_DEFAULT_TIMEOUT_MS = 25_000;
const SSE_MAX_TIMEOUT_MS = 25_000;
const SSE_POLL_INTERVAL_MS = 350;
const MAX_SIGNAL_BYTES = 64 * 1024;
const MAX_PEER_ID_LEN = 80;

const DEFAULT_ICE_SERVERS: IceServerEntry[] = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

const callListeners = new Map<string, Set<() => void>>();

function subscribeCall(callId: string, onEvent: () => void): () => void {
  let set = callListeners.get(callId);
  if (!set) {
    set = new Set();
    callListeners.set(callId, set);
  }
  set.add(onEvent);
  return () => {
    set!.delete(onEvent);
    if (set!.size === 0) callListeners.delete(callId);
  };
}

function notifyCall(callId: string): void {
  const set = callListeners.get(callId);
  if (!set) return;
  for (const fn of [...set]) fn();
}

interface CallRow {
  id: string;
  vault_id: string;
  vault_name: string;
  kind: CallKind;
  mode: CallMode;
  created_by: string;
  creator_name: string;
  creator_picture: string | null;
  state: CallSessionState;
  created_at: number;
  answered_at: number | null;
  ended_at: number | null;
  end_reason: CallEndReason | null;
}

interface ParticipantRow {
  call_id: string;
  user_id: string;
  peer_id: string;
  user_name: string;
  user_picture: string | null;
  state: ParticipantState;
  muted: number;
  video: number;
  screen: number;
  joined_at: number;
  last_seen: number;
}

interface SignalRow {
  id: number;
  call_id: string;
  from_peer: string;
  from_user: string;
  to_peer: string | null;
  kind: CallSignalKind;
  payload: string;
  created_at: number;
}

const VALID_KINDS = new Set<CallKind>(['voice', 'video']);
const VALID_SIGNALS = new Set<CallSignalKind>(['offer', 'answer', 'ice', 'bye']);

function validPeerId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > MAX_PEER_ID_LEN || !/^[A-Za-z0-9._-]+$/.test(s)) return null;
  return s;
}

function toParticipant(r: ParticipantRow): CallParticipant {
  return {
    userId: r.user_id,
    peerId: r.peer_id,
    name: r.user_name,
    ...(r.user_picture ? { picture: r.user_picture } : {}),
    state: r.state,
    muted: r.muted === 1,
    video: r.video === 1,
    screen: r.screen === 1,
    joinedAt: r.joined_at,
    lastSeen: r.last_seen,
  };
}

function toSession(row: CallRow, participants: CallParticipant[]): CallSession {
  return {
    id: row.id,
    vaultId: row.vault_id,
    vaultName: row.vault_name,
    kind: row.kind,
    mode: row.mode,
    createdBy: row.created_by,
    creatorName: row.creator_name,
    ...(row.creator_picture ? { creatorPicture: row.creator_picture } : {}),
    state: row.state,
    createdAt: row.created_at,
    ...(row.answered_at != null ? { answeredAt: row.answered_at } : {}),
    ...(row.ended_at != null ? { endedAt: row.ended_at } : {}),
    ...(row.end_reason ? { endReason: row.end_reason } : {}),
    participants,
  };
}

/** Expires unanswered rings and drops peers whose heartbeat stopped. */
export async function pruneStaleCalls(db: Database, now: number): Promise<void> {
  const ringCutoff = now - CALL_RING_TIMEOUT_MS;
  const peerCutoff = now - CALL_STALE_PEER_MS;
  await db.batch([
    // Drop peers that have gone silent.
    db
      .prepare(
        `UPDATE call_participants SET state = 'left'
         WHERE state = 'joined' AND last_seen < ?
           AND call_id IN (SELECT id FROM calls WHERE state IN ('ringing', 'active'))`,
      )
      .bind(peerCutoff),
    // Mark unanswered rings past the timeout as missed.
    db
      .prepare(
        `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'missed'
         WHERE state = 'ringing' AND created_at < ?`,
      )
      .bind(now, ringCutoff),
    // End ringing calls whose caller disconnected without cancelling cleanly.
    db
      .prepare(
        `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'cancelled'
         WHERE state = 'ringing'
           AND NOT EXISTS (SELECT 1 FROM call_participants p WHERE p.call_id = calls.id AND p.state = 'joined')`,
      )
      .bind(now),
    // End active calls once everyone has left or gone stale.
    db
      .prepare(
        `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'ended'
         WHERE state = 'active'
           AND NOT EXISTS (SELECT 1 FROM call_participants p WHERE p.call_id = calls.id AND p.state = 'joined')`,
      )
      .bind(now),
    // In a direct 1-on-1 active call, if the other side timed out and only one user remains, end cleanly.
    db
      .prepare(
        `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'ended'
         WHERE state = 'active' AND mode = 'direct'
           AND (SELECT COUNT(DISTINCT p.user_id) FROM call_participants p WHERE p.call_id = calls.id AND p.state = 'joined') < 2`,
      )
      .bind(now),
  ]);
}

async function getCallSession(db: Database, callId: string): Promise<CallSession | null> {
  const [row, parts] = await Promise.all([
    db
      .prepare(
        `SELECT c.id, c.vault_id, v.name AS vault_name, c.kind, c.mode, c.created_by,
                COALESCE(u.name, 'Someone') AS creator_name, u.picture AS creator_picture,
                c.state, c.created_at, c.answered_at, c.ended_at, c.end_reason
         FROM calls c
         JOIN vaults v ON v.id = c.vault_id
         LEFT JOIN users u ON u.id = c.created_by
         WHERE c.id = ?`,
      )
      .bind(callId)
      .first<CallRow>(),
    db
      .prepare(
        `SELECT call_id, user_id, peer_id, user_name, user_picture, state, muted, video, screen, joined_at, last_seen
         FROM call_participants WHERE call_id = ? ORDER BY joined_at ASC, peer_id ASC`,
      )
      .bind(callId)
      .all<ParticipantRow>(),
  ]);
  if (!row) return null;
  return toSession(row, parts.results.map(toParticipant));
}

async function listActiveCallsForUser(db: Database, userId: string): Promise<CallSession[]> {
  const { results: rows } = await db
    .prepare(
      `SELECT c.id, c.vault_id, v.name AS vault_name, c.kind, c.mode, c.created_by,
              COALESCE(u.name, 'Someone') AS creator_name, u.picture AS creator_picture,
              c.state, c.created_at, c.answered_at, c.ended_at, c.end_reason
       FROM calls c
       JOIN vault_access a ON a.vault_id = c.vault_id AND a.user_id = ?
       JOIN vaults v ON v.id = c.vault_id
       LEFT JOIN users u ON u.id = c.created_by
       WHERE c.state IN ('ringing', 'active')
       ORDER BY c.created_at DESC`,
    )
    .bind(userId)
    .all<CallRow>();
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const { results: parts } = await db
    .prepare(
      `SELECT call_id, user_id, peer_id, user_name, user_picture, state, muted, video, screen, joined_at, last_seen
       FROM call_participants WHERE call_id IN (${ids.map(() => '?').join(',')}) ORDER BY joined_at ASC, peer_id ASC`,
    )
    .bind(...ids)
    .all<ParticipantRow>();
  const byCall = new Map<string, CallParticipant[]>();
  for (const p of parts) {
    const list = byCall.get(p.call_id) ?? [];
    list.push(toParticipant(p));
    byCall.set(p.call_id, list);
  }
  return rows.map((r) => toSession(r, byCall.get(r.id) ?? []));
}

async function vaultMemberIds(db: Database, vaultId: string): Promise<string[]> {
  const { results } = await db
    .prepare(`SELECT DISTINCT user_id FROM vault_access WHERE vault_id = ?`)
    .bind(vaultId)
    .all<{ user_id: string }>();
  return results.map((r) => r.user_id);
}

async function userHasVaultAccess(db: Database, userId: string, vaultId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS ok FROM vault_access WHERE user_id = ? AND vault_id = ?`)
    .bind(userId, vaultId)
    .first<{ ok: number }>();
  return !!row;
}

async function notifyIncomingCallPush(
  db: Database,
  env: Bindings,
  caller: Account,
  session: CallSession,
  now: number,
  override?: SendPush,
): Promise<void> {
  const send = pushSender(env, now, override);
  if (!send) return;
  const { results } = await db
    .prepare(
      `SELECT s.id AS sub_id, s.endpoint, s.p256dh, s.auth
       FROM vault_access a
       JOIN push_subscriptions s ON s.user_id = a.user_id
       WHERE a.vault_id = ? AND a.user_id != ?`,
    )
    .bind(session.vaultId, caller.id)
    .all<{ sub_id: string; endpoint: string; p256dh: string; auth: string }>();
  if (!results.length) return;
  const label = session.kind === 'video' ? 'video call' : 'voice call';
  const payload = {
    title: `${caller.name} is calling`,
    body: session.mode === 'group' ? `Group ${label} in ${session.vaultName}` : `Incoming ${label} in ${session.vaultName}`,
    url: `/journal?vault=${encodeURIComponent(session.vaultId)}&call=${encodeURIComponent(session.id)}`,
    tag: `call:${session.id}`,
  };
  const gone: string[] = [];
  for (const sub of results) {
    const res = await send(sub, payload).catch(() => 'error' as const);
    if (res === 'gone') gone.push(sub.sub_id);
  }
  if (gone.length) {
    await db
      .prepare(`DELETE FROM push_subscriptions WHERE id IN (${gone.map(() => '?').join(',')})`)
      .bind(...gone)
      .run()
      .catch(() => undefined);
  }
}

async function resolveIceServers(env: Bindings, webFetch: WebFetch): Promise<IceServerEntry[]> {
  if (env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed as IceServerEntry[];
    } catch {
      // Fall through to defaults/Cloudflare TURN.
    }
  }
  if (env.TURN_KEY_ID && env.TURN_API_TOKEN) {
    try {
      const res = await webFetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.TURN_API_TOKEN}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ttl: 3600 }),
        },
      );
      if (res.ok) {
        const data = (await res.json()) as { iceServers?: IceServerEntry | IceServerEntry[] };
        if (Array.isArray(data.iceServers) && data.iceServers.length) return data.iceServers;
        if (data.iceServers && !Array.isArray(data.iceServers)) return [data.iceServers];
      }
    } catch (err) {
      console.error('Could not fetch Cloudflare TURN credentials', err);
    }
  }
  return DEFAULT_ICE_SERVERS;
}

function parseSignalRow(r: SignalRow): CallSignalEvent {
  let payload: unknown = null;
  try {
    payload = JSON.parse(r.payload);
  } catch {
    payload = null;
  }
  return {
    id: r.id,
    callId: r.call_id,
    fromPeer: r.from_peer,
    fromUser: r.from_user,
    ...(r.to_peer ? { toPeer: r.to_peer } : {}),
    kind: r.kind,
    payload,
    createdAt: r.created_at,
  };
}

const encoder = new TextEncoder();
const sse = (event: string, data: unknown) => encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function stateSignature(s: CallSession): string {
  return JSON.stringify([
    s.state,
    s.answeredAt ?? 0,
    s.endedAt ?? 0,
    s.endReason ?? '',
    s.participants.map((p) => [p.peerId, p.state, p.muted, p.video, p.screen]),
  ]);
}

export function callRoutes(
  app: Hono<AppEnv>,
  now: () => number = Date.now,
  sendPush?: SendPush,
  webFetch: WebFetch = (input, init) => fetch(input, init),
) {
  /** ICE server config (STUN + optional Cloudflare Calls TURN credentials). */
  app.get('/calls/ice', async (c) => {
    const iceServers = await resolveIceServers(c.env, webFetch);
    return c.json({ iceServers });
  });

  /** Active and ringing calls across every space the signed-in user belongs to. */
  app.get('/calls/active', async (c) => {
    await pruneStaleCalls(c.env.DB, now());
    const calls = await listActiveCallsForUser(c.env.DB, c.get('user').id);
    return c.json({ calls });
  });

  /** Snapshot of a single call (including ended metadata for call-log card creation). */
  app.get('/calls/:id', async (c) => {
    const callId = c.req.param('id');
    await pruneStaleCalls(c.env.DB, now());
    const session = await getCallSession(c.env.DB, callId);
    if (!session || !(await userHasVaultAccess(c.env.DB, c.get('user').id, session.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    return c.json({ call: session });
  });

  /** Starts a voice or video call in a shared space, or joins an already-live call in that space. */
  app.post('/calls', async (c) => {
    const user = c.get('user');
    const body = await c.req.json<{ vault_id?: unknown; kind?: unknown; peer_id?: unknown }>().catch(() => null);
    const vaultId = typeof body?.vault_id === 'string' ? body.vault_id.trim() : '';
    const kind = body?.kind as CallKind;
    const peerId = validPeerId(body?.peer_id);
    if (!vaultId || !VALID_KINDS.has(kind) || !peerId) {
      return c.json({ error: 'Specify vault_id, kind (voice or video), and peer_id' }, 400);
    }
    if (!(await userHasVaultAccess(c.env.DB, user.id, vaultId))) {
      return c.json({ error: 'Space not found' }, 404);
    }
    const members = await vaultMemberIds(c.env.DB, vaultId);
    if (members.length < 2) {
      return c.json({ error: 'Calls are available in shared spaces' }, 400);
    }
    const at = now();
    await pruneStaleCalls(c.env.DB, at);

    // If a call is already ringing or active in this space, join it instead of spawning a duplicate.
    const existing = await c.env.DB
      .prepare(`SELECT id, state, created_by FROM calls WHERE vault_id = ? AND state IN ('ringing', 'active') ORDER BY created_at DESC LIMIT 1`)
      .bind(vaultId)
      .first<{ id: string; state: CallSessionState; created_by: string }>();

    if (existing) {
      const answered = existing.state === 'ringing' && existing.created_by !== user.id;
      await c.env.DB.batch([
        c.env.DB
          .prepare(
            `INSERT INTO call_participants (call_id, user_id, peer_id, user_name, user_picture, state, muted, video, screen, joined_at, last_seen)
             VALUES (?, ?, ?, ?, ?, 'joined', 0, ?, 0, ?, ?)
             ON CONFLICT(call_id, peer_id) DO UPDATE SET state = 'joined', video = excluded.video, last_seen = excluded.last_seen`,
          )
          .bind(existing.id, user.id, peerId, user.name, user.picture ?? null, kind === 'video' ? 1 : 0, at, at),
        ...(answered
          ? [c.env.DB.prepare(`UPDATE calls SET state = 'active', answered_at = COALESCE(answered_at, ?) WHERE id = ?`).bind(at, existing.id)]
          : []),
      ]);
      notifyCall(existing.id);
      await wakeUsers(c.env.DB, members);
      const session = await getCallSession(c.env.DB, existing.id);
      return c.json({ call: session });
    }

    const callId = crypto.randomUUID();
    const mode: CallMode = members.length > 2 ? 'group' : 'direct';
    await c.env.DB.batch([
      c.env.DB
        .prepare(
          `INSERT INTO calls (id, vault_id, kind, mode, created_by, state, created_at)
           VALUES (?, ?, ?, ?, ?, 'ringing', ?)`,
        )
        .bind(callId, vaultId, kind, mode, user.id, at),
      c.env.DB
        .prepare(
          `INSERT INTO call_participants (call_id, user_id, peer_id, user_name, user_picture, state, muted, video, screen, joined_at, last_seen)
           VALUES (?, ?, ?, ?, ?, 'joined', 0, ?, 0, ?, ?)`,
        )
        .bind(callId, user.id, peerId, user.name, user.picture ?? null, kind === 'video' ? 1 : 0, at, at),
    ]);
    await wakeUsers(c.env.DB, members);
    const session = (await getCallSession(c.env.DB, callId))!;

    const pushWork = notifyIncomingCallPush(c.env.DB, c.env, user, session, at, sendPush).catch((err) =>
      console.error('Call push failed', err),
    );
    if (sendPush) {
      await pushWork;
    } else {
      try {
        c.executionCtx.waitUntil(pushWork);
      } catch {
        await pushWork;
      }
    }
    return c.json({ call: session }, 201);
  });

  /** Joins a ringing or active call (answers a ringing call when a second user joins). */
  app.post('/calls/:id/join', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown; video?: unknown; muted?: unknown }>().catch(() => null);
    const peerId = validPeerId(body?.peer_id);
    if (!peerId) return c.json({ error: 'Missing peer_id' }, 400);

    const at = now();
    await pruneStaleCalls(c.env.DB, at);
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    if (current.state === 'ended') {
      return c.json({ error: 'Call has ended', call: current }, 409);
    }
    const video = typeof body?.video === 'boolean' ? (body.video ? 1 : 0) : current.kind === 'video' ? 1 : 0;
    const muted = body?.muted === true ? 1 : 0;
    const shouldActivate = current.state === 'ringing' && current.createdBy !== user.id;

    await c.env.DB.batch([
      c.env.DB
        .prepare(
          `INSERT INTO call_participants (call_id, user_id, peer_id, user_name, user_picture, state, muted, video, screen, joined_at, last_seen)
           VALUES (?, ?, ?, ?, ?, 'joined', ?, ?, 0, ?, ?)
           ON CONFLICT(call_id, peer_id) DO UPDATE SET state = 'joined', muted = excluded.muted, video = excluded.video, last_seen = excluded.last_seen`,
        )
        .bind(callId, user.id, peerId, user.name, user.picture ?? null, muted, video, at, at),
      ...(shouldActivate
        ? [c.env.DB.prepare(`UPDATE calls SET state = 'active', answered_at = COALESCE(answered_at, ?) WHERE id = ?`).bind(at, callId)]
        : []),
    ]);
    notifyCall(callId);
    const members = await vaultMemberIds(c.env.DB, current.vaultId);
    await wakeUsers(c.env.DB, members);
    return c.json({ call: await getCallSession(c.env.DB, callId) });
  });

  /** Declines an incoming call. Ends a 1-on-1 ringing call immediately; leaves group calls running. */
  app.post('/calls/:id/decline', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown }>().catch(() => null);
    const peerId = validPeerId(body?.peer_id) ?? `declined-${user.id}`;
    const at = now();
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }
    const endDirect = current.mode === 'direct' && current.state === 'ringing' && current.createdBy !== user.id;
    await c.env.DB.batch([
      c.env.DB
        .prepare(
          `INSERT INTO call_participants (call_id, user_id, peer_id, user_name, user_picture, state, muted, video, screen, joined_at, last_seen)
           VALUES (?, ?, ?, ?, ?, 'declined', 0, 0, 0, ?, ?)
           ON CONFLICT(call_id, peer_id) DO UPDATE SET state = 'declined', last_seen = excluded.last_seen`,
        )
        .bind(callId, user.id, peerId, user.name, user.picture ?? null, at, at),
      ...(endDirect
        ? [c.env.DB.prepare(`UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'declined' WHERE id = ?`).bind(at, callId)]
        : []),
    ]);
    notifyCall(callId);
    const members = await vaultMemberIds(c.env.DB, current.vaultId);
    await wakeUsers(c.env.DB, members);
    return c.json({ call: await getCallSession(c.env.DB, callId) });
  });

  /** Leaves a call. Ends the call if cancelled before answer, if a 1-on-1 party hangs up, or when the last group member leaves. */
  app.post('/calls/:id/leave', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown }>().catch(() => null);
    const peerId = validPeerId(body?.peer_id);
    if (!peerId) return c.json({ error: 'Missing peer_id' }, 400);

    const at = now();
    const current = await getCallSession(c.env.DB, callId);
    if (!current || !(await userHasVaultAccess(c.env.DB, user.id, current.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }

    await c.env.DB.batch([
      c.env.DB
        .prepare(`UPDATE call_participants SET state = 'left', last_seen = ? WHERE call_id = ? AND peer_id = ? AND user_id = ?`)
        .bind(at, callId, peerId, user.id),
      c.env.DB
        .prepare(
          `INSERT INTO call_signals (call_id, from_peer, from_user, to_peer, kind, payload, created_at)
           VALUES (?, ?, ?, NULL, 'bye', '{}', ?)`,
        )
        .bind(callId, peerId, user.id, at),
    ]);

    if (current.state !== 'ended') {
      const remaining = await c.env.DB
        .prepare(`SELECT COUNT(*) AS peers, COUNT(DISTINCT user_id) AS users FROM call_participants WHERE call_id = ? AND state = 'joined'`)
        .bind(callId)
        .first<{ peers: number; users: number }>();
      const peersLeft = remaining?.peers ?? 0;
      const usersLeft = remaining?.users ?? 0;
      let reason: CallEndReason | null = null;
      if (current.state === 'ringing' && peersLeft === 0) reason = 'cancelled';
      else if (current.state === 'active' && (peersLeft === 0 || (current.mode === 'direct' && usersLeft < 2))) reason = 'ended';
      if (reason) {
        await c.env.DB
          .prepare(`UPDATE calls SET state = 'ended', ended_at = ?, end_reason = ? WHERE id = ? AND state != 'ended'`)
          .bind(at, reason, callId)
          .run();
      }
    }

    notifyCall(callId);
    const members = await vaultMemberIds(c.env.DB, current.vaultId);
    await wakeUsers(c.env.DB, members);
    return c.json({ call: await getCallSession(c.env.DB, callId) });
  });

  /** Updates participant media flags (muted, video, screen) and refreshes heartbeat `last_seen`. */
  app.post('/calls/:id/state', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ peer_id?: unknown; muted?: unknown; video?: unknown; screen?: unknown }>().catch(() => null);
    const peerId = validPeerId(body?.peer_id);
    if (!peerId) return c.json({ error: 'Missing peer_id' }, 400);

    const existing = await c.env.DB
      .prepare(`SELECT muted, video, screen, state FROM call_participants WHERE call_id = ? AND peer_id = ? AND user_id = ?`)
      .bind(callId, peerId, user.id)
      .first<{ muted: number; video: number; screen: number; state: ParticipantState }>();
    if (!existing) return c.json({ error: 'Not in call' }, 404);

    const at = now();
    const muted = typeof body?.muted === 'boolean' ? (body.muted ? 1 : 0) : existing.muted;
    const video = typeof body?.video === 'boolean' ? (body.video ? 1 : 0) : existing.video;
    const screen = typeof body?.screen === 'boolean' ? (body.screen ? 1 : 0) : existing.screen;
    const changed = muted !== existing.muted || video !== existing.video || screen !== existing.screen;

    await c.env.DB
      .prepare(`UPDATE call_participants SET muted = ?, video = ?, screen = ?, last_seen = ? WHERE call_id = ? AND peer_id = ? AND user_id = ?`)
      .bind(muted, video, screen, at, callId, peerId, user.id)
      .run();

    if (changed) notifyCall(callId);
    return c.json({ ok: true });
  });

  /** Relays an SDP offer/answer, ICE candidate, or bye message to a peer (or all peers in the call). */
  app.post('/calls/:id/signal', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const body = await c.req.json<{ from_peer?: unknown; to_peer?: unknown; kind?: unknown; payload?: unknown }>().catch(() => null);
    const fromPeer = validPeerId(body?.from_peer);
    const toPeer = body?.to_peer == null ? null : validPeerId(body.to_peer);
    const kind = body?.kind as CallSignalKind;
    if (!fromPeer || !VALID_SIGNALS.has(kind) || (body?.to_peer != null && !toPeer)) {
      return c.json({ error: 'Invalid signal' }, 400);
    }
    const serialized = JSON.stringify(body?.payload ?? null);
    if (serialized.length > MAX_SIGNAL_BYTES) {
      return c.json({ error: 'Signal payload too large' }, 413);
    }

    const joined = await c.env.DB
      .prepare(`SELECT 1 AS ok FROM call_participants WHERE call_id = ? AND peer_id = ? AND user_id = ? AND state = 'joined'`)
      .bind(callId, fromPeer, user.id)
      .first<{ ok: number }>();
    if (!joined) return c.json({ error: 'Not joined in this call' }, 403);

    const at = now();
    const row = await c.env.DB
      .prepare(
        `INSERT INTO call_signals (call_id, from_peer, from_user, to_peer, kind, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .bind(callId, fromPeer, user.id, toPeer, kind, serialized, at)
      .first<{ id: number }>();
    notifyCall(callId);
    return c.json({ id: row?.id ?? 0 }, 201);
  });

  /**
   * Per-call SSE stream: delivers `state` snapshots (call status + participants) and `signal` events directed
   * to `peer` (or broadcast). Cycles every 25s like `/api/sync/events`.
   */
  app.get('/calls/:id/events', async (c) => {
    const user = c.get('user');
    const callId = c.req.param('id');
    const peerId = validPeerId(c.req.query('peer'));
    const afterParam = Number(c.req.query('after') ?? 0);
    const rawTimeout = Number(c.req.query('timeout') ?? SSE_DEFAULT_TIMEOUT_MS);
    if (!peerId) return c.json({ error: 'Missing peer' }, 400);
    if (!Number.isSafeInteger(afterParam) || afterParam < 0) return c.json({ error: 'Invalid cursor' }, 400);
    const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, SSE_MAX_TIMEOUT_MS) : SSE_DEFAULT_TIMEOUT_MS;

    const initial = await getCallSession(c.env.DB, callId);
    if (!initial || !(await userHasVaultAccess(c.env.DB, user.id, initial.vaultId))) {
      return c.json({ error: 'Call not found' }, 404);
    }

    const db = c.env.DB;
    const signal = c.req.raw.signal;
    let cleanup: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        let wake: (() => void) | null = null;
        let pendingWake = false;
        const close = () => {
          if (closed) return;
          closed = true;
          cleanup?.();
          cleanup = null;
          try {
            controller.close();
          } catch {
            // Stream already closed by client disconnect.
          }
        };
        const unsub = subscribeCall(callId, () => {
          const fn = wake;
          wake = null;
          if (fn) fn();
          else pendingWake = true;
        });
        const onAbort = () => {
          const fn = wake;
          wake = null;
          fn?.();
          close();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanup = () => {
          unsub();
          signal.removeEventListener('abort', onAbort);
        };

        const waitStep = (ms: number) =>
          new Promise<boolean>((resolve) => {
            if (closed || signal.aborted) return resolve(false);
            if (pendingWake) {
              pendingWake = false;
              return resolve(true);
            }
            const t = setTimeout(() => {
              wake = null;
              resolve(false);
            }, ms);
            wake = () => {
              clearTimeout(t);
              resolve(true);
            };
          });

        let lastId = afterParam;
        let lastSig = '';

        const flush = async (): Promise<boolean> => {
          await pruneStaleCalls(db, now());
          const session = await getCallSession(db, callId);
          if (!session || closed) return true;
          const sig = stateSignature(session);
          if (sig !== lastSig) {
            lastSig = sig;
            controller.enqueue(sse('state', session));
          }
          const { results: sigs } = await db
            .prepare(
              `SELECT id, call_id, from_peer, from_user, to_peer, kind, payload, created_at
               FROM call_signals
               WHERE call_id = ? AND id > ? AND from_peer != ? AND (to_peer IS NULL OR to_peer = ?)
               ORDER BY id ASC LIMIT 100`,
            )
            .bind(callId, lastId, peerId, peerId)
            .all<SignalRow>();
          for (const r of sigs) {
            lastId = r.id;
            if (!closed) controller.enqueue(sse('signal', parseSignalRow(r)));
          }
          return session.state === 'ended';
        };

        try {
          // Refresh heartbeat on connect if this peer is currently joined.
          await db
            .prepare(`UPDATE call_participants SET last_seen = ? WHERE call_id = ? AND peer_id = ? AND user_id = ? AND state = 'joined'`)
            .bind(now(), callId, peerId, user.id)
            .run()
            .catch(() => undefined);

          if (await flush()) return close();

          const deadline = Date.now() + timeoutMs;
          while (!closed && !signal.aborted) {
            const left = deadline - Date.now();
            if (left <= 0) break;
            await waitStep(Math.min(SSE_POLL_INTERVAL_MS, left));
            if (closed || signal.aborted) break;
            if (await flush()) return close();
          }
          if (!closed && !signal.aborted) {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          }
        } catch (err) {
          console.error('Call event stream error', err);
        } finally {
          close();
        }
      },
      cancel() {
        cleanup?.();
        cleanup = null;
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      },
    });
  });
}
