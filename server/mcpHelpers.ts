import { effectiveExpiresAt, parseVaultChatSettings, type VaultChatSettings } from '../src/domain/chatSettings';
import { isGroupName, isTagGroup, settleTags, withTag } from '../src/domain/tagGroups';
import { tagNamedIn } from '../src/domain/tagScope';
import type { CardIndex } from '../src/domain/cardIndex';
import { cardPages, displayTitle, plainText, previewLines, walk } from '../src/domain/content';
import { isStack, stackEntries, stacksOf } from '../src/domain/stacks';
import { isDateKey, isTimeKey, toDateKey } from '../src/domain/dates';
import { toMarkdown } from '../src/domain/markdown';
import { parsePayload } from '../src/domain/payload';
import { parseRepeat, repeatWord } from '../src/domain/repeat';
import { buildSearch } from '../src/domain/search';
import { CARD_COLORS, EMPTY_DOC, isCardColor, type Card, type CardColor, type CardPayload, type CardRecord, type JSONNode, type Repeat, type TagCard, type TodoCard, type Vault } from '../src/domain/types';
import { PUSH_LIMIT } from '../src/sync/protocol';
import { jsonColumn, type Database } from './db';
import type { DriveConfig } from './drive';
import { ToolError, type Json } from './mcpRpc';
import type { AiCaller } from './oauth';
import { pushRecords } from './sync';
import type { AiBinding } from './translate';
import type { WebFetch } from './unfurl';
import { getVault } from './vaults';

export interface ScopeVault {
  id: string;
  name: string;
  write: boolean;
  shared: boolean;
  /** True for dedicated read-only Feed Spaces (`chat.feed.enabled`): user-authored entries cannot be created/moved/scheduled here. */
  feedSpace?: boolean;
  /** Epoch ms when an active temporary AI session expires, when it is currently granting or elevating access. */
  tempUntil?: number | null;
}

export interface Scope {
  vaults: Map<string, ScopeVault>;
  /** Every vault the user belongs to, including ones closed to AI. Names of those are never shown. */
  all: (Pick<Vault, 'id' | 'lock' | 'ai_access' | 'owner_id'> & { role: string; hidden?: boolean })[];
  index: CardIndex;
  records: Map<string, CardRecord>;
  /** Open vault IDs each card is shared into besides its home vault (from card_shares target_type='vault'). */
  sharedInto: Map<string, string[]>;
}

export type RawCardRow = Omit<CardRecord, 'deleted'> & { deleted: number; expires_at?: number | null };

export interface VaultMeta {
  vaults: Map<string, ScopeVault>;
  all: (Pick<Vault, 'id' | 'name' | 'lock' | 'ai_access' | 'owner_id'> & { role: string; hidden?: boolean })[];
  open: string[];
  closed: string[];
  closedSet: Set<string>;
  chatByVault: Map<string, VaultChatSettings | null | undefined>;
}

export interface Writer {
  scope: Scope;
  db: Database;
  caller: AiCaller;
  now: () => number;
  /** Optional Workers AI binding for semantic photo search. */
  ai?: AiBinding;
  /** Optional Google Drive config for reading non-encrypted text attachments. */
  drive?: DriveConfig | null;
  /** Optional public web fetcher for clipping web pages (`clip_url`). */
  webFetch?: WebFetch;
}

export interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: Json;
  write?: boolean;
  /** True when the tool may trash or overwrite existing user content (surfaced in MCP annotations). */
  destructive?: boolean;
  /** False for a tool that reads no card, so none are loaded for it. */
  cards?: false;
  run: (args: Json, w: Writer) => Promise<string>;
}

/** Effective expiration timestamp (ms) for a card considering both `cards.expires_at` and space `autoDeleteSeconds`. */
export function cardExpiryMs(payload: CardPayload, expiresAtCol?: number | null, vaultChat?: VaultChatSettings | null): number | null {
  const fromPayload = effectiveExpiresAt(payload, vaultChat ?? undefined);
  if (typeof expiresAtCol === 'number' && expiresAtCol > 0) {
    return fromPayload !== null ? Math.min(fromPayload, expiresAtCol) : expiresAtCol;
  }
  return fromPayload;
}

/** True when a card is view-once or has passed its disappearing TTL and must never be exposed to MCP/AI callers. */
export function isCardEphemeralHidden(payload: CardPayload, expiresAtCol: number | null | undefined, nowMs: number, vaultChat?: VaultChatSettings | null): boolean {
  if (payload.viewOnce) return true;
  const exp = cardExpiryMs(payload, expiresAtCol, vaultChat);
  return exp !== null && exp <= nowMs;
}

/**
 * Parses a card row for MCP visibility. Returns `null` for encrypted, malformed JSON, view-once, or already-expired
 * disappearing entries so they are omitted completely from `index.byId` and `records`.
 */
export function parseVisibleCardRow(
  row: RawCardRow,
  nowMs = Date.now(),
  vaultChat?: VaultChatSettings | null,
): { record: CardRecord; card: Card; expiresAt: number | null } | null {
  if (row.payload.startsWith('e1:')) return null;
  let payload: CardPayload;
  try {
    payload = parsePayload(row.payload);
  } catch {
    return null;
  }
  if (isCardEphemeralHidden(payload, row.expires_at, nowMs, vaultChat)) return null;
  const record: CardRecord = { id: row.id, vault_id: row.vault_id, updated_at: row.updated_at, deleted: !!row.deleted, seq: row.seq, payload: row.payload };
  const card = { ...payload, id: row.id, vaultId: row.vault_id, updatedAt: row.updated_at, deleted: record.deleted, seq: row.seq } as Card;
  return { record, card, expiresAt: cardExpiryMs(payload, row.expires_at, vaultChat) };
}

