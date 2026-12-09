import { describe, expect, it } from 'vitest';
import { SENDER_COLORS, senderColor } from './senderColor';

describe('senderColor', () => {
  it('gives someone from Telegram the color Telegram does, by their ID', () => {
    expect(senderColor('telegram:user7')).toBe(0);
    expect(senderColor('telegram:user9')).toBe(2);
    expect(senderColor('telegram:user123456789012345')).toBe(Number(123456789012345n % 7n));
  });
  it('gives anyone else one of the seven, the same each time', () => {
    const color = senderColor('u-ann');
    expect(color).toBeGreaterThanOrEqual(0);
    expect(color).toBeLessThan(SENDER_COLORS);
    expect(senderColor('u-ann')).toBe(color);
  });
});
