import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Vault } from '../domain/types';
import {
  isVaultSpaceBlocked,
  registerBlockedSpaceServices,
  resetBlockedSpaceTracker,
  updateSeenHiddenVaults,
} from './FilterPanel';
import {
  getAccountFloorIdx,
  interceptSpacePop,
  resetSpaceHistory,
  syncSpaceHistoryOnCommit,
} from './spaceHistory';

function makeVault(id: string, opts: { hidden?: boolean; owner_id?: string } = {}): Vault {
  return {
    id,
    name: id,
    owner_id: opts.owner_id ?? 'u-demo',
    lock: opts.hidden ? 'pin' : 'none',
    ai_access: 'off',
    created_at: 1,
    pin: null,
    hidden: !!opts.hidden,
  };
}

function makeFakeHistory(initialPath: string) {
  const entries: { path: string; state: unknown }[] = [{ path: initialPath, state: null }];
  let idx = 0;
  const syncWindow = () => {
    const e = entries[idx];
    const u = new URL(e.path, 'http://localhost');
    vi.stubGlobal('window', {
      location: { pathname: u.pathname, search: u.search, hash: u.hash },
      matchMedia: () => ({ matches: true }),
      history: {
        get state() {
          return { idx, usr: entries[idx].state };
        },
        replaceState: (st: { usr?: unknown }, _title: string, url?: string) => {
          entries[idx] = { path: url ?? entries[idx].path, state: st?.usr ?? null };
        },
        go: (delta: number) => {
          idx = Math.max(0, Math.min(entries.length - 1, idx + delta));
        },
      },
    });
  };
  syncWindow();
  return {
    push(path: string, state: unknown = null) {
      entries.splice(idx + 1);
      entries.push({ path, state });
      idx = entries.length - 1;
      syncWindow();
      const u = new URL(path, 'http://localhost');
      syncSpaceHistoryOnCommit({ pathname: u.pathname, search: u.search, hash: u.hash, state, key: `k${idx}` });
    },
    popTo(targetIdx: number) {
      idx = targetIdx;
      syncWindow();
      return interceptSpacePop();
    },
    currentPath: () => entries[idx].path,
    currentIdx: () => idx,
  };
}

