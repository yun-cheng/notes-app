import { previewParts } from '../domain/content';
import type { Card, JSONNode, SentTranslation } from '../domain/types';

/**
 * An entry's words as Telegram takes a message's (since 2026-12-10, writing back to a linked chat): the text, and its
 * formatting as Telegram's entities, at UTF-16 offsets as JavaScript counts them. The reverse of `textBlocks` in
 * `telegramImport.ts`: a paragraph a line, bold, italic, underline, strikethrough, code, hidden words (spoilers) and
 * links kept, a code block and a quote as Telegram's own blocks. What Telegram has no block for is written out as
 * its apps write it: a list's items as "• …" or "1. …", a checklist's as "☐ …" or "☑ …", a heading in bold.
 * Photos and files aren't words, and what stands in for one still to come, "📎 Photo (in Telegram)", isn't either.
 */
export interface TelegramText {
  text: string;
  entities: TelegramEntity[];
}

/** One of Telegram's entities, as its API names them (`tl.TypeMessageEntity`). */
export type TelegramEntity =
  | { _: 'messageEntityBold' | 'messageEntityItalic' | 'messageEntityUnderline' | 'messageEntityStrike' | 'messageEntityCode' | 'messageEntitySpoiler'; offset: number; length: number }
  | { _: 'messageEntityTextUrl'; offset: number; length: number; url: string }
  | { _: 'messageEntityPre'; offset: number; length: number; language: string }
  | { _: 'messageEntityBlockquote'; offset: number; length: number };

const MARKS: Record<string, TelegramEntity['_']> = {
  bold: 'messageEntityBold',
  italic: 'messageEntityItalic',
  underline: 'messageEntityUnderline',
  strike: 'messageEntityStrike',
  code: 'messageEntityCode',
  hidden: 'messageEntitySpoiler',
};

/** A line that stands in for a photo or file: still to come, too big, view-once, or left out of an export (`saveMessages.ts`). */
export const STAND_IN =
  /^(?:📎 .+ \((in Telegram|over 100 MB, in Telegram|over 25 MB, in Telegram|empty file, in Telegram|not in the export)\)|🔒 .+ \(view-once, in Telegram\))$/;

const textIn = (node: JSONNode): string => (node.type === 'text' ? (node.text ?? '') : (node.content ?? []).map(textIn).join(''));

const TELEGRAM_TEXT_LIMIT = 4096;

