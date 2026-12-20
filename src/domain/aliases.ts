import { dueWord } from './entry';

/**
 * Calm, distinct per-space aliases for anonymous members and clean `@Handle` mention tokens that never collide with
 * todo due dates (`@today`, `@tomorrow`, `@fri`, `@3pm`, `@daily`, etc.).
 */

const ADJECTIVES = [
  'Amber',
  'Blue',
  'Cedar',
  'Coral',
  'Fern',
  'Indigo',
  'Maple',
  'Misty',
  'Ochre',
  'River',
  'Sage',
  'Silver',
  'Sunny',
  'Velvet',
] as const;

const ANIMALS = [
  'Badger',
  'Crane',
  'Finch',
  'Fox',
  'Heron',
  'Lynx',
  'Newt',
  'Otter',
  'Owl',
  'Panda',
  'Robin',
  'Seal',
  'Swift',
  'Wren',
] as const;

const RESERVED_HANDLES = new Set([
  'today',
  'tomorrow',
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sun',
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
  'daily',
  'weekdays',
  'weekly',
  'monthly',
  'yearly',
  'everyone',
  'all',
]);

export const MIN_ALIAS_LENGTH = 2;
export const MAX_ALIAS_LENGTH = 32;

/** Converts a display name or space alias into a compact single-word `@mention` handle (e.g. "Blue Otter" -> "BlueOtter"). */
export function mentionHandle(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .map((p) => p.replace(/[^\p{L}\p{N}_-]/gu, ''))
    .filter(Boolean);
  if (!parts.length) return '';
  return parts.join('').slice(0, MAX_ALIAS_LENGTH);
}

const FORBIDDEN_ALIAS_CHARS = /[@\u0000-\u001F\u007F\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

/** Validates and normalizes a user-chosen space alias; returns null if empty, too short, email-shaped, or a reserved due word. */
export function normalizeAlias(raw: string): string | null {
  if (FORBIDDEN_ALIAS_CHARS.test(raw)) return null;
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length < MIN_ALIAS_LENGTH || clean.length > MAX_ALIAS_LENGTH) return null;
  const handle = mentionHandle(clean);
  if (handle.length < MIN_ALIAS_LENGTH) return null;
  if (RESERVED_HANDLES.has(handle.toLowerCase())) return null;
  if (dueWord(handle, '2026-01-01')) return null;
  return clean;
}

/** Picks an unused friendly alias (e.g. "Blue Otter") not already present in `takenHandles` (case-insensitive). */
export function generateAlias(takenHandles: ReadonlySet<string> = new Set(), rand: () => number = Math.random): string {
  const used = new Set([...takenHandles].map((h) => h.toLowerCase()));
  const startA = Math.floor(rand() * ADJECTIVES.length);
  const startB = Math.floor(rand() * ANIMALS.length);
  for (let i = 0; i < ADJECTIVES.length; i++) {
    const adj = ADJECTIVES[(startA + i) % ADJECTIVES.length];
    for (let j = 0; j < ANIMALS.length; j++) {
      const animal = ANIMALS[(startB + j) % ANIMALS.length];
      const candidate = `${adj} ${animal}`;
      if (!used.has(mentionHandle(candidate).toLowerCase())) return candidate;
    }
  }
  for (let n = 2; n < 1000; n++) {
    const candidate = `${ADJECTIVES[startA]} ${ANIMALS[startB]} ${n}`;
    if (!used.has(mentionHandle(candidate).toLowerCase())) return candidate;
  }
  return `Guest ${Math.floor(rand() * 9000 + 1000)}`;
}

/** Matches `@Handle` tokens preceded by start-of-string or whitespace/punctuation (never email addresses like a@b.com). */
export const MENTION_TOKEN = /(^|[\s([{"'“])@([\p{L}\p{N}_-]{2,32})/gu;

/** Extracts unique lowercased `@mention` handles from plain text, excluding todo due words. */
export function extractMentionHandles(text: string, today = '2026-01-01'): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(MENTION_TOKEN)) {
    const word = m[2];
    if (!word || dueWord(word, today)) continue;
    found.add(word.toLowerCase());
  }
  return [...found];
}
