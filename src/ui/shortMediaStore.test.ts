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
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolveFreshAuto = r; }))
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolveWrong = r; }));

    const url = 'https://lurl.cc/Upgrade01';
    const autoP = resolveShortMediaWithCache({ url, candidatePasswords: ['1221'] });
    // Starting manual unlock clears stale inFlightAuto.
    const goodP = resolveShortMediaWithCache({ url, password: 'good' });
    // Mounting another auto-load card must NOT reuse the superseded autoP.
    const freshAutoP = resolveShortMediaWithCache({ url, candidatePasswords: ['1221'] });
    // A second concurrent wrong password starts latest and finishes FIRST with password_required.
    const wrongP = resolveShortMediaWithCache({ url, password: 'wrong' });
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(4);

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

    // Resolving both auto-loads afterwards must never downgrade the unlocked entry.
    resolveAuto({ status: 'password_required', url, host: 'lurl.cc', passwordProtected: true });
    resolveFreshAuto({ status: 'password_required', url, host: 'lurl.cc', passwordProtected: true });
    await Promise.all([autoP, freshAutoP]);
    expect(getCachedShortMedia(url)).toEqual(unlocked);
  });

  it('drains and cancels queued auto-load requests when resetShortMediaCache runs on account switch', async () => {
    let resolve1!: (v: ShortMediaResolveResponse) => void;
    let resolve2!: (v: ShortMediaResolveResponse) => void;
    mockResolveShortMedia
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolve1 = r; }))
      .mockImplementationOnce(() => new Promise<ShortMediaResolveResponse>((r) => { resolve2 = r; }))
      .mockResolvedValue({ status: 'ok', url: 'https://lurl.cc/Queued3', host: 'lurl.cc', images: [] });

    const p1 = resolveShortMediaWithCache({ url: 'https://lurl.cc/Busy1' });
    const p2 = resolveShortMediaWithCache({ url: 'https://lurl.cc/Busy2' });
    // Third auto-load sits in autoWaitQueue (MAX_AUTO_CONCURRENCY = 2).
    const p3 = resolveShortMediaWithCache({ url: 'https://lurl.cc/Queued3' });
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(2);

    // Sign out / switch account before p3 starts -> p3 rejects immediately and NEVER calls resolveShortMedia.
    resetShortMediaCache();
    await expect(p3).rejects.toThrow(/Account changed/);

    resolve1({ status: 'ok', url: 'https://lurl.cc/Busy1', host: 'lurl.cc', images: [] });
    resolve2({ status: 'ok', url: 'https://lurl.cc/Busy2', host: 'lurl.cc', images: [] });
    await Promise.all([p1, p2]);
    expect(mockResolveShortMedia).toHaveBeenCalledTimes(2);
    expect(getCachedShortMedia('https://lurl.cc/Queued3')).toBeNull();
  });
});
