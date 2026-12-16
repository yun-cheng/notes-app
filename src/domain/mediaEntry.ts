import { cardPages, fileAttachments, isAudio, isVideo, mediaItems, storedPages, type FileInfo, type Media } from './content';
import type { Entry } from './entry';
import type { StreamItem } from './stream';
import type { Card, JSONNode, MediaKind, NoteCard, TelegramComing, TodoCard } from './types';

export const MEDIA_KINDS: readonly MediaKind[] = ['photo', 'video', 'audio', 'file'];
export const isMediaKind = (v: unknown): v is MediaKind => typeof v === 'string' && (MEDIA_KINDS as readonly string[]).includes(v);

/** Plain caption limit for a pure media entry; longer prose stays a regular note with inline attachments. */
const MAX_CAPTION_CHARS = 280;
const MAX_CAPTION_PARAGRAPHS = 2;

function nodeMediaKind(node: JSONNode): MediaKind | null {
  if (node.type === 'photo' && typeof node.attrs?.id === 'string') return 'photo';
  if (node.type === 'file' && typeof node.attrs?.id === 'string') {
    const mime = typeof node.attrs.mime === 'string' ? node.attrs.mime : null;
    if (isVideo({ mime })) return 'video';
    if (isAudio({ mime })) return 'audio';
    return 'file';
  }
  return null;
}

function paragraphText(node: JSONNode): string {
  const parts: string[] = [];
  const visit = (n: JSONNode) => {
    if (n.type === 'text' && n.text) parts.push(n.text);
    else if (n.type === 'hardBreak') parts.push('\n');
    n.content?.forEach(visit);
  };
  visit(node);
  return parts.join('').trim();
}

function hasCardLink(node: JSONNode): boolean {
  if (node.type === 'cardLink') return true;
  return !!node.content?.some(hasCardLink);
}

/**
 * Inspects a note's blocks to see if it fits the pure media entry shape (1 attachment plus an optional short plain
 * caption, with no rich note blocks or extra pages). Returns its media kind, or null for a normal note.
 */
export function detectPureMediaKind(content: JSONNode, title = '', pages?: readonly JSONNode[] | null): MediaKind | null {
  if (title.trim() || pages?.length) return null;
  const blocks = content.content ?? [];
  let kind: MediaKind | null = null;
  let attachments = 0;
  let captionParas = 0;
  let captionChars = 0;
  for (const block of blocks) {
    const k = nodeMediaKind(block);
    if (k) {
      attachments++;
      if (attachments > 1) return null;
      kind = k;
      continue;
    }
    if (block.type !== 'paragraph' || hasCardLink(block)) return null;
    const text = paragraphText(block);
    if (!text) continue;
    captionParas++;
    captionChars += text.length;
    if (captionParas > MAX_CAPTION_PARAGRAPHS || captionChars > MAX_CAPTION_CHARS) return null;
  }
  return attachments === 1 ? kind : null;
}

/**
 * The kind of a pure photo, video, voice or file entry, or null for a regular note, todo, stack, template or tag.
 * Also falls back to null if a pure media entry was edited into a richer note (headings, extra pages, more attachments).
 */
export function mediaKindOf(card: Card | undefined): MediaKind | null {
  if (!card || card.type !== 'note' || Array.isArray(card.stack) || card.template || card.feed?.images?.length) return null;
  if (isMediaKind(card.media)) return detectPureMediaKind(card.content, card.title, cardPages(card));
  // One saved before entries said what they were (2026-12-06), or edited back down to it, is one too when it's an
  // attachment alone, without a word: otherwise it shows as an empty bubble over its attachment.
  const kind = detectPureMediaKind(card.content, card.title, cardPages(card));
  return kind && (card.content.content ?? []).every((b) => nodeMediaKind(b) || !paragraphText(b)) ? kind : null;
}

export const isPureMedia = (card: Card | undefined): card is NoteCard => mediaKindOf(card) !== null;

/** The caption text of a pure media entry (excluding any voice transcript), or empty string if none. */
export function mediaCaption(card: Card): string {
  const lines = (card.content.content ?? [])
    .filter((b) => b.type === 'paragraph')
    .map(paragraphText)
    .filter(Boolean);
  return lines.join('\n');
}