export function rowToCard(row: RawCardRow, nowMs = Date.now(), vaultChat?: VaultChatSettings | null): { record: CardRecord; card: Card } {
  const record: CardRecord = { id: row.id, vault_id: row.vault_id, updated_at: row.updated_at, deleted: !!row.deleted, seq: row.seq, payload: row.payload };
  const payload = parsePayload(row.payload);
  // View-once and already-expired disappearing entries must never be exposed to MCP/AI callers.
  if (isCardEphemeralHidden(payload, row.expires_at, nowMs, vaultChat)) {
    const redacted: Card = {
      id: row.id,
      vaultId: row.vault_id,
      updatedAt: row.updated_at,
      deleted: true,
      seq: row.seq,
      createdAt: payload.createdAt,
      type: 'note',
      title: '',
      content: EMPTY_DOC,
      tags: [],
    };
    return { record: { ...record, deleted: true }, card: redacted };
  }
  const card = { ...payload, id: row.id, vaultId: row.vault_id, updatedAt: row.updated_at, deleted: record.deleted, seq: row.seq } as Card;
  return { record, card };
}

export function lockedPlaceholder(id: string, vaultId: string): Card {
  return { id, vaultId, type: 'note', title: '', content: EMPTY_DOC, tags: [], createdAt: 0, updatedAt: 0, deleted: false, seq: 0 };
}

// Formatting & rendering

export const when = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * For `cards: false` tools (whose `scope.index.byId` is empty on cold start), fetches ONLY the `cardLink` / `replyTo`
 * targets referenced by `cards` from D1, scoping strictly to open `scope.vaults` (and marking targets in closed vaults
 * as locked), so `safeDisplayTitle` resolves live open links accurately without a full-account scan while still masking
 * closed, deleted, or ephemeral links.
 */
export async function hydrateCardLinkScope(db: Database, scope: Scope, cards: readonly Card[], nowMs: number): Promise<Scope> {
  if (scope.index.byId.size > 0 || !cards.length) return scope;
  const refIds = new Set<string>();
  for (const card of cards) {
    if (card.type === 'note' && card.replyTo?.id) refIds.add(card.replyTo.id);
    for (const page of [card.content, ...cardPages(card)]) {
      walk(page, (node) => {
        if (node.type === 'cardLink' && typeof node.attrs?.id === 'string' && node.attrs.id) {
          refIds.add(node.attrs.id);
        }
      });
    }
  }
  if (!refIds.size) return scope;
  const closedSet = new Set(scope.all.map((v) => v.id).filter((id) => !scope.vaults.has(id)));
  const ids = [...refIds].slice(0, 50);
  const { results } = await db
    .prepare(
      `SELECT c.id, c.vault_id, c.updated_at, c.deleted, c.seq, c.payload, c.expires_at, v.chat_settings
       FROM cards c JOIN vaults v ON v.id = c.vault_id
       WHERE c.id IN (SELECT value FROM json_each(?))`,
    )
    .bind(JSON.stringify(ids))
    .all<RawCardRow & { chat_settings: string | null }>();
  const byId = new Map<string, Card>();
  const lockedCards = new Map<string, string>(scope.index.lockedCards);
  for (const r of results) {
    if (closedSet.has(r.vault_id)) {
      lockedCards.set(r.id, r.vault_id);
      continue;
    }
    if (!scope.vaults.has(r.vault_id) || r.deleted) continue;
    const parsed = parseVisibleCardRow(r, nowMs, jsonColumn(r.chat_settings, parseVaultChatSettings));
    if (parsed) byId.set(parsed.card.id, parsed.card);
  }
  return { ...scope, index: { ...scope.index, byId, lockedCards } };
}

/** Safe display title that resolves cardLink labels through `scope` (masking locked/closed targets) and redacts invisible pinned targets. */
export function safeDisplayTitle(scope: Scope, card: Card, seen?: Set<string>): string {
  if (card.type === 'note' && card.service === 'pinned') {
    const targetId = card.replyTo?.id;
    const target = targetId && !scope.index.lockedCards.has(targetId) ? scope.index.byId.get(targetId) : undefined;
    const visibleTarget = !!target && !target.deleted;
    return displayTitle(visibleTarget ? card : { ...card, replyTo: card.replyTo ? { id: card.replyTo.id } : undefined });
  }
  if (card.type === 'note' && card.call) return displayTitle(card);
  if (card.title.trim()) return card.title.trim();
  if (seen?.has(card.id)) return 'Untitled';
  const nextSeen = seen ? new Set(seen).add(card.id) : new Set([card.id]);
  const resolveLink = (id: string) => {
    if (scope.index.lockedCards.has(id)) return 'Locked';
    const target = scope.index.byId.get(id);
    return target && !target.deleted ? safeDisplayTitle(scope, target, nextSeen) : 'Deleted card';
  };
  const line = previewLines(card.content, resolveLink, false, 'mask')
    .find((l) => l.trim())
    ?.replace(/^(• |\d+\. )/, '')
    .trim();
  if (line) return line.length > 80 ? `${line.slice(0, 79)}…` : line;
  return displayTitle(card);
}

