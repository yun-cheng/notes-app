import { describe, expect, it } from 'vitest';
import { computeLinkMenuPosition } from './Editor';

describe('computeLinkMenuPosition', () => {
  it('opens downward when sufficient room exists below the caret', () => {
    const pos = computeLinkMenuPosition(
      { left: 100, top: 120, bottom: 140 },
      5,
      { innerWidth: 1280, innerHeight: 800 },
    );
    expect(pos.top).toBe(146);
    expect(pos.bottom).toBeUndefined();
    expect(pos.left).toBe(100);
    expect(pos.maxHeight).toBe(320);
  });

  it('flips upward above the caret when near the bottom of a long note', () => {
    const pos = computeLinkMenuPosition(
      { left: 200, top: 720, bottom: 740 },
      6,
      { innerWidth: 1280, innerHeight: 800 },
    );
    expect(pos.top).toBeUndefined();
    expect(pos.bottom).toBe(86); // 800 - (720 - 6)
    expect(pos.maxHeight).toBe(320);
  });

  it('flips upward above a mobile soft keyboard using visualViewport height', () => {
    const pos = computeLinkMenuPosition(
      { left: 24, top: 380, bottom: 400 },
      5,
      { innerWidth: 390, innerHeight: 844, visualWidth: 390, visualHeight: 450, visualOffsetTop: 0 },
    );
    expect(pos.top).toBeUndefined();
    expect(pos.bottom).toBe(844 - 374);
    expect(pos.maxHeight).toBeLessThanOrEqual(450 * 0.4);
  });

  it('stays downward when space above is too small to fit upward', () => {
    const pos = computeLinkMenuPosition(
      { left: 24, top: 50, bottom: 150 },
      5,
      { innerWidth: 390, innerHeight: 220 },
    );
    expect(pos.bottom).toBeUndefined();
    expect(pos.top).toBeDefined();
    expect(pos.maxHeight).toBeGreaterThanOrEqual(80);
  });

  it('clamps horizontal overflow and handles a null caret rect gracefully', () => {
    const rightEdge = computeLinkMenuPosition(
      { left: 350, top: 100, bottom: 120 },
      3,
      { innerWidth: 390, innerHeight: 844 },
    );
    expect(rightEdge.left).toBe(58); // 390 - 320 - 12

    const fallback = computeLinkMenuPosition(null, 2, { innerWidth: 1280, innerHeight: 800 });
    expect(fallback.left).toBe(12);
    expect(fallback.top).toBe(86);
  });
});
