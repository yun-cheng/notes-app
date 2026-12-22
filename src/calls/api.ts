import type { CallKind } from '../domain/calls';
import type {
  CallSession,
  CallSignalEvent,
  CallSignalKind,
  CallSummaryResponse,
  CallTranscribeResponse,
  CallTranslateResponse,
  IceServerEntry,
  PublicCallSession,
} from './protocol';

/** HTTP + SSE client for `/api/calls/*` (signed-in) and `/api/public/calls/:token/*` (guest invite links). */

export function callInviteUrl(token: string): string {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/call/${encodeURIComponent(token)}`;
}

export class CallHttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'CallHttpError';
  }
}

export function isFatalCallStatus(err: unknown): boolean {
  return err instanceof CallHttpError && (err.status === 401 || err.status === 403 || err.status === 404 || err.status === 410);
}

async function callFetch<T>(accountId: string, path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('X-Account', accountId);
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const res = await fetch(`/api${path}`, { credentials: 'same-origin', ...init, headers });
  if (!res.ok) {
    const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    throw new CallHttpError(res.status, err ?? `Call request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

async function publicCallFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  const res = await fetch(`/api${path}`, { ...init, headers });
  if (!res.ok) {
    const err = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    throw new CallHttpError(res.status, err ?? `Call request failed (${res.status})`);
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
  opts:
    | boolean
    | { invite?: boolean; dropIn?: boolean; roomName?: string; waitingRoom?: boolean; locked?: boolean; muted?: boolean } = false,
): Promise<CallSession> => {
  const o = typeof opts === 'boolean' ? { invite: opts } : opts;
  return (
    await callFetch<{ call: CallSession }>(accountId, '/calls', {
      method: 'POST',
      body: JSON.stringify({
        vault_id: vaultId,
        kind,
        peer_id: peerId,
        ...(o.invite ? { invite: true } : {}),
        ...(o.dropIn ? { drop_in: true } : {}),
        ...(o.roomName ? { room_name: o.roomName } : {}),
        ...(o.waitingRoom ? { waiting_room: true } : {}),
        ...(o.locked ? { locked: true } : {}),
        ...(o.muted ? { muted: true } : {}),
      }),
    })
  ).call;
};

export const createCallInvite = async (
  accountId: string,
  callId: string,
): Promise<{ inviteToken: string; call: CallSession }> =>
  callFetch<{ inviteToken: string; call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/invite`, {
    method: 'POST',
  });

export const revokeCallInvite = async (accountId: string, callId: string): Promise<CallSession> =>
  (await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/invite`, { method: 'DELETE' })).call;

export const updateCallSettings = async (
  accountId: string,
  callId: string,
  patch: { locked?: boolean; waitingRoom?: boolean },
): Promise<CallSession> =>
  (
    await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/settings`, {
      method: 'PATCH',
      body: JSON.stringify({
        ...(typeof patch.locked === 'boolean' ? { locked: patch.locked } : {}),
        ...(typeof patch.waitingRoom === 'boolean' ? { waiting_room: patch.waitingRoom } : {}),
      }),
    })
  ).call;

export const admitWaitingGuest = async (
  accountId: string,
  callId: string,
  target: { peerId?: string; all?: boolean },
): Promise<CallSession> =>
  (
    await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/admit`, {
      method: 'POST',
      body: JSON.stringify(target.all ? { all: true } : { peer_id: target.peerId }),
    })
  ).call;

export const denyWaitingGuest = async (accountId: string, callId: string, peerId: string): Promise<CallSession> =>
  (
    await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/deny`, {
      method: 'POST',
      body: JSON.stringify({ peer_id: peerId }),
    })
  ).call;

export const muteCallParticipant = async (
  accountId: string,
  callId: string,
  target: { peerId?: string; all?: boolean },
): Promise<CallSession> =>
  (
    await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/mute`, {
      method: 'POST',
      body: JSON.stringify(target.all ? { all: true } : { peer_id: target.peerId }),
    })
  ).call;

export const setCallCoHost = async (
  accountId: string,
  callId: string,
  userId: string,
  coHost: boolean,
): Promise<CallSession> =>
  (
    await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/cohost`, {
      method: 'POST',
      body: JSON.stringify({ user_id: userId, co_host: coHost }),
    })
  ).call;

export const kickCallParticipant = async (
  accountId: string,
  callId: string,
  peerId: string,
): Promise<CallSession> =>
  (
    await callFetch<{ call: CallSession }>(accountId, `/calls/${encodeURIComponent(callId)}/kick`, {
      method: 'POST',
      body: JSON.stringify({ peer_id: peerId }),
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
  patch: { muted?: boolean; deafened?: boolean; video?: boolean; screen?: boolean },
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

function toWsUrl(path: string): string | null {
  if (typeof window === 'undefined' || !window.location?.host) return null;
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${path}`;
}