export function titleOf(scope: Scope) {
  return (id: string) => {
    if (scope.index.lockedCards.has(id)) return 'Locked';
    const card = scope.index.byId.get(id);
    return card && !card.deleted ? safeDisplayTitle(scope, card) : 'Deleted card';
  };
}

export const tagNames = (scope: Scope, card: Card) => card.tags.map((id) => titleOf(scope)(id));

export function cardVaultNames(scope: Scope, card: Card): string[] {
  const home = scope.vaults.get(card.vaultId)?.name;
  const extras = (scope.sharedInto.get(card.id) ?? []).map((id) => scope.vaults.get(id)?.name).filter((n): n is string => !!n && n !== home);
  return home ? [home, ...extras] : extras;
}

/** "2026-11-10 15:00, repeats weekly". */
export const dueText = (todo: TodoCard) =>
  todo.due ? `${todo.due}${todo.dueTime ? ` ${todo.dueTime}` : ''}${todo.repeat ? `, repeats ${repeatWord(todo.repeat)}` : ''}` : '';

export function summary(scope: Scope, card: Card): string {
  const vaultList = cardVaultNames(scope, card).join(', ');
  const kind = isStack(card) ? 'stack' : card.type;
  const parts = [
    kind,
    `id: ${card.id}`,
    vaultList && `vault: ${vaultList}`,
    card.archived && 'archived',
    card.pinnedAt && 'pinned',
    card.viewOnly && 'view only',
    card.createdAt ? `created ${toDateKey(new Date(card.createdAt))}` : '',
    `updated ${when(card.updatedAt)}`,
  ];
  if (card.type === 'todo') parts.splice(1, 0, card.status === 'done' ? 'done' : card.due ? `due ${dueText(card)}` : 'no due date');
  if (card.type === 'todo' && card.status === 'open' && card.start) parts.splice(1, 0, `starts ${card.start}`);
  if (card.template) parts.splice(1, 0, 'template');
  if (card.type === 'todo' && card.status === 'open' && card.waiting) parts.splice(1, 0, 'waiting');
  return `- ${safeDisplayTitle(scope, card)} (${parts.filter(Boolean).join(', ')})`;
}

export const body = (scope: Scope, content: JSONNode) => toMarkdown(content, titleOf(scope), { quoteTranscripts: true }) || '(empty)';

export interface CardCommentRow {
  id: string;
  author: string;
  body: string;
  created_at: number;
  resolved_at: number | null;
}

export async function loadCardComments(db: Database, userId: string, cardId: string): Promise<CardCommentRow[]> {
  const { results } = await db
    .prepare(
      `SELECT k.id,
         CASE
           WHEN m.user_id IS NOT NULL THEN COALESCE(m.alias, u.name)
           WHEN k.author_id = ? THEN u.name
           WHEN EXISTS (SELECT 1 FROM card_shares cs WHERE cs.card_id = k.card_id AND cs.target_type = 'user' AND cs.target_id = k.author_id) THEN u.name
           ELSE 'Former member'
         END AS author,
         k.body, k.created_at, k.resolved_at
       FROM comments k
       JOIN users u ON u.id = k.author_id
       JOIN cards c ON c.id = k.card_id
       LEFT JOIN vault_members m ON m.vault_id = c.vault_id AND m.user_id = k.author_id
       WHERE k.card_id = ? AND k.body NOT LIKE 'e1:%'
       ORDER BY k.created_at, k.id`,
    )
    .bind(userId, cardId)
    .all<CardCommentRow>();
  return results;
}

export interface CardReminderRow {
  id: string;
  scope: 'me' | 'everyone';
  remind_at: number;
  title: string;
}

export async function loadCardReminders(
  db: Database,
  userId: string,
  cardId: string,
  vaultId: string,
  isVaultMember = true,
): Promise<CardReminderRow[]> {
  // Never expose `scope = 'everyone'` reminders from a vault the caller is not a member of (e.g. a card shared into another space).
  const scopeClause = isVaultMember ? `(user_id = ? OR scope = 'everyone')` : `(user_id = ? AND scope = 'me')`;
  const { results } = await db
    .prepare(
      `SELECT id, scope, remind_at, title
       FROM entry_reminders
       WHERE card_id = ? AND vault_id = ? AND sent_at IS NULL AND ${scopeClause}
       ORDER BY remind_at, id`,
    )
    .bind(cardId, vaultId, userId)
    .all<CardReminderRow>();
  return results;
}

export function isConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('SQLITE_CONSTRAINT') || msg.includes('UNIQUE constraint failed') || msg.includes('PRIMARY KEY');
}

