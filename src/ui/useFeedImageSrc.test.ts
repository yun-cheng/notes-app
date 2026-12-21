import { describe, expect, it } from 'vitest';
import { isPublicFeedImageUrl } from './useFeedImageSrc';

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
