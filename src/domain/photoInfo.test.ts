import { describe, expect, it } from 'vitest';
import { exposureLabel, exposureLine, formatTakenFields, megapixels, parseTakenFields, takenLabel } from './photoInfo';

describe('a photo’s details', () => {
  it('says an exposure as cameras do', () => {
    expect(exposureLabel(1 / 120)).toBe('1/120 s');
    expect(exposureLabel(0.0005)).toBe('1/2000 s');
    expect(exposureLabel(2.5)).toBe('2.5 s');
  });

  it('counts its pixels in millions', () => {
    expect(megapixels(4032, 3024)).toBe('12.2 MP');
    expect(megapixels(11648, 8736)).toBe('102 MP');
  });

  it('says how it was taken in a line, leaving out what the camera didn’t say', () => {
    expect(exposureLine({ f: 1.78, exposure: 1 / 120, iso: 50, focal: 6.86, focal35: 24 })).toBe('ƒ/1.8 · 1/120 s · ISO 50 · 6.9 mm (24 mm)');
    expect(exposureLine({ iso: 400 })).toBe('ISO 400');
    expect(exposureLine({ make: 'Apple' })).toBe('');
  });

  it('says when on the camera’s own clock, with its zone when known', () => {
    expect(takenLabel('2024-05-03T14:22:10+09:00', 'en-US')).toEqual({ day: 'Friday, May 3, 2024', time: '2:22 PM', zone: 'GMT+9' });
    expect(takenLabel('2024-05-03T14:22:10-03:30', 'en-US').zone).toBe('GMT-3:30');
    expect(takenLabel('2024-05-03T14:22:10', 'en-US').zone).toBeNull();
  });

  it('parses and formats editable taken date/time fields while preserving timezone offset', () => {
    expect(parseTakenFields('2024-05-03T14:22:10+09:00')).toEqual({ date: '2024-05-03', time: '14:22', zone: '+09:00' });
    expect(parseTakenFields('2024-05-03T14:22')).toEqual({ date: '2024-05-03', time: '14:22', zone: '' });
    expect(formatTakenFields('2024-05-04', '09:15', '+09:00')).toBe('2024-05-04T09:15:00+09:00');
    expect(formatTakenFields('2024-05-04', '', '')).toBe('2024-05-04T12:00:00');
    expect(formatTakenFields('not-a-date', '09:15', '')).toBeNull();
  });
});
