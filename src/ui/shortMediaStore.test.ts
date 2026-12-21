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
});
