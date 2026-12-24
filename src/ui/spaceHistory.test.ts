import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Location, NavigateFunction } from 'react-router';
import {
  getActiveSpaceHistory,
  inferSpaceIdFromLocation,
  interceptSpacePop,
  resetSpaceHistory,
  SPACE_EPOCH_KEY,
  SPACE_ID_KEY,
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
    resetSpaceHistory();
  });

  afterEach(() => {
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
});
