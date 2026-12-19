import { describe, expect, it } from 'vitest';
import { matchCommands, type Command } from './CommandPalette';

const noop = () => {};

const sampleCommands: Command[] = [
  { id: 'go-timeline', group: 'Go to', label: 'Timeline', keywords: 'gantt start due span weeks plan', run: noop },
  { id: 'go-calendar', group: 'Go to', label: 'Calendar', keywords: 'month day date schedule', run: noop },
  { id: 'new-plan', group: 'Write', label: 'New from template: Weekly plan', keywords: 'template copy', run: noop },
  { id: 'go-settings', group: 'Go to', label: 'Settings', keywords: 'theme dark light preferences', run: noop },
];

describe('matchCommands', () => {
  it('returns all commands in their original order for an empty or whitespace query', () => {
    expect(matchCommands(sampleCommands, '').map((c) => c.id)).toEqual([
      'go-timeline',
      'go-calendar',
      'new-plan',
      'go-settings',
    ]);
    expect(matchCommands(sampleCommands, '   ').map((c) => c.id)).toEqual([
      'go-timeline',
      'go-calendar',
      'new-plan',
      'go-settings',
    ]);
  });

  it('ranks label matches ahead of keyword-only matches', () => {
    const hits = matchCommands(sampleCommands, 'plan');
    expect(hits.map((c) => c.id)).toEqual(['new-plan', 'go-timeline']);
  });

  it('requires every query word across label, group, and keywords case-insensitively', () => {
    expect(matchCommands(sampleCommands, 'GO DARK').map((c) => c.id)).toEqual(['go-settings']);
    expect(matchCommands(sampleCommands, 'timeline gantt').map((c) => c.id)).toEqual(['go-timeline']);
    expect(matchCommands(sampleCommands, 'timeline nonexistent')).toEqual([]);
  });
});
