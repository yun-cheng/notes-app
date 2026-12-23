import { strToU8, zipSync } from 'fflate';
import { linkTitle, resolveTags, type CardIndex } from './cardIndex';
import { cardPages, displayTitle } from './content';
import { isStack, stackEntries, stacksOf } from './stacks';
import { toMarkdown } from './markdown';
import { modernCard } from './payload';
import { isRepeat, repeatWord } from './repeat';
import { isDateKey, isTimeKey } from './dates';
import { isMediaKind } from './mediaEntry';
import { CARD_TYPES, isCardColor, type Card, type JSONNode, type NoteCard, type Vault } from './types';

export interface MarkdownFile {
  path: string;
  text: string;
}

export const FOLDER = { note: 'notes', todo: 'todos', tag: 'tags' } as const;

const MAX_TIME_MS = 8.64e15;
const MAX_BACKUP_BYTES = 100 * 1024 * 1024;
const MAX_BACKUP_CARDS = 200_000;
const MAX_DOC_DEPTH = 64;

export function safeName(title: string, fallback = 'Untitled'): string {
  const name = title
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();
  return name.slice(0, 80).replace(/\.+$/, '').trim() || fallback;
}

const yamlString = (s: string) => JSON.stringify(s);
export const yamlId = (id: string) => (/^[A-Za-z0-9._-]+$/.test(id) ? id : JSON.stringify(id));
export const safeIso = (ms: number): string =>
  typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= MAX_TIME_MS ? new Date(ms).toISOString() : new Date(0).toISOString();

/** Detects sealed E2EE stand-in cards without importing `storage/`, plus `viewOnce` and expired disappearing cards. */
export function isExportHiddenCard(card: Card, now = Date.now()): boolean {
  if (Object.getOwnPropertySymbols(card).some((s) => s.description === 'sealed' && (card as unknown as Record<symbol, unknown>)[s] === true)) {
    return true;
  }
  const ephem = card as { viewOnce?: boolean; expiresAt?: number | null };
  if (ephem.viewOnce || (typeof ephem.expiresAt === 'number' && ephem.expiresAt <= now)) {
    return true;
  }
  return false;
}

/** Renders extra readable Markdown sections for card metadata that isn't inside `card.content`. */
export function extraCardMarkdown(card: Card): string {
  const blocks: string[] = [];
  if (card.replyTo) {
    const who = card.replyTo.authorName ? `${card.replyTo.authorName}: ` : '';
    const snippet = card.replyTo.quote || card.replyTo.preview || '';
    if (who || snippet) blocks.push(`> Replying to ${who}${snippet}`.trim());
  }
  if (card.location) {
    const coords = `${card.location.lat.toFixed(4)}, ${card.location.lng.toFixed(4)}`;
    blocks.push(card.location.label ? `Location: ${card.location.label} (${coords})` : `Location: ${coords}`);
  }
  if (card.type === 'note' && card.call) {
    const kind = card.call.kind === 'video' ? 'Video call' : 'Voice call';
    const dur = typeof card.call.duration === 'number' && card.call.duration > 0 ? ` (${card.call.duration}s)` : '';
    blocks.push(`${kind}: ${card.call.outcome}${dur}`);
  }
  if (card.feed) {
    const parts = [card.feed.source || card.feed.platform, card.feed.author, card.feed.url].filter(Boolean);
    if (parts.length) blocks.push(`Source: ${parts.join(' · ')}`);
  }
  return blocks.length ? `\n\n${blocks.join('\n\n')}` : '';
}

