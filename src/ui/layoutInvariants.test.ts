import { describe, expect, it } from 'vitest';
import {
  collectLayoutViolations,
  parseCssColorLuminance,
  type PageSnapshot,
  type RectSnapshot,
} from '../../e2e/layoutInvariantsCore';

const rect = (left: number, top: number, width: number, height: number): RectSnapshot => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
  width,
  height,
});

function cleanSnapshot(overrides: Partial<PageSnapshot> = {}): PageSnapshot {
  return {
    viewportWidth: 390,
    viewportHeight: 844,
    docScrollWidth: 390,
    overflowSamples: [],
    bodyBgColor: 'rgb(20, 22, 21)',
    htmlBgColor: 'rgb(20, 22, 21)',
    bodyTextColor: 'rgb(240, 240, 238)',
    heads: [
      {
        h1: { text: 'Family', rect: rect(48, 12, 160, 28) },
        bgColor: 'rgb(20, 22, 21)',
        textColor: 'rgb(240, 240, 238)',
        controls: [{ descriptor: 'button.more', rect: rect(348, 10, 32, 32) }],
        overlappingControls: [],
      },
    ],
    visibleNotifyButtons: [],
    overlays: [],
    ...overrides,
  };
}

describe('parseCssColorLuminance', () => {
  it('parses CSS Color 3 and Color 4 rgb/rgba, scientific notation, and color(srgb) values', () => {
    expect(parseCssColorLuminance('rgb(0, 0, 0)')).toBe(0);
    expect(parseCssColorLuminance('rgb(255, 255, 255)')).toBeCloseTo(1, 5);
    expect(parseCssColorLuminance('rgb(17 19 18 / 80%)')).toBeLessThan(0.02);
    expect(parseCssColorLuminance('color(srgb 0.07 0.08 0.07)')).toBeLessThan(0.02);
    expect(parseCssColorLuminance('color(srgb 1.2e-7 0 0)')).toBeLessThan(0.001);
    expect(parseCssColorLuminance('color(srgb 100% 100% 100% / 1)')).toBeCloseTo(1, 5);
  });

  it('returns null for transparent, near-transparent, malformed, or unsupported color spaces', () => {
    expect(parseCssColorLuminance('transparent')).toBeNull();
    expect(parseCssColorLuminance('rgba(255, 255, 255, 0)')).toBeNull();
    expect(parseCssColorLuminance('rgba(255, 255, 255, 0.01)')).toBeNull();
    expect(parseCssColorLuminance('rgb(255px, 0, 0)')).toBeNull();
    expect(parseCssColorLuminance('oklch(0.9 0.02 90)')).toBeNull();
    expect(parseCssColorLuminance('color(display-p3 1 1 1)')).toBeNull();
  });
});

describe('collectLayoutViolations', () => {
  it('passes on a clean dark-mode snapshot including controls within 1px edge tolerance', () => {
    const snap = cleanSnapshot({
      heads: [
        {
          h1: { text: 'Family', rect: rect(48, 12, 160, 28) },
          bgColor: 'rgb(20, 22, 21)',
          textColor: 'rgb(240, 240, 238)',
          controls: [{ descriptor: 'button.edge', rect: rect(-1, 10, 392, 32) }],
          overlappingControls: [],
        },
      ],
    });
    expect(collectLayoutViolations(snap, 'clean', { expectDark: true, checkPhoneNotifyHidden: true })).toEqual([]);
  });

  it('falls back to htmlBgColor when body background is transparent', () => {
    const snap = cleanSnapshot({ bodyBgColor: 'rgba(0, 0, 0, 0)', htmlBgColor: 'rgb(18, 18, 18)' });
    expect(collectLayoutViolations(snap, 'transparent-body', { expectDark: true })).toEqual([]);
  });

  it('fails when no visible .page__head is rendered unless allowMissingHeader is set', () => {
    const snap = cleanSnapshot({ heads: [] });
    expect(collectLayoutViolations(snap, 'no-head').some((v) => v.includes('visible .page__head'))).toBe(true);
    expect(collectLayoutViolations(snap, 'no-head', { allowMissingHeader: true })).toEqual([]);
  });

  it('catches component-level light backgrounds in dark mode even when body is dark', () => {
    const snap = cleanSnapshot({
      overlays: [
        {
          role: 'menu',
          descriptor: 'div.pick-sheet',
          rect: rect(12, 500, 366, 200),
          bgColor: 'rgb(255, 255, 255)',
          textColor: 'rgb(20, 20, 20)',
        },
      ],
    });
    const violations = collectLayoutViolations(snap, 'light-sheet-in-dark', { expectDark: true });
    expect(violations.some((v) => v.includes('light background in dark mode'))).toBe(true);
    expect(violations.some((v) => v.includes('dark text in dark mode'))).toBe(true);
  });

  it('reports every layout and contrast invariant violation with clear diagnostics', () => {
    const snap = cleanSnapshot({
      docScrollWidth: 420,
      overflowSamples: [{ descriptor: 'div.wide', rect: rect(0, 0, 420, 40) }],
      bodyBgColor: 'rgb(250, 250, 250)',
      bodyTextColor: 'rgb(25, 25, 25)',
      heads: [
        {
          h1: { text: 'Family', rect: rect(48, 12, 0, 28) },
          controls: [{ descriptor: 'button.extra', rect: rect(370, 10, 40, 32) }],
          overlappingControls: [
            {
              a: { descriptor: 'button.a', rect: rect(300, 10, 32, 32) },
              b: { descriptor: 'button.b', rect: rect(320, 10, 32, 32) },
              overlapX: 12,
              overlapY: 32,
            },
          ],
        },
      ],
      visibleNotifyButtons: [{ descriptor: 'button.vault-notify-btn', rect: rect(260, 10, 32, 32) }],
      overlays: [{ role: 'menu', descriptor: 'div.pick-sheet', rect: rect(-10, 840, 20, 16) }],
    });

    const violations = collectLayoutViolations(snap, 'broken', {
      expectDark: true,
      checkPhoneNotifyHidden: true,
    });
    expect(violations.some((v) => v.includes('Horizontal overflow'))).toBe(true);
    expect(violations.some((v) => v.includes('is crushed'))).toBe(true);
    expect(violations.some((v) => v.includes('exceeds viewport'))).toBe(true);
    expect(violations.some((v) => v.includes('elements overlap'))).toBe(true);
    expect(violations.some((v) => v.includes('.vault-notify-btn must be hidden'))).toBe(true);
    expect(violations.some((v) => v.includes('overflows viewport horizontally'))).toBe(true);
    expect(violations.some((v) => v.includes('overflows viewport vertically'))).toBe(true);
    expect(violations.some((v) => v.includes('collapsed width'))).toBe(true);
    expect(violations.some((v) => v.includes('collapsed height'))).toBe(true);
    expect(violations.some((v) => v.includes('Expected dark background'))).toBe(true);
    expect(violations.some((v) => v.includes('Expected light text'))).toBe(true);
  });
});
