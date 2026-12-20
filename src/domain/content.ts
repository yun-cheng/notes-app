import { callPresentation } from './calls';
import { feedPlatformLabel } from './feedParser';
import { normalizePhotoEdit, type PhotoEdit } from './photoEdit';
import { mediaKindOf } from './mediaEntry';
import { EMPTY_DOC, type Card, type JSONNode } from './types';

export function walk(node: JSONNode, visit: (n: JSONNode) => void): void {
  visit(node);
  node.content?.forEach((child) => walk(child, visit));
}

/** IDs of cards linked from the body, in order, without duplicates. */
export function linkedCardIds(content: JSONNode): string[] {
  const ids = new Set<string>();
  walk(content, (n) => {
    if (n.type === 'cardLink' && typeof n.attrs?.id === 'string') ids.add(n.attrs.id);
  });
  return [...ids];
}

/** `titleOf` lets previews and search use a linked card's current title, not the one stored when it was linked. */
export function plainText(content: JSONNode, titleOf?: (id: string, label: string) => string): string {
  const parts: string[] = [];
  const visit = (n: JSONNode) => {
    if (n.type === 'text' && n.text) parts.push(n.text);
    else if (n.type === 'cardLink') {
      const label = String(n.attrs?.label ?? '');
      parts.push(titleOf ? titleOf(String(n.attrs?.id), label) : label);
    }
    else if (n.type === 'hardBreak') parts.push(' ');
    // A voice message's words are the entry's words too, to be found by.
    else if (n.type === 'file' && typeof n.attrs?.transcript === 'string') parts.push(` ${n.attrs.transcript} `);
    n.content?.forEach(visit);
    if (n.content && n.type !== 'doc') parts.push(' ');
  };
  visit(content);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/** The title, or for a card without one, its first line of text; a pure media entry names itself, a stack is Stack. */
export function displayTitle(card: Card): string {
  // A pin's line has no words of its own: it says who pinned what (`spaceEvents.ts`).
  if (card.type === 'note' && card.service === 'pinned') return pinLine(card.author?.name || 'Someone', card.replyTo?.preview);
  // A structured call record names itself (for sidebar previews, replies, and notifications).
  if (card.type === 'note' && card.call) return callPresentation(card.call, false, card.author?.name).title;
  const title = card.title.trim() || firstLine(card.content);
  if (title) return title;
  if (card.type === 'note' && Array.isArray(card.stack)) return 'Stack';
  const media = card.type === 'note' ? card.media || mediaKindOf(card) : null;
  if (media) {
    // A sticker, a round video message and a GIF go by what they are, as Telegram names them.
    const look = media === 'photo' || media === 'video' ? mediaItems(card.content)[0]?.look : undefined;
    if (look) return { sticker: 'Sticker', round: 'Video message', gif: 'GIF' }[look];
    if (media === 'photo') return 'Photo';
    if (media === 'audio') return 'Voice message';
    const file = fileAttachments(card.content)[0];
    if (file?.name && file.name !== 'Untitled') return file.name;
    return media === 'video' ? 'Video' : 'File';
  }
  if (card.type !== 'tag' && card.feed) {
    const who = card.feed.author || card.feed.source;
    if (card.feed.images?.length) return who ? `${who} · Photo` : 'Photo';
    if (who) return who;
    return feedPlatformLabel(card.feed.platform);
  }
  return 'Untitled';
}

/** "Ann pinned “Saturday?”", the message quoted short, or "Ann pinned a message" without it. */
export function pinLine(who: string, quote?: string): string {
  const words = quote?.trim().replace(/\s+/g, ' ');
  return words ? `${who} pinned “${words.length > 40 ? `${words.slice(0, 39)}…` : words}”` : `${who} pinned a message`;
}

const FIRST_LINE_MAX = 80;

/** The first line of text in the body, shortened to fit a title. */
export function firstLine(content: JSONNode): string {
  // Hidden words stay hidden in a title made from them.
  const line = previewLines(content, undefined, false, 'mask').find((l) => l.trim())?.replace(/^(• |\d+\. )/, '').trim() ?? '';
  return line.length > FIRST_LINE_MAX ? `${line.slice(0, FIRST_LINE_MAX - 1).trimEnd()}…` : line;
}

/** Where a preview's first line is, when it's words and not code: the first line in its first part that isn't blank. */
function leadAt(parts: PreviewPart[]): number {
  const first = parts[0];
  return first?.kind === 'text' ? first.lines.findIndex((l) => l.trim()) : -1;
}

/**
 * The first line of a preview, as a name, when its text starts with words rather than code: what a stack with no
 * title of its own is called. '' when there's none.
 */
export function leadLine(parts: PreviewPart[]): string {
  const at = leadAt(parts);
  if (at < 0) return '';
  const line = (parts[0] as { lines: string[] }).lines[at].replace(/^(• |\d+\. )/, '').trim();
  return line.length > FIRST_LINE_MAX ? `${line.slice(0, FIRST_LINE_MAX - 1).trimEnd()}…` : line;
}

/** A preview without the line `leadLine` names, or the blank lines after it, for when that line is shown as its name. */
export function withoutLeadLine(parts: PreviewPart[]): PreviewPart[] {
  const at = leadAt(parts);
  if (at < 0) return parts;
  const lines = (parts[0] as { lines: string[] }).lines.slice(at + 1);
  while (lines.length && !lines[0].trim()) lines.shift();
  return lines.length ? [{ kind: 'text', lines }, ...parts.slice(1)] : parts.slice(1);
}

/** Wrap inline code in a bubble's lines (`previewParts` with `markCode`), so it can be shown as code. */
export const CODE_OPEN = '\uE000';
export const CODE_CLOSE = '\uE001';

/** Wrap hidden text in a bubble's lines (`previewParts` with `hidden: 'mark'`), so it can be shown blurred. */
export const HIDE_OPEN = '\uE002';
export const HIDE_CLOSE = '\uE003';
/** What hidden text stands as where it can't be blurred, like a title made from a note's first line. */
export const HIDDEN_MASK = '•••';

/**
 * Hidden text (`||words||`) in a preview: shown like any other, wrapped in `HIDE_OPEN`/`HIDE_CLOSE` for a bubble to
 * blur, or masked as `HIDDEN_MASK` where it can't be.
 */
export type HiddenText = 'show' | 'mark' | 'mask';

/** A block's text on one line, with card links as their titles; `markCode` wraps inline code in `CODE_OPEN`/`CODE_CLOSE`. */
export function inlineText(node: JSONNode, titleOf?: (id: string, label: string) => string, markCode = false, hidden: HiddenText = 'show'): string {
  if (node.type === 'text') {
    const text = node.text ?? '';
    const isHidden = hidden !== 'show' && !!text && !!node.marks?.some((m) => m.type === 'hidden');
    if (isHidden && hidden === 'mask') return HIDDEN_MASK;
    const shown = markCode && text && node.marks?.some((m) => m.type === 'code') ? `${CODE_OPEN}${text}${CODE_CLOSE}` : text;
    return isHidden ? `${HIDE_OPEN}${shown}${HIDE_CLOSE}` : shown;
  }
  if (node.type === 'hardBreak') return '\n';
  if (node.type === 'cardLink') {
    const label = String(node.attrs?.label ?? '');
    return titleOf ? titleOf(String(node.attrs?.id), label) : label;
  }
  const text = (node.content ?? []).map((n) => inlineText(n, titleOf, markCode, hidden)).join('');
  // Hidden runs side by side (bold and not) are one, and so are masks.
  return hidden === 'mark' ? text.replaceAll(`${HIDE_CLOSE}${HIDE_OPEN}`, '') : hidden === 'mask' ? text.replaceAll(`${HIDDEN_MASK}${HIDDEN_MASK}`, HIDDEN_MASK) : text;
}

/** A run of a document's text: lines of plain text, or a code block, kept as typed. */
export type PreviewPart = { kind: 'text'; lines: string[] } | { kind: 'code'; text: string; language: string | null; prefix: string };

interface PreviewOptions {
  /** Keeps photos and rules as lines of their own and marks quotes with "> ", for comparing versions. */
  full?: boolean;
  /** Wraps inline code in `CODE_OPEN`/`CODE_CLOSE`. */
  markCode?: boolean;
  /** How hidden text shows: as it is (the default), marked for a bubble to blur, or masked. */
  hidden?: HiddenText;
}

/**
 * A document as runs of text lines, with list markers, and code blocks between them, for a bubble to show code as
 * code. Trailing empty lines are dropped.
 */
export function previewParts(content: JSONNode, titleOf?: (id: string, label: string) => string, { full = false, markCode = false, hidden = 'show' }: PreviewOptions = {}): PreviewPart[] {
  const parts: PreviewPart[] = [];
  const line = (text: string) => {
    const last = parts[parts.length - 1];
    if (last?.kind === 'text') last.lines.push(text);
    else parts.push({ kind: 'text', lines: [text] });
  };
  const block = (node: JSONNode, prefix = '') => {
    switch (node.type) {
      case 'bulletList':
      case 'orderedList': {
        const start = Number(node.attrs?.start ?? 1);
        (node.content ?? []).forEach((item, i) => {
          const marker = node.type === 'bulletList' ? '• ' : `${start + i}. `;
          (item.content ?? []).forEach((child, j) => block(child, j === 0 ? prefix + marker : `${prefix}  `));
        });
        return;
      }
      case 'taskList':
        (node.content ?? []).forEach((item) => {
          const marker = item.attrs?.checked === true ? '☑ ' : '☐ ';
          (item.content ?? []).forEach((child, j) => block(child, j === 0 ? prefix + marker : `${prefix}  `));
        });
        return;
      case 'blockquote':
        (node.content ?? []).forEach((child) => block(child, full ? `${prefix}> ` : prefix));
        return;
      case 'doc':
        (node.content ?? []).forEach((child) => block(child, prefix));
        return;
      case 'photo':
        if (full) line(`${prefix}[Photo${node.attrs?.alt ? `: ${String(node.attrs.alt)}` : ''}]`);
        return;
      case 'file': {
        if (!full) return;
        const mime = String(node.attrs?.mime ?? '');
        line(`${prefix}[${isVideo({ mime }) ? 'Video' : isAudio({ mime }) ? 'Voice' : 'File'}: ${String(node.attrs?.name || 'Untitled')}]`);
        if (typeof node.attrs?.transcript === 'string' && node.attrs.transcript) line(`${prefix}“${node.attrs.transcript}”`);
        return;
      }
      case 'horizontalRule':
        if (full) line(`${prefix}———`);
        return;
      case 'codeBlock': {
        const language = typeof node.attrs?.language === 'string' && node.attrs.language ? node.attrs.language : null;
        parts.push({ kind: 'code', text: inlineText(node).replace(/\n+$/, ''), language, prefix });
        return;
      }
      default:
        `${prefix}${inlineText(node, titleOf, markCode, hidden)}`.split('\n').forEach(line);
    }
  };
  block(content);
  // Empty lines and empty code at the end are dropped.
  while (parts.length) {
    const last = parts[parts.length - 1];
    if (last.kind === 'code') {
      if (last.text.trim()) break;
      parts.pop();
      continue;
    }
    while (last.lines.length && !last.lines[last.lines.length - 1].trim()) last.lines.pop();
    if (last.lines.length) break;
    parts.pop();
  }
  return parts;
}

/**
 * A document as lines of text, with list markers; a code block's lines are lines too. A preview leaves out photos
 * and rules; `full` (for comparing versions) keeps them as lines of their own and marks quotes with "> ".
 */
export function previewLines(content: JSONNode, titleOf?: (id: string, label: string) => string, full = false, hidden: HiddenText = 'show'): string[] {
  return previewParts(content, titleOf, { full, hidden }).flatMap((p) => (p.kind === 'text' ? p.lines : p.text.split('\n').map((l, i) => (i === 0 ? p.prefix : p.prefix.replace(/\S/g, ' ')) + l)));
}

/** A web address in text. It stops before trailing punctuation or CJK punctuation, so "see https://a.com." or "https://lurl.cc/x，密碼1221" links just the address. */
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"'，。、；：！？（）【】「」『』《》]*[^\s<>"'.,;:!?)\]｝}，。、；：！？（）【】「」『』《》]/g;

/** Text cut into plain runs and web addresses, so the addresses can be shown as links. */
export function splitLinks(text: string): { text: string; href?: string }[] {
  const parts: { text: string; href?: string }[] = [];
  let at = 0;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const start = match.index ?? 0;
    if (start > at) parts.push({ text: text.slice(at, start) });
    parts.push({ text: match[0], href: match[0] });
    at = start + match[0].length;
  }
  if (at < text.length || !parts.length) parts.push({ text: text.slice(at) });
  return parts;
}

