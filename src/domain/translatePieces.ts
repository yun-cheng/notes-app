import { bigEmojiOf } from './bigEmoji';
import { displayTitle, leadLine, previewParts, withoutLeadLine } from './content';
import { comingMedia, isPureMedia, mediaCaption } from './mediaEntry';
import { isStack } from './stacks';
import type { Card, NoteCard, SentTranslation, TodoCard } from './types';

const LETTER = /\p{L}/u;

/** True when at least one piece contains actual words (not just numbers, URLs, or emoji). */
export function hasTranslatablePieces(pieces: readonly string[]): boolean {
  const joined = pieces.join(' ').replace(/https?:\/\/\S+/gi, '');
  return LETTER.test(joined);
}

/**
 * Computes the exact `pieces` array that `bubbles.tsx` sends for translating `card`, so server-side arrival
 * translation (`card_translations`), live Telegram incoming translation, and UI bubbles all produce identical
 * `source_hash` keys and hit the shared cache with zero duplicate AI calls.
 */
export function extractCardTranslationPieces(
  card: Card,
  titleOf: (id: string, label: string) => string = (_id, label) => label,
  now = Date.now(),
): string[] | null {
  if (card.type === 'tag' || card.deleted || card.archived || card.template || card.service || card.viewOnce) return null;
  if (typeof card.expiresAt === 'number' && card.expiresAt > 0 && card.expiresAt <= now) return null;
  if (card.type === 'note') {
    const note: NoteCard = card;
    if (note.call) return null;
    const coming = note.telegram?.coming ? comingMedia(note) : null;
    if (coming) {
      const cap = coming.caption.trim();
      return cap && hasTranslatablePieces([cap]) ? ['', coming.caption] : null;
    }
    if (isStack(note as Card)) {
      const masked = previewParts(note.content, titleOf, { hidden: 'mask' });
      const own = note.title.trim();
      const lead = own ? '' : leadLine(masked);
      const title = own || lead || 'Stack';
      const plain = lead ? withoutLeadLine(masked) : masked;
      const pieces = [title, ...plain.flatMap((p) => (p.kind === 'text' ? [p.lines.join('\n')] : []))];
      return hasTranslatablePieces(pieces) ? pieces : null;
    }
    if (isPureMedia(note as Card)) {
      const caption = mediaCaption(note);
      return caption.trim() && hasTranslatablePieces([caption]) ? ['', caption] : null;
    }
    if (bigEmojiOf(note)) return null;
    const masked = previewParts(note.content, titleOf, { hidden: 'mask' });
    const pieces = [note.title.trim(), ...masked.flatMap((p) => (p.kind === 'text' ? [p.lines.join('\n')] : []))];
    return hasTranslatablePieces(pieces) ? pieces : null;
  }
  const todo: TodoCard = card;
  const masked = previewParts(todo.content, titleOf, { hidden: 'mask' });
  const pieces = [displayTitle(todo), ...masked.flatMap((p) => (p.kind === 'text' ? [p.lines.join('\n')] : []))];
  return hasTranslatablePieces(pieces) ? pieces : null;
}

/** Formats translated `pieces` into a single-line notification body snippet (at most `maxLen` chars). */
export function translatedSnippet(pieces: readonly string[], maxLen = 140): string {
  const parts = pieces.map((p) => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!parts.length) return '';
  return parts.join(' — ').slice(0, maxLen);
}

/**
 * Validates a card's `sentTranslation` against its current `pieces`, ensuring types, counts, freshness
 * (`source === pieces.join('\n')`), distinct source/target language, and size bounds all hold.
 */
export function validSentTranslation(
  raw: unknown,
  pieces: readonly string[] | null,
  maxChars = 8000,
): SentTranslation | null {
  if (!raw || typeof raw !== 'object' || !pieces || !pieces.length) return null;
  const s = raw as Partial<SentTranslation>;
  if (!isValidLanguageCode(s.to)) return null;
  if (typeof s.from !== 'string' || (s.from !== 'und' && !isValidLanguageCode(s.from))) return null;
  if (s.from !== 'und' && sameLanguageTag(s.from, s.to)) return null;
  if (!Array.isArray(s.pieces) || s.pieces.length !== pieces.length || !s.pieces.every((p) => typeof p === 'string')) return null;
  const source = pieces.join('\n');
  if (s.source !== source) return null;
  if (s.pieces.join('').length > maxChars) return null;
  if (!s.pieces.some((p, i) => p.trim() !== pieces[i].trim())) return null;
  const via = s.via === 'server' || s.via === 'device' ? s.via : undefined;
  const sig = typeof s.sig === 'string' && s.sig.length > 0 && s.sig.length <= 128 ? s.sig : undefined;
  return { from: s.from, to: s.to, pieces: s.pieces, source: s.source, ...(via ? { via } : {}), ...(sig ? { sig } : {}) };
}