export const callTranscribeStreamUrl = (accountId: string, callId: string, lang?: string): string | null => {
  const params = new URLSearchParams();
  if (accountId) params.set('account', accountId);
  if (lang) params.set('lang', lang);
  const qs = params.toString() ? `?${params.toString()}` : '';
  return toWsUrl(`/api/calls/${encodeURIComponent(callId)}/transcribe/stream${qs}`);
};

export const publicCallTranscribeStreamUrl = (token: string, peerId: string, lang?: string): string | null => {
  const params = new URLSearchParams({ peer: peerId });
  if (lang) params.set('lang', lang);
  return toWsUrl(`/api/public/calls/${encodeURIComponent(token)}/transcribe/stream?${params.toString()}`);
};

export const transcribeCallChunk = async (
  accountId: string,
  callId: string,
  wav: Uint8Array<ArrayBuffer>,
  lang?: string,
): Promise<CallTranscribeResponse> => {
  const qs = lang ? `?lang=${encodeURIComponent(lang)}` : '';
  const headers: Record<string, string> = { 'content-type': 'audio/wav' };
  if (accountId) headers['x-account'] = accountId;
  const res = await fetch(`/api/calls/${encodeURIComponent(callId)}/transcribe${qs}`, {
    method: 'POST',
    credentials: 'include',
    headers,
    body: wav,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new CallHttpError(res.status, (body as { error?: string }).error || `Request failed (${res.status})`);
  }
  return (await res.json()) as CallTranscribeResponse;
};

export const translateCallCaption = async (
  accountId: string,
  callId: string,
  req: { text: string; to: string; from?: string | null },
): Promise<CallTranslateResponse> =>
  callFetch<CallTranslateResponse>(accountId, `/calls/${encodeURIComponent(callId)}/translate`, {
    method: 'POST',
    body: JSON.stringify({ text: req.text, to: req.to, ...(req.from ? { from: req.from } : {}) }),
  });

export const summarizeCallTranscript = async (
  accountId: string,
  callId: string,
  req: { lines: { speaker: string; text: string }[]; language?: string },
): Promise<CallSummaryResponse> =>
  callFetch<CallSummaryResponse>(accountId, `/calls/${encodeURIComponent(callId)}/summarize`, {
    method: 'POST',
    body: JSON.stringify(req),
  });

// --- Public guest call endpoints (`/api/public/calls/:token/*`) ---

export const fetchPublicCall = async (
  token: string,
): Promise<{ call: PublicCallSession; iceServers: IceServerEntry[] }> =>
  publicCallFetch<{ call: PublicCallSession; iceServers: IceServerEntry[] }>(`/public/calls/${encodeURIComponent(token)}`);

export const joinPublicCall = async (
  token: string,
  name: string,
  peerId: string,
  opts: { video?: boolean; muted?: boolean } = {},
): Promise<PublicCallSession> =>
  (
    await publicCallFetch<{ call: PublicCallSession }>(`/public/calls/${encodeURIComponent(token)}/join`, {
      method: 'POST',
      body: JSON.stringify({ name, peer_id: peerId, ...opts }),
    })
  ).call;

export const leavePublicCall = async (
  token: string,
  peerId: string,
  keepalive = false,
): Promise<PublicCallSession | null> => {
  if (keepalive) {
    void fetch(`/api/public/calls/${encodeURIComponent(token)}/leave`, {
      method: 'POST',
      keepalive: true,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peer_id: peerId }),
    }).catch(() => undefined);
    return null;
  }
  return (
    await publicCallFetch<{ call: PublicCallSession }>(`/public/calls/${encodeURIComponent(token)}/leave`, {
      method: 'POST',
      body: JSON.stringify({ peer_id: peerId }),
    })
  ).call;
};

export const updatePublicCallState = async (
  token: string,
  peerId: string,
  patch: { muted?: boolean; deafened?: boolean; video?: boolean; screen?: boolean },
): Promise<void> => {
  await publicCallFetch(`/public/calls/${encodeURIComponent(token)}/state`, {
    method: 'POST',
    body: JSON.stringify({ peer_id: peerId, ...patch }),
  });
};

export const postPublicCallSignal = async (
  token: string,
  signal: { fromPeer: string; toPeer?: string; kind: CallSignalKind; payload: unknown },
): Promise<number> =>
  (
    await publicCallFetch<{ id: number }>(`/public/calls/${encodeURIComponent(token)}/signal`, {
      method: 'POST',
      body: JSON.stringify({
        from_peer: signal.fromPeer,
        ...(signal.toPeer ? { to_peer: signal.toPeer } : {}),
        kind: signal.kind,
        payload: signal.payload,
      }),
    })
  ).id;