/** A line of typed text as text nodes, with web addresses made into links. */
function inlineWithLinks(line: string): JSONNode[] {
  const nodes: JSONNode[] = [];
  let at = 0;
  for (const match of line.matchAll(URL_IN_TEXT)) {
    const start = match.index ?? 0;
    if (start > at) nodes.push({ type: 'text', text: line.slice(at, start) });
    nodes.push({ type: 'text', text: match[0], marks: [{ type: 'link', attrs: { href: match[0] } }] });
    at = start + match[0].length;
  }
  if (at < line.length) nodes.push({ type: 'text', text: line.slice(at) });
  return nodes;
}

/** A body made from typed text: one paragraph per line, with web addresses as links. */
export function textToDoc(text: string): JSONNode {
  const lines = text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '').split('\n');
  return {
    type: 'doc',
    content: lines.map((line) => (line ? { type: 'paragraph', content: inlineWithLinks(line) } : { type: 'paragraph' })),
  };
}

/**
 * Words selected in a bubble, as a document to copy them by: its lines as paragraphs, with addresses as links, and
 * lines starting with the bubble's list markers (`• `, `1. `, `☐ `, `☑ `) as items of a list of that kind, one after
 * another in one list. The bubble shows nesting as room, not spaces, so the lists are flat.
 */