export function renderCard(scope: Scope, card: Card, comments: CardCommentRow[] = [], reminders: CardReminderRow[] = []): string {
  const lines = [`# ${safeDisplayTitle(scope, card)}`, ''];
  const vault = scope.vaults.get(card.vaultId);
  const extras = (scope.sharedInto.get(card.id) ?? []).map((id) => scope.vaults.get(id)?.name).filter((n): n is string => !!n && n !== vault?.name);
  const vaultLabel = vault ? `${vault.name} (${vault.write ? 'you can edit' : 'read only'})` : `Shared via ${extras.join(', ') || 'another space'} (read only)`;
  lines.push(`Type: ${isStack(card) ? 'stack (note)' : card.type} · ID: ${card.id} · Vault: ${vaultLabel}`);
  if (vault && extras.length) lines.push(`Also in vaults: ${extras.join(', ')}`);
  if (card.type === 'todo') lines.push(`Status: ${card.status}${card.status === 'open' && card.waiting ? ', waiting' : ''}${card.start ? ` · Starts: ${card.start}` : ''}${card.due ? ` · Due: ${dueText(card)}` : ''}`);
  if (card.type === 'tag') {
    if (isTagGroup(card)) {
      lines.push(`Tag group: ${card.choice === 'one' ? 'one-choice' : 'many-choice'}${card.ordered ? ', ordered' : ''}`);
    } else {
      const group = scope.index.tagGroups.groupOf.get(card.id);
      const scopeLabel = card.scope === 'vault' ? `space (${cardVaultNames(scope, card).join(', ') || 'this space'})` : 'all spaces';
      lines.push(`Scope: ${scopeLabel}${card.pinned ? ' · Pinned' : ''}${group ? ` · Group: ${group.title} (${group.choice}-choice${group.ordered ? ', ordered' : ''})` : ''}`);
    }
  }
  if (card.tags.length) lines.push(`Tags: ${tagNames(scope, card).join(', ')}`);
  if (card.color) lines.push(`Color: ${card.color}`);
  if (card.pinnedAt) lines.push(`Pinned: yes (${when(card.pinnedAt)})`);
  if (card.location) {
    const coords = `${card.location.lat.toFixed(5)}, ${card.location.lng.toFixed(5)}`;
    lines.push(`Location: ${card.location.label ? `${card.location.label} (${coords})` : coords}`);
  }
  if (card.feed) {
    const feedParts = [
      card.feed.platform,
      card.feed.source,
      card.feed.author && `by ${card.feed.author}`,
      card.feed.url,
    ].filter(Boolean);
    if (feedParts.length) lines.push(`Feed: ${feedParts.join(' · ')}`);
  }
  if (card.replyTo) {
    const replyTarget = scope.index.lockedCards.has(card.replyTo.id) ? undefined : scope.index.byId.get(card.replyTo.id);
    if (!replyTarget || replyTarget.deleted) {
      lines.push(scope.index.lockedCards.has(card.replyTo.id) ? 'Replying to: Locked' : 'Replying to: unavailable message');
    } else {
      const excerpt = card.replyTo.quote || card.replyTo.preview || safeDisplayTitle(scope, replyTarget);
      const who = card.replyTo.authorName ? `${card.replyTo.authorName}: ` : '';
      lines.push(`Replying to: ${who}${excerpt || card.replyTo.id} (id: ${card.replyTo.id})`);
    }
  }
  const parentStackId = stacksOf(scope.index).get(card.id);
  if (parentStackId) lines.push(`In stack: ${titleOf(scope)(parentStackId)} (id: ${parentStackId})`);
  const reactions = card.reactions
    ? Object.entries(card.reactions)
        .filter(([, users]) => users.length > 0)
        .map(([emoji, users]) => `${emoji} (${users.length})`)
    : [];
  if (reactions.length) lines.push(`Reactions: ${reactions.join(', ')}`);
  lines.push(`Created: ${when(card.createdAt)} · Updated: ${when(card.updatedAt)}`);
  if (card.archived) lines.push('This card is archived.');
  if (card.viewOnly) lines.push('View only: yes (cannot be edited by AI until the user turns off view only in the app).');
  if (card.deleted) lines.push('This card is in the Trash.');
  if (card.template) lines.push('This card is a template: the user starts new entries from copies of it.');
  const pages = cardPages(card);
  if (pages.length) lines.push(`Pages: ${pages.length + 1} (edit_card edits Page 1 only unless "page" is set; omit "## Page N" headings when replacing a page)`);
  lines.push('', body(scope, card.content));
  pages.forEach((page, i) => lines.push('', `## Page ${i + 2}`, '', body(scope, page)));
  if (card.type === 'tag' && isTagGroup(card)) {
    const group = scope.index.tagGroups.groups.find((g) => g.id === card.id);
    if (group) {
      lines.push('', '## Tags in this group, in order');
      lines.push(...(group.members.length ? group.members.map((m) => `- ${m.title} (id: ${m.id})`) : ['(none)']));
    }
  }
  if (isStack(card)) {
    const entries = stackEntries(card, scope.index.byId, stacksOf(scope.index));
    lines.push('', '## In this stack, in order');
    lines.push(...(entries.length ? entries.map((entry) => summary(scope, entry)) : ['(empty)']));
  }
  if (reminders.length) {
    lines.push('', '## Active reminders');
    for (const r of reminders) {
      const label = r.title ? ` — ${r.title}` : '';
      lines.push(`- ${when(r.remind_at)} (${r.scope}, id: ${r.id})${label}`);
    }
  }
  if (comments.length) {
    lines.push('', '## Comments');
    for (const c of comments) {
      lines.push(`- ${c.author} (id: ${c.id}, ${when(c.created_at)})${c.resolved_at ? ' [resolved]' : ''}: ${c.body}`);
    }
  }
  const links = scope.index.backlinks.get(card.id) ?? [];
  if (links.length) {
    const MAX_RENDERED_BACKLINKS = 100;
    lines.push('', card.type === 'tag' ? '## Tagged and linked cards' : '## Linked from');
    for (const link of links.slice(0, MAX_RENDERED_BACKLINKS)) {
      lines.push(`${summary(scope, link.from)}${link.kind === 'tag' ? ' [tagged]' : ''}`);
    }
    if (links.length > MAX_RENDERED_BACKLINKS) {
      lines.push(`(+${links.length - MAX_RENDERED_BACKLINKS} more)`);
    }
  }
  return lines.join('\n');
}

