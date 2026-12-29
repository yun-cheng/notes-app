import { expect, it } from 'vitest';
import { appOf, isPaused, pauseProblem } from './appVersions';

it('knows which app a request came from', () => {
  expect(appOf('android 2026.12.29.15')).toEqual({ platform: 'android', version: '2026.12.29.15' });
  expect(appOf('mac 0.1.0')).toEqual({ platform: 'mac', version: '0.1.0' });
  for (const none of [undefined, '', 'older 2026.1.1', 'toaster 1']) expect(appOf(none)).toEqual({ platform: 'older', version: '' });
});

it.each([
  ['2026.12.29.15', null, '2026.12.29.15', true],
  ['2026.12.29.2', null, '2026.12.29.15', true],
  ['2026.12.29.16', null, '2026.12.29.15', false],
  ['2026.12.30', null, '2026.12.29.15', false],
  ['2026.12.29', '2026.12.29.2', '2026.12.29.3', false],
  ['2026.12.29.3', '2026.12.29.2', '2026.12.29.3', true],
  ['2026.12.29', null, '2026.12.29.1', true],
  ['dev', null, '2026.12.29', false],
  ['1.0', null, '2026.12.29', false],
  ['dev', null, null, true],
])('%s, paused from %s through %s: %s', (version, from, through, expected) => {
  expect(isPaused({ from, through }, version)).toBe(expected);
});

it('turns down a range that would pause the wrong versions', () => {
  expect(pauseProblem('android', null, '2026.12.29.2')).toBeNull();
  expect(pauseProblem('android', null, null)).toBeNull();
  expect(pauseProblem('android', '2026.12.29.10', '2026.12.29.9')).toMatch(/newer/);
  expect(pauseProblem('android', '2026.12.29', null)).toMatch(/last version/);
  expect(pauseProblem('android', null, '12.29')).toMatch(/2026/);
  expect(pauseProblem('ios', null, '2026.12.29')).toMatch(/every version/);
});