/** Draft key under `kind: 'translate'` for account-wide translation preferences (e.g. Do-Not-Translate languages). */
export const TRANSLATE_PREFS_KEY = '_prefs';

const VALID_LANG_CODE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8}){0,4}$/;
const MAX_LANG_CODE_LEN = 35;

/** Strict, length-bounded BCP 47 language tag validator (prevents prompt/D1 key inflation). */
export function isValidLanguageCode(code: unknown): code is string {
  return typeof code === 'string' && code.length <= MAX_LANG_CODE_LEN && VALID_LANG_CODE.test(code);
}

/** Canonical language key: distinguishes Simplified vs Traditional Chinese, collapses other regional variants. */
export function canonicalLang(code: string): string {
  const parts = code.trim().toLowerCase().split('-');
  if (parts[0] === 'zh') {
    if (parts.includes('hant') || parts.includes('tw') || parts.includes('hk') || parts.includes('mo')) return 'zh-hant';
    return 'zh-hans';
  }
  return parts[0] || '';
}

/** Sentinel value for per-Space feed `summaryLang` meaning "match each post's own language". */
export const FEED_SUMMARY_LANG_AUTO = 'auto';

/**
 * Canonicalizes a feed AI summary language tag to DB/UI canonical casing:
 * `'zh-TW'` / `'zh-Hant-TW'` -> `'zh-Hant'`, `'zh'` / `'zh-CN'` / `'zh-Hans-CN'` -> `'zh-Hans'`,
 * `'en-US'` -> `'en'`, `'auto'` -> `'auto'`, invalid -> `''`.
 */
export function canonicalFeedLang(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === FEED_SUMMARY_LANG_AUTO) return FEED_SUMMARY_LANG_AUTO;
  const parts = trimmed.split('-');
  const candidate = [parts[0]!.toLowerCase(), ...parts.slice(1)].join('-');
  if (!isValidLanguageCode(candidate)) return '';
  const lowerParts = lower.split('-');
  if (lowerParts[0] === 'zh') {
    if (
      lowerParts.includes('hant') ||
      lowerParts.includes('tw') ||
      lowerParts.includes('hk') ||
      lowerParts.includes('mo')
    ) {
      return 'zh-Hant';
    }
    return 'zh-Hans';
  }
  return lowerParts[0]!;
}

/** True when two BCP 47 codes refer to the same language (keeping zh-Hans vs zh-Hant distinct). */
export function sameLanguageTag(a: string, b: string): boolean {
  const ca = canonicalLang(a);
  return !!ca && ca === canonicalLang(b);
}

/** Parses a `drafts` `kind: 'translate'` JSON body on the server to read `{ enabled, to }`. */
export function parseTranslateDraft(raw: string | null | undefined): { enabled: boolean; to: string } | null {
  if (!raw) return null;
  try {
    const obj = JSON.parse(raw) as { enabled?: unknown; to?: unknown };
    if (obj?.enabled !== true) return null;
    if (!isValidLanguageCode(obj.to)) return null;
    return { enabled: true, to: obj.to };
  } catch {
    return null;
  }
}

/** Parses account-wide `drafts` `kind: 'translate', key: '_prefs'` JSON body to read `skipLangs`. */
export function parseSkipLangsDraft(raw: unknown): string[] {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!obj || typeof obj !== 'object') return [];
  const list = (obj as { skipLangs?: unknown }).skipLangs;
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!isValidLanguageCode(item)) continue;
    const key = canonicalLang(item);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= 30) break;
  }
  return out;
}

/** True when `from` matches any language in the user's "Do not translate" list. */
export function matchesSkipLang(from: string | null | undefined, skipLangs: readonly string[]): boolean {
  if (!from || from === 'und' || !skipLangs.length) return false;
  return skipLangs.some((s) => sameLanguageTag(from, s));
}

export type TranslatableCard = NoteCard | TodoCard;
