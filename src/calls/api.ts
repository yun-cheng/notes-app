import type { CallKind } from '../domain/calls';
import type { CallSession, CallSignalEvent, CallSignalKind, IceServerEntry } from './protocol';

/** HTTP + SSE client for `/api/calls/*`, scoped to a signed-in account. */

async function callFetch<T>(accountId: string, path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('X-Account', accountId);
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const res = await fetch(`/api${path}`, { credentials: 'same-origin', ...init, headers });
  if (!res.ok) {
    const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    throw new Error(err ?? `Call request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export const fetchIceServers = async (accountId: string): Promise<IceServerEntry[]> =>
  (await callFetch<{ iceServers: IceServerEntry[] }>(accountId, '/calls/ice')).iceServers;

export const fetchActiveCalls = async (accountId: string): Promise<CallSession[]> =>
  (await callFetch<{ calls: CallSession[] }>(accountId, '/calls/active')).calls;

export const fetchCallSession = async (accountId: string, callId: string): Promise<CallSession> =>
  (await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}`)).call;

export const startCallSession = async (
  accountId: string,
  vaultId: string,
  kind: CallKind,
  peerId: string,
): Promise<CallSession> =>
  (
    await callFetch<{ call: CallSession }>(accountId, '/calls', {
      method: 'POST',
      body: JSON.stringify({ vault_id: vaultId, kind, peer_id: peerId }),
    })
  ).call;

export const joinCallSession = async (
  accountId: string,
  callId: string,
  peerId: string,
  opts: { video?: boolean; muted?: boolean } = {},
): Promise<CallSession> =>
  (
    await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/join`, {
      method: 'POST',
      body: JSON.stringify({ peer_id: peerId, ...opts }),
    })
  ).call;

export const declineCallSession = async (
  accountId: string,
  callId: string,
  peerId: string,
): Promise<CallSession> =>
  (
    await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/decline`, {
      method: 'POST',
      body: JSON.stringify({ peer_id: peerId }),
    })
  ).call;

export const leaveCallSession = async (
  accountId: string,
  callId: string,
  peerId: string,
  keepalive = false,
): Promise<CallSession | null> => {
  if (keepalive) {
    void fetch(`/api/calls/${encodeURIComponent(callId)}/leave`, {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'X-Account': accountId, 'content-type': 'application/json' },
      body: JSON.stringify({ peer_id: peerId }),
    }).catch(() => undefined);
    return null;
  }
  return (
    await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/leave`, {
      method: 'POST',
      body: JSON.stringify({ peer_id: peerId }),
    })
  ).call;
};

export const updateCallMediaState = async (
  accountId: string,
  callId: string,
  peerId: string,
  patch: { muted?: boolean; video?: boolean; screen?: boolean },
): Promise<void> => {
  await callFetch(accountId, `/calls/${encodeURIComponent(callId)}/state`, {
    method: 'POST',
    body: JSON.stringify({ peer_id: peerId, ...patch }),
  });
};

export const postCallSignal = async (
  accountId: string,
  callId: string,
  signal: { fromPeer: string; toPeer?: string; kind: CallSignalKind; payload: unknown },
): Promise<number> =>
  (
    await callFetch<{ id: number }>(accountId, `/calls/${encodeURIComponent(callId)}/signal`, {
      method: 'POST',
      body: JSON.stringify({
        from_peer: signal.fromPeer,
        ...(signal.toPeer ? { to_peer: signal.toPeer } : {}),
        kind: signal.kind,
        payload: signal.payload,
      }),
    })
  ).id;

/**
 * Reconnecting SSE stream for one active call (`/api/calls/:id/events`).
 * Automatically resumes from the last received signal ID across 25s Worker cycles.
 */
export class CallEventStream {
  private source: EventSource | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private lastSignalId = 0;
  private backoffMs = 500;

  constructor(
    private accountId: string,
    private callId: string,
    private peerId: string,
    private onState: (session: CallSession) => void,
    private onSignal: (signal: CallSignalEvent) => void,
  ) {}

  start(): () => void {
    this.stopped = false;
    this.connect();
    return () => this.stop();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.source) {
      this.source.close();
      this.source = null;
    }
  }

  private connect(): void {
    if (this.stopped || typeof EventSource === 'undefined') return;
    const params = new URLSearchParams({
      account: this.accountId,
      peer: this.peerId,
      after: String(this.lastSignalId),
    });
    const es = new EventSource(`/api/calls/${encodeURIComponent(this.callId)}/events?${params.toString()}`, {
      withCredentials: true,
    });
    this.source = es;
    let sawEvent = false;

    es.addEventListener('state', (ev) => {
      sawEvent = true;
      this.backoffMs = 500;
      try {
        const session = JSON.parse((ev as MessageEvent<string>).data) as CallSession;
        this.onState(session);
        if (session.state === 'ended') this.stop();
      } catch {
        // Ignore malformed event.
      }
    });

    es.addEventListener('signal', (ev) => {
      sawEvent = true;
      this.backoffMs = 500;
      try {
        const sig = JSON.parse((ev as MessageEvent<string>).data) as CallSignalEvent;
        if (sig.id > this.lastSignalId) this.lastSignalId = sig.id;
        this.onSignal(sig);
      } catch {
        // Ignore malformed signal.
      }
    });

    es.onerror = () => {
      if (this.source === es) this.source = null;
      es.close();
      if (this.stopped) return;
      const delay = sawEvent ? 120 : this.backoffMs;
      if (!sawEvent) this.backoffMs = Math.min(this.backoffMs * 2, 5000);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.connect();
      }, delay);
    };
  }
}
