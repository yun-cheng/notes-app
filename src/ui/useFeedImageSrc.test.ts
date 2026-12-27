import { describe, expect, it } from 'vitest';
import type { Vault } from '../domain/types';
import { canProxyFeedImageForVault, isPublicFeedImageUrl } from './useFeedImageSrc';

describe('isPublicFeedImageUrl', () => {
  it('accepts public http and https image URLs', () => {
    expect(isPublicFeedImageUrl('https://i.imgur.com/AbCd123.jpg')).toBe(true);
    expect(isPublicFeedImageUrl('http://cdn.example.com/photo.png')).toBe(true);
    expect(isPublicFeedImageUrl('https://[2606:4700:4700::1111]/img.webp')).toBe(true);
  });

  it('rejects non-HTTP schemes, embedded credentials, localhost, and private/reserved IPs', () => {
    expect(isPublicFeedImageUrl(undefined)).toBe(false);
    expect(isPublicFeedImageUrl('')).toBe(false);
    expect(isPublicFeedImageUrl('javascript:alert(1)')).toBe(false);
    expect(isPublicFeedImageUrl('data:image/png;base64,AAAA')).toBe(false);
    expect(isPublicFeedImageUrl('file:///etc/passwd')).toBe(false);
    expect(isPublicFeedImageUrl('https://user:pass@i.imgur.com/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://localhost/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://app.local/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('http://127.0.0.1/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://10.0.0.1/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://100.64.0.1/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://169.254.169.254/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://172.16.0.1/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://192.168.1.1/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://[::1]/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://[fc00::1]/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://[fe80::1]/a.jpg')).toBe(false);
    expect(isPublicFeedImageUrl('https://[2001:db8::1]/a.jpg')).toBe(false);
  });
});

describe('canProxyFeedImageForVault', () => {
  const baseVault: Vault = {
    id: 'v-open',
    name: 'Open Feeds',
    owner_id: 'u1',
    lock: 'none',
    pin: null,
    hidden: false,
    ai_access: 'off',
    created_at: 1,
    cloud_translate: true,
  };

  it('lets the server fetch images for any space, a PIN or hidden one too, but an encrypted, withheld or Cloud-AI-off one', () => {
    expect(canProxyFeedImageForVault(baseVault, false)).toBe(true);
    expect(canProxyFeedImageForVault(undefined, false)).toBe(false);
    expect(canProxyFeedImageForVault(baseVault, true)).toBe(false);
    expect(canProxyFeedImageForVault({ ...baseVault, encryption: { version: 1, member: null } }, false)).toBe(false);
    expect(canProxyFeedImageForVault({ ...baseVault, lock: 'pin' }, false)).toBe(true);
    expect(canProxyFeedImageForVault({ ...baseVault, pin: { salt: 's', hash: 'h', iterations: 1 } }, false)).toBe(true);
    expect(canProxyFeedImageForVault({ ...baseVault, hidden: true }, false)).toBe(true);
    expect(canProxyFeedImageForVault({ ...baseVault, members_need_pin: true }, false)).toBe(true);
    expect(canProxyFeedImageForVault({ ...baseVault, withheld: true }, false)).toBe(false);
    expect(canProxyFeedImageForVault({ ...baseVault, cloud_translate: false }, false)).toBe(false);
  });
});
