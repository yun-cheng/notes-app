import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShortMediaResolveResponse } from '../sync/protocol';

const mockResolveShortMedia = vi.fn();

vi.mock('../sync/http', () => ({
  resolveShortMedia: (...args: unknown[]) => mockResolveShortMedia(...args),
}));

import {
  getCachedShortMedia,
  resetShortMediaCache,
  resolveShortMediaWithCache,
  setCachedShortMedia,
} from './shortMediaStore';

describe('shortMediaStore', () => {
  beforeEach(() => {
    mockResolveShortMedia.mockReset();
    resetShortMediaCache();
  });

  it('deduplicates concurrent auto-load requests and caches resolved results', async () => {
    let resolveFn!: (v: ShortMediaResolveResponse) => void;
    mockResolveShortMedia.mockImplementation(
      () =>
        new Promise<ShortMediaResolveResponse>((r) => {
          resolveFn = r;
        }),
    );

    const p1 = resolveShortMediaWithCache({ url: 'https://lurl.cc/Demo01', candidatePasswords: ['1221'] });
    const p2 = resolveShortMediaWithCache({ url: 'https://lurl.cc/Demo01', candidatePasswords: ['1221'] });
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(1);

    const payload: ShortMediaResolveResponse = {
      status: 'ok',
      url: 'https://lurl.cc/Demo01',
      host: 'lurl.cc',
      images: ['https://img.lurl.cc/uploads/a.jpg'],
      mediaKind: 'image',
    };
    resolveFn(payload);
    expect(await p1).toEqual(payload);
    expect(await p2).toEqual(payload);

    // Subsequent auto-load hits cache with zero extra network requests
    expect(await resolveShortMediaWithCache({ url: 'https://lurl.cc/Demo01' })).toEqual(payload);
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(1);
  });

  it('does not cache transient unreachable failures', () => {
    setCachedShortMedia('https://lurl.cc/Down01', {
      status: 'external_only',
      url: 'https://lurl.cc/Down01',
      host: 'lurl.cc',
      reason: 'unreachable',
    });
    expect(getCachedShortMedia('https://lurl.cc/Down01')).toBeNull();
  });

  it('guards against stale in-flight writes after resetShortMediaCache (account switch / sign-out)', async () => {
    let resolveFn!: (v: ShortMediaResolveResponse) => void;
    mockResolveShortMedia.mockImplementation(
      () =>
        new Promise<ShortMediaResolveResponse>((r) => {
          resolveFn = r;
        }),
    );

    const p = resolveShortMediaWithCache({ url: 'https://lurl.cc/Secret01' });
    // Account signs out / switches while request is in flight
    resetShortMediaCache();

    resolveFn({
      status: 'ok',
      url: 'https://lurl.cc/Secret01',
      host: 'lurl.cc',
      images: ['https://img.lurl.cc/uploads/secret.jpg'],
      unlockedWith: '9999',
    });
    await p;

    // Stale response from previous account must NEVER populate the new session's cache
    expect(getCachedShortMedia('https://lurl.cc/Secret01')).toBeNull();
  });

  it('prevents a slower auto-load from overwriting a newer manual unlock in the cache', async () => {
    let resolveAuto!: (v: ShortMediaResolveResponse) => void;
    let resolveManual!: (v: ShortMediaResolveResponse) => void;
    mockResolveShortMedia
      .mockImplementationOnce(
        () =>
          new Promise<ShortMediaResolveResponse>((r) => {
            resolveAuto = r;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<ShortMediaResolveResponse>((r) => {
            resolveManual = r;
          }),
      );

    const url = 'https://lurl.cc/Race01';
    const autoP = resolveShortMediaWithCache({ url, candidatePasswords: ['1221'] });
    const manualP = resolveShortMediaWithCache({ url, password: 'secret' });

    const unlocked: ShortMediaResolveResponse = {
      status: 'ok',
      url,
      host: 'lurl.cc',
      images: ['https://img.lurl.cc/uploads/unlocked.jpg'],
      unlockedWith: 'secret',
    };
    resolveManual(unlocked);
    expect(await manualP).toEqual(unlocked);
    expect(getCachedShortMedia(url)).toEqual(unlocked);

    // Slower auto-load resolves afterwards with password_required — must NOT overwrite unlocked cache entry!
    resolveAuto({
      status: 'password_required',
      url,
      host: 'lurl.cc',
      passwordProtected: true,
    });
    await autoP;
    expect(getCachedShortMedia(url)).toEqual(unlocked);

    // Direct non-forced downgrade is also refused, whereas forced refresh is allowed.
    setCachedShortMedia(url, { status: 'password_required', url, host: 'lurl.cc', passwordProtected: true });
    expect(getCachedShortMedia(url)).toEqual(unlocked);
    setCachedShortMedia(
      url,
      { status: 'password_required', url, host: 'lurl.cc', passwordProtected: true },
      Date.now(),
      { allowDowngrade: true },
    );
    expect(getCachedShortMedia(url)?.status).toBe('password_required');
  });

  it('clears stale inFlightAuto on manual unlock and lets a slower ok unlock upgrade a faster locked result', async () => {
    let resolveAuto!: (v: ShortMediaResolveResponse) => void;
    let resolveGood!: (v: ShortMediaResolveResponse) => void;
    let resolveWrong!: (v: ShortMediaResolveResponse) => void;
    let resolveFreshAuto!: (v: ShortMediaResolveResponse) => void;
    mockResolveShortMedia
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolveAuto = r; }))
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolveGood = r; }))
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolveWrong = r; }))
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolveFreshAuto = r; }));

    const url = 'https://lurl.cc/Upgrade01';
    const autoP = resolveShortMediaWithCache({ url, candidatePasswords: ['1221'] });
    // Starting manual unlock clears stale inFlightAuto.
    const goodP = resolveShortMediaWithCache({ url, password: 'good' });
    // Mounting another auto-load card must NOT reuse the superseded autoP (it waits behind autoP because MAX_AUTO_CONCURRENCY = 1).
    const freshAutoP = resolveShortMediaWithCache({ url, candidatePasswords: ['1221'] });
    // A second concurrent wrong password starts latest and finishes FIRST with password_required.
    const wrongP = resolveShortMediaWithCache({ url, password: 'wrong' });
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(3);

    resolveWrong({ status: 'password_required', url, host: 'lurl.cc', passwordProtected: true, wrongPassword: true });
    await wrongP;
    expect(getCachedShortMedia(url)?.status).toBe('password_required');

    // Slower `good` unlock still upgrades the `password_required` cache entry to `ok`!
    const unlocked: ShortMediaResolveResponse = {
      status: 'ok',
      url,
      host: 'lurl.cc',
      images: ['https://img.lurl.cc/uploads/good.jpg'],
      unlockedWith: 'good',
    };
    resolveGood(unlocked);
    await goodP;
    expect(getCachedShortMedia(url)).toEqual(unlocked);

    // Resolving autoP releases the queue for freshAutoP; neither may downgrade the unlocked entry.
    resolveAuto({ status: 'password_required', url, host: 'lurl.cc', passwordProtected: true });
    await autoP;
    await new Promise((r) => setTimeout(r, 320));
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(4);
    resolveFreshAuto({ status: 'password_required', url, host: 'lurl.cc', passwordProtected: true });
    await freshAutoP;
    expect(getCachedShortMedia(url)).toEqual(unlocked);
  });

  it('serializes auto-load requests (MAX_AUTO_CONCURRENCY = 1), evaluates dynamic candidates lazily, and cancels queued items on account switch', async () => {
    let resolve1!: (v: ShortMediaResolveResponse) => void;
    mockResolveShortMedia
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolve1 = r; }))
      .mockResolvedValue({ status: 'ok', url: 'https://myppt.cc/Queued2', host: 'myppt.cc', images: [] });

    const p1 = resolveShortMediaWithCache({ url: 'https://myppt.cc/Busy1' });
    // Second auto-load sits in autoWaitQueue (MAX_AUTO_CONCURRENCY = 1).
    const p2 = resolveShortMediaWithCache({ url: 'https://myppt.cc/Queued2' });
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(1);

    // Sign out / switch account before p2 starts -> p2 rejects immediately and NEVER calls resolveShortMedia.
    resetShortMediaCache();
    await expect(p2).rejects.toThrow(/Account changed/);

    resolve1({ status: 'ok', url: 'https://myppt.cc/Busy1', host: 'myppt.cc', images: [] });
    await p1;
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(1);
    expect(getCachedShortMedia('https://myppt.cc/Queued2')).toBeNull();

    // Dynamic getCandidatePasswords runs right when the queued link's turn starts, inheriting passwords discovered by Link 1.
    const shared: string[] = [];
    mockResolveShortMedia.mockReset();
    mockResolveShortMedia.mockImplementation(async ({ url, candidatePasswords }) => {
      if (url === 'https://myppt.cc/First1') {
        shared.push('1223');
        return { status: 'ok', url, host: 'myppt.cc', images: ['https://i.myppt.cc/1.jpg'], unlockedWith: '1223' };
      }
      return {
        status: 'ok',
        url,
        host: 'myppt.cc',
        images: ['https://i.myppt.cc/2.jpg'],
        unlockedWith: candidatePasswords?.[0],
      };
    });
    const [r1, r2] = await Promise.all([
      resolveShortMediaWithCache({ url: 'https://myppt.cc/First1', getCandidatePasswords: () => [...shared, '1221'] }),
      resolveShortMediaWithCache({ url: 'https://myppt.cc/Second2', getCandidatePasswords: () => [...shared, '1221'] }),
    ]);
    expect(r1.unlockedWith).toBe('1223');
    expect(r2.unlockedWith).toBe('1223');
    expect(mockResolveShortMedia).toHaveBeenNthCalledWith(2, {
      url: 'https://myppt.cc/Second2',
      candidatePasswords: ['1223', '1221'],
    });
  });

  it('serializes queued explicit-password broadcasts and preserves concurrency cap across reset during spacing timer', async () => {
    let resolveB1!: (v: ShortMediaResolveResponse) => void;
    let resolveB2!: (v: ShortMediaResolveResponse) => void;
    mockResolveShortMedia
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolveB1 = r; }))
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolveB2 = r; }));

    const b1 = resolveShortMediaWithCache({ url: 'https://myppt.cc/Bcast1', password: '1223', queued: true });
    const b2 = resolveShortMediaWithCache({ url: 'https://myppt.cc/Bcast2', password: '1223', queued: true });
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(1);

    resolveB1({ status: 'ok', url: 'https://myppt.cc/Bcast1', host: 'myppt.cc', images: ['https://i.myppt.cc/b1.jpg'], unlockedWith: '1223' });
    await b1;
    // b2 is now inside the 280ms spacing timer; switching accounts cancels it cleanly without corrupting new account's concurrency!
    resetShortMediaCache();
    await expect(b2).rejects.toThrow(/Account changed/);
    mockResolveShortMedia.mockReset();

    let resolveNew1!: (v: ShortMediaResolveResponse) => void;
    mockResolveShortMedia
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolveNew1 = r; }))
      .mockResolvedValue({ status: 'ok', url: 'https://myppt.cc/New2', host: 'myppt.cc', images: [] });

    const n1 = resolveShortMediaWithCache({ url: 'https://myppt.cc/New1' });
    const n2 = resolveShortMediaWithCache({ url: 'https://myppt.cc/New2' });
    // Even after the old spacing window passes, n2 must still wait for n1 (concurrency stays 1).
    await new Promise((r) => setTimeout(r, 320));
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(1);

    resolveNew1({ status: 'ok', url: 'https://myppt.cc/New1', host: 'myppt.cc', images: [] });
    await Promise.all([n1, n2]);
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(2);
    void resolveB2;
  });
});
