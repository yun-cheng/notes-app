import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Location, NavigateFunction } from 'react-router';
import {
  getActiveSpaceHistory,
  inferSpaceIdFromLocation,
  interceptSpacePop,
  resetSpaceHistory,
  setBlockedSpaceChecker,
  SPACE_EPOCH_KEY,
  SPACE_ID_KEY,
  SPACE_ROOT_IDX_KEY,
  SPACE_ROOT_KEY,
  switchToSpace,
  syncSpaceHistoryOnCommit,
  syncSpaceHistoryOnPop,
} from './spaceHistory';

interface FakeEntry {
  url: string;
  state: { idx: number; key: string; usr: Record<string, unknown> | null };
}

function createFakeHistory(initialUrl: string, initialUsr: Record<string, unknown> | null = null) {
  const entries: FakeEntry[] = [{ url: initialUrl, state: { idx: 0, key: 'k0', usr: initialUsr } }];
  let cursor = 0;
  let keySeq = 1;

  const currentUrl = () => new URL(entries[cursor].url, 'https://notes.local');

  const loc = (): Location => {
    const u = currentUrl();
    return {
      pathname: u.pathname,
      search: u.search,
      hash: u.hash,
      state: entries[cursor].state.usr,
      key: entries[cursor].state.key,
    };
  };

  const navigate: NavigateFunction = ((to: unknown, opts?: { replace?: boolean; state?: unknown }) => {
    if (typeof to === 'number') {
      cursor = Math.max(0, Math.min(entries.length - 1, cursor + to));
      return;
    }
    const url = String(to);
    const usr = (opts?.state ?? null) as Record<string, unknown> | null;
    if (opts?.replace) {
      entries[cursor] = { url, state: { idx: cursor, key: `k${keySeq++}`, usr } };
    } else {
      entries.splice(cursor + 1);
      cursor = entries.length;
      entries.push({ url, state: { idx: cursor, key: `k${keySeq++}`, usr } });
    }
  }) as NavigateFunction;

  const win = {
    matchMedia: (q: string) => ({ matches: q.includes('860px') }),
    get location() {
      const u = currentUrl();
      return { pathname: u.pathname, search: u.search, hash: u.hash };
    },
    history: {
      get state() {
        return entries[cursor].state;
      },
      replaceState(nextState: FakeEntry['state'], _title: string, url?: string) {
        entries[cursor] = {
          url: url ?? entries[cursor].url,
          state: nextState,
        };
      },
      go(delta: number) {
        cursor = Math.max(0, Math.min(entries.length - 1, cursor + delta));
      },
    },
  };

  return { entries, getCursor: () => cursor, setCursor: (i: number) => (cursor = i), loc, navigate, win };
}