// Arguments

export function str(args: Json, key: string, opts: { optional?: boolean; max?: number } = {}): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) {
    if (opts.optional) return undefined;
    throw new ToolError(`"${key}" is required.`);
  }
  if (typeof v !== 'string') throw new ToolError(`"${key}" must be a string.`);
  if (opts.max && v.length > opts.max) throw new ToolError(`"${key}" is longer than ${opts.max} characters.`);
  return v;
}

const MAX_FUTURE_MS = 10 * 365 * 86_400_000;
const PAST_GRACE_MS = 60_000;
const ISO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Parses a future timestamp given as an ISO-8601 string with timezone (e.g. 2026-12-18T09:00:00Z) or epoch ms. */
export function futureTimeMs(args: Json, key: string, nowMs: number, optional = false): number | undefined {
  const v = args[key];
  if (v === undefined || v === null) {
    if (optional) return undefined;
    throw new ToolError(`"${key}" is required.`);
  }
  let ms: number;
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new ToolError(`"${key}" must be an ISO-8601 timestamp with timezone (e.g. 2026-12-18T09:00:00Z) or epoch milliseconds.`);
    ms = v;
  } else if (typeof v === 'string') {
    const trimmed = v.trim();
    if (!ISO_TZ_RE.test(trimmed) || !isDateKey(trimmed.slice(0, 10))) {
      throw new ToolError(`"${key}" must be a valid ISO-8601 timestamp with timezone (like 2026-12-18T09:00:00Z or 2026-12-18T17:00:00+08:00) or epoch ms.`);
    }
    ms = Date.parse(trimmed);
    if (!Number.isFinite(ms)) throw new ToolError(`"${key}" is not a valid timestamp.`);
  } else {
    throw new ToolError(`"${key}" must be an ISO-8601 timestamp string or epoch milliseconds.`);
  }
  if (ms < nowMs - PAST_GRACE_MS || ms > nowMs + MAX_FUTURE_MS) {
    throw new ToolError(`"${key}" must be a time in the future (up to 10 years ahead).`);
  }
  return ms;
}

export function date(args: Json, key: string, optional = false): string | undefined {
  const v = str(args, key, { optional });
  if (v !== undefined && !isDateKey(v)) throw new ToolError(`"${key}" must be a date like 2026-11-10.`);
  return v;
}

export function time(args: Json, key: string): string | null | undefined {
  if (args[key] === null) return null;
  const v = str(args, key, { optional: true });
  if (v !== undefined && !isTimeKey(v)) throw new ToolError(`"${key}" must be a 24-hour time like 15:00.`);
  return v;
}

export function repeat(args: Json, key: string): Repeat | null | undefined {
  if (args[key] === null) return null;
  const v = str(args, key, { optional: true });
  if (v === undefined) return undefined;
  const parsed = parseRepeat(v);
  if (!parsed) throw new ToolError(`"${key}" must be daily, weekdays, weekly, monthly, yearly, or like every-2-weeks.`);
  return parsed;
}

export function names(args: Json, key: string): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every((t) => typeof t === 'string' && t.trim() && t.length <= 100) || v.length > 20) {
    throw new ToolError(`"${key}" must be a list of up to 20 names.`);
  }
  return [...new Set(v.map((t: string) => t.trim()))];
}

export function limit(args: Json, fallback: number, max: number): number {
  const v = args.limit;
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new ToolError('"limit" must be a positive whole number.');
  return Math.min(v, max);
}

export function intArg(args: Json, key: string, opts: { min: number; max?: number; fallback?: number }): number {
  const v = args[key];
  if (v === undefined) {
    if (opts.fallback !== undefined) return opts.fallback;
    throw new ToolError(`"${key}" is required.`);
  }
  if (typeof v !== 'number' || !Number.isInteger(v) || v < opts.min || (opts.max !== undefined && v > opts.max)) {
    throw new ToolError(
      opts.max !== undefined
        ? `"${key}" must be a whole number from ${opts.min} to ${opts.max}.`
        : `"${key}" must be a whole number starting at ${opts.min}.`,
    );
  }
  return v;
}

export function bool(args: Json, key: string): boolean | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw new ToolError(`"${key}" must be true or false.`);
  return v;
}

export function colorArg(args: Json, key: string, allowNull = false): CardColor | null | undefined {
  const v = args[key];
  if (v === undefined) return undefined;
  if (v === null) {
    if (allowNull) return null;
    throw new ToolError(`"${key}" must be one of ${CARD_COLORS.join(', ')}.`);
  }
  if (!isCardColor(v)) throw new ToolError(`"${key}" must be one of ${CARD_COLORS.join(', ')}.`);
  return v;
}

export function pagesArg(args: Json, key: string): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > 20 || !v.every((p) => typeof p === 'string' && p.length <= 200_000)) {
    throw new ToolError(`"${key}" must be a list of up to 20 Markdown strings.`);
  }
  return v as string[];
}

export function pageNumber(args: Json, key: string): number | undefined {
  return args[key] === undefined ? undefined : intArg(args, key, { min: 1, max: 50 });
}

export function idList(args: Json, key: string, max = 100): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.length > max || !v.every((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 200)) {
    throw new ToolError(`"${key}" must be a list of up to ${max} card IDs.`);
  }
  return [...new Set(v.map((id: string) => id.trim()))];
}