describe('FilterPanel hidden-vault history blocking', () => {
  afterEach(() => {
    resetBlockedSpaceTracker();
    resetSpaceHistory();
    vi.unstubAllGlobals();
  });

  it('never blocks a temporary owner_id=local bootstrap placeholder vault after initial sync replaces it', () => {
    const seen = new Set<string>();
    const localBootstrap = [{ id: 'temp-local-uuid', hidden: false, owner_id: 'local' }];
    updateSeenHiddenVaults(seen, localBootstrap);
    expect(seen.size).toBe(0);

    // Initial sync replaces the temporary local vault with the real server vaults.
    const syncedVaults = [{ id: 'notes-u-demo', hidden: false, owner_id: 'u-demo' }];
    updateSeenHiddenVaults(seen, syncedVaults);

    expect(isVaultSpaceBlocked('temp-local-uuid', syncedVaults, new Set(), seen)).toBe(false);
    expect(isVaultSpaceBlocked('notes-u-demo', syncedVaults, new Set(), seen)).toBe(false);
  });

  it('never blocks an ordinary non-hidden vault that is deleted or unshared (so <NotHere> renders normally)', () => {
    const seen = new Set<string>();
    const initial = [
      { id: 'notes-u-demo', hidden: false, owner_id: 'u-demo' },
      { id: 'shared-1', hidden: false, owner_id: 'u-other' },
    ];
    updateSeenHiddenVaults(seen, initial);

    const afterUnshare = [{ id: 'notes-u-demo', hidden: false, owner_id: 'u-demo' }];
    updateSeenHiddenVaults(seen, afterUnshare);

    expect(isVaultSpaceBlocked('shared-1', afterUnshare, new Set(), seen)).toBe(false);
  });

  it('blocks a hidden vault while locked and keeps blocking it if deleted, but allows it while unlocked or un-hidden', () => {
    const seen = new Set<string>();
    const vaults = [
      { id: 'notes-u-demo', hidden: false, owner_id: 'u-demo' },
      { id: 'secret-1', hidden: true, owner_id: 'u-demo' },
    ];
    updateSeenHiddenVaults(seen, vaults);
    expect(seen.has('secret-1')).toBe(true);

    // Unlocked hidden vault: allowed.
    expect(isVaultSpaceBlocked('secret-1', vaults, new Set(), seen)).toBe(false);

    // Locked hidden vault: blocked.
    expect(isVaultSpaceBlocked('secret-1', vaults, new Set(['secret-1']), seen)).toBe(true);

    // Deleted hidden vault (removed from vaults list): still blocked.
    const afterDelete = [{ id: 'notes-u-demo', hidden: false, owner_id: 'u-demo' }];
    updateSeenHiddenVaults(seen, afterDelete);
    expect(isVaultSpaceBlocked('secret-1', afterDelete, new Set(), seen)).toBe(true);

    // If a hidden vault is explicitly un-hidden before removal, it stops being tracked as hidden.
    const seen2 = new Set<string>();
    updateSeenHiddenVaults(seen2, [{ id: 'secret-2', hidden: true, owner_id: 'u-demo' }]);
    expect(seen2.has('secret-2')).toBe(true);
    updateSeenHiddenVaults(seen2, [{ id: 'secret-2', hidden: false, owner_id: 'u-demo' }]);
    expect(seen2.has('secret-2')).toBe(false);
    expect(isVaultSpaceBlocked('secret-2', [], new Set(), seen2)).toBe(false);
  });

  it('keeps store subscription alive across multiple distinct wrapper registrations (useFilterPath pattern)', () => {
    const listeners = new Set<() => void>();
    let state = {
      vaults: [makeVault('temp-local-uuid', { owner_id: 'local', hidden: false })] as Vault[],
      locked: new Set<string>(),
    };
    const latest = () => state;
    const subscribe = (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    };
    const emit = () => {
      for (const l of listeners) l();
    };

    // Simulate two concurrent `useFilterPath()` hooks each passing a fresh `{ accountId, latest, subscribe }` object literal.
    const releaseA = registerBlockedSpaceServices({ accountId: 'u-demo', latest, subscribe });
    const releaseB = registerBlockedSpaceServices({ accountId: 'u-demo', latest, subscribe });
    try {
      expect(listeners.size).toBe(1);

      const fake = makeFakeHistory('/journal');
      resetSpaceHistory();

      // 1. Initial sync arrives after both hooks mounted: replaces local placeholder and adds real hidden vault H1.
      state = {
        vaults: [makeVault('notes-u-demo'), makeVault('hidden-1', { hidden: true })],
        locked: new Set<string>(),
      };
      emit();

      // User opens hidden-1, goes to /vaults/spaces, and deletes hidden-1.
      fake.push('/journal?vault=hidden-1');
      fake.push('/vaults/spaces');
      state = { vaults: [makeVault('notes-u-demo')], locked: new Set<string>() };
      emit();

      // Subscription MUST still be active despite second wrapper registration: deleted hidden-1 is blocked!
      expect(fake.popTo(1)).toBe('blocked');
      expect(fake.currentPath()).toBe('/vaults/spaces');

      // 2. Hidden vault H2 is created, un-hidden, and then deleted: Back onto H2 must NOT be falsely blocked.
      state = {
        vaults: [makeVault('notes-u-demo'), makeVault('hidden-2', { hidden: true })],
        locked: new Set<string>(),
      };
      emit();
      state = {
        vaults: [makeVault('notes-u-demo'), makeVault('hidden-2', { hidden: false })],
        locked: new Set<string>(),
      };
      emit();
      fake.push('/journal?vault=hidden-2');
      fake.push('/vaults/spaces');
      state = { vaults: [makeVault('notes-u-demo')], locked: new Set<string>() };
      emit();

      expect(fake.popTo(3)).toBe('allowed');
      expect(fake.currentPath()).toBe('/journal?vault=hidden-2');

      // Releasing only one consumer keeps the single subscription active.
      releaseA();
      expect(listeners.size).toBe(1);
    } finally {
      releaseA();
      releaseB();
      expect(listeners.size).toBe(0);
    }
  });

  it('preserves deleted hidden-vault memory across same-account Suspense unmount/remount and clears on account switch', () => {
    const fake = makeFakeHistory('/journal');
    resetSpaceHistory();

    const listenersA = new Set<() => void>();
    let stateA = {
      vaults: [makeVault('notes-a', { owner_id: 'u-a' }), makeVault('shared-id', { hidden: true, owner_id: 'u-a' })] as Vault[],
      locked: new Set<string>(),
    };
    const svcA = {
      accountId: 'u-a',
      latest: () => stateA,
      subscribe: (l: () => void) => {
        listenersA.add(l);
        return () => listenersA.delete(l);
      },
    };

    const release1 = registerBlockedSpaceServices({ ...svcA });
    fake.push('/journal?vault=shared-id');
    fake.push('/vaults/spaces');
    // Delete hidden vault `shared-id` in account A.
    stateA = { vaults: [makeVault('notes-a', { owner_id: 'u-a' })], locked: new Set<string>() };
    for (const l of listenersA) l();

    // Simulate lazy-route <Suspense> fallback unmounting the sole `useFilterPath()` consumer (`liveBlockedRefs -> 0`).
    release1();
    expect(listenersA.size).toBe(0);

    // Same account remounts after lazy chunk loads: deleted hidden vault `shared-id` MUST still be blocked!
    const release2 = registerBlockedSpaceServices({ ...svcA });
    try {
      expect(fake.popTo(1)).toBe('blocked');
      expect(fake.currentPath()).toBe('/vaults/spaces');

      // Now simulate a live in-tab account switch to account B where `shared-id` is an ordinary (non-hidden) deleted/missing space.
      const listenersB = new Set<() => void>();
      let stateB = {
        vaults: [makeVault('notes-b', { owner_id: 'u-b' }), makeVault('shared-id', { hidden: false, owner_id: 'u-b' })] as Vault[],
        locked: new Set<string>(),
      };
      const releaseB = registerBlockedSpaceServices({
        accountId: 'u-b',
        latest: () => stateB,
        subscribe: (l: () => void) => {
          listenersB.add(l);
          return () => listenersB.delete(l);
        },
      });
      try {
        // Account switch raised `accountFloorIdx` to the current history index (2).
        expect(getAccountFloorIdx()).toBe(fake.currentIdx());

        // Account B visits `shared-id` (non-hidden), goes to `/vaults/spaces`, and `shared-id` is unshared.
        fake.push('/journal?vault=shared-id');
        fake.push('/vaults/spaces');
        stateB = { vaults: [makeVault('notes-b', { owner_id: 'u-b' })], locked: new Set<string>() };
        for (const l of listenersB) l();

        // Account A's hidden-vault memory MUST NOT leak into Account B: Back onto Account B's non-hidden `shared-id` is allowed!
        expect(fake.popTo(3)).toBe('allowed');
        expect(fake.currentPath()).toBe('/journal?vault=shared-id');
      } finally {
        releaseB();
      }
    } finally {
      release2();
    }
  });
});
