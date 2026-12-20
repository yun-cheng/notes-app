import { displayTitle, pinLine } from './content';
import { effectiveExpiresAt, isChatSpace, isFeedSpace, isOneOnOne, isSavedMessages } from './chatSettings';
import { resolveLockedDisplay } from './lockedDisplay';
import { sortVaults } from './locks';
import type { Card, Vault } from './types';

/** A user-defined tab grouping specific vaults / chat rooms. */
export interface ChatFolder {
  id: string;
  name: string;
  vaultIds: string[];
}

export const BUILTIN_ALL = 'all';
export const BUILTIN_FEEDS = 'feeds';
export const BUILTIN_SHARED = 'shared';
export const BUILTIN_PERSONAL = 'personal';

const MAX_FOLDERS = 20;
const MAX_FOLDER_NAME = 40;
const MAX_FOLDER_SPACES = 200;
const FOLDER_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The folder Telegram's chats go into, made the first time one comes in (the owner's ask, 2026-12-10). */
export const TELEGRAM_FOLDER = 'telegram';

/**
 * The folders with a space put in the Telegram one, which is made, last of the tabs, if there's none; null if it's in
 * it already, or there's no room for it (as many folders, or spaces in one, as are kept).
 */
export function withTelegramFolder(folders: readonly ChatFolder[], vaultId: string): ChatFolder[] | null {
  const had = folders.find((f) => f.id === TELEGRAM_FOLDER);
  if (!had) return folders.length < MAX_FOLDERS ? [...folders, { id: TELEGRAM_FOLDER, name: 'Telegram', vaultIds: [vaultId] }] : null;
  if (had.vaultIds.includes(vaultId) || had.vaultIds.length >= MAX_FOLDER_SPACES) return null;
  return folders.map((f) => (f === had ? { ...f, vaultIds: [...f.vaultIds, vaultId] } : f));
}

/** Validates and normalizes an array of chat folders from API input or storage; returns undefined if invalid. */
export function parseChatFolders(raw: unknown): ChatFolder[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_FOLDERS) return undefined;
  const seen = new Set<string>();
  const out: ChatFolder[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== 'string' || !FOLDER_ID.test(obj.id) || seen.has(obj.id)) return undefined;
    if (obj.id === BUILTIN_ALL || obj.id === BUILTIN_FEEDS || obj.id === BUILTIN_SHARED || obj.id === BUILTIN_PERSONAL) return undefined;
    if (typeof obj.name !== 'string') return undefined;
    const name = obj.name.trim();
    if (!name || name.length > MAX_FOLDER_NAME) return undefined;
    if (!Array.isArray(obj.vaultIds) || obj.vaultIds.length > MAX_FOLDER_SPACES) return undefined;
    const vaultIds: string[] = [];
    for (const vid of obj.vaultIds) {
      if (typeof vid !== 'string' || !vid || vid.length > 80) return undefined;
      if (!vaultIds.includes(vid)) vaultIds.push(vid);
    }
    seen.add(obj.id);
    out.push({ id: obj.id, name, vaultIds });
  }
  return out;
}

/**
 * Lenient reader for persisted `users.chat_folders` rows: remaps any legacy
 * custom folder whose ID collides with the built-in `feeds` tab instead of
 * rejecting and dropping the entire folders array for existing users.
 */
export function parseStoredChatFolders(raw: unknown): ChatFolder[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_FOLDERS) return undefined;
  const existingIds = new Set<string>();
  for (const item of raw) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const id = (item as Record<string, unknown>).id;
      if (typeof id === 'string') existingIds.add(id);
    }
  }
  const normalized = raw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const obj = item as Record<string, unknown>;
    if (obj.id !== BUILTIN_FEEDS) return item;
    let candidate = 'feeds-custom';
    let n = 2;
    while (existingIds.has(candidate)) candidate = `feeds-custom-${n++}`;
    existingIds.add(candidate);
    return { ...obj, id: candidate };
  });
  return parseChatFolders(normalized);
}

export interface VaultActivity {
  /** Created timestamp of the newest live non-archived entry in this vault, or 0 if empty/locked. */
  lastAt: number;
  /** Compact 1-line last-message preview (with sender prefix for shared vaults), or lock status. */
  preview: string;
  /** Compact Telegram-style relative timestamp (e.g. "now", "5m", "3:45 PM", "Yesterday", "Mon", "Nov 12"). */
  timeLabel: string;
  /** Newest live non-archived entry in this vault (omitted when withheld/locked/empty), for translated previews. */
  lastCard?: Card;
  /** Sender prefix ("You" or author name) when shown before the preview in multi-person chat rooms. */
  senderPrefix?: string;
}