export function enumArg<T extends string>(args: Json, key: string, allowed: readonly T[], fallback: T): T {
  const v = str(args, key, { optional: true });
  if (v === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(v)) throw new ToolError(`"${key}" must be ${allowed.join(', ')}.`);
  return v as T;
}

export function requiredEnumArg<T extends string>(args: Json, key: string, allowed: readonly T[]): T {
  const v = str(args, key, { max: 100 })!;
  if (!(allowed as readonly string[]).includes(v)) throw new ToolError(`"${key}" must be ${allowed.join(', ')}.`);
  return v as T;
}

export const colorSchema = { type: 'string', enum: [...CARD_COLORS], description: `Bubble tint: ${CARD_COLORS.join(', ')}` };
export const nullableColorSchema = { type: ['string', 'null'], description: `Bubble tint (${CARD_COLORS.join(', ')}), or null for none` };
export const dateSchema = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'A date like 2026-11-10' };
export const timeSchema = { type: ['string', 'null'], description: 'Todos only: a 24-hour time on the due date, like 15:00, or null for any time that day' };
export const repeatSchema = {
  type: ['string', 'null'],
  description: 'Todos only: daily, weekdays, weekly, monthly, yearly, or every-N-days/weeks/months/years like every-2-weeks; null to stop. Completing a repeating todo moves it to its next due date.',
};

// Scope lookups & writing

/**
 * SQL: a card's home vault `v` (with owner `o` joined from `users`) lets AI apps read the cards shared out of it.
 * Never an encrypted vault; unlocked vaults respect `COALESCE(v.ai_access_override, o.ai_default_access)`, locked
 * vaults require explicit `ai_access_override`, or an active timed AI session for the owner's own AI apps.
 * Binds the asking user's ID, then now (ms).
 */
export const AI_READABLE_HOME = `(v.encryption IS NULL AND (
  (v.lock = 'none' AND COALESCE(v.ai_access_override, o.ai_default_access) IN ('read', 'write'))
  OR (v.lock != 'none' AND v.ai_access_override IN ('read', 'write'))
  OR (v.owner_id = ? AND v.ai_temp_access IN ('read', 'write') AND v.ai_access_until > ?)
))`;

/** Vault IDs this account belongs to that are closed to AI (never stale IDs of deleted vaults). */
export function closedVaultIds(scope: Scope): string[] {
  return scope.all.map((v) => v.id).filter((vid) => !scope.vaults.has(vid));
}

const searchCache = new WeakMap<CardIndex, ReturnType<typeof buildSearch>>();

/** The search index for `index`, built once: a warm scope keeps its `CardIndex` until a write replaces it. */
export function searchFor(index: CardIndex): ReturnType<typeof buildSearch> {
  let cached = searchCache.get(index);
  if (!cached) {
    cached = buildSearch(index);
    searchCache.set(index, cached);
  }
  return cached;
}

export function visibleCard(scope: Scope, id: string | undefined): Card {
  const card = id ? scope.index.byId.get(id) : undefined;
  if (!card) throw new ToolError(`No card with ID ${id} is visible. Use search_cards to find one.`);
  return card;
}

/** Today on the server's clock (UTC), for a repeat or time given with no date. The user's own day may differ near midnight. */
export const serverToday = (w: Writer) => toDateKey(new Date(w.now()));

/** Finds an open vault by ID or name (case-insensitive). Rejects ambiguous duplicate names with their IDs. */
export function findVault(scope: Scope, ref: string): ScopeVault {
  const trimmed = ref.trim();
  const byId = scope.vaults.get(trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  const matches = [...scope.vaults.values()].filter((v) => v.name.toLowerCase() === lower);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    const ids = matches.map((v) => `"${v.name}" (id: ${v.id})`).join(', ');
    throw new ToolError(`Multiple open spaces are named "${trimmed}": ${ids}. Pass the space ID instead.`);
  }
  throw new ToolError(`No space named "${ref}" is open to AI. Use list_vaults.`);
}

export function writableVault(scope: Scope, name?: string): ScopeVault {
  if (name !== undefined) {
    if (!name.trim()) throw new ToolError('Space name or ID cannot be empty. Use list_vaults.');
    const vault = findVault(scope, name);
    if (!vault.write) throw new ToolError(`The space "${vault.name}" is read only for AI.`);
    if (vault.feedSpace) throw new ToolError(`"${vault.name}" is a Feed Space and does not accept new authored entries.`);
    return vault;
  }
  const writable = [...scope.vaults.values()].filter((v) => v.write && !v.feedSpace);
  const preferred = writable.find((v) => v.id.startsWith('vault-')) ?? writable[0];
  if (!preferred) throw new ToolError('No space allows AI to write. The user can allow it in the app, under Settings → Privacy and security → AI apps.');
  return preferred;
}

export function requireWrite(scope: Scope, card: Card) {
  if (!scope.vaults.get(card.vaultId)?.write) throw new ToolError(`"${safeDisplayTitle(scope, card)}" is in a space that is read only for AI.`);
  if (card.viewOnly) throw new ToolError(`"${safeDisplayTitle(scope, card)}" is set to view only. The user can turn that off in the app.`);
}

export const resolver = (scope: Scope) => (title: string) => {
  const lower = title.toLowerCase();
  const card = scope.index.live.find((c) => c.title.trim().toLowerCase() === lower);
  return card ? { id: card.id, label: card.title } : null;
};

