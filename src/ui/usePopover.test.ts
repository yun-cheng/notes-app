import { describe, expect, it } from 'vitest';
import { computePopoverStyle, popoverDirection } from './usePopover';

describe('computePopoverStyle', () => {
  const iosWithKeyboard = {
    innerWidth: 390,
    innerHeight: 844,
    width: 390,
    height: 508,
    top: 0,
    bottom: 508,
    scale: 1,
  };

  it('keeps an upward popover above the iOS keyboard and caps --popover-max-h to available space', () => {
    const style = computePopoverStyle({ left: 100, right: 140, top: 480, bottom: 500 }, 'up', 260, false, iosWithKeyboard);
    // Anchor at top=480 -> bottom = 844 - 480 + 6 = 370 (well above keyboard bottom inset 844 - 508 + 8 = 344).
    expect(style.bottom).toBe(370);
    expect(style.top).toBe('auto');
    expect(style['--popover-max-h']).toBe('466px');
  });

  it('clamps an upward popover whose anchor sits behind the iOS keyboard so it stays above the keyboard', () => {
    const style = computePopoverStyle({ left: 20, right: 60, top: 620, bottom: 650 }, 'up', 260, false, iosWithKeyboard);
    // Minimum bottom clears the 336px keyboard + 8px edge gap = 344px.
    expect(style.bottom).toBe(344);
  });

  it('caps downward popover --popover-max-h above the visual viewport bottom', () => {
    const style = computePopoverStyle({ left: 200, right: 370, top: 120, bottom: 150 }, 'down', 260, true, iosWithKeyboard);
    expect(style.top).toBe(156);
    expect(style.right).toBe(20);
    // Available space below 150 inside 508px visual viewport minus 14px margin = 344px.
    expect(style['--popover-max-h']).toBe('344px');
  });

  it('flips direction using visual viewport height rather than layout viewport height', () => {
    expect(popoverDirection({ bottom: 320 }, iosWithKeyboard)).toBe('up');
    expect(popoverDirection({ bottom: 200 }, iosWithKeyboard)).toBe('down');
  });

  it('clamps right-aligned popovers near the left edge so they never clip off-screen on narrow phones', () => {
    const style = computePopoverStyle({ left: 16, right: 104, top: 120, bottom: 150 }, 'down', 240, true, iosWithKeyboard);
    // Max right = 390 - 240 - 8 = 142 so left edge stays at >= 8px instead of -106px.
    expect(style.right).toBe(142);
    expect(style.left).toBe('auto');
  });
});