/** What a photo or file still to come from Telegram is said to be, after what it is: "📎 Photo (in Telegram)". */
export const COMING_NOTE = 'in Telegram';
const COMING_LINE = new RegExp(`^📎 .+ \\(${COMING_NOTE}\\)$`);

/**
 * A photo or video entry from Telegram whose picture is still to come (`TelegramSource.coming`), drawn at its shape
 * until it does: what's coming and its caption, the line standing in for it left out. Null for any other, and for
 * one with more than paragraphs of words, which shows them as written, with that line, until it comes.
 */
export function comingMedia(card: Card): { coming: TelegramComing; caption: string } | null {
  const coming = card.telegram?.coming;
  if (!coming || card.type !== 'note' || card.media) return null;
  const blocks = card.content.content ?? [];
  if (blocks.some((b) => b.type !== 'paragraph')) return null;
  const caption = blocks
    .map(paragraphText)
    .filter((line) => line && !COMING_LINE.test(line))
    .join('\n');
  return { coming, caption };
}

export type PureMediaPayload =
  | { kind: 'photo'; media: Media }
  | { kind: 'video'; media: Media; file: FileInfo }
  | { kind: 'audio' | 'file'; file: FileInfo };

/** The single attachment held by a pure media entry, or null if `card` isn't one. */
export function pureMediaPayload(card: Card): PureMediaPayload | null {
  const kind = mediaKindOf(card);
  if (!kind) return null;
  if (kind === 'photo') {
    const media = mediaItems(card.content)[0];
    return media && !media.video ? { kind: 'photo', media } : null;
  }
  const file = fileAttachments(card.content)[0];
  if (!file) return null;
  if (kind === 'video') {
    const media = mediaItems(card.content)[0];
    return media?.video ? { kind: 'video', media, file } : null;
  }
  return { kind, file };
}

/**
 * Turns media-only composer entries into pure photo, video, voice or file entries. Sending several photos/videos at
 * once splits into one entry per photo/video sharing a `batch` ID (so the stream groups them into a single collage
 * bubble while each photo stays independently editable, movable and deletable); rich notes stay notes as written.
 */
export function splitPureMediaEntries(entries: readonly Entry[], newBatchId: () => string): Entry[] {
  const out: Entry[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'note' || entry.title.trim() || entry.pages?.length || entry.template) {
      out.push(entry);
      continue;
    }
    const blocks = entry.content.content ?? [];
    const attachments: { node: JSONNode; kind: MediaKind }[] = [];
    const caption: JSONNode[] = [];
    let rich = false;
    let captionChars = 0;
    // How often it goes from words to attachments or back: more than once, and the words belong where they are.
    let turns = 0;
    let last: 'words' | 'media' | null = null;
    const turn = (to: 'words' | 'media') => {
      if (last && last !== to) turns++;
      last = to;
    };
    for (const block of blocks) {
      const k = nodeMediaKind(block);
      if (k) {
        turn('media');
        attachments.push({ node: block, kind: k });
        continue;
      }
      if (block.type !== 'paragraph' || hasCardLink(block)) {
        rich = true;
        break;
      }
      const text = paragraphText(block);
      if (!text) continue;
      turn('words');
      caption.push(block);
      captionChars += text.length;
      if (caption.length > MAX_CAPTION_PARAGRAPHS || captionChars > MAX_CAPTION_CHARS) {
        rich = true;
        break;
      }
    }
    if (rich || turns > 1 || attachments.length === 0) {
      out.push(entry);
      continue;
    }
    if (attachments.length === 1) {
      const { node, kind } = attachments[0];
      out.push({ ...entry, media: kind, content: { type: 'doc', content: [node, ...caption] } });
      continue;
    }
    const allVisual = attachments.every((a) => a.kind === 'photo' || a.kind === 'video');
    const batch = allVisual ? newBatchId() : undefined;
    attachments.forEach(({ node, kind }, i) => {
      out.push({
        ...entry,
        id: i === 0 ? entry.id : undefined,
        media: kind,
        ...(batch ? { batch } : {}),
        content: { type: 'doc', content: i === 0 ? [node, ...caption] : [node] },
      });
    });
  }
  return out;
}

export type StreamUnit =
  | { kind: 'single'; item: StreamItem; start: number }
  | { kind: 'batch'; batch: string; items: StreamItem[]; start: number };

/**
 * Groups consecutive stream items on the same day that are pure photo/video entries sharing a `batch` ID (same space
 * and author) into a single collage unit. A batch left with only one item shows as a normal single photo/video.
 */