/** Saves cards through the same path as the user's devices, so they sync and get history marked with the app's name. */
export async function save(w: Writer, cards: Card[]): Promise<void> {
  if (!cards.length) return;
  if (cards.length > PUSH_LIMIT) {
    throw new ToolError(`This operation updates ${cards.length} records, exceeding the atomic limit of ${PUSH_LIMIT} per call.`);
  }
  const at = w.now();
  // Guard against silently clobbering concurrent human edits (`conflict_client_won`) by checking current seq before push.
  const existingIds = cards.map((c) => c.id).filter((id) => w.scope.records.has(id));
  if (existingIds.length) {
    const { results: currentRows } = await w.db
      .prepare(`SELECT id, seq FROM cards WHERE id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(existingIds))
      .all<{ id: string; seq: number }>();
    const seqById = new Map(currentRows.map((r) => [r.id, r.seq]));
    for (const id of existingIds) {
      if (seqById.get(id) !== w.scope.records.get(id)!.seq) {
        throw new ToolError('The card changed while saving. Read it again and retry.');
      }
    }
  }
  const records: CardRecord[] = cards.map((card) => {
    const { id, vaultId, updatedAt: _u, deleted, seq: _s, ...payload } = card;
    return { id, vault_id: vaultId, updated_at: at, deleted, seq: w.scope.records.get(id)?.seq ?? 0, payload: JSON.stringify(payload) };
  });
  const results = await pushRecords(w.db, w.caller.user.id, records, at, w.caller.app, null, undefined, true);
  const failed = results.find((r) => r.status !== 'ok');
  if (failed) {
    if (failed.status === 'too_large') throw new ToolError('That card would be too large.');
    if (failed.status === 'forbidden') throw new ToolError('You do not have write access to that space.');
    throw new ToolError('The card changed while saving. Read it again and retry.');
  }
}

/**
 * Tag IDs for these names, creating vault-scoped tag cards that don't exist yet in `vault`. Only tags offered in
 * `vault` (its own vault-scoped tags, ones shared into it, or all-vault tags) match; a tag group's name isn't a tag
 * and is left off, and of a one-choice group's tags (like Priority) only the last named is kept.
 */
export function tagIds(w: Writer, wanted: string[], vault: ScopeVault, created: Card[]): string[] {
  const { groups, groupOf } = w.scope.index.tagGroups;
  const allTags: TagCard[] = [...w.scope.index.tags, ...(created as TagCard[])];
  const ids = wanted
    .filter((name) => !isGroupName(name, groups))
    .map((name) => {
      const existing = tagNamedIn(allTags, name.trim(), vault.id, w.scope.sharedInto);
      if (existing) return existing.id;
      const tag: TagCard = {
        id: crypto.randomUUID(),
        vaultId: vault.id,
        type: 'tag',
        title: name,
        content: EMPTY_DOC,
        tags: [],
        pinned: false,
        scope: 'vault',
        createdAt: w.now(),
        updatedAt: 0,
        deleted: false,
        seq: 0,
      };
      created.push(tag);
      allTags.push(tag);
      return tag.id;
    });
  return settleTags(ids, groupOf);
}

/**
 * `tags` with `remove` taken off (by tag ID or name) and `add` put on (by name, created in `vault` if missing; in a
 * one-choice group, the new tag replaces its sibling).
 */
export function patchTags(
  w: Writer,
  tags: readonly string[],
  change: { add?: readonly string[]; remove?: readonly string[] },
  vault: ScopeVault,
  created: Card[],
): string[] {
  let next = [...tags];
  if (change.remove?.length) {
    const removeIds = new Set(change.remove);
    const removeNames = new Set(change.remove.map((t) => t.toLowerCase()));
    next = next.filter((id) => {
      if (removeIds.has(id)) return false;
      const tag = w.scope.index.byId.get(id);
      return !(tag && removeNames.has(tag.title.trim().toLowerCase()));
    });
  }
  if (change.add?.length) {
    for (const id of tagIds(w, [...change.add], vault, created)) next = withTag(next, id, w.scope.index.tagGroups.groupOf);
  }
  return next;
}

export function appendDoc(content: JSONNode, extra: JSONNode): JSONNode {
  const blocks = (content.content ?? []).filter((n, _i, all) => !(all.length === 1 && n.type === 'paragraph' && !n.content));
  return { type: 'doc', content: [...blocks, ...(extra.content ?? [])] };
}

const normSpaces = (text: string) => text.replace(/\s+/g, ' ').trim();

/**
 * Restores attachment metadata (`width`, `height`, `mime`, `size`, `duration`, `poster`, `voice`, `transcript`,
 * `peaks`, `segments`, etc.) from a card's existing documents when `edit_card` replaces its body from Markdown, drops
 * the synthetic transcript blockquote that `toMarkdown` emits right after a voice message, AND strips any forged
 * `photo`/`file` attachment nodes whose ID is not already present in `existingDocs`.
 */
export function preserveAttachments(nextDoc: JSONNode, existingDocs: JSONNode[] = []): JSONNode {
  const photos = new Map<string, Record<string, unknown>>();
  const files = new Map<string, Record<string, unknown>>();
  for (const doc of existingDocs) {
    walk(doc, (n) => {
      const id = typeof n.attrs?.id === 'string' ? n.attrs.id : null;
      if (!id) return;
      if (n.type === 'photo' && !photos.has(id)) photos.set(id, { ...n.attrs });
      if (n.type === 'file' && !files.has(id)) files.set(id, { ...n.attrs });
    });
  }

  const restore = (node: JSONNode): JSONNode | null => {
    if (node.type === 'photo') {
      const id = typeof node.attrs?.id === 'string' ? node.attrs.id : null;
      const old = id ? photos.get(id) : undefined;
      if (!old) {
        const label = typeof node.attrs?.alt === 'string' ? node.attrs.alt.trim() : '';
        return label ? { type: 'paragraph', content: [{ type: 'text', text: label }] } : null;
      }
      const alt = node.attrs?.alt;
      const keepAlt = typeof alt === 'string' && !(old.alt == null && alt === 'Photo');
      return { ...node, attrs: { ...old, ...(keepAlt ? { alt } : {}) } };
    }
    if (node.type === 'file') {
      const id = typeof node.attrs?.id === 'string' ? node.attrs.id : null;
      const old = id ? files.get(id) : undefined;
      if (!old) {
        const label = typeof node.attrs?.name === 'string' ? node.attrs.name.trim() : '';
        return label ? { type: 'paragraph', content: [{ type: 'text', text: label }] } : null;
      }
      const name = node.attrs?.name;
      const keepName = typeof name === 'string' && name.length > 0 && !(old.name == null && name === 'File');
      return { ...node, attrs: { ...old, ...(keepName ? { name } : {}) } };
    }
    if (!node.content) return node;
    const out: JSONNode[] = [];
    for (let i = 0; i < node.content.length; i++) {
      const child = restore(node.content[i]);
      if (!child) continue;
      out.push(child);
      const transcript = child.type === 'file' && typeof child.attrs?.transcript === 'string' ? normSpaces(child.attrs.transcript) : '';
      const following = node.content[i + 1];
      if (transcript && following?.type === 'blockquote' && normSpaces(plainText(following)) === transcript) {
        i++;
      }
    }
    if (node.type === 'doc' && !out.length) return EMPTY_DOC;
    return { ...node, content: out };
  };
  return restore(nextDoc) ?? EMPTY_DOC;
}

export function stackableIds(scope: Scope, ids: string[], stackId?: string): string[] {
  for (const id of ids) {
    if (id === stackId) throw new ToolError('A stack cannot contain itself.');
    const card = visibleCard(scope, id);
    if (card.deleted) throw new ToolError(`"${safeDisplayTitle(scope, card)}" is in the Trash.`);
    if (card.type === 'tag' || isStack(card)) throw new ToolError(`"${safeDisplayTitle(scope, card)}" cannot be placed inside a stack.`);
  }
  return ids;
}

export function cardInVault(scope: Scope, card: Card, vault: ScopeVault | undefined): boolean {
  return !vault || card.vaultId === vault.id || (scope.sharedInto.get(card.id)?.includes(vault.id) ?? false);
}

/** Resolves a tag filter (by ID or name) to matching tag IDs in `scope` (narrowed to `vault` when given). */
export function filterTagIds(scope: Scope, ref: string, vault?: ScopeVault): Set<string> {
  const trimmed = ref.trim();
  const byId = scope.index.tags.find((t) => t.id === trimmed);
  if (byId) return new Set([byId.id]);
  if (vault) {
    const match = tagNamedIn(scope.index.tags, trimmed, vault.id, scope.sharedInto);
    if (match) return new Set([match.id]);
    throw new ToolError(`No tag named "${ref}" is offered in "${vault.name}". Use list_tags.`);
  }
  const lower = trimmed.toLowerCase();
  const matches = scope.index.tags.filter((t) => t.title.trim().toLowerCase() === lower);
  if (matches.length) return new Set(matches.map((t) => t.id));
  throw new ToolError(`No tag named "${ref}" is visible. Use list_tags.`);
}

export function tagUseCount(scope: Scope, tagId: string): number {
  return (scope.index.backlinks.get(tagId) ?? []).filter((l) => l.kind === 'tag' && !l.from.archived && !l.from.template).length;
}

export const SETTINGS_REFUSED =
  'This account doesn’t let AI apps change settings. The user can allow it in the app: Settings → Privacy and security → AI apps → Let AI apps change settings.';

/** Whether the user lets AI apps change their settings (Settings, Privacy and security, AI apps). Off unless turned on. */
export async function aiMayChangeSettings(w: Writer): Promise<boolean> {
  const row = await w.db.prepare(`SELECT ai_settings FROM users WHERE id = ?`).bind(w.caller.user.id).first<{ ai_settings: number }>();
  return !!row?.ai_settings;
}

/**
 * A space open to AI, as the user has it, for its settings: with `write`, one the app may also change, which needs
 * the user's leave for settings and read and write access to the space.
 */
export async function settingsVault(w: Writer, id: string, opts: { write?: boolean } = {}): Promise<Vault> {
  const open = w.scope.vaults.get(id);
  if (!open) throw new ToolError(`No space with id "${id}" is open to AI. Use list_vaults.`);
  if (opts.write) {
    if (!(await aiMayChangeSettings(w))) throw new ToolError(SETTINGS_REFUSED);
    if (!open.write) throw new ToolError(`"${open.name}" is open to AI to read only.`);
  }
  const vault = await getVault(w.db, w.caller.user.id, id, w.now());
  if (!vault) throw new ToolError(`No space with id "${id}" is open to AI.`);
  return vault;
}
