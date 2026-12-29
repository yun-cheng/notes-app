import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BEFORE_LOCK_EVENT } from '../domain/locks';

const KEY = 'notes.feedPasses.v1:a';
const keepAll = { spaceOf: () => 'open' };
let stored: Map<string, string>;
let passes: typeof import('./feedPasses');
const times = (id: string) => passes.getFeedPasses('a').get(id)?.times;
/** What's left once the page is opened again: the browser's storage alone. */
const reopen = async () => {
  vi.resetModules();
  passes = await import('./feedPasses');
};

describe('feed posts scrolled past on this device', () => {
  let target: EventTarget;
  beforeEach(async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-30T12:00:00Z') });
    stored = new Map();
    target = new EventTarget();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => stored.get(k) ?? null,
        setItem: (k: string, v: string) => stored.set(k, v),
        removeItem: (k: string) => stored.delete(k),
      },
      addEventListener: target.addEventListener.bind(target),
    });
    await reopen();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('counts up to three, and survives opening the page again', async () => {
    for (let i = 0; i < 5; i++) passes.noteFeedPass('a', 'p', 7, 'open');
    await reopen();
    expect(passes.getFeedPasses('a').get('p')).toMatchObject({ times: 3, comments: 7 });
    expect(passes.getFeedPasses('b').size).toBe(0);
  });

  it('keeps posts of a private space out of the browser storage, whoever counted them', async () => {
    passes.noteFeedPass('a', 'secret', null, null);
    passes.takeServerFeedPasses('a', { secret2: { times: 1, comments: null } }, { spaceOf: () => null });
    expect(times('secret')).toBe(1);
    expect(times('secret2')).toBe(1);
    expect(stored.get(KEY)).not.toContain('secret');
    await reopen();
    expect(passes.getFeedPasses('a').size).toBe(0);
  });

  it('forgets a private space as spaces lock, and keeps the rest', () => {
    passes.noteFeedPass('a', 'secret', null, null);
    passes.noteFeedPass('a', 'open', null, 'open');
    target.dispatchEvent(new Event(BEFORE_LOCK_EVENT));
    expect([...passes.getFeedPasses('a').keys()]).toEqual(['open']);
  });

  it('takes posts out of the browser storage once their space is given a PIN, and still ranks with them', async () => {
    passes.noteFeedPass('a', 'p', null, 'now-private');
    passes.noteFeedPass('a', 'q', null, 'open');
    passes.pruneStoredFeedPasses('a', new Set(['open']));
    expect(times('p')).toBe(1);
    await reopen();
    expect([...passes.getFeedPasses('a').keys()]).toEqual(['q']);
  });

  it('leaves out of the ranking what was read, saved or liked on any device', () => {
    for (const id of ['read', 'saved', 'liked', 'disliked', 'passed']) passes.noteFeedPass('a', id, null, 'open');
    const known = { read: new Set(['read']), saved: new Map([['saved', 1]]), votes: new Map([['liked', 1], ['disliked', -1]] as const) };
    expect([...passes.feedPassesToRank('a', known).keys()]).toEqual(['disliked', 'passed']);
  });

  it('gives a copy that later passes leave alone', async () => {
    const before = passes.getFeedPasses('a');
    passes.noteFeedPass('a', 'p', null, 'open');
    expect(before.size).toBe(0);
  });

  it('takes counts from other devices, and drops what the server no longer has', async () => {
    passes.noteFeedPass('a', 'opened-elsewhere', null, 'open');
    passes.noteFeedPass('a', 'other-space', null, 'open');
    vi.advanceTimersByTime(120_000);
    passes.takeServerFeedPasses('a', { p: { times: 2, comments: 4 } }, { asked: ['opened-elsewhere', 'p'], ...keepAll });
    expect(times('p')).toBe(2);
    expect(times('opened-elsewhere')).toBeUndefined();
    expect(times('other-space')).toBe(1);
    passes.takeServerFeedPasses('a', {}, keepAll);
    expect(passes.getFeedPasses('a').size).toBe(0);
  });

  it('keeps one so new that the server may not have it yet', async () => {
    passes.noteFeedPass('a', 'p', null, 'open');
    passes.noteFeedPass('a', 'p', null, 'open');
    await reopen();
    passes.takeServerFeedPasses('a', { p: { times: 1, comments: null } }, keepAll);
    expect(times('p')).toBe(2);
    vi.advanceTimersByTime(120_000);
    passes.takeServerFeedPasses('a', { p: { times: 1, comments: null } }, keepAll);
    expect(times('p')).toBe(1);
  });

  it('forgets a post once it is opened, and everything on signing out', async () => {
    passes.noteFeedPass('a', 'p', null, 'open');
    passes.noteFeedPass('a', 'q', null, 'open');
    passes.forgetFeedPass('a', 'p');
    expect(times('p')).toBeUndefined();
    passes.clearFeedPasses('a');
    expect(stored.get(KEY)).toBeUndefined();
  });

  it('copes with storage it cannot read', async () => {
    await reopen();
    stored.set(KEY, '{"not":"a list"}');
    expect(passes.getFeedPasses('a').size).toBe(0);
    await reopen();
    stored.set(KEY, '[["ok",1,null,0,"open"],["bad","x"],7,["zero",0,null,0,"open"],["spaceless",1]]');
    expect([...passes.getFeedPasses('a').keys()]).toEqual(['ok']);
  });
});
