import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BEFORE_LOCK_EVENT, isDefaultVault, lockedVaultIds, sortVaults, suppressWindowBlur, unreadVaultIds, VaultLocks } from './locks';
import { hashPin } from './pin';
import type { Vault } from './types';

const make = (id: string, over: Partial<Vault> = {}): Vault => ({ id, name: id, owner_id: 'u', lock: 'none', ai_access: 'off', created_at: 1, pin: null, hidden: false, ...over });
const privateVault = async (id: string, pin: string) => make(id, { lock: 'pin', pin: await hashPin(pin) });

describe('VaultLocks', () => {
  let now = 1000;
  const locks = () => new VaultLocks(() => now, 60_000);
  beforeEach(() => {
    now = 1000;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => vi.useRealTimers());

  it('opens with the right PIN only', async () => {
    const l = locks();
    const v = await privateVault('a', '1234');
    expect(await l.tryUnlock(v, '9999')).toBe('wrong');
    expect(l.getOpen().has('a')).toBe(false);
    expect(await l.tryUnlock(v, '1234')).toBe('ok');
    expect(l.getOpen().has('a')).toBe(true);
  });
  it('slows down repeated wrong guesses', async () => {
    const l = locks();
    const v = await privateVault('a', '1234');
    for (let i = 0; i < 5; i++) expect(await l.tryUnlock(v, '0000')).toBe('wrong');
    expect(await l.tryUnlock(v, '1234')).toBe('throttled');
    now += 31_000;
    expect(await l.tryUnlock(v, '1234')).toBe('ok');
  });
  it('locks after being idle, and activity postpones it', async () => {
    const l = locks();
    await l.tryUnlock(await privateVault('a', '1234'), '1234');
    vi.advanceTimersByTime(50_000);
    l.touch();
    vi.advanceTimersByTime(50_000);
    expect(l.getOpen().has('a')).toBe(true);
    vi.advanceTimersByTime(11_000);
    expect(l.getOpen().has('a')).toBe(false);
  });

  it('locks after the idle time set, or only on leaving the app', async () => {
    const l = locks();
    await l.tryUnlock(await privateVault('a', '1234'), '1234');
    l.setAutoLock(10_000);
    vi.advanceTimersByTime(11_000);
    expect(l.getOpen().has('a')).toBe(false);
    await l.tryUnlock(await privateVault('a', '1234'), '1234');
    l.setAutoLock(null);
    vi.advanceTimersByTime(60 * 60_000);
    expect(l.getOpen().has('a')).toBe(true);
  });
  it('finds hidden vaults by PIN without naming them', async () => {
    const l = locks();
    const [a, b] = await Promise.all([privateVault('a', '1111'), privateVault('b', '2222')]);
    expect(await l.tryUnlockAny([a, b], '3333')).toBe('wrong');
    expect(await l.tryUnlockAny([a, b], '2222')).toBe('ok');
    expect([...l.getOpen()]).toEqual(['b']);
  });
  it('notifies on change and locks one or all', async () => {
    const l = locks();
    const seen = vi.fn();
    l.subscribe(seen);
    l.unlockVerified('a');
    l.unlockVerified('b');
    l.lock('a');
    expect([...l.getOpen()]).toEqual(['b']);
    l.lockAll();
    expect(l.getOpen().size).toBe(0);
    expect(seen).toHaveBeenCalledTimes(4);
  });

  it('lockExcept keeps only the named vault open and forgets the rest', () => {
    const forgotten: string[] = [];
    const l = new VaultLocks(() => now, 60_000, {
      unlock: async () => true,
      unlockStored: async () => true,
      forget: (id) => forgotten.push(id),
      forgetAll: () => forgotten.push('*'),
    });
    l.unlockVerified('a');
    l.unlockVerified('b');
    l.unlockVerified('c');
    l.lockExcept('b');
    expect([...l.getOpen()]).toEqual(['b']);
    expect(forgotten.sort()).toEqual(['a', 'c']);
    l.lockExcept(null);
    expect(l.getOpen().size).toBe(0);
    expect(forgotten.at(-1)).toBe('*');
  });

  it('locks on window blur only when lockOnBlur is enabled and not suppressed', async () => {
    const winListeners = new Map<string, Set<EventListener>>();
    const docListeners = new Map<string, Set<EventListener>>();
    let hasFocus = false;
    const origWindow = globalThis.window;
    const origDocument = globalThis.document;
    const origInput = globalThis.HTMLInputElement;

    class FakeInput {
      type = 'file';
    }
    const stubWin = {
      addEventListener: (type: string, fn: EventListener) => {
        const s = winListeners.get(type) ?? new Set();
        s.add(fn);
        winListeners.set(type, s);
      },
      removeEventListener: (type: string, fn: EventListener) => winListeners.get(type)?.delete(fn),
    };
    const stubDoc = {
      visibilityState: 'visible',
      hasFocus: () => hasFocus,
      addEventListener: (type: string, fn: EventListener) => {
        const s = docListeners.get(type) ?? new Set();
        s.add(fn);
        docListeners.set(type, s);
      },
      removeEventListener: (type: string, fn: EventListener) => docListeners.get(type)?.delete(fn),
    };
    vi.stubGlobal('window', stubWin);
    vi.stubGlobal('document', stubDoc);
    vi.stubGlobal('HTMLInputElement', FakeInput);

    const fireWin = (type: string) => winListeners.get(type)?.forEach((fn) => fn({} as Event));
    const fireDoc = (type: string, event: unknown = {}) => docListeners.get(type)?.forEach((fn) => fn(event as Event));

    try {
      const l = new VaultLocks(() => now, null);
      const stop = l.start();
      l.unlockVerified('a');

      // Disabled by default: blur does not lock.
      fireWin('blur');
      expect(l.getOpen().has('a')).toBe(true);

      // Enabled: blur when document still has focus (e.g. iframe) does not lock.
      l.setLockOnBlur(true);
      hasFocus = true;
      fireWin('blur');
      expect(l.getOpen().has('a')).toBe(true);

      // Enabled + window actually lost focus: locks immediately.
      hasFocus = false;
      fireWin('blur');
      expect(l.getOpen().has('a')).toBe(false);

      // Suppressed during WebAuthn prompt: blur does not lock until prompt ends.
      l.unlockVerified('a');
      await suppressWindowBlur(async () => {
        fireWin('blur');
        expect(l.getOpen().has('a')).toBe(true);
      });
      fireWin('blur');
      expect(l.getOpen().has('a')).toBe(false);

      // File picker click suppresses blur until focus returns.
      l.unlockVerified('a');
      fireDoc('click', { target: new FakeInput() });
      fireWin('blur');
      expect(l.getOpen().has('a')).toBe(true);
      fireWin('focus');
      fireWin('blur');
      expect(l.getOpen().has('a')).toBe(false);

      stop();
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.stubGlobal('document', origDocument);
      vi.stubGlobal('HTMLInputElement', origInput);
    }
  });
  it('dispatches BEFORE_LOCK_EVENT synchronously before forgetting vault keys', async () => {
    const origWindow = globalThis.window;
    const events: string[] = [];
    const target = new EventTarget();
    target.addEventListener(BEFORE_LOCK_EVENT, () => events.push('before-lock'));
    vi.stubGlobal('window', target);
    try {
      const l = new VaultLocks(() => now, 60_000, {
        unlock: async () => true,
        unlockStored: async () => true,
        forget: (id) => events.push(`forget:${id}`),
        forgetAll: () => events.push('forgetAll'),
      });
      l.unlockVerified('a');
      l.unlockVerified('b');
      l.lock('a');
      expect(events).toEqual(['before-lock', 'forget:a']);

      events.length = 0;
      l.unlockVerified('a');
      l.lockExcept('a');
      expect(events).toEqual(['before-lock', 'forget:b']);
      expect([...l.getOpen()]).toEqual(['a']);

      // Passing an unopened vault ID to lockExcept must lock open vaults without unlocking keepId.
      events.length = 0;
      l.lockExcept('never-unlocked');
      expect(events).toEqual(['before-lock', 'forget:a']);
      expect([...l.getOpen()]).toEqual([]);

      events.length = 0;
      l.unlockVerified('a');
      l.lockAll();
      expect(events).toEqual(['before-lock', 'forgetAll']);
    } finally {
      vi.stubGlobal('window', origWindow);
    }
  });
});

describe('vault helpers', () => {
  it('counts only private, unopened vaults as locked', async () => {
    const open = make('open');
    const locked = await privateVault('l', '1234');
    const unlocked = await privateVault('u', '1234');
    expect([...lockedVaultIds([open, locked, unlocked], new Set(['u']))]).toEqual(['l']);
  });
  it('counts a vault as unread while it is locked, holds a card that can\'t be opened, or is encrypted with no key here', () => {
    const vaults = [make('plain'), make('sealedCards'), make('noKey', { encryption: { version: 1 } as Vault['encryption'] }), make('keyed', { encryption: { version: 1 } as Vault['encryption'] })];
    const cards = [{ vaultId: 'plain' }, { vaultId: 'sealedCards', sealed: true }];
    const unread = unreadVaultIds(new Set(['locked']), vaults, cards, (c) => (c as { sealed?: boolean }).sealed === true, (id) => id === 'keyed');
    expect([...unread].sort()).toEqual(['locked', 'noKey', 'sealedCards']);
  });
  it('lists the oldest vault first', () => {
    const list = [make('b', { created_at: 5 }), make('a', { created_at: 1 })];
    expect(sortVaults(list).map((v) => v.id)).toEqual(['a', 'b']);
  });
  it('recognises the default vault', () => {
    expect(isDefaultVault(make('vault-u'))).toBe(true);
    expect(isDefaultVault(make('other'))).toBe(false);
  });
});