export const transcribePublicCallChunk = async (
  token: string,
  peerId: string,
  wav: Uint8Array<ArrayBuffer>,
  lang?: string,
): Promise<CallTranscribeResponse> => {
  const params = new URLSearchParams({ peer: peerId });
  if (lang) params.set('lang', lang);
  const res = await fetch(`/api/public/calls/${encodeURIComponent(token)}/transcribe?${params.toString()}`, {
    method: 'POST',
    headers: { 'content-type': 'audio/wav' },
    body: wav,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new CallHttpError(res.status, (body as { error?: string }).error || `Request failed (${res.status})`);
  }
  return (await res.json()) as CallTranscribeResponse;
};

export const translatePublicCallCaption = async (
  token: string,
  peerId: string,
  req: { text: string; to: string; from?: string | null },
): Promise<CallTranslateResponse> =>
  publicCallFetch<CallTranslateResponse>(`/public/calls/${encodeURIComponent(token)}/translate`, {
    method: 'POST',
    body: JSON.stringify({ peer_id: peerId, text: req.text, to: req.to, ...(req.from ? { from: req.from } : {}) }),
  });

/**
 * Reconnecting SSE stream for one active call (supports both authenticated and public guest URLs).
 */
export class CallEventStream<TState extends { state: string } = CallSession> {
  private source: EventSource | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private lastSignalId = 0;
  private backoffMs = 500;

  constructor(
    private buildUrl: (after: number) => string,
    private withCredentials: boolean,
    private onState: (session: TState) => void,
    private onSignal: (signal: CallSignalEvent) => void,
  ) {}

  static forMember(
    accountId: string,
    callId: string,
    peerId: string,
    onState: (session: CallSession) => void,
    onSignal: (signal: CallSignalEvent) => void,
  ): CallEventStream<CallSession> {
    return new CallEventStream<CallSession>(
      (after) => {
        const params = new URLSearchParams({ account: accountId, peer: peerId, after: String(after) });
        return `/api/calls/${encodeURIComponent(callId)}/events?${params.toString()}`;
      },
      true,
      onState,
      onSignal,
    );
  }

  static forGuest(
    token: string,
    peerId: string,
    onState: (session: PublicCallSession) => void,
    onSignal: (signal: CallSignalEvent) => void,
  ): CallEventStream<PublicCallSession> {
    return new CallEventStream<PublicCallSession>(
      (after) => {
        const params = new URLSearchParams({ peer: peerId, after: String(after) });
        return `/api/public/calls/${encodeURIComponent(token)}/events?${params.toString()}`;
      },
      false,
      onState,
      onSignal,
    );
  }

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

  /** Immediately cycles the SSE socket after a Wi-Fi / cellular network handoff so events don't stall on a dead socket. */
  reconnectNow(): void {
    if (this.stopped) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.source) {
      this.source.close();
      this.source = null;
    }
    this.backoffMs = 500;
    this.connect();
  }

  private connect(): void {
    if (this.stopped || typeof EventSource === 'undefined') return;
    const es = new EventSource(this.buildUrl(this.lastSignalId), { withCredentials: this.withCredentials });
    this.source = es;
    let gotDone = false;

    es.addEventListener('state', (ev) => {
      if (this.stopped || this.source !== es) return;
      try {
        const session = JSON.parse((ev as MessageEvent<string>).data) as TState;
        this.onState(session);
        if (session.state === 'ended') this.stop();
      } catch {
        // Ignore malformed event.
      }
    });

    es.addEventListener('signal', (ev) => {
      if (this.stopped || this.source !== es) return;
      try {
        const sig = JSON.parse((ev as MessageEvent<string>).data) as CallSignalEvent;
        if (sig.id <= this.lastSignalId) return;
        this.lastSignalId = sig.id;
        this.onSignal(sig);
      } catch {
        // Ignore malformed signal.
      }
    });

    es.addEventListener('done', () => {
      if (this.stopped || this.source !== es) return;
      gotDone = true;
      this.backoffMs = 500;
    });

    es.onerror = () => {
      es.close();
      // Ignore stale error callbacks from an EventSource already replaced by reconnectNow() or stop().
      if (this.source !== es) return;
      this.source = null;
      if (this.stopped) return;
      const delay = gotDone ? 120 : this.backoffMs;
      if (!gotDone) this.backoffMs = Math.min(this.backoffMs * 2, 5000);
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.connect();
      }, delay);
    };
  }
}