export function groupMediaBatches(items: readonly StreamItem[], firstIndex = 0): StreamUnit[] {
  const units: StreamUnit[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    const kind = mediaKindOf(item.card);
    const batch = item.card.type === 'note' ? item.card.batch : undefined;
    if (batch && (kind === 'photo' || kind === 'video')) {
      const run: StreamItem[] = [item];
      let j = i + 1;
      while (j < items.length) {
        const next = items[j];
        const nextKind = mediaKindOf(next.card);
        if (
          next.card.type === 'note' &&
          next.card.batch === batch &&
          (nextKind === 'photo' || nextKind === 'video') &&
          next.card.vaultId === item.card.vaultId &&
          next.card.author?.id === item.card.author?.id
        ) {
          run.push(next);
          j++;
        } else {
          break;
        }
      }
      if (run.length > 1) {
        units.push({ kind: 'batch', batch, items: run, start: firstIndex + i });
        i = j;
        continue;
      }
    }
    units.push({ kind: 'single', item, start: firstIndex + i });
    i++;
  }
  return units;
}

/**
 * Checks whether a composer document is empty or holds only a short plain caption (at most 2 paragraphs and
 * `MAX_CAPTION_CHARS`, with no attachments, lists, headings, code blocks, or card links). Used to decide whether
 * picking/dropping/pasting photos should open the Telegram/WhatsApp-style Send Media sheet (`string`, possibly `''`)
 * or stay inline inside a rich note (`null`).
 */
export function extractShortCaption(doc: JSONNode): string | null {
  const blocks = doc.content ?? [];
  const lines: string[] = [];
  let chars = 0;
  for (const block of blocks) {
    if (block.type !== 'paragraph' || hasCardLink(block)) return null;
    // Styled words (bold, a link, hidden ones, which a plain caption would show) stay in the box, with the photos among them.
    if (block.content?.some((n) => nodeMediaKind(n) !== null || n.marks?.length)) return null;
    const text = paragraphText(block);
    if (!text) continue;
    lines.push(text);
    chars += text.length;
    if (lines.length > MAX_CAPTION_PARAGRAPHS || chars > MAX_CAPTION_CHARS) return null;
  }
  return lines.join('\n');
}

/** Builds a TipTap paragraph node for a photo/video caption (preserving line breaks as `hardBreak`), or null if blank. */
export function captionParagraph(caption: string): JSONNode | null {
  const trimmed = caption.trim();
  if (!trimmed) return null;
  const lines = trimmed.split(/\r?\n/);
  const content: JSONNode[] = [];
  lines.forEach((line, i) => {
    if (i > 0) content.push({ type: 'hardBreak' });
    if (line) content.push({ type: 'text', text: line });
  });
  return content.length ? { type: 'paragraph', content } : null;
}

/**
 * Updates or removes the caption paragraph on a pure media entry (`isPureMedia`), keeping its single attachment block
 * untouched. Returns `null` if the entry isn't a pure media entry or the caption is unchanged.
 */
export function withMediaCaption(card: Card, caption: string): JSONNode | null {
  if (!isPureMedia(card)) return null;
  const trimmed = caption.trim();
  if (trimmed === mediaCaption(card)) return null;
  const mediaBlock = (card.content.content ?? []).find((b) => nodeMediaKind(b) !== null);
  if (!mediaBlock) return null;
  const para = captionParagraph(trimmed);
  return { type: 'doc', content: para ? [mediaBlock, para] : [mediaBlock] };
}

function findMediaAlt(node: JSONNode, mediaId: string): string | undefined {
  if ((node.type === 'photo' || node.type === 'file') && node.attrs?.id === mediaId) {
    return typeof node.attrs.alt === 'string' ? node.attrs.alt.trim() : '';
  }
  for (const child of node.content ?? []) {
    const found = findMediaAlt(child, mediaId);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Reads the caption for a specific photo/video: the pure media entry's caption, or the block's `alt` inside a note. */
export function photoCaptionIn(card: NoteCard | TodoCard, mediaId: string): string {
  if (isPureMedia(card)) return mediaCaption(card);
  for (const doc of [card.content, ...storedPages(card)]) {
    const found = findMediaAlt(doc, mediaId);
    if (found !== undefined) return found;
  }
  return '';
}
