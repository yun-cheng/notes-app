import { describe, expect, it } from 'vitest';
import { moveFeedbackPlace, parseFeedbackPlace } from './FeedbackButton';

describe('FeedbackButton placement & default visibility', () => {
  it('defaults to hidden (off: true) when storage is missing, empty, or malformed', () => {
    expect(parseFeedbackPlace(null, true)).toEqual({ side: 'right', y: 0.96, off: true });
    expect(parseFeedbackPlace(null, false)).toEqual({ side: 'left', y: 0.62, off: true });
    expect(parseFeedbackPlace('', false)).toEqual({ side: 'left', y: 0.62, off: true });
    expect(parseFeedbackPlace('{not-json', true)).toEqual({ side: 'right', y: 0.96, off: true });
  });

  it('defaults legacy entries without an explicit off flag to hidden', () => {
    expect(parseFeedbackPlace(JSON.stringify({ side: 'left', y: 0.5 }), true)).toEqual({
      side: 'left',
      y: 0.5,
      off: true,
    });
  });

  it('preserves explicit opt-in (off: false) and clamps y within bounds', () => {
    expect(parseFeedbackPlace(JSON.stringify({ side: 'left', y: 1.5, off: false }), true)).toEqual({
      side: 'left',
      y: 0.96,
      off: false,
    });
    expect(parseFeedbackPlace(JSON.stringify({ side: 'right', y: -0.2, off: false }), false)).toEqual({
      side: 'right',
      y: 0.06,
      off: false,
    });
  });

  it('preserves off: false across dragging and round-tripping through storage', () => {
    const enabled = { side: 'right' as const, y: 0.96, off: false };
    const moved = moveFeedbackPlace(enabled, 'left', 0.42);
    expect(moved).toEqual({ side: 'left', y: 0.42, off: false });
    expect(parseFeedbackPlace(JSON.stringify(moved), true)).toEqual(moved);
  });
});