export function markdownFiles(index: CardIndex, now = Date.now()): MarkdownFile[] {
  const used = new Set<string>();
  const titleOf = (id: string, fallback: string) => {
    const target = index.byId.get(id);
    if (target && isExportHiddenCard(target, now)) return 'Private';
    return linkTitle(index, id, fallback);
  };

  return index.live
    .filter((card) => !isExportHiddenCard(card, now))
    .map((card) => {
      const headingTitle = card.title || displayTitle(card);
      const base = safeName(headingTitle);
      let path = `${FOLDER[card.type]}/${base}.md`;
      for (let n = 2; used.has(path.toLowerCase()); n++) path = `${FOLDER[card.type]}/${base} (${n}).md`;
      used.add(path.toLowerCase());

      const front = [`id: ${yamlId(card.id)}`, `type: ${card.type}`];
      front.push(`title: ${yamlString(card.title)}`);
      if (card.template) front.push('template: true');
      if (card.archived) front.push('archived: true');
      if (card.color) front.push(`color: ${card.color}`);
      if (card.pinnedAt) front.push(`pinned: ${safeIso(card.pinnedAt)}`);
      if (card.forwardedFrom) front.push(`forwardedFrom: ${yamlString(card.forwardedFrom)}`);
      if (card.location) {
        front.push(`location: ${yamlString(card.location.label ? `${card.location.label} (${card.location.lat}, ${card.location.lng})` : `${card.location.lat}, ${card.location.lng}`)}`);
      }
      if (card.type === 'todo') {
        front.push(`status: ${card.status}`);
        if (card.waiting) front.push('waiting: true');
        if (card.start) front.push(`start: ${card.start}`);
        if (card.due) front.push(`due: ${card.due}`);
        if (card.due && card.dueTime) front.push(`time: "${card.dueTime}"`);
        if (card.due && card.repeat) front.push(`repeat: ${repeatWord(card.repeat)}`);
      }
      const tags = resolveTags(index, card.tags);
      if (tags.length) front.push(`tags: [${tags.map((t) => yamlString(t.title)).join(', ')}]`);
      front.push(`created: ${safeIso(card.createdAt)}`, `updated: ${safeIso(card.updatedAt)}`);

      // The pages behind a card's front follow it, each under a heading of its own.
      const pages = cardPages(card).map((page, i) => `\n\n## Page ${i + 2}\n\n${toMarkdown(page, titleOf)}`).join('');
      // A stack lists its entries, in order, as links.
      const entries = isStack(card) ? stackEntries(card, index.byId, stacksOf(index)).filter((e) => !isExportHiddenCard(e, now)) : [];
      const stacked = entries.length ? `\n\n## In this stack\n\n${entries.map((e, i) => `${i + 1}. [[${titleOf(e.id, displayTitle(e))}]]`).join('\n')}` : '';
      const body = toMarkdown(card.content, titleOf) + pages + stacked + extraCardMarkdown(card);
      const heading = `# ${headingTitle}\n\n`;
      return { path, text: `---\n${front.join('\n')}\n---\n\n${heading}${body}\n` };
    });
}

export function zipMarkdown(files: MarkdownFile[]): Uint8Array {
  return zipSync(Object.fromEntries(files.map((f) => [f.path, strToU8(f.text)])));
}

import { BACKUP_FORMAT } from './backupFormat';
export { BACKUP_FORMAT };

export interface Backup {
  format: typeof BACKUP_FORMAT;
  version: 1;
  exportedAt: string;
  vaults: Vault[];
  cards: Card[];
}

function sanitizeVaultForBackup(vault: Vault): Vault {
  const { encryption: _enc, my_alias_id: _aliasId, ...rest } = vault;
  return { ...rest, pin: null };
}

function stripStaleNoteOnlyFields(card: Card): Card {
  if (card.type === 'note') return card;
  const raw = card as unknown as Record<string, unknown>;
  if (!('media' in raw || 'batch' in raw || 'stack' in raw || 'call' in raw)) return card;
  const { media: _m, batch: _b, stack: _s, call: _c, ...clean } = raw;
  return clean as unknown as Card;
}