export function wordsToDoc(text: string): JSONNode {
  const blocks: JSONNode[] = [];
  const item = (rest: string, checked?: boolean): JSONNode => ({
    type: checked === undefined ? 'listItem' : 'taskItem',
    ...(checked === undefined ? {} : { attrs: { checked } }),
    content: [rest ? { type: 'paragraph', content: inlineWithLinks(rest) } : { type: 'paragraph' }],
  });
  for (const raw of text.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '').split('\n')) {
    const line = raw.trimStart();
    const marker = /^(?:(•)|(\d+)\.|(☐)|(☑)) /.exec(line);
    const last = blocks[blocks.length - 1];
    if (!marker) {
      blocks.push(raw ? { type: 'paragraph', content: inlineWithLinks(raw) } : { type: 'paragraph' });
      continue;
    }
    const rest = line.slice(marker[0].length);
    const kind = marker[1] ? 'bulletList' : marker[2] ? 'orderedList' : 'taskList';
    const node = kind === 'taskList' ? item(rest, !!marker[4]) : item(rest);
    if (last?.type === kind) last.content!.push(node);
    else blocks.push({ type: kind, ...(kind === 'orderedList' ? { attrs: { start: Number(marker[2]) } } : {}), content: [node] });
  }
  return { type: 'doc', content: blocks };
}