/** Compact relative timestamp for chat-list rows. */
export function formatChatTime(ms: number, now: number): string {
  if (!ms || ms <= 0) return '';
  const diff = now - ms;
  if (diff >= 0 && diff < 60_000) return 'now';
  if (diff >= 0 && diff < 60 * 60_000) return `${Math.floor(diff / 60_000)}m`;
  const d = new Date(ms);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  const yesterday = new Date(n);
  yesterday.setDate(n.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  if (diff >= 0 && diff < 6 * 24 * 60 * 60_000) {
    return d.toLocaleDateString([], { weekday: 'short' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

/** Computes last-message preview and relative timestamp for every vault in a single linear pass over live cards. */
export function computeVaultActivity(
  vaults: readonly Vault[],
  liveCards: readonly Card[],
  sharedInto: ReadonlyMap<string, readonly string[]>,
  locked: ReadonlySet<string>,
  accountId: string,
  now = Date.now(),
  lockedLastAt?: ReadonlyMap<string, number>,
): Map<string, VaultActivity> {
  const latestByVault = new Map<string, Card>();
  // Who else has written in each, up to two, to tell a chat with one person (`isOneOnOne`).
  const othersByVault = new Map<string, Set<string>>();
  const vaultById = new Map(vaults.map((v) => [v.id, v]));
  for (const card of liveCards) {
    if (card.type === 'tag' || card.archived || card.template) continue;
    const exp = effectiveExpiresAt(card, vaultById.get(card.vaultId)?.chat);
    if (exp !== null && exp <= now) continue;
    if (card.author && card.author.id !== accountId) {
      const others = othersByVault.get(card.vaultId) ?? new Set<string>();
      if (others.size < 2) othersByVault.set(card.vaultId, others.add(card.author.id));
    }
    const prev = latestByVault.get(card.vaultId);
    if (!prev || card.createdAt > prev.createdAt) latestByVault.set(card.vaultId, card);
    const extra = sharedInto.get(card.id);
    if (extra) {
      for (const vid of extra) {
        const prevExtra = latestByVault.get(vid);
        if (!prevExtra || card.createdAt > prevExtra.createdAt) latestByVault.set(vid, card);
      }
    }
  }

  const out = new Map<string, VaultActivity>();
  for (const v of vaults) {
    if (v.withheld) {
      out.set(v.id, { lastAt: 0, preview: v.encryption ? 'Waiting to be let in' : 'Set a PIN to view', timeLabel: '' });
      continue;
    }
    if (locked.has(v.id)) {
      const display = resolveLockedDisplay(v, true);
      const lastAt = lockedLastAt?.get(v.id) ?? 0;
      out.set(v.id, { lastAt, preview: display.preview, timeLabel: lastAt > 0 ? formatChatTime(lastAt, now) : '' });
      continue;
    }
    const last = latestByVault.get(v.id);
    if (!last) {
      out.set(v.id, { lastAt: 0, preview: v.chat?.description || 'No messages yet', timeLabel: '' });
      continue;
    }
    const own = (id: string | undefined) => !!id && (id === accountId || (!!v.my_alias_id && id === v.my_alias_id));
    // One's own pin says You, as in the chat; view-once entries never expose their contents in the sidebar preview.
    const viewOnceText = last.viewOnce
      ? last.type === 'note' && last.media === 'photo'
        ? 'View-once photo'
        : last.type === 'note' && last.media === 'video'
          ? 'View-once video'
          : 'View-once message'
      : null;
    const text = viewOnceText ?? (last.type === 'note' && last.service === 'pinned' && own(last.author?.id) ? pinLine('You', last.replyTo?.preview) : displayTitle(last));
    let preview = text;
    let senderPrefix: string | undefined;
    // Who wrote it, in a chat with others; not in one with one person, as Telegram and WhatsApp leave it out there.
    if (isChatSpace(v) && !isOneOnOne(v, othersByVault.get(v.id)?.size ?? 0) && !isSavedMessages(v) && last.author && !(last.type === 'note' && last.service)) {
      senderPrefix = own(last.author.id) ? 'You' : last.author.name;
      preview = `${senderPrefix}: ${text}`;
    }
    out.set(v.id, {
      lastAt: last.createdAt,
      preview,
      timeLabel: formatChatTime(last.createdAt, now),
      ...(last.viewOnce ? {} : { lastCard: last }),
      ...(senderPrefix ? { senderPrefix } : {}),
    });
  }
  return out;
}

/** Sorts vaults with pinned vaults first (most recently pinned first), then most recently active rooms, falling back to the standard vault order. */
export function sortVaultsByActivity(vaults: readonly Vault[], activity: ReadonlyMap<string, VaultActivity>): Vault[] {
  const baseOrder = new Map(sortVaults([...vaults]).map((v, i) => [v.id, i]));
  return [...vaults].sort((a, b) => {
    const pa = a.pinned_at ?? 0;
    const pb = b.pinned_at ?? 0;
    if ((pa > 0) !== (pb > 0)) return pb > 0 ? 1 : -1;
    if (pa > 0 && pb > 0 && pa !== pb) return pb - pa;
    const ta = activity.get(a.id)?.lastAt ?? 0;
    const tb = activity.get(b.id)?.lastAt ?? 0;
    if (ta !== tb) return tb - ta;
    return (baseOrder.get(a.id) ?? 0) - (baseOrder.get(b.id) ?? 0);
  });
}

/** Filters vaults by either a built-in tab (`all`, `feeds`, `shared`, `personal`) or a custom `ChatFolder` ID. */
export function filterVaultsByFolder(vaults: readonly Vault[], folderId: string, folders: readonly ChatFolder[]): Vault[] {
  if (folderId === BUILTIN_ALL) return [...vaults];
  if (folderId === BUILTIN_FEEDS) return vaults.filter((v) => isFeedSpace(v));
  if (folderId === BUILTIN_SHARED) return vaults.filter((v) => (v.members ?? 1) > 1);
  if (folderId === BUILTIN_PERSONAL) return vaults.filter((v) => (v.members ?? 1) <= 1 && !isFeedSpace(v));
  const custom = folders.find((f) => f.id === folderId);
  if (!custom) return [...vaults];
  const ids = new Set(custom.vaultIds);
  return vaults.filter((v) => ids.has(v.id));
}

/** Splits vaults into active (shown in main sidebar) and archived (shown in the collapsible Archived section). */
export function splitArchivedVaults(vaults: readonly Vault[]): { active: Vault[]; archived: Vault[] } {
  const active: Vault[] = [];
  const archived: Vault[] = [];
  for (const v of vaults) {
    if (v.archived_at) archived.push(v);
    else active.push(v);
  }
  return { active, archived };
}