export function telegramText(
  card: Pick<Card, 'type' | 'title' | 'content'> & { status?: 'open' | 'done'; sentTranslation?: SentTranslation | null },
): TelegramText {
  let text = '';
  const entities: TelegramEntity[] = [];

  /** Writes a line's inline nodes, with their marks as entities. */
  const inline = (nodes: readonly JSONNode[], extra: TelegramEntity['_'][] = []) => {
    for (const n of nodes) {
      if (n.type === 'hardBreak') {
        text += '\n';
        continue;
      }
      if (n.type !== 'text') {
        // A mention, a link to an entry, or anything else inline: its words, if it has any.
        if (n.content) inline(n.content, extra);
        else if (typeof n.attrs?.label === 'string') text += n.attrs.label;
        continue;
      }
      const t = n.text ?? '';
      if (!t) continue;
      const offset = text.length;
      text += t;
      for (const kind of extra) entities.push({ _: kind, offset, length: t.length } as TelegramEntity);
      for (const m of n.marks ?? []) {
        const kind = MARKS[m.type];
        if (kind) entities.push({ _: kind, offset, length: t.length } as TelegramEntity);
        const href = m.type === 'link' && typeof m.attrs?.href === 'string' ? m.attrs.href : '';
        // A link that's its own words Telegram finds by itself.
        if (href && href !== t && href !== `https://${t}` && href !== `http://${t}`) entities.push({ _: 'messageEntityTextUrl', offset, length: t.length, url: href });
      }
    }
  };
  const newLine = () => {
    if (text) text += '\n';
  };

  const block = (node: JSONNode, prefix = '', extra: TelegramEntity['_'][] = []) => {
    switch (node.type) {
      case 'paragraph': {
        if (STAND_IN.test(textIn(node))) return;
        newLine();
        text += prefix;
        inline(node.content ?? [], extra);
        return;
      }
      case 'heading':
        newLine();
        text += prefix;
        inline(node.content ?? [], [...extra, 'messageEntityBold']);
        return;
      case 'codeBlock': {
        newLine();
        const offset = text.length;
        const code = textIn(node);
        text += code;
        if (code) entities.push({ _: 'messageEntityPre', offset, length: code.length, language: typeof node.attrs?.language === 'string' ? node.attrs.language : '' });
        return;
      }
      case 'blockquote': {
        newLine();
        const start = text.length;
        let first = true;
        for (const child of node.content ?? []) {
          // The quote's first line goes on the line just started.
          if (first && child.type === 'paragraph') {
            inline(child.content ?? [], extra);
            first = false;
          } else block(child, '', extra);
        }
        if (text.length > start) entities.push({ _: 'messageEntityBlockquote', offset: start, length: text.length - start });
        return;
      }
      case 'bulletList':
      case 'orderedList':
      case 'taskList': {
        let n = typeof node.attrs?.start === 'number' ? node.attrs.start : 1;
        for (const item of node.content ?? []) {
          const mark = node.type === 'bulletList' ? '• ' : node.type === 'orderedList' ? `${n++}. ` : item.attrs?.checked ? '☑ ' : '☐ ';
          (item.content ?? []).forEach((child, i) => block(child, i === 0 ? prefix + mark : prefix + '   ', extra));
        }
        return;
      }
      default:
        // Photos, files, a map, a divider: not words. Anything else with words in it is written out.
        if (node.content && node.content.some((c) => c.type === 'text' || c.content)) {
          for (const child of node.content) {
            if (child.type === 'text' || child.type === 'hardBreak') {
              newLine();
              inline(node.content);
              return;
            }
            block(child, prefix, extra);
          }
        }
    }
  };

  // A todo is its checkbox and title, then its notes.
  if (card.type === 'todo') text = `${card.status === 'done' ? '☑' : '☐'} ${card.title}`;
  for (const node of card.content.content ?? []) block(node);
  // Lines left empty at the end aren't sent; Telegram trims them anyway.
  const trimmed = text.replace(/\s+$/u, '');
  const origEntities = mergeEntities(
    entities
      .filter((e) => e.offset < trimmed.length)
      .map((e) => ({ ...e, length: Math.min(e.length, trimmed.length - e.offset) })),
  );

  // When sent with "Translate on send", external Telegram recipients don't have our app's native bilingual UI,
  // so send the translated text on top with the original quoted neatly underneath (when it still matches & fits).
  const sentTr = card.sentTranslation;
  if (sentTr && trimmed) {
    const masked = previewParts(card.content, (_id, label) => label, { hidden: 'mask' });
    const origPieces = [card.title.trim(), ...masked.flatMap((p) => (p.kind === 'text' ? [p.lines.join('\n')] : []))];
    if (sentTr.source === origPieces.join('\n') && sentTr.pieces.length === origPieces.length) {
      const trTitle = sentTr.pieces[0]?.trim() ?? '';
      const trBody = sentTr.pieces.slice(1).filter((p) => p.trim());
      const trLines =
        card.type === 'todo'
          ? [`${card.status === 'done' ? '☑' : '☐'} ${trTitle || card.title.trim()}`, ...trBody]
          : [...(trTitle ? [trTitle] : []), ...trBody];
      const trText = trLines.join('\n').replace(/\s+$/u, '');
      if (trText && trText !== trimmed) {
        const combined = `${trText}\n${trimmed}`;
        if (combined.length <= TELEGRAM_TEXT_LIMIT) {
          const shift = trText.length + 1;
          const shifted = origEntities.map((e) => ({ ...e, offset: e.offset + shift }));
          const quote: TelegramEntity = { _: 'messageEntityBlockquote', offset: shift, length: trimmed.length };
          return { text: combined, entities: mergeEntities([...shifted, quote]) };
        }
        return { text: trText, entities: [] };
      }
    }
  }

  return { text: trimmed, entities: origEntities };
}

/** Runs of the same formatting side by side, as words bold then bold and italic, made one, as Telegram keeps them. */
function mergeEntities(entities: TelegramEntity[]): TelegramEntity[] {
  const sorted = [...entities].sort((a, b) => a._.localeCompare(b._) || a.offset - b.offset);
  const out: TelegramEntity[] = [];
  for (const e of sorted) {
    const last = out.at(-1);
    const same = last && last._ === e._ && last.offset + last.length === e.offset && (!('url' in e) || ('url' in last && last.url === e.url)) && e._ !== 'messageEntityPre' && e._ !== 'messageEntityBlockquote';
    if (same) last.length += e.length;
    else out.push({ ...e });
  }
  return out.sort((a, b) => a.offset - b.offset || b.length - a.length);
}

/** A short, steady key for what an entry would send, to tell whether it changed since Telegram last had it. */
export function textKey(t: TelegramText): string {
  return hash(JSON.stringify([t.text, t.entities]));
}

/** The reactions an account has put on an entry, in a steady order, as a key. */
export function myReactions(reactions: Record<string, string[]> | null | undefined, me: string): string[] {
  return Object.entries(reactions ?? {})
    .filter(([, by]) => by.includes(me))
    .map(([emoji]) => emoji)
    .sort();
}

/** FNV-1a, 32 bits, twice with different starts: 16 hex digits. */
export function hash(s: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

/**
 * The random ID an entry is sent with, from its own ID, the same every time: Telegram takes a message with a random
 * ID it has seen from the account once, so an entry sent twice (two devices, or a retry after no answer) is one.
 */
export function randomIdHex(cardId: string): string {
  const hex = cardId.replace(/[^0-9a-f]/gi, '');
  return hex.length >= 16 ? hex.slice(0, 16).toLowerCase() : hash(cardId);
}
