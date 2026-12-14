import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TelegramClient } from '@mtcute/web';
import {
  flushActiveTelegramStorage,
  getTelegramStatus,
  registerTelegramClientReset,
  registerTelegramFlusher,
  setTelegramOn,
  subscribeTelegramStatus,
} from './status';
import { flushTelegramStorage, signedInAs } from './telegramLive';

class FakeBroadcastChannel {
  static channels: FakeBroadcastChannel[] = [];
  private listeners: Array<(e: MessageEvent) => void> = [];
  constructor(public readonly name: string) {
    FakeBroadcastChannel.channels.push(this);
  }
  addEventListener(type: string, fn: (e: MessageEvent) => void) {
    if (type === 'message') this.listeners.push(fn);
  }
  postMessage(data: unknown) {
    for (const peer of FakeBroadcastChannel.channels) {
      if (peer !== this && peer.name === this.name) {
        for (const fn of peer.listeners) fn({ data } as MessageEvent);
      }
    }
  }
}

describe('telegram storage flush & session checks', () => {
  afterEach(() => {
    FakeBroadcastChannel.channels = [];
    vi.unstubAllGlobals();
  });

  it('flushes active telegram storage through the registered flusher', async () => {
    const fn = vi.fn(async () => undefined);
    registerTelegramFlusher(fn);
    await flushActiveTelegramStorage();
    expect(fn).toHaveBeenCalledTimes(1);

    registerTelegramFlusher(async () => {
      throw new Error('idb closed');
    });
    await expect(flushActiveTelegramStorage()).resolves.toBeUndefined();
  });

  it('calls mt.storage.save() inside flushTelegramStorage and signedInAs', async () => {
    const save = vi.fn(async () => undefined);
    const notifyLoggedIn = vi.fn(async () => undefined);
    const fakeMe = { id: 42, displayName: 'Alice', raw: { _: 'user', id: 42 } };
    const client = {
      getMe: vi.fn(async () => fakeMe),
      notifyLoggedIn,
      mt: { storage: { save } },
    } as unknown as TelegramClient;

    const me = await signedInAs(client);
    expect(me).toBe(fakeMe);
    expect(notifyLoggedIn).toHaveBeenCalledWith(fakeMe.raw);
    expect(save).toHaveBeenCalledTimes(1);

    await flushTelegramStorage(client);
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('returns null only for revoked auth errors and rethrows transient or 2FA errors', async () => {
    const makeClient = (err: unknown) =>
      ({
        getMe: vi.fn(async () => {
          throw err;
        }),
        notifyLoggedIn: vi.fn(),
        mt: { storage: { save: vi.fn(async () => undefined) } },
      }) as unknown as TelegramClient;

    await expect(signedInAs(makeClient({ text: 'AUTH_KEY_UNREGISTERED' }))).resolves.toBeNull();
    await expect(signedInAs(makeClient({ text: 'SESSION_REVOKED' }))).resolves.toBeNull();
    await expect(signedInAs(makeClient({ text: 'USER_DEACTIVATED' }))).resolves.toBeNull();

    // SESSION_PASSWORD_NEEDED and network errors must NOT be treated as a revoked session.
    await expect(signedInAs(makeClient({ text: 'SESSION_PASSWORD_NEEDED' }))).rejects.toEqual({ text: 'SESSION_PASSWORD_NEEDED' });
    await expect(signedInAs(makeClient(new Error('network down')))).rejects.toThrow('network down');
  });

  it('deduplicates status transitions, preserves connected state, and resets clients on sign-out', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });

    const resetSpy = vi.fn();
    registerTelegramClientReset(resetSpy);
    const listener = vi.fn();
    const unsub = subscribeTelegramStatus(listener);

    setTelegramOn('acct-1', true, { kind: 'on', name: 'Alice' });
    expect(getTelegramStatus('acct-1')).toEqual({ kind: 'on', name: 'Alice' });
    expect(listener).toHaveBeenCalledTimes(1);

    // Calling setTelegramOn(true) again while already 'on' does not flash 'starting' or re-notify.
    setTelegramOn('acct-1', true);
    expect(getTelegramStatus('acct-1')).toEqual({ kind: 'on', name: 'Alice' });
    expect(listener).toHaveBeenCalledTimes(1);

    // Passing explicit 'problem' status on revocation sets it in one transition and resets client.
    setTelegramOn('acct-1', false, { kind: 'problem', message: 'Revoked' });
    expect(getTelegramStatus('acct-1')).toEqual({ kind: 'problem', message: 'Revoked' });
    expect(resetSpy).toHaveBeenCalledWith('acct-1');
    expect(listener).toHaveBeenCalledTimes(2);

    unsub();
  });

  it('syncs status across BroadcastChannel peers and ignores stale off replies when on', async () => {
    const store = new Map<string, string>([['telegram:acct-bc', '1']]);
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

    // Dynamically import fresh module instance so `channel` binds to FakeBroadcastChannel.
    vi.resetModules();
    const fresh = await import('./status');
    const peer = new FakeBroadcastChannel('notes-telegram-status');
    const received: unknown[] = [];
    peer.addEventListener('message', (e) => received.push(e.data));

    const resetSpy = vi.fn();
    fresh.registerTelegramClientReset(resetSpy);

    fresh.setStatus('acct-bc', { kind: 'on', name: 'Bob' });
    expect(received).toEqual([{ type: 'status', accountId: 'acct-bc', status: { kind: 'on', name: 'Bob' } }]);

    // Another tab querying receives current 'on' status.
    received.length = 0;
    peer.postMessage({ type: 'query', accountId: 'acct-bc' });
    expect(received).toEqual([{ type: 'status', accountId: 'acct-bc', status: { kind: 'on', name: 'Bob' } }]);

    // Receiving 'off' from another tab triggers client resetter.
    peer.postMessage({ type: 'status', accountId: 'acct-bc', status: { kind: 'off' } });
    expect(resetSpy).toHaveBeenCalledWith('acct-bc');

    // Stale 'off' status does NOT reply to 'query' while localStorage still says Telegram is on.
    received.length = 0;
    peer.postMessage({ type: 'query', accountId: 'acct-bc' });
    expect(received).toEqual([]);
  });
});
