import { describe, expect, it } from 'vitest';
import { previewFor } from './displayPrefs';
import { concreteMapStyle, isDarkMapStyle, MAP_STYLE_URLS, resolveMapStyle } from './mapStyles';
import type { PreviewStyle } from '../domain/types';

describe('an entry’s preview style', () => {
  const device = { links: 'card', photos: 'thumbs' } as const;

  it('follows the device unless the entry has its own', () => {
    expect(previewFor(undefined, device)).toEqual(device);
    expect(previewFor({}, device)).toEqual(device);
    expect(previewFor({ links: 'off' }, device)).toEqual({ links: 'off', photos: 'thumbs' });
    expect(previewFor({ links: 'compact', photos: 'large' }, device)).toEqual({ links: 'compact', photos: 'large' });
  });

  it('ignores styles it doesn’t know, as a newer app might write', () => {
    expect(previewFor({ links: 'giant', photos: 7 } as unknown as PreviewStyle, device)).toEqual(device);
  });
});

describe('map style resolution', () => {
  it('auto resolves to Bright in light mode and Night blue (Fiord) in dark mode', () => {
    expect(concreteMapStyle('auto', false)).toBe('bright');
    expect(concreteMapStyle('auto', true)).toBe('fiord');
    expect(resolveMapStyle('auto', false)).toBe(MAP_STYLE_URLS.bright);
    expect(resolveMapStyle('auto', true)).toBe(MAP_STYLE_URLS.fiord);
    expect(isDarkMapStyle('auto', false)).toBe(false);
    expect(isDarkMapStyle('auto', true)).toBe(true);
  });

  it('respects an explicit map style regardless of app theme', () => {
    expect(resolveMapStyle('bright', true)).toBe(MAP_STYLE_URLS.bright);
    expect(isDarkMapStyle('bright', true)).toBe(false);
    expect(resolveMapStyle('liberty', true)).toBe(MAP_STYLE_URLS.liberty);
    expect(isDarkMapStyle('liberty', true)).toBe(false);
    expect(resolveMapStyle('positron', true)).toBe(MAP_STYLE_URLS.positron);
    expect(isDarkMapStyle('positron', true)).toBe(false);
    expect(resolveMapStyle('fiord', false)).toBe(MAP_STYLE_URLS.fiord);
    expect(isDarkMapStyle('fiord', false)).toBe(true);
    expect(resolveMapStyle('dark', false)).toBe(MAP_STYLE_URLS.dark);
    expect(isDarkMapStyle('dark', false)).toBe(true);
  });
});