export function makeBackup(vaults: Vault[], cards: Card[], now = Date.now()): Backup {
  const withheldIds = new Set(vaults.filter((v) => v.withheld).map((v) => v.id));
  const safeVaults = vaults.filter((v) => !v.withheld).map(sanitizeVaultForBackup);
  const safeCards = cards
    .filter((c) => !withheldIds.has(c.vaultId) && !isExportHiddenCard(c, now))
    .map(stripStaleNoteOnlyFields);
  return { format: BACKUP_FORMAT, version: 1, exportedAt: safeIso(now), vaults: safeVaults, cards: safeCards };
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MAX_TIME_MS;
const optional = <T>(v: T | undefined, ok: (v: T) => boolean) => v === undefined || ok(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string');
const isForbiddenKey = (k: string) => k === '__proto__' || k === 'constructor' || k === 'prototype';

function isValidNode(node: unknown, depth: number): node is JSONNode {
  if (depth > MAX_DOC_DEPTH || !isPlainObject(node)) return false;
  if (typeof node.type !== 'string' || !node.type) return false;
  if (node.attrs !== undefined && !isPlainObject(node.attrs)) return false;
  if (
    node.type === 'heading' &&
    node.attrs?.level !== undefined &&
    (typeof node.attrs.level !== 'number' || !Number.isInteger(node.attrs.level) || node.attrs.level < 1 || node.attrs.level > 6)
  ) {
    return false;
  }
  if (node.text !== undefined && typeof node.text !== 'string') return false;
  if (node.marks !== undefined) {
    if (!Array.isArray(node.marks)) return false;
    for (const m of node.marks) {
      if (!isPlainObject(m) || typeof m.type !== 'string' || !m.type) return false;
      if (m.attrs !== undefined && !isPlainObject(m.attrs)) return false;
    }
  }
  if (node.content !== undefined) {
    if (!Array.isArray(node.content)) return false;
    for (const child of node.content) {
      if (!isValidNode(child, depth + 1)) return false;
    }
  }
  return true;
}

function isValidDoc(v: unknown): v is JSONNode {
  return isPlainObject(v) && v.type === 'doc' && isValidNode(v, 0);
}

function isValidCall(v: unknown): boolean {
  if (v === null) return true;
  if (!isPlainObject(v)) return false;
  return (
    (v.kind === 'voice' || v.kind === 'video') &&
    typeof v.outcome === 'string' &&
    optional(v.group as unknown, (g) => typeof g === 'boolean') &&
    optional(v.callId as unknown, (id) => typeof id === 'string') &&
    optional(v.duration as number | undefined, (d) => typeof d === 'number' && Number.isFinite(d) && d >= 0) &&
    optional(v.participants as unknown, isStrings)
  );
}

function isValidLocation(v: unknown): boolean {
  if (v === null) return true;
  if (!isPlainObject(v)) return false;
  return (
    typeof v.lat === 'number' &&
    Number.isFinite(v.lat) &&
    v.lat >= -90 &&
    v.lat <= 90 &&
    typeof v.lng === 'number' &&
    Number.isFinite(v.lng) &&
    v.lng >= -180 &&
    v.lng <= 180 &&
    optional(v.label as unknown, (s) => s === null || typeof s === 'string')
  );
}

function isValidLiveLocation(v: unknown): boolean {
  if (v === null) return true;
  if (!isPlainObject(v)) return false;
  return (
    isTime(v.expiresAt) &&
    typeof v.active === 'boolean' &&
    isTime(v.updatedAt) &&
    optional(v.heading as unknown, (n) => typeof n === 'number' && Number.isFinite(n)) &&
    optional(v.speed as unknown, (n) => typeof n === 'number' && Number.isFinite(n))
  );
}

function isValidAuthor(v: unknown): boolean {
  if (v === null) return true;
  if (!isPlainObject(v)) return false;
  return (
    typeof v.id === 'string' &&
    typeof v.name === 'string' &&
    optional(v.picture as unknown, (p) => p === null || typeof p === 'string')
  );
}

function isValidReply(v: unknown): boolean {
  if (v === null) return true;
  if (!isPlainObject(v)) return false;
  return (
    typeof v.id === 'string' &&
    optional(v.authorName as unknown, (s) => typeof s === 'string') &&
    optional(v.preview as unknown, (s) => typeof s === 'string') &&
    optional(v.quote as unknown, (s) => typeof s === 'string')
  );
}

function isValidTelegramComing(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  return (
    (v.kind === 'photo' || v.kind === 'video') &&
    optional(v.look as unknown, (l) => l === 'round' || l === 'gif') &&
    optional(v.width as unknown, (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0) &&
    optional(v.height as unknown, (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0) &&
    optional(v.thumb as unknown, (t) => typeof t === 'string')
  );
}

function isValidTelegram(v: unknown): boolean {
  if (v === null) return true;
  if (!isPlainObject(v)) return false;
  return (
    typeof v.chat === 'string' &&
    typeof v.id === 'number' &&
    Number.isFinite(v.id) &&
    optional(v.coming as unknown, (c) => c === null || isValidTelegramComing(c))
  );
}

function isValidSentTranslation(v: unknown): boolean {
  if (v === null) return true;
  if (!isPlainObject(v)) return false;
  return (
    typeof v.from === 'string' &&
    typeof v.to === 'string' &&
    isStrings(v.pieces) &&
    typeof v.source === 'string'
  );
}

function isValidFeed(v: unknown): boolean {
  if (v === null) return true;
  if (!isPlainObject(v)) return false;
  return (
    typeof v.platform === 'string' &&
    optional(v.source as unknown, (s) => typeof s === 'string') &&
    optional(v.author as unknown, (s) => typeof s === 'string') &&
    optional(v.url as unknown, (s) => typeof s === 'string') &&
    optional(v.images as unknown, isStrings) &&
    optional(v.archivedImages as unknown, isStrings) &&
    optional(v.dcardImpressions as unknown, (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0) &&
    optional(v.dcardImpressionLabel as unknown, (s) => typeof s === 'string') &&
    optional(v.dcardAuthorGender as unknown, (g) => g === 'M' || g === 'F' || g === 'D') &&
    optional(v.dcardAuthorAvatar as unknown, (s) => typeof s === 'string') &&
    optional(v.dcardTopics as unknown, isStrings) &&
    optional(v.dcardQuotedPosts as unknown, (list) =>
      Array.isArray(list) &&
      list.every(
        (q) =>
          isPlainObject(q) &&
          typeof q.postId === 'string' &&
          typeof q.url === 'string' &&
          typeof q.title === 'string',
      ),
    ) &&
    optional(v.dcardComments as unknown, (list) =>
      Array.isArray(list) &&
      list.every(
        (c) =>
          isPlainObject(c) &&
          typeof c.floor === 'number' &&
          typeof c.author === 'string' &&
          typeof c.content === 'string' &&
          optional(c.subComments as unknown, (subs) =>
            Array.isArray(subs) &&
            subs.every(
              (s) =>
                isPlainObject(s) &&
                typeof s.subFloor === 'number' &&
                typeof s.author === 'string' &&
                typeof s.content === 'string',
            ),
          ),
      ),
    )
  );
}

function isValidPreview(v: unknown): boolean {
  if (v === null) return true;
  if (!isPlainObject(v)) return false;
  return (
    optional(v.links as unknown, (l) => l === 'card' || l === 'compact' || l === 'off') &&
    optional(v.photos as unknown, (p) => p === 'large' || p === 'thumbs' || p === 'off')
  );
}

/** Strips stale note-only fields carried onto a non-note by an older `changeType(note -> todo)` only when validly shaped. */
function normalizeRetypedCard(raw: Record<string, unknown>): Record<string, unknown> {
  if (raw.type === 'note') return raw;
  const hasNoteOnly = 'media' in raw || 'batch' in raw || 'stack' in raw || 'call' in raw;
  if (!hasNoteOnly) return raw;
  const copy = { ...raw };
  if ('media' in copy && (copy.media === undefined || copy.media === null || isMediaKind(copy.media))) delete copy.media;
  if ('batch' in copy && (copy.batch === undefined || copy.batch === null || typeof copy.batch === 'string')) delete copy.batch;
  if ('stack' in copy && (copy.stack === undefined || isStrings(copy.stack))) delete copy.stack;
  if ('call' in copy && (copy.call === undefined || isValidCall(copy.call))) delete copy.call;
  return copy;
}

/** Everything the app reads from a card is there and of the right kind, so a hand-edited backup can't bring in a card that breaks it. */
function isCard(value: unknown): value is Card {
  const c = value as Partial<Card> | null;
  if (
    !isPlainObject(c) ||
    typeof c.id !== 'string' ||
    !c.id ||
    isForbiddenKey(c.id) ||
    typeof c.vaultId !== 'string' ||
    isForbiddenKey(c.vaultId) ||
    !isTime(c.updatedAt) ||
    !isTime(c.createdAt) ||
    !optional(c.seq, (s) => typeof s === 'number' && Number.isFinite(s)) ||
    !optional(c.deleted, (d) => typeof d === 'boolean') ||
    typeof c.title !== 'string' ||
    !isValidDoc(c.content) ||
    !isStrings(c.tags) ||
    !optional(c.color, (color) => color === null || isCardColor(color)) ||
    !optional(c.archived, (a) => typeof a === 'boolean') ||
    !optional(c.template, (t) => typeof t === 'boolean') ||
    !optional(c.viewOnly, (v) => typeof v === 'boolean') ||
    !optional(c.silent, (v) => typeof v === 'boolean') ||
    !optional(c.viewOnce, (v) => typeof v === 'boolean') ||
    !optional(c.service, (v) => typeof v === 'boolean' || typeof v === 'string') ||
    !optional(c.forwardedFrom, (v) => v === null || typeof v === 'string') ||
    !optional(c.editedAt, (v) => v === null || isTime(v)) ||
    !optional(c.pinnedAt, (v) => v === null || isTime(v)) ||
    !optional(c.expiresAt, (v) => v === null || isTime(v)) ||
    !optional(c.location, isValidLocation) ||
    !optional(c.liveLocation, isValidLiveLocation) ||
    !optional(c.author, isValidAuthor) ||
    !optional(c.replyTo, isValidReply) ||
    !optional(c.telegram, isValidTelegram) ||
    !optional(c.sentTranslation, isValidSentTranslation) ||
    !optional(c.feed, isValidFeed) ||
    !optional(c.preview, isValidPreview) ||
    !optional(
      c.reactions,
      (r) =>
        r === null ||
        (isPlainObject(r) && Object.entries(r).every(([k, v]) => !isForbiddenKey(k) && isStrings(v))),
    ) ||
    !optional(c.position, (n) => typeof n === 'number' && Number.isFinite(n)) ||
    !optional((c as Partial<NoteCard>).stack, (s) => c.type === 'note' && isStrings(s)) ||
    !optional((c as Partial<NoteCard>).media, (m) => c.type === 'note' && (m === null || isMediaKind(m))) ||
    !optional((c as Partial<NoteCard>).batch, (b) => c.type === 'note' && (b === null || typeof b === 'string')) ||
    !optional((c as Partial<NoteCard>).call, (call) => c.type === 'note' && isValidCall(call)) ||
    !optional(c.back, (b) => b === null || isValidDoc(b)) ||
    !optional(c.pages, (pages) => pages === null || (Array.isArray(pages) && pages.every(isValidDoc))) ||
    !CARD_TYPES.includes(c.type as Card['type'])
  ) {
    return false;
  }
  if (c.type === 'todo') {
    return (
      (c.status === 'open' || c.status === 'done') &&
      (c.due === null || isDateKey(c.due)) &&
      optional(c.dueTime, (t) => t === null || isTimeKey(t)) &&
      optional(c.start, (s) => s === null || isDateKey(s)) &&
      optional(c.repeat, (r) => r === null || isRepeat(r)) &&
      optional(c.waiting, (w) => typeof w === 'boolean') &&
      (c.completedAt === null || isTime(c.completedAt))
    );
  }
  if (c.type === 'tag') {
    return (
      typeof c.pinned === 'boolean' &&
      optional(c.members, isStrings) &&
      optional(c.choice, (choice) => choice === 'one' || choice === 'many') &&
      optional(c.ordered, (o) => typeof o === 'boolean') &&
      optional(c.scope, (s) => s === 'vault')
    );
  }
  return true;
}

function isVault(value: unknown): value is Vault {
  const v = value as Partial<Vault> | null;
  return (
    isPlainObject(v) &&
    typeof v.id === 'string' &&
    !!v.id &&
    !isForbiddenKey(v.id) &&
    typeof v.name === 'string' &&
    optional(v.owner_id, (s) => typeof s === 'string') &&
    optional(v.lock, (l) => l === 'none' || l === 'pin') &&
    optional(v.created_at, isTime) &&
    optional(v.hidden, (h) => typeof h === 'boolean')
  );
}

/** Throws a user-readable error if `text` isn't a backup this app can restore. */
export function parseBackup(text: string): Backup {
  if (text.length > MAX_BACKUP_BYTES) {
    throw new Error('That backup file is too large to restore in one pass (over 100 MB).');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text, (key, val) => (isForbiddenKey(key) ? undefined : val));
  } catch {
    throw new Error('That file is not valid JSON.');
  }
  if (!isPlainObject(raw)) throw new Error('That file is not a backup from this app.');
  const data = raw as Partial<Backup>;
  if (data.format !== BACKUP_FORMAT) throw new Error('That file is not a backup from this app.');
  if (data.version !== 1) throw new Error(`This backup uses version ${String(data.version)}, which this app can't read.`);
  if (!Array.isArray(data.cards) || !Array.isArray(data.vaults)) {
    throw new Error('That backup is damaged: some cards or spaces are missing required fields.');
  }
  if (data.cards.length > MAX_BACKUP_CARDS) {
    throw new Error(`That backup has more than ${MAX_BACKUP_CARDS.toLocaleString()} cards and can’t be restored at once.`);
  }
  // A backup from before the diary was a vault holds diary cards, which come back as notes.
  const normalized = data.cards.map((c) => (isPlainObject(c) ? normalizeRetypedCard(modernCard(c)) : c));
  if (!normalized.every(isCard) || !data.vaults.every(isVault)) {
    throw new Error('That backup is damaged: some cards or spaces are missing required fields.');
  }
  // Deduplicate cards by ID keeping the newest updatedAt (later entry wins ties) so duplicate entries never clobber newer data.
  const byId = new Map<string, Card>();
  for (const card of normalized) {
    const prev = byId.get(card.id);
    if (!prev || card.updatedAt >= prev.updatedAt) byId.set(card.id, card);
  }
  const vaultsById = new Map<string, Vault>();
  for (const v of data.vaults) {
    const prev = vaultsById.get(v.id);
    if (!prev) {
      vaultsById.set(v.id, v);
    } else {
      vaultsById.set(v.id, {
        ...v,
        lock: prev.lock === 'pin' || v.lock === 'pin' ? 'pin' : v.lock,
        hidden: prev.hidden || v.hidden ? true : v.hidden,
        members_need_pin: prev.members_need_pin || v.members_need_pin ? true : v.members_need_pin,
        withheld: prev.withheld || v.withheld ? true : v.withheld,
        encryption: prev.encryption ?? v.encryption,
      });
    }
  }
  return {
    format: BACKUP_FORMAT,
    version: 1,
    exportedAt: typeof data.exportedAt === 'string' ? data.exportedAt : safeIso(0),
    vaults: [...vaultsById.values()],
    cards: [...byId.values()],
  };
}

/**
 * Strips cards belonging to private (`lock === 'pin'`, `hidden`, `members_need_pin`, `withheld`, or encrypted) spaces
 * from `backup` that no longer exist in `currentVaults` so restoring a backup never silently downgrades deleted
 * private spaces into the unencrypted default space.
 */
export function filterRestorableBackup(backup: Backup, currentVaults: readonly Pick<Vault, 'id'>[]): { backup: Backup; skippedPrivate: number } {
  const existing = new Set(currentVaults.map((v) => v.id));
  const isPrivateVault = (v: Vault) =>
    v.lock === 'pin' || !!v.hidden || !!v.members_need_pin || !!v.withheld || !!v.encryption;
  const missingPrivate = new Set(backup.vaults.filter((v) => isPrivateVault(v) && !existing.has(v.id)).map((v) => v.id));
  if (!missingPrivate.size) return { backup, skippedPrivate: 0 };
  const cards = backup.cards.filter((c) => !missingPrivate.has(c.vaultId));
  return {
    backup: { ...backup, cards },
    skippedPrivate: backup.cards.length - cards.length,
  };
}
