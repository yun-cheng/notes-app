import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { plainText } from './content';
import { addDays, addMonths, daysBetween, isDateKey, monthGrid, parseTime } from './dates';
import { parseDue, parseEntry } from './entry';
import { toMarkdown, toPlainText } from './markdown';
import { nextDue, parseRepeat } from './repeat';
import type { JSONNode, Repeat } from './types';

const VECTORS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../spec/vectors');
const loadJson = <T,>(name: string): T => JSON.parse(readFileSync(resolve(VECTORS_DIR, name), 'utf8')) as T;

function requireNonEmpty<T>(items: T[], label: string): T[] {
  expect(items.length, `${label} must not be empty`).toBeGreaterThan(0);
  return items;
}

interface DatesVectors {
  isDateKey: { input: string; expected: boolean }[];
  addDays: { from: string; days: number; expected: string }[];
  daysBetween: { from: string; to: string; expected: number }[];
  addMonths: { month: string; delta: number; expected: string }[];
  monthGrid: { month: string; weekStart: number; length: number; first: string; last: string }[];
  parseTime: { input: string; expected: string | null }[];
  parseRepeat: { input: string; expected: Repeat | null }[];
  nextDue: { due: string | null; repeat: Repeat; today: string; expected: string }[];
}

interface EntryParserVectors {
  today: string;
  parseDue: { word: string; expected: string | null }[];
  parseEntry: {
    name: string;
    input: string;
    expected: {
      kind: 'note' | 'todo';
      diary: boolean;
      title: string;
      done: boolean;
      due: string | null;
      dueTime: string | null;
      repeat: Repeat | null;
      tags: string[];
      plainText: string;
    } | null;
  }[];
}

interface MarkdownVectors {
  titles: Record<string, string>;
  cases: { name: string; doc: JSONNode; markdown: string; plain: string }[];
}

describe('shared spec vectors (Web)', () => {
  it('matches spec/vectors/dates.json', () => {
    const v = loadJson<DatesVectors>('dates.json');
    for (const c of requireNonEmpty(v.isDateKey, 'isDateKey')) expect(isDateKey(c.input), c.input).toBe(c.expected);
    for (const c of requireNonEmpty(v.addDays, 'addDays')) expect(addDays(c.from, c.days), `${c.from}+${c.days}`).toBe(c.expected);
    for (const c of requireNonEmpty(v.daysBetween, 'daysBetween')) expect(daysBetween(c.from, c.to), `${c.from}->${c.to}`).toBe(c.expected);
    for (const c of requireNonEmpty(v.addMonths, 'addMonths')) expect(addMonths(c.month, c.delta), `${c.month}+${c.delta}`).toBe(c.expected);
    for (const c of requireNonEmpty(v.monthGrid, 'monthGrid')) {
      const grid = monthGrid(c.month, c.weekStart);
      expect(grid).toHaveLength(c.length);
      expect(grid[0]).toBe(c.first);
      expect(grid[grid.length - 1]).toBe(c.last);
    }
    for (const c of requireNonEmpty(v.parseTime, 'parseTime')) expect(parseTime(c.input), c.input).toBe(c.expected);
    for (const c of requireNonEmpty(v.parseRepeat, 'parseRepeat')) expect(parseRepeat(c.input), c.input).toEqual(c.expected);
    for (const c of requireNonEmpty(v.nextDue, 'nextDue')) expect(nextDue(c.due, c.repeat, c.today), `${c.due}@${c.today}`).toBe(c.expected);
  });

  it('matches spec/vectors/entry-parser.json', () => {
    const v = loadJson<EntryParserVectors>('entry-parser.json');
    for (const c of requireNonEmpty(v.parseDue, 'parseDue')) expect(parseDue(c.word, v.today), c.word).toBe(c.expected);
    for (const c of requireNonEmpty(v.parseEntry, 'parseEntry')) {
      const parsed = parseEntry(c.input, v.today);
      if (c.expected === null) {
        expect(parsed, c.name).toBeNull();
        continue;
      }
      expect(parsed, c.name).not.toBeNull();
      expect(parsed!.kind, c.name).toBe(c.expected.kind);
      expect(Boolean(parsed!.diary), c.name).toBe(c.expected.diary);
      expect(parsed!.title, c.name).toBe(c.expected.title);
      expect(Boolean(parsed!.done), c.name).toBe(c.expected.done);
      expect(parsed!.due ?? null, c.name).toBe(c.expected.due);
      expect(parsed!.dueTime ?? null, c.name).toBe(c.expected.dueTime);
      expect(parsed!.repeat ?? null, c.name).toEqual(c.expected.repeat);
      expect(parsed!.tags, c.name).toEqual(c.expected.tags);
      expect(plainText(parsed!.content), c.name).toBe(c.expected.plainText);
    }
  });

  it('matches spec/vectors/markdown.json', () => {
    const v = loadJson<MarkdownVectors>('markdown.json');
    const resolveTitle = (id: string, fallback: string) => v.titles[id] ?? fallback;
    for (const c of requireNonEmpty(v.cases, 'markdown cases')) {
      expect(toMarkdown(c.doc, resolveTitle), `${c.name} (markdown)`).toBe(c.markdown);
      expect(toPlainText(c.doc, resolveTitle), `${c.name} (plain)`).toBe(c.plain);
    }
  });
});
