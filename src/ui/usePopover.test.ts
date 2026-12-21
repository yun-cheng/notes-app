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
    expect(style.right).toBe('auto');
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

  it('clamps right-aligned popovers on narrow mobile viewports so the left edge never clips', () => {
    const narrowPhone = {
      innerWidth: 375,
      innerHeight: 667,
      width: 375,
      height: 667,
      top: 0,
      bottom: 667,
      scale: 1,
    };
    // Anchor on the left half of a 375px screen with a 260px end-aligned popover:
    // raw right would be 375 - 160 = 215 (left edge = -100px off-screen). Clamped right = 375 - 260 - 8 = 107 (left = 8px).
    const style = computePopoverStyle({ left: 120, right: 160, top: 80, bottom: 112 }, 'down', 260, true, narrowPhone);
    expect(style.right).toBe(107);
    expect(style.left).toBe('auto');

    // Anchor flush with the right edge still preserves the 8px right margin.
    const rightEdge = computePopoverStyle({ left: 340, right: 372, top: 80, bottom: 112 }, 'down', 260, true, narrowPhone);
    expect(rightEdge.right).toBe(8);
  });
});
