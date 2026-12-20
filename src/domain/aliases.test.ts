import { describe, expect, it } from 'vitest';
import { extractMentionHandles, generateAlias, mentionHandle, normalizeAlias } from './aliases';

describe('aliases and mention handles', () => {
  it('builds compact single-word mention handles from multi-word aliases and names', () => {
    expect(mentionHandle('Blue Otter')).toBe('BlueOtter');
    expect(mentionHandle('  Ann  Lee! ')).toBe('AnnLee');
    expect(mentionHandle('Sam')).toBe('Sam');
  });

  it('validates aliases and rejects reserved date/todo words', () => {
    expect(normalizeAlias('  Silver   Fox ')).toBe('Silver Fox');
    expect(normalizeAlias('a')).toBeNull();
    expect(normalizeAlias('today')).toBeNull();
    expect(normalizeAlias('tomorrow')).toBeNull();
    expect(normalizeAlias('Friday')).toBeNull();
    expect(normalizeAlias('daily')).toBeNull();
    expect(normalizeAlias('3pm')).toBeNull();
    expect(normalizeAlias('victim@example.com')).toBeNull();
    expect(normalizeAlias('Blue\u202EOtter')).toBeNull();
    expect(normalizeAlias('Blue\nOtter')).toBeNull();
  });

  it('generates unique friendly aliases avoiding taken handles', () => {
    const first = generateAlias(new Set(), () => 0);
    expect(first).toBe('Amber Badger');
    const second = generateAlias(new Set(['amberbadger']), () => 0);
    expect(second).not.toBe(first);
    expect(mentionHandle(second).toLowerCase()).not.toBe('amberbadger');
  });

  it('extracts @mentions while ignoring email addresses and todo due words', () => {
    const handles = extractMentionHandles(
      'Hey @BlueOtter and @Sam, check @today @3pm @weekly and mail test@example.com about (@SilverFox)',
    );
    expect(handles).toEqual(['blueotter', 'sam', 'silverfox']);
  });
});