describe('spaceHistory', () => {
  beforeEach(() => {
    setBlockedSpaceChecker(null);
    resetSpaceHistory();
  });

  afterEach(() => {
    setBlockedSpaceChecker(null);
    resetSpaceHistory();
    vi.unstubAllGlobals();
  });

  it('infers owning Space IDs across journal, settings, library layouts, and post overlays while ignoring cross-space views', () => {
    const cardVaults: Record<string, string> = { c1: 'v-ptt' };
    const getCardVault = (id: string) => cardVaults[id];

    expect(inferSpaceIdFromLocation({ pathname: '/journal', search: '?vault=v-ptt', state: null }, getCardVault)).toBe('v-ptt');
    expect(inferSpaceIdFromLocation({ pathname: '/vault/v-ptt/algorithm', search: '', state: null }, getCardVault)).toBe('v-ptt');
    expect(inferSpaceIdFromLocation({ pathname: '/photos', search: '?vault=v-cam', state: null }, getCardVault)).toBe('v-cam');
    expect(inferSpaceIdFromLocation({ pathname: '/journal/c1', search: '', state: null }, getCardVault)).toBe('v-ptt');
    expect(inferSpaceIdFromLocation({ pathname: '/journal', search: '?feeds=1', state: null }, getCardVault)).toBeNull();
    expect(inferSpaceIdFromLocation({ pathname: '/photos', search: '?vault=v-cam&across=1', state: null }, getCardVault)).toBeNull();
    expect(inferSpaceIdFromLocation({ pathname: '/journal', search: '', state: null }, getCardVault)).toBeNull();
    expect(inferSpaceIdFromLocation({ pathname: '/settings/feeds', search: '', state: null }, getCardVault)).toBeNull();
  });

  it('unwinds Space A sub-pages on desktop switch to Space B and blocks stale Forward jumps back into Space A', () => {
    const fake = createFakeHistory('/journal?vault=spaceA');
    vi.stubGlobal('window', fake.win);

    // 1. Open Space A at idx 0, then open Post A1 at idx 1.
    syncSpaceHistoryOnCommit(fake.loc());
    fake.navigate('/journal/postA1', {
      state: { background: { pathname: '/journal', search: '?vault=spaceA', hash: '', state: null, key: 'k0' } },
    });
    syncSpaceHistoryOnCommit(fake.loc());
    expect(fake.getCursor()).toBe(1);
    expect(getActiveSpaceHistory().spaceId).toBe('spaceA');
    expect(getActiveSpaceHistory().rootIdx).toBe(0);

    // 2. Switch to Space B via sidebar while inside Post A1 -> unwinds to idx 0, then replaces idx 0 with Space B!
    switchToSpace(fake.navigate, { targetSpaceId: 'spaceB', to: '/journal?vault=spaceB' });
    // `history.go(-1)` moved cursor to 0; popstate invokes `interceptSpacePop`.
    expect(fake.getCursor()).toBe(0);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('pending-switch');
    syncSpaceHistoryOnCommit(fake.loc());

    expect(fake.loc().search).toBe('?vault=spaceB');
    expect(fake.getCursor()).toBe(0);
    expect(getActiveSpaceHistory().spaceId).toBe('spaceB');
    expect(fake.entries[0].state.usr?.[SPACE_ID_KEY]).toBe('spaceB');
    expect(fake.entries[0].state.usr?.[SPACE_ROOT_KEY]).toBe(true);

    // 3. Stale Forward entry at idx 1 (`postA1` from Space A's old epoch) MUST be blocked if user hits browser Forward!
    fake.setCursor(1);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('blocked');
    // Snapped right back to Space B at idx 0!
    expect(fake.getCursor()).toBe(0);
    expect(fake.loc().search).toBe('?vault=spaceB');
  });

  it('places Space B feed underneath a restored Feed Post so browser Back stays inside Space B', () => {
    const fake = createFakeHistory('/journal?vault=spaceA');
    vi.stubGlobal('window', fake.win);
    syncSpaceHistoryOnCommit(fake.loc());

    switchToSpace(fake.navigate, {
      targetSpaceId: 'spaceB',
      to: '/journal/postB1',
      restorePost: { cardId: 'postB1', backgroundPath: '/journal?vault=spaceB&mode=for-you' },
    });
    syncSpaceHistoryOnCommit(fake.loc());

    expect(fake.entries).toHaveLength(2);
    expect(fake.entries[0].url).toBe('/journal?vault=spaceB&mode=for-you');
    expect(fake.entries[1].url).toBe('/journal/postB1');
    expect(fake.entries[0].state.usr?.[SPACE_EPOCH_KEY]).toBe(fake.entries[1].state.usr?.[SPACE_EPOCH_KEY]);

    // Browser Back from restored postB1 lands cleanly on Space B's feed (ALLOWED)!
    fake.setCursor(0);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('allowed');
    expect(fake.loc().search).toBe('?vault=spaceB&mode=for-you');

    // Browser Forward back into postB1 inside Space B is also ALLOWED!
    fake.setCursor(1);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('allowed');
    expect(fake.loc().pathname).toBe('/journal/postB1');
  });

  it('allows mobile Back from a Space root back to SpacesHome (/journal)', () => {
    const fake = createFakeHistory('/journal');
    fake.win.matchMedia = () => ({ matches: false });
    vi.stubGlobal('window', fake.win);

    syncSpaceHistoryOnCommit(fake.loc());
    switchToSpace(fake.navigate, {
      targetSpaceId: 'spaceA',
      to: '/journal?vault=spaceA',
      pushFromMobileHome: true,
    });
    syncSpaceHistoryOnCommit(fake.loc());
    expect(fake.getCursor()).toBe(1);
    expect(getActiveSpaceHistory().spaceId).toBe('spaceA');

    // Mobile Back to SpacesHome (`/journal`) is allowed!
    fake.setCursor(0);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('allowed');
    expect(getActiveSpaceHistory().spaceId).toBeNull();
  });

  it('preserves Space A rootIdx after navigating to /settings and pressing Back, so opening a post afterwards never traps the user', () => {
    const fake = createFakeHistory('/journal?vault=spaceA');
    vi.stubGlobal('window', fake.win);

    // 1. Open Space A at idx 0, then navigate to Global Settings at idx 1.
    syncSpaceHistoryOnCommit(fake.loc());
    expect(getActiveSpaceHistory()).toMatchObject({ spaceId: 'spaceA', rootIdx: 0 });
    fake.navigate('/settings');
    syncSpaceHistoryOnCommit(fake.loc());
    expect(getActiveSpaceHistory().spaceId).toBeNull();

    // 2. Press browser Back to Space A (idx 0) -> resyncs active.spaceId = 'spaceA' & rootIdx = 0.
    fake.setCursor(0);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('allowed');
    syncSpaceHistoryOnPop(fake.loc());
    expect(getActiveSpaceHistory()).toMatchObject({ spaceId: 'spaceA', rootIdx: 0 });

    // 3. Open Post A1 at idx 1 -> rootIdx stays 0, so browser Back cleanly returns to Space A at idx 0!
    fake.navigate('/journal/postA1', {
      state: { background: { pathname: '/journal', search: '?vault=spaceA', hash: '', state: null, key: 'k0' } },
    });
    syncSpaceHistoryOnCommit(fake.loc());
    expect(getActiveSpaceHistory()).toMatchObject({ spaceId: 'spaceA', rootIdx: 0, lastGoodIdx: 1 });

    fake.setCursor(0);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('allowed');
    expect(fake.getCursor()).toBe(0);
    expect(fake.loc().search).toBe('?vault=spaceA');
  });

  it('waits for afterOverlayClose before measuring Space depth so open overlays never double-unwind history', () => {
    const fake = createFakeHistory('/journal?vault=spaceA');
    vi.stubGlobal('window', fake.win);
    syncSpaceHistoryOnCommit(fake.loc());

    // Simulate an open overlay (e.g. CommandPalette) pushing a marked entry at idx 1.
    fake.navigate('/journal?vault=spaceA', { state: { overlay: true } });
    expect(fake.getCursor()).toBe(1);

    let deferredGo: (() => void) | null = null;
    switchToSpace(fake.navigate, {
      targetSpaceId: 'spaceB',
      to: '/journal?vault=spaceB',
      afterOverlayClose: (go) => {
        deferredGo = go;
      },
    });
    // Overlay has not unwound yet -> must NOT have fired history.go(-1) yet!
    expect(fake.getCursor()).toBe(1);

    // Overlay unwinds back to idx 0, then invokes deferredGo -> cleanly replaces idx 0 with Space B!
    fake.setCursor(0);
    deferredGo!();
    syncSpaceHistoryOnCommit(fake.loc());
    expect(fake.getCursor()).toBe(0);
    expect(fake.loc().search).toBe('?vault=spaceB');
    expect(getActiveSpaceHistory()).toMatchObject({ spaceId: 'spaceB', rootIdx: 0 });
  });

  it('does not trap browser Back when opening an EntrySheet or bare /card/:id/history from cross-space views or shared cards', () => {
    const cardVaults: Record<string, string> = { postA1: 'spaceA', sharedB: 'spaceB' };
    const getCardVault = (id: string) => cardVaults[id];
    const fake = createFakeHistory('/journal?feeds=1');
    vi.stubGlobal('window', fake.win);

    // 1. All Feeds (cross-space, active.spaceId = null) -> open EntrySheet for postA1.
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    expect(getActiveSpaceHistory().spaceId).toBeNull();
    fake.navigate('/journal/postA1', {
      state: { background: { pathname: '/journal', search: '?feeds=1', hash: '', state: null, key: 'k0' } },
    });
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    expect(getActiveSpaceHistory().spaceId).toBeNull();

    // Browser Back cleanly returns to All Feeds!
    fake.setCursor(0);
    expect(interceptSpacePop({ getCardVaultId: getCardVault, navigate: fake.navigate })).toBe('allowed');
    expect(fake.getCursor()).toBe(0);

    // 2. From All Feeds, push bare `/card/postA1/history` (no background) -> stays cross-space, Back returns cleanly!
    fake.navigate('/card/postA1/history');
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    expect(getActiveSpaceHistory().spaceId).toBeNull();
    fake.setCursor(0);
    expect(interceptSpacePop({ getCardVaultId: getCardVault, navigate: fake.navigate })).toBe('allowed');
    expect(fake.getCursor()).toBe(0);

    // 3. Inside Space A, open bare `/card/sharedB/history` for a card shared from Space B -> stays in Space A!
    switchToSpace(fake.navigate, { targetSpaceId: 'spaceA', to: '/journal?vault=spaceA' });
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    fake.navigate('/card/sharedB/history');
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    expect(getActiveSpaceHistory()).toMatchObject({ spaceId: 'spaceA', rootIdx: 0, lastGoodIdx: 1 });
    fake.setCursor(0);
    expect(interceptSpacePop({ getCardVaultId: getCardVault, navigate: fake.navigate })).toBe('allowed');
    expect(fake.getCursor()).toBe(0);
  });

  it('preserves rootIdx across page reload (F5) on a Space sub-page via SPACE_ROOT_IDX_KEY so browser Back never traps', () => {
    const fake = createFakeHistory('/journal?vault=spaceA');
    vi.stubGlobal('window', fake.win);

    // 1. Open Space A at idx 0, then Space Settings at idx 1.
    syncSpaceHistoryOnCommit(fake.loc());
    fake.navigate('/vault/spaceA', { state: { fromSpace: true } });
    syncSpaceHistoryOnCommit(fake.loc());
    expect(fake.entries[1].state.usr?.[SPACE_ROOT_IDX_KEY]).toBe(0);
    expect(fake.entries[1].state.usr?.[SPACE_ROOT_KEY]).toBeUndefined();

    // 2. Simulate full page reload on `/vault/spaceA` (in-memory state reset, browser history preserved).
    vi.unstubAllGlobals();
    resetSpaceHistory();
    vi.stubGlobal('window', fake.win);
    syncSpaceHistoryOnCommit(fake.loc());
    expect(getActiveSpaceHistory()).toMatchObject({ spaceId: 'spaceA', rootIdx: 0, lastGoodIdx: 1 });

    // 3. Pressing browser Back to idx 0 (`/journal?vault=spaceA`) is ALLOWED!
    fake.setCursor(0);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('allowed');
    expect(fake.getCursor()).toBe(0);
    expect(fake.loc().search).toBe('?vault=spaceA');
  });

  it('reuses in-flight unwind on rapid double Space switch and cancels stale afterOverlayClose callbacks', () => {
    const fake = createFakeHistory('/journal?vault=spaceA');
    let goCalls = 0;
    const asyncWin = {
      matchMedia: fake.win.matchMedia,
      get location() {
        return fake.win.location;
      },
      history: {
        get state() {
          return fake.win.history.state;
        },
        replaceState: fake.win.history.replaceState,
        go(delta: number) {
          goCalls++;
          // Simulate browser async history.go (cursor stays at 1 until popstate lands).
          void delta;
        },
      },
    };
    vi.stubGlobal('window', asyncWin);

    syncSpaceHistoryOnCommit(fake.loc());
    fake.navigate('/journal/postA1', {
      state: { background: { pathname: '/journal', search: '?vault=spaceA', hash: '', state: null, key: 'k0' } },
    });
    syncSpaceHistoryOnCommit(fake.loc());
    expect(fake.getCursor()).toBe(1);

    // Rapid clicks: Space B then Space C before popstate fires -> only ONE `history.go(-1)` issued, lands on Space C!
    switchToSpace(fake.navigate, { targetSpaceId: 'spaceB', to: '/journal?vault=spaceB' });
    switchToSpace(fake.navigate, { targetSpaceId: 'spaceC', to: '/journal?vault=spaceC' });
    expect(goCalls).toBe(1);

    // Popstate arrives at idx 0 -> applies Space C (never Space B)!
    fake.setCursor(0);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('pending-switch');
    expect(fake.loc().search).toBe('?vault=spaceC');
    expect(getActiveSpaceHistory().spaceId).toBe('spaceC');

    // Stale `afterOverlayClose` callback is cancelled when a newer switch or `resetSpaceHistory` occurs.
    let cancelledB = false;
    let ranB = false;
    switchToSpace(fake.navigate, {
      targetSpaceId: 'spaceB',
      to: '/journal?vault=spaceB',
      afterOverlayClose: (go) => {
        void go;
        return () => {
          cancelledB = true;
        };
      },
    });
    switchToSpace(fake.navigate, {
      targetSpaceId: 'spaceD',
      to: '/journal?vault=spaceD',
      afterOverlayClose: (go) => {
        ranB = true;
        go();
      },
    });
    expect(cancelledB).toBe(true);
    expect(ranB).toBe(true);
    expect(fake.loc().search).toBe('?vault=spaceD');
  });

  it('blocks cross-account Back/Forward after resetSpaceHistory and blocks hidden/locked vaults from Back/Forward', () => {
    const fake = createFakeHistory('/journal?vault=acctA-space');
    vi.stubGlobal('window', fake.win);

    // Account A visits Space A -> Post A1 -> /settings (idx 2).
    syncSpaceHistoryOnCommit(fake.loc());
    fake.navigate('/journal/postA1', {
      state: { background: { pathname: '/journal', search: '?vault=acctA-space', hash: '', state: null, key: 'k0' } },
    });
    syncSpaceHistoryOnCommit(fake.loc());
    fake.navigate('/settings');
    syncSpaceHistoryOnCommit(fake.loc());
    expect(fake.getCursor()).toBe(2);

    // Switch to Account B: resetSpaceHistory raises accountFloorIdx to 2 and bumps minValidEpoch.
    resetSpaceHistory();
    expect(getActiveSpaceHistory()).toMatchObject({ spaceId: null, rootIdx: 2, lastGoodIdx: 2 });

    // Account B presses Back onto Account A's Post A1 (idx 1) -> BLOCKED & snapped back to idx 2!
    fake.setCursor(1);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('blocked');
    expect(fake.getCursor()).toBe(2);

    // Now test hidden/locked vault blocking: Account B opens hiddenSpace (idx 3) then goes to /settings (idx 4).
    fake.navigate('/journal?vault=hiddenSpace');
    syncSpaceHistoryOnCommit(fake.loc());
    fake.navigate('/settings');
    syncSpaceHistoryOnCommit(fake.loc());
    expect(fake.getCursor()).toBe(4);

    // User locks hiddenSpace -> blockedSpaceChecker reports it blocked -> Back to idx 3 is BLOCKED!
    setBlockedSpaceChecker((id) => id === 'hiddenSpace');
    fake.setCursor(3);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('blocked');
    expect(fake.getCursor()).toBe(4);
    expect(fake.loc().pathname).toBe('/settings');
  });

  it('deduplicates rapid double-click Back bounce calls when history.go is asynchronous', () => {
    const fake = createFakeHistory('/journal?vault=spaceA');
    const goDeltas: number[] = [];
    const asyncWin = {
      matchMedia: fake.win.matchMedia,
      get location() {
        return fake.win.location;
      },
      history: {
        get state() {
          return fake.win.history.state;
        },
        replaceState: fake.win.history.replaceState,
        go(delta: number) {
          goDeltas.push(delta);
        },
      },
    };
    vi.stubGlobal('window', asyncWin);

    // History: idx 0 Space A, idx 1 Space A post, idx 2 Space B (rootIdx = 2, lastGoodIdx = 2).
    syncSpaceHistoryOnCommit(fake.loc());
    fake.navigate('/journal/postA1', {
      state: { background: { pathname: '/journal', search: '?vault=spaceA', hash: '', state: null, key: 'k0' } },
    });
    syncSpaceHistoryOnCommit(fake.loc());
    fake.navigate('/journal?vault=spaceB', {
      state: { [SPACE_ID_KEY]: 'spaceB', [SPACE_ROOT_KEY]: true, [SPACE_ROOT_IDX_KEY]: 2 },
    });
    syncSpaceHistoryOnCommit(fake.loc());
    expect(fake.getCursor()).toBe(2);

    // User double-clicks Back before first `history.go(+1)` executes: idx 1 then idx 0.
    fake.setCursor(1);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('blocked');
    fake.setCursor(0);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('blocked');

    // Only ONE `history.go` was issued (no relative bounce storm)!
    expect(goDeltas).toEqual([1]);

    // When the browser settles back at idx 2, bounce guard clears cleanly.
    fake.setCursor(2);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('blocked');
  });

  it('cancels any pending bounceTimer when syncSpaceHistoryOnCommit or switchToSpace advances to a new route', () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeHistory('/journal?vault=spaceA');
      const goDeltas: number[] = [];
      const asyncWin = {
        matchMedia: fake.win.matchMedia,
        get location() {
          return fake.win.location;
        },
        history: {
          get state() {
            return fake.win.history.state;
          },
          replaceState: fake.win.history.replaceState,
          go(delta: number) {
            goDeltas.push(delta);
          },
        },
      };
      vi.stubGlobal('window', asyncWin);

      syncSpaceHistoryOnCommit(fake.loc());
      fake.navigate('/journal?vault=spaceB', {
        state: { [SPACE_ID_KEY]: 'spaceB', [SPACE_ROOT_KEY]: true, [SPACE_ROOT_IDX_KEY]: 1 },
      });
      syncSpaceHistoryOnCommit(fake.loc());

      // Blocked pop to idx 0 arms async bounceTimer.
      fake.setCursor(0);
      expect(interceptSpacePop({ navigate: fake.navigate })).toBe('blocked');
      expect(goDeltas).toEqual([1]);

      // Before bounceTimer fires, user navigates to a new route at idx 2 -> cancels bounceTimer!
      fake.setCursor(1);
      fake.navigate('/journal/postB1', {
        state: { background: { pathname: '/journal', search: '?vault=spaceB', hash: '', state: null, key: 'k1' } },
      });
      syncSpaceHistoryOnCommit(fake.loc());

      vi.advanceTimersByTime(1000);
      // No delayed `history.go` fired to yank user off `/journal/postB1`!
      expect(goDeltas).toEqual([1]);
      expect(fake.loc().pathname).toBe('/journal/postB1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('escapes to /journal instead of bouncing back into a newly-locked hidden vault when active itself is blocked', () => {
    const fake = createFakeHistory('/journal?vault=hiddenH');
    vi.stubGlobal('window', fake.win);

    syncSpaceHistoryOnCommit(fake.loc());
    fake.navigate('/vault/hiddenH');
    syncSpaceHistoryOnCommit(fake.loc());
    expect(fake.getCursor()).toBe(1);
    expect(getActiveSpaceHistory().spaceId).toBe('hiddenH');

    // Hidden vault locks while user is on `/vault/hiddenH`; pressing Back to `/journal?vault=hiddenH` must escape to `/journal`!
    setBlockedSpaceChecker((id) => id === 'hiddenH');
    fake.setCursor(0);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('blocked');
    expect(fake.loc().pathname).toBe('/journal');
    expect(fake.loc().search).toBe('');
    expect(getActiveSpaceHistory().spaceId).toBeNull();
  });

  it('preserves a live blockedSpaceChecker across resetSpaceHistory (so ToastAccountGuard after useFilterPath never disables hidden-vault guards)', () => {
    const fake = createFakeHistory('/journal?vault=hiddenB');
    vi.stubGlobal('window', fake.win);

    let lockedHidden = false;
    setBlockedSpaceChecker((id) => lockedHidden && id === 'hiddenB');
    // Simulate ToastAccountGuard calling resetSpaceHistory() right after useFilterPath registered the live checker.
    resetSpaceHistory();

    syncSpaceHistoryOnCommit(fake.loc());
    fake.navigate('/settings');
    syncSpaceHistoryOnCommit(fake.loc());
    lockedHidden = true;

    fake.setCursor(0);
    expect(interceptSpacePop({ navigate: fake.navigate })).toBe('blocked');
    expect(fake.getCursor()).toBe(1);
    expect(fake.loc().pathname).toBe('/settings');
  });

  it('does not trap browser Back on the first sub-page pushed after an in-tab account switch preserving the current URL', () => {
    const cardVaults: Record<string, string> = { postB1: 'vaultB', tagB1: 'vaultB' };
    const getCardVault = (id: string) => cardVaults[id];

    // Case 1: In-tab switch (`NotHere` -> "Open in Account B") keeps `/journal?vault=vaultB` at idx 1.
    const fake = createFakeHistory('/journal?vault=vaultA');
    vi.stubGlobal('window', fake.win);
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    fake.navigate('/journal?vault=vaultB');
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    expect(fake.getCursor()).toBe(1);

    // Account switch runs `resetSpaceHistory()` without changing `location` (stays on `/journal?vault=vaultB` at idx 1).
    resetSpaceHistory();
    expect(getActiveSpaceHistory()).toMatchObject({ spaceId: null, rootIdx: 1, lastGoodIdx: 1 });

    // Account B opens a post at idx 2 -> `rootIdx` inherits idx 1 so browser Back returns cleanly to `/journal?vault=vaultB`!
    fake.navigate('/journal/postB1', {
      state: { background: { pathname: '/journal', search: '?vault=vaultB', hash: '', state: null, key: 'k1' } },
    });
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    expect(getActiveSpaceHistory()).toMatchObject({ spaceId: 'vaultB', rootIdx: 1, lastGoodIdx: 2 });

    fake.setCursor(1);
    expect(interceptSpacePop({ getCardVaultId: getCardVault, navigate: fake.navigate })).toBe('allowed');
    expect(fake.getCursor()).toBe(1);
    expect(fake.loc().search).toBe('?vault=vaultB');

    // Case 2: In-tab switch on cross-space `/journal` at idx 2 -> immediately pushing bare `/card/tagB1` at idx 3 stays cross-space!
    fake.navigate('/journal');
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    resetSpaceHistory();
    fake.navigate('/card/tagB1');
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    expect(getActiveSpaceHistory().spaceId).toBeNull();
    fake.setCursor(2);
    expect(interceptSpacePop({ getCardVaultId: getCardVault, navigate: fake.navigate })).toBe('allowed');
    expect(fake.getCursor()).toBe(2);

    // Case 3: In-tab switch on an All-Feeds EntrySheet (`/journal/postB1` with `background: /journal?feeds=1`)
    // preserves `background` so pushing bare `/card/postB1/history` stays cross-space and Back returns cleanly!
    fake.navigate('/journal?feeds=1');
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    fake.navigate('/journal/postB1', {
      state: { background: { pathname: '/journal', search: '?feeds=1', hash: '', state: null, key: 'k-feeds' } },
    });
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    const sheetIdx = fake.getCursor();
    resetSpaceHistory();
    fake.navigate('/card/postB1/history');
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    expect(getActiveSpaceHistory().spaceId).toBeNull();
    fake.setCursor(sheetIdx);
    expect(interceptSpacePop({ getCardVaultId: getCardVault, navigate: fake.navigate })).toBe('allowed');
    expect(fake.getCursor()).toBe(sheetIdx);

    // Case 4: Navigating from an All-Feeds EntrySheet (`/journal/postB1`, `background: /journal?feeds=1`) into
    // `/vault/vaultB` must NOT inherit `rootIdx = sheetIdx` (because the EntrySheet is cross-space, not in `vaultB`)!
    fake.navigate('/vault/vaultB');
    syncSpaceHistoryOnCommit(fake.loc(), getCardVault);
    expect(getActiveSpaceHistory()).toMatchObject({ spaceId: 'vaultB', rootIdx: fake.getCursor() });
  });
});
