import { canonicalLang, extractCardTranslationPieces, sameLanguageTag } from './translatePieces';
import type { Card } from './types';

const KANA = /[\u3040-\u309f\u30a0-\u30ff]/g;
const HANGUL = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/g;
const THAI = /[\u0e00-\u0e7f]/g;
const ARABIC = /[\u0600-\u06ff\u0750-\u077f]/g;
const DEVANAGARI = /[\u0900-\u097f]/g;
const CYRILLIC = /[\u0400-\u04ff]/g;
const UKRAINIAN = /[іїєґІЇЄҐ]/g;
const HAN = /[\u4e00-\u9fff]/g;
const VIETNAMESE = /[ăâđêôơưĂÂĐÊÔƠƯắằẳẵặấầẩẫậếềểễệốồổỗộớờởỡợứừửữựẮẰẲẴẶẤẦẨẪẬẾỀỂỄỆỐỒỔỖỘỚỜỞỠỢỨỪỬỮỰ]/g;

// High-frequency characters unique to Traditional vs Simplified Chinese for script-level fallback.
const TRAD_HAN = /[這為說會來時國點開關對樣問話過發經動體學機書見現實應當進還麼產邊無頭義與萬裡長東風車門間聽請謝歡愛樂]/g;
const SIMP_HAN = /[这为说会来时国点开关对样问话过发经动体学机书见现实应当进还么产边无头义与万里长东风车门间听请谢欢爱乐]/g;

/** Normalizes a BCP 47 language code to the picker's canonical target codes (`zh-Hans`, `zh-Hant`, or base ISO code). */
export function normalizeTargetLanguage(code: string): string {
  const c = canonicalLang(code);
  if (c === 'zh-hans') return 'zh-Hans';
  if (c === 'zh-hant') return 'zh-Hant';
  return c;
}

/**
 * Fast, zero-dependency script-based language detector used as a fallback before LLM translation metadata exists.
 * Returns a target code for distinctive scripts (Japanese, Korean, Chinese, Thai, Arabic, Hindi, Russian/Ukrainian,
 * Vietnamese) and `null` for plain Latin text so Latin languages wait for real model detection rather than guessing.
 */
export function detectScriptLanguage(text: string): string | null {
  const clean = text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(^|\s)[@#][\p{L}\p{N}_-]+/gu, ' ')
    .trim();
  if (!clean) return null;

  const kana = clean.match(KANA)?.length ?? 0;
  if (kana >= 1) return 'ja';

  const hangul = clean.match(HANGUL)?.length ?? 0;
  if (hangul >= 1) return 'ko';

  const thai = clean.match(THAI)?.length ?? 0;
  if (thai >= 2) return 'th';

  const arabic = clean.match(ARABIC)?.length ?? 0;
  if (arabic >= 2) return 'ar';

  const devanagari = clean.match(DEVANAGARI)?.length ?? 0;
  if (devanagari >= 2) return 'hi';

  const cyrillic = clean.match(CYRILLIC)?.length ?? 0;
  if (cyrillic >= 2) {
    return (clean.match(UKRAINIAN)?.length ?? 0) >= 1 ? 'uk' : 'ru';
  }

  const han = clean.match(HAN)?.length ?? 0;
  if (han >= 1) {
    const trad = clean.match(TRAD_HAN)?.length ?? 0;
    const simp = clean.match(SIMP_HAN)?.length ?? 0;
    return trad > simp ? 'zh-Hant' : 'zh-Hans';
  }

  const vi = clean.match(VIETNAMESE)?.length ?? 0;
  if (vi >= 2) return 'vi';

  return null;
}

export interface InferredSendLanguage {
  /** Target BCP 47 language code to translate outgoing messages into. */
  code: string;
  /** True when inferred from actual conversation messages rather than generic fallback. */
  inferred: boolean;
  /** Where the inference came from (`reply`, `chat`, or `fallback`). */
  source: 'reply' | 'chat' | 'fallback';
}

const VALID_LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/**
 * Smartly picks the outgoing translation language for a space when `sendTo === 'auto'`.
 * Priority:
 *  1. The entry currently being replied to (if its detected language differs from `readingTo`).
 *  2. The dominant recent language written by other participants in the space (excluding `readingTo`), weighted by recency.
 *  3. Any recent foreign-language entry in the space (covers solo/imported spaces).
 *  4. `fallback` (typically English, or Simplified Chinese when reading in English).
 */
export function inferSendLanguage({
  cards,
  replyToId,
  accountId,
  myAliasId,
  readingTo,
  detectedFrom,
  fallback,
}: {
  cards: readonly Card[];
  replyToId?: string | null;
  accountId: string;
  myAliasId?: string | null;
  readingTo: string;
  detectedFrom: (cardId: string) => string | undefined;
  fallback: string;
}): InferredSendLanguage {
  const cardLang = (card: Card): string | null => {
    const cached = detectedFrom(card.id);
    if (cached && cached !== 'und' && VALID_LANG.test(cached)) return normalizeTargetLanguage(cached);
    const sentFrom = card.sentTranslation?.from;
    if (sentFrom && sentFrom !== 'und' && VALID_LANG.test(sentFrom)) return normalizeTargetLanguage(sentFrom);
    const pieces = extractCardTranslationPieces(card);
    if (!pieces) return null;
    return detectScriptLanguage(pieces.join(' '));
  };

  if (replyToId) {
    const target = cards.find((c) => c.id === replyToId && !c.deleted && !c.service);
    if (target) {
      const lang = cardLang(target);
      if (lang && !sameLanguageTag(lang, readingTo)) {
        return { code: lang, inferred: true, source: 'reply' };
      }
    }
  }

  const recent = cards
    .filter((c) => c.type !== 'tag' && !c.deleted && !c.archived && !c.template && !c.service)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 25);

  const scorePass = (list: readonly Card[]): string | null => {
    const scores = new Map<string, number>();
    list.forEach((c, idx) => {
      const lang = cardLang(c);
      if (!lang || sameLanguageTag(lang, readingTo)) return;
      // Weight newer messages slightly higher so language shifts in a chat take effect quickly.
      const weight = 1 + (list.length - idx) * 0.05;
      scores.set(lang, (scores.get(lang) ?? 0) + weight);
    });
    let best: string | null = null;
    let bestScore = 0;
    for (const [lang, score] of scores) {
      if (score > bestScore) {
        best = lang;
        bestScore = score;
      }
    }
    return best;
  };

  const isMine = (authorId: string) => authorId === accountId || (!!myAliasId && authorId === myAliasId);
  const others = recent.filter((c) => c.author?.id && !isMine(c.author.id));
  const fromOthers = scorePass(others);
  if (fromOthers) return { code: fromOthers, inferred: true, source: 'chat' };

  const fromAny = scorePass(recent);
  if (fromAny) return { code: fromAny, inferred: true, source: 'chat' };

  return { code: fallback, inferred: false, source: 'fallback' };
}