/** The words of a translation, one per line: its pieces (a title, then the lines of each part), blanks left out. */
const translationText = (pieces: string[]) => pieces.filter((p) => p.trim()).join('\n');

/** A translation as a page of its own, one paragraph per line. */
export const translationPage = (pieces: string[]): JSONNode => textToDoc(translationText(pieces));

/** Whether one of a card's pages has a translation's words on it already, in any case, so it isn't added twice. */
export function pagesHaveTranslation(pages: JSONNode[], pieces: string[]): boolean {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const words = pieces.map(norm).filter(Boolean);
  return words.length > 0 && pages.some((page) => {
    const text = norm(plainText(page));
    return words.every((w) => text.includes(w));
  });
}

/** Web addresses in the body, from links and from addresses typed as plain text, each once and in order. */
export function linkUrls(content: JSONNode): string[] {
  const urls = new Set<string>();
  walk(content, (n) => {
    if (n.type !== 'text') return;
    const link = n.marks?.find((m) => m.type === 'link');
    const href = link?.attrs?.href;
    if (typeof href === 'string' && /^https?:\/\//i.test(href)) urls.add(href);
    else for (const match of (n.text ?? '').matchAll(URL_IN_TEXT)) urls.add(match[0]);
  });
  return [...urls];
}

/** The site's name for display: "github.com" for "https://www.github.com/a/b". */
export function siteName(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

const IMAGE_PATH = /\.(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg)$/i;

/** Whether a web address points straight at a picture (a .jpg, .png and the like), not at a page that has one. */
export function isImageUrl(url: string): boolean {
  try {
    return IMAGE_PATH.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** How many items of the body's checklists are ticked, of how many, nested ones too; null when it has none. */
export function checklistProgress(content: JSONNode): { done: number; total: number } | null {
  let done = 0;
  let total = 0;
  walk(content, (n) => {
    if (n.type !== 'taskItem') return;
    total++;
    if (n.attrs?.checked === true) done++;
  });
  return total ? { done, total } : null;
}

/** Whether the body holds a photo: one of its own, or a link straight to a picture. A page's preview image isn't one. */
export function hasPhoto(content: JSONNode): boolean {
  return photoIds(content).length > 0 || linkUrls(content).some(isImageUrl);
}

/** IDs of photos in the body, in order. */
export function photoIds(content: JSONNode): string[] {
  const ids: string[] = [];
  walk(content, (n) => {
    if (n.type === 'photo' && typeof n.attrs?.id === 'string') ids.push(n.attrs.id);
  });
  return ids;
}

/** The photos a document shows: an edited one's edited copy, not the photo under it. */
export function shownPhotoIds(content: JSONNode): string[] {
  const ids: string[] = [];
  walk(content, (n) => {
    if (n.type === 'photo' && typeof n.attrs?.id === 'string') ids.push(displayPhotoId(n.attrs.id, photoFacts(n.attrs)));
  });
  return ids;
}

/**
 * A file attached in the body: its ID, and the name, type and size in bytes it was added with. A video also keeps
 * what it was found to be when added: a still from it (`poster`, a photo's ID), its size in pixels and its length in
 * seconds, each null when the browser adding it couldn't tell.
 */
export interface FileInfo {
  id: string;
  name: string;
  mime: string | null;
  size: number | null;
  poster?: string | null;
  width?: number | null;
  height?: number | null;
  duration?: number | null;
  /** A voice message's (any sound's) words, once transcribed, with the language heard and when each stretch starts. */
  transcript?: string | null;
  language?: string | null;
  cues?: Cue[];
  /** How loud a sound is along its length, as bars from 0 to 100, to draw it by. */
  peaks?: number[];
  /** A video's when and on what it was shot, as its file said. */
  taken?: string;
  camera?: PhotoCamera;
  /** Whether the user starred this video as a favorite (since 2026-12-06). */
  favorite?: boolean;
  /** How a video shows in a chat, when not as any other: a round video message, or a GIF that loops. */
  look?: MediaLook;
}

/**
 * How a photo or video shows in a chat when it's one of the kinds Telegram has (since 2026-12-10): a round video
 * message (`round`), a GIF that plays on its own, silent and looped (`gif`), or a sticker, on its own without a
 * bubble (`sticker`). Kept as `look` on its node.
 */
export type MediaLook = 'round' | 'gif' | 'sticker';
export const mediaLook = (v: unknown): MediaLook | undefined => (v === 'round' || v === 'gif' || v === 'sticker' ? v : undefined);

/** A stretch of a transcript, and when in the sound it starts, in seconds. */
export interface Cue {
  start: number;
  text: string;
}

const positive = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** Files attached in the body, in order. */
export function fileAttachments(content: JSONNode): FileInfo[] {
  const files: FileInfo[] = [];
  walk(content, (n) => {
    const a = n.attrs;
    if (n.type !== 'file' || typeof a?.id !== 'string') return;
    const file: FileInfo = {
      id: a.id,
      name: typeof a.name === 'string' && a.name ? a.name : 'Untitled',
      mime: typeof a.mime === 'string' && a.mime ? a.mime : null,
      size: typeof a.size === 'number' && a.size >= 0 ? a.size : null,
    };
    if (isVideo(file)) {
      file.poster = typeof a.poster === 'string' && a.poster ? a.poster : null;
      file.width = positive(a.width);
      file.height = positive(a.height);
      file.duration = positive(a.duration);
      // When and on what it was shot (since 2026-12-06), read as a photo's are.
      const { taken, camera, favorite } = photoFacts({ taken: a.taken, camera: a.camera, favorite: a.favorite });
      if (taken) file.taken = taken;
      if (camera) file.camera = camera;
      if (favorite) file.favorite = true;
      const look = mediaLook(a.look);
      if (look) file.look = look;
    }
    if (isAudio(file)) {
      file.duration = positive(a.duration);
      file.transcript = typeof a.transcript === 'string' ? a.transcript : null;
      file.language = typeof a.language === 'string' && a.language ? a.language : null;
      file.cues = Array.isArray(a.cues)
        ? a.cues.flatMap((c: unknown) => {
            const cue = c as Partial<Cue> | null;
            return typeof cue?.start === 'number' && Number.isFinite(cue.start) && cue.start >= 0 && typeof cue.text === 'string' ? [{ start: cue.start, text: cue.text }] : [];
          })
        : [];
      file.peaks = Array.isArray(a.peaks) ? a.peaks.filter((p: unknown): p is number => typeof p === 'number' && Number.isFinite(p)).map((p: number) => Math.max(0, Math.min(100, p))) : [];
    }
    files.push(file);
  });
  return files;
}

/** Whether an attached file is a video, to play where it is and show among the photos. */
export const isVideo = (file: Pick<FileInfo, 'mime'>) => !!file.mime && file.mime.startsWith('video/');

/** Whether an attached file is a sound, a voice message most often: it plays where it is, with its transcript. */
export const isAudio = (file: Pick<FileInfo, 'mime'>) => !!file.mime && file.mime.startsWith('audio/');

/** The attachment ID of the still shown for a video before it plays: kept beside it, as a photo. */
export const posterId = (videoId: string) => `${videoId}-poster`;

/** Whether an attachment is a video's still (`posterId`), which goes where its video goes. */
export const isPoster = (id: string) => id.endsWith('-poster');

/**
 * The file a photo was made from, kept beside the copy shown when that copy was shrunk for showing (since
 * 2026-12-05): as it came from the camera, its size in pixels and bytes as it was. An attachment of its own
 * (`originalId`), held by the photo's block (`original`), so it goes where the photo goes.
 */
export interface PhotoOriginal {
  id: string;
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
}

/** Companion motion video clip of a Live Photo or Android Motion Photo (since 2026-12-06). */
export interface PhotoMotion {
  id: string;
  mime: string;
  size: number;
  duration?: number | null;
}

/** What the camera said of how a photo was taken, as much as it said. */
export interface PhotoCamera {
  make?: string;
  model?: string;
  lens?: string;
  /** The aperture's f-number, the exposure in seconds, the ISO, and the focal length in mm (and as on 35 mm film). */
  f?: number;
  exposure?: number;
  iso?: number;
  focal?: number;
  focal35?: number;
}

/**
 * What a photo knows of itself, read from its file when it was added (since 2026-12-05): when it was taken, on the
 * camera's clock (`2024-05-03T14:22:10`, with `+09:00` when the camera said where on Earth that clock was); where,
 * only where the space keeps locations; on what camera; and its original, when the copy shown was shrunk.
 */
export interface PhotoFacts {
  taken?: string;
  place?: { lat: number; lng: number };
  camera?: PhotoCamera;
  original?: PhotoOriginal;
  /** Whether this photo or video is starred as a favorite (since 2026-12-06). */
  favorite?: boolean;
  /** Non-destructive edit parameters (since 2026-12-06); original stays untouched. */
  edit?: PhotoEdit;
  /** Attachment ID of the rendered edited display copy, when `edit` is set. */
  edited?: string;
  /** Original unedited display dimensions so reverting restores the exact aspect ratio. */
  baseWidth?: number | null;
  baseHeight?: number | null;
  /** Companion motion clip for a Live Photo or Motion Photo (since 2026-12-06). */
  motion?: PhotoMotion;
}

/** The attachment ID of a photo's original file (`PhotoOriginal`). */
export const originalId = (photoId: string) => `${photoId}-original`;

/** The photo an original was shrunk into, by its ID. */
export const photoOf = (originalId: string) => originalId.replace(/-original$/, '');

/** Whether an attachment is a photo's original (`originalId`), which goes where its photo goes. */
export const isOriginal = (id: string) => id.endsWith('-original');

/** The attachment ID of a Live Photo / Motion Photo's companion video clip (`PhotoMotion`). */
export const motionId = (photoId: string) => `${photoId}-motion`;

/** A Telegram animated sticker's file: a Lottie animation, gzipped (`.tgs`). */
export const STICKER_ANIMATION_MIME = 'application/x-tgsticker';

/**
 * Whether a photo's companion is an animated sticker's animation (since 2026-12-10) rather than a Live Photo's clip:
 * kept in the same place, so it goes wherever its still goes (the Trash, another space, an encrypted one).
 */
export const isStickerAnimation = (motion: PhotoMotion | undefined): boolean => motion?.mime === STICKER_ANIMATION_MIME;

/** A photo's Live or Motion Photo clip, to play on hover and mark Live: none for an animated sticker's animation. */
export const liveMotion = (facts: PhotoFacts | undefined): PhotoMotion | undefined => (facts?.motion && !isStickerAnimation(facts.motion) ? facts.motion : undefined);

/** Whether an attachment is a photo's Live/motion video clip (`motionId`), which goes where its photo goes. */
export const isMotion = (id: string) => id.endsWith('-motion');

const TAKEN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?([+-]\d{2}:\d{2}|Z)?$/;
const text = (v: unknown, max = 120) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const finite = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
const dims = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null);

/** A photo block's facts (`PhotoFacts`), each only when it's what it should be. */
export function photoFacts(attrs: Record<string, unknown> | undefined): PhotoFacts {
  if (!attrs) return {};
  const facts: PhotoFacts = {};
  if (typeof attrs.taken === 'string' && TAKEN.test(attrs.taken)) facts.taken = attrs.taken;
  const place = attrs.place as { lat?: unknown; lng?: unknown } | null | undefined;
  if (place && typeof place.lat === 'number' && typeof place.lng === 'number' && Math.abs(place.lat) <= 90 && Math.abs(place.lng) <= 180) facts.place = { lat: place.lat, lng: place.lng };
  const cam = attrs.camera as Record<string, unknown> | null | undefined;
  if (cam && typeof cam === 'object') {
    const camera: PhotoCamera = {};
    for (const key of ['make', 'model', 'lens'] as const) if (text(cam[key])) camera[key] = text(cam[key]);
    for (const key of ['f', 'exposure', 'iso', 'focal', 'focal35'] as const) if (finite(cam[key])) camera[key] = finite(cam[key]);
    if (Object.keys(camera).length) facts.camera = camera;
  }
  const o = attrs.original as Record<string, unknown> | null | undefined;
  if (o && typeof o.id === 'string' && o.id && typeof o.size === 'number' && o.size > 0)
    facts.original = { id: o.id, name: text(o.name, 200) ?? 'Photo', mime: text(o.mime, 100) ?? 'application/octet-stream', size: o.size, width: dims(o.width), height: dims(o.height) };
  if (attrs.favorite === true) facts.favorite = true;
  const edit = normalizePhotoEdit(attrs.edit);
  if (edit) facts.edit = edit;
  if (typeof attrs.edited === 'string' && attrs.edited) facts.edited = attrs.edited;
  const bw = dims(attrs.baseWidth);
  const bh = dims(attrs.baseHeight);
  if (bw && bh) {
    facts.baseWidth = bw;
    facts.baseHeight = bh;
  }
  const m = attrs.motion as Record<string, unknown> | null | undefined;
  if (m && typeof m.id === 'string' && m.id && typeof m.size === 'number' && m.size > 0) {
    facts.motion = {
      id: m.id,
      mime: text(m.mime, 100) ?? 'video/mp4',
      size: m.size,
      ...(positive(m.duration) ? { duration: positive(m.duration) } : {}),
    };
  }
  return facts;
}

/** The attachment ID to display for a photo (its rendered edited copy when edited, otherwise its own ID). */
export const displayPhotoId = (id: string, facts?: PhotoFacts): string => facts?.edited || id;

/** Attachment IDs of edited display copies held by photo blocks in the body, in order. */
export function photoEditedIds(content: JSONNode): string[] {
  const found: string[] = [];
  walk(content, (n) => {
    if (n.type !== 'photo') return;
    const { edited } = photoFacts(n.attrs);
    if (edited) found.push(edited);
  });
  return found;
}

/** The companion motion video clips of Live/Motion photos in the body, in order. */
export function photoMotions(content: JSONNode): PhotoMotion[] {
  const found: PhotoMotion[] = [];
  walk(content, (n) => {
    if (n.type !== 'photo') return;
    const { motion } = photoFacts(n.attrs);
    if (motion) found.push(motion);
  });
  return found;
}

/** The originals of the photos in the body, in order. */
export function photoOriginals(content: JSONNode): PhotoOriginal[] {
  const found: PhotoOriginal[] = [];
  walk(content, (n) => {
    if (n.type !== 'photo') return;
    const { original } = photoFacts(n.attrs);
    if (original) found.push(original);
  });
  return found;
}

/** The facts of the photo `id` in these documents (a card's pages), or none. */
export function photoFactsIn(docs: readonly JSONNode[], id: string): PhotoFacts {
  let facts: PhotoFacts = {};
  for (const doc of docs)
    walk(doc, (n) => {
      if (n.type === 'photo' && n.attrs?.id === id) facts = photoFacts(n.attrs);
    });
  return facts;
}

/** A photo or a video, as they show together: under an entry, full screen and on the Photos page. */
export interface Media {
  id: string;
  /** Set for a video. */
  video?: FileInfo;
  /** A photo's, when it has any. */
  facts?: PhotoFacts;
  /**
   * Its width over its height, when the entry says: a video's, and a photo's added since 2026-11-26 (its node's
   * `width` and `height`), so it can be laid out at its shape before it loads.
   */
  ratio?: number;
  /** A sticker's, a round video's or a GIF's look in a chat. */
  look?: MediaLook;
}

/** A width over a height, when both are known and real. */
const ratioOf = (width: unknown, height: unknown): number | undefined =>
  typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0 ? width / height : undefined;

/** The photos and videos in the body, in order. */
export function mediaItems(content: JSONNode): Media[] {
  const items: Media[] = [];
  walk(content, (n) => {
    if (n.type === 'photo' && typeof n.attrs?.id === 'string') {
      const ratio = ratioOf(n.attrs.width, n.attrs.height);
      const facts = photoFacts(n.attrs);
      const look = mediaLook(n.attrs.look);
      items.push({ id: n.attrs.id, ...(ratio ? { ratio } : {}), ...(Object.keys(facts).length ? { facts } : {}), ...(look ? { look } : {}) });
    } else if (n.type === 'file') {
      const [file] = fileAttachments(n);
      const ratio = file && ratioOf(file.width, file.height);
      const facts: PhotoFacts = { ...(file?.taken ? { taken: file.taken } : {}), ...(file?.camera ? { camera: file.camera } : {}), ...(file?.favorite ? { favorite: true } : {}) };
      if (file && isVideo(file)) items.push({ id: file.id, video: file, ...(ratio ? { ratio } : {}), ...(Object.keys(facts).length ? { facts } : {}), ...(file.look ? { look: file.look } : {}) });
    }
  });
  return items;
}

/** A video's length as a player shows it: "0:07", "4:05", "1:02:09". */
export function clipLength(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const two = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
}

/** A document with no words, no photos and no files. */
export const isEmptyDoc = (doc: JSONNode) => plainText(doc) === '' && photoIds(doc).length === 0 && fileAttachments(doc).length === 0;

type Paged = Pick<Card, 'type' | 'pages' | 'back'>;
export const isDocNode = (d: unknown): d is JSONNode => typeof d === 'object' && d !== null && (d as JSONNode).type === 'doc';

/**
 * The pages behind a card's front, as kept, blank ones included: its `pages`, or a card's `back` from before it
 * could have more than one.
 */
export function storedPages(card: Paged): JSONNode[] {
  if (card.type === 'tag') return [];
  if (Array.isArray(card.pages)) return card.pages.filter(isDocNode);
  return isDocNode(card.back) ? [card.back] : [];
}

/** The pages behind a card's front that have something on them, in order: what turning it over shows. */
export const cardPages = (card: Paged): JSONNode[] => storedPages(card).filter((p) => !isEmptyDoc(p));

/** Its pages after the first, as a change to the card: none left is none, and an old `back` is cleared. */
function pagesPatch(card: Paged, pages: JSONNode[]): { pages: JSONNode[] | null; back?: null } {
  // Blank pages at the end are nothing to turn to.
  let end = pages.length;
  while (end > 0 && isEmptyDoc(pages[end - 1])) end--;
  return { pages: end ? pages.slice(0, end) : null, ...(card.back != null ? { back: null } : {}) };
}

/** A card with page `i` after the first (0 is the second) written as `doc`; one past the last adds a page. */
export function withPage(card: Paged, i: number, doc: JSONNode) {
  const pages = [...storedPages(card)];
  pages[i] = doc;
  return pagesPatch(card, Array.from(pages, (p) => p ?? EMPTY_DOC));
}

/** A card with page `i` after the first taken out, the ones after it moving up. */
export function withoutPage(card: Paged, i: number) {
  return pagesPatch(card, storedPages(card).filter((_, j) => j !== i));
}

/** A card with one more page at the end, after its last page that has something on it. */
export const withNewPage = (card: Paged, doc: JSONNode) => pagesPatch(card, [...(pagesPatch(card, storedPages(card)).pages ?? []), doc]);

/** How a card's attached location is shown: its place name, or formatted coordinates. */
export function formatLocation(loc: { lat: number; lng: number; label?: string }): string {
  const label = loc.label?.trim();
  return label || `${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)}`;
}

/** A Maps link for a card's attached location. */
export function locationMapUrl(loc: { lat: number; lng: number; label?: string }): string {
  return `https://maps.google.com/?q=${loc.lat},${loc.lng}`;
}

/** A note or todo the user opened but never wrote anything in. A photo, file, or location counts as something. */
export function isBlank(card: Card): boolean {
  if (card.type === 'tag') return false;
  // A stack is something, even before it's named, and so is a line about the chat, a call record, or a feed post with media/link.
  if (card.type === 'note' && (Array.isArray(card.stack) || card.service || card.call)) return false;
  if (card.feed && (card.feed.images?.length || card.feed.url)) return false;
  return !card.location && card.title.trim() === '' && card.tags.length === 0 && isEmptyDoc(card.content);
}
