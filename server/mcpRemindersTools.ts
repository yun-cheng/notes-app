import { parseVaultChatSettings } from '../src/domain/chatSettings';
import { plainText } from '../src/domain/content';
import { fromMarkdown } from '../src/domain/markdownIn';
import { parsePayload } from '../src/domain/payload';
import { EMPTY_DOC, type Card, type CardPayload, type NoteCard, type TodoCard } from '../src/domain/types';
import { MAX_PAYLOAD_BYTES } from '../src/sync/protocol';
import { jsonColumn, type Database } from './db';
import { notifyVaultMembers, wakeUsers } from './live';
import {
  bool,
  colorArg,
  colorSchema,
  date,
  dateSchema,
  dueText,
  enumArg,
  findVault,
  futureTimeMs,
  hydrateCardLinkScope,
  isCardEphemeralHidden,
  isConstraintError,
  limit,
  names,
  preserveAttachments,
  repeat,
  repeatSchema,
  resolver,
  safeDisplayTitle,
  save,
  serverToday,
  str,
  tagIds,
  time,
  timeSchema,
  titleOf,
  when,
  writableVault,
  type Scope,
  type Tool,
} from './mcpHelpers';
import { ToolError } from './mcpRpc';

const IN_JSON = '(SELECT value FROM json_each(?))';
const MAX_ACTIVE_REMINDERS_PER_USER = 200;
const MAX_ACTIVE_SCHEDULED_PER_USER = 100;
const MAX_TITLE_CHARS = 180;
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

export interface OpenEntryReminderRow {
  id: string;
  card_id: string;
  vault_id: string;
  scope: 'me' | 'everyone';
  remind_at: number;
  title: string;
}

export interface OpenScheduledRow {
  id: string;
  vault_id: string;
  send_at: number;
  payload: string;
  remind: number;
  remind_scope: 'me' | 'everyone';
}

function cleanReminderTitle(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
}

async function titleFromPayload(
  db: Database,
  scope: Scope,
  payload: string,
  nowMs: number,
  id = '',
  vaultId = '',
): Promise<string> {
  if (!payload || payload.startsWith('e1:')) return '';
  try {
    const parsed = parsePayload(payload);
    if (parsed.viewOnce) return '';
    const pseudo = { ...parsed, id, vaultId, updatedAt: 0, deleted: false, seq: 0 } as Card;
    const hydrated = await hydrateCardLinkScope(db, scope, [pseudo], nowMs);
    return cleanReminderTitle(safeDisplayTitle(hydrated, pseudo) || '');
  } catch {
    return '';
  }
}

async function resolveEffectiveScope(db: Database, vaultId: string, requested: 'me' | 'everyone'): Promise<'me' | 'everyone'> {
  if (requested !== 'everyone') return 'me';
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM vault_members WHERE vault_id = ?`).bind(vaultId).first<{ n: number }>();
  return (row?.n ?? 1) > 1 ? 'everyone' : 'me';
}

export async function loadOpenReminders(
  db: Database,
  userId: string,
  openVaultIds: string[],
  opts: { cardId?: string; beforeMs?: number; max?: number; nowMs?: number } = {},
): Promise<OpenEntryReminderRow[]> {
  if (!openVaultIds.length) return [];
  const nowMs = opts.nowMs ?? Date.now();
  const where: string[] = [
    'r.sent_at IS NULL',
    `r.vault_id IN ${IN_JSON}`,
    `(r.user_id = ? OR r.scope = 'everyone')`,
    `NOT EXISTS (SELECT 1 FROM cards c WHERE c.id = r.card_id AND (c.deleted = 1 OR c.vault_id != r.vault_id OR (c.expires_at IS NOT NULL AND c.expires_at <= ?) OR c.payload LIKE 'e1:%'))`,
  ];
  const binds: unknown[] = [JSON.stringify(openVaultIds), userId, nowMs];
  if (opts.cardId) {
    where.push('r.card_id = ?');
    binds.push(opts.cardId);
  }
  if (opts.beforeMs !== undefined) {
    where.push('r.remind_at <= ?');
    binds.push(opts.beforeMs);
  }
  const max = opts.max ?? 100;
  const { results } = await db
    .prepare(
      `SELECT r.id, r.card_id, r.vault_id, r.scope, r.remind_at, r.title, c.payload AS card_payload, c.expires_at AS card_expires_at, v.chat_settings
       FROM entry_reminders r
       LEFT JOIN cards c ON c.id = r.card_id AND c.vault_id = r.vault_id
       LEFT JOIN vaults v ON v.id = r.vault_id
       WHERE ${where.join(' AND ')}
       ORDER BY r.remind_at, r.id
       LIMIT ?`,
    )
    .bind(...binds, max * 2)
    .all<OpenEntryReminderRow & { card_payload: string | null; card_expires_at: number | null; chat_settings: string | null }>();
  const visible: OpenEntryReminderRow[] = [];
  for (const row of results) {
    if (row.card_payload) {
      if (row.card_payload.startsWith('e1:')) continue;
      try {
        const parsed = parsePayload(row.card_payload);
        if (isCardEphemeralHidden(parsed, row.card_expires_at, nowMs, jsonColumn(row.chat_settings, parseVaultChatSettings))) continue;
      } catch {
        continue;
      }
    }
    visible.push({ id: row.id, card_id: row.card_id, vault_id: row.vault_id, scope: row.scope, remind_at: row.remind_at, title: row.title });
    if (visible.length >= max) break;
  }
  return visible;
}

export async function loadOpenScheduled(
  db: Database,
  userId: string,
  openVaultIds: string[],
  opts: { beforeMs?: number; max?: number } = {},
): Promise<OpenScheduledRow[]> {
  if (!openVaultIds.length) return [];
  const where: string[] = [
    'sc.sent_at IS NULL',
    'sc.user_id = ?',
    `sc.vault_id IN ${IN_JSON}`,
    `sc.payload NOT LIKE 'e1:%'`,
  ];
  const binds: unknown[] = [userId, JSON.stringify(openVaultIds)];
  if (opts.beforeMs !== undefined) {
    where.push('sc.send_at <= ?');
    binds.push(opts.beforeMs);
  }
  const max = opts.max ?? 100;
  const { results } = await db
    .prepare(
      `SELECT sc.id, sc.vault_id, sc.send_at, sc.payload, sc.remind, sc.remind_scope
       FROM scheduled_cards sc
       WHERE ${where.join(' AND ')}
       ORDER BY sc.send_at, sc.id
       LIMIT ?`,
    )
    .bind(...binds, max * 2)
    .all<OpenScheduledRow>();
  const visible: OpenScheduledRow[] = [];
  for (const sc of results) {
    try {
      if (parsePayload(sc.payload).viewOnce) continue;
    } catch {
      continue;
    }
    visible.push(sc);
    if (visible.length >= max) break;
  }
  return visible;
}

export function formatReminderLine(scope: Scope, r: OpenEntryReminderRow): string {
  const vaultName = scope.vaults.get(r.vault_id)?.name ?? 'space';
  const title = r.title || '(untitled entry)';
  return `- ${title} (at ${when(r.remind_at)}, scope: ${r.scope}, space: ${vaultName}, card_id: ${r.card_id}, reminder_id: ${r.id})`;
}

export function formatScheduledLine(scope: Scope, sc: OpenScheduledRow): string {
  const vaultName = scope.vaults.get(sc.vault_id)?.name ?? 'space';
  let label = '(scheduled entry)';
  let snippet = '';
  let kind = 'note';
  let duePart = '';
  try {
    const parsed = parsePayload(sc.payload);
    kind = parsed.type;
    const fakeCard = { ...parsed, id: sc.id, vaultId: sc.vault_id, updatedAt: sc.send_at, deleted: false, seq: 0 } as Card;
    label = safeDisplayTitle(scope, fakeCard);
    if (parsed.type === 'todo' && parsed.due) duePart = `, due ${dueText(fakeCard as TodoCard)}`;
    snippet = plainText(parsed.content, titleOf(scope)).slice(0, 120);
  } catch {
    // Keep generic label if payload can't be parsed.
  }
  const remindPart = sc.remind ? `, remind: ${sc.remind_scope}` : '';
  return `- ${label} (${kind}${duePart}, sends ${when(sc.send_at)}${remindPart}, space: ${vaultName}, id: ${sc.id})${snippet ? `\n  ${snippet}` : ''}`;
}

export const REMINDER_TOOLS: Tool[] = [
  {
    name: 'list_reminders',
    title: 'List upcoming entry reminders',
    description:
      'Lists active per-entry reminders (notes, todos, media, or messages) in spaces open to AI, soonest first. Filter optionally by space or card_id.',
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Optional space name or ID (from list_vaults)' },
        card_id: { type: 'string', description: 'Optional card ID to check reminders on one card' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
    },
    run: async (args, { scope, db, caller, now }) => {
      const vaultRef = str(args, 'vault', { optional: true, max: 200 });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const cardId = str(args, 'card_id', { optional: true, max: 200 })?.trim() || undefined;
      const max = limit(args, 50, 200);
      const openVaultIds = vault ? [vault.id] : [...scope.vaults.keys()];
      const rows = await loadOpenReminders(db, caller.user.id, openVaultIds, { cardId, max, nowMs: now() });
      if (!rows.length) {
        return cardId
          ? 'There are no active reminders on that entry.'
          : vault
            ? `There are no active entry reminders in "${vault.name}".`
            : 'There are no active entry reminders in spaces open to AI.';
      }
      return rows.map((r) => formatReminderLine(scope, r)).join('\n');
    },
  },
  {
    name: 'set_reminder',
    title: 'Set or reschedule an entry reminder',
    description:
      'Sets or reschedules a push reminder on any entry (note, todo, or media) in a writable space. Pass remind_at as an ISO-8601 timestamp with timezone (e.g. 2026-12-18T09:00:00Z or 2026-12-18T17:00:00+08:00) or epoch ms. Calling again for the same entry and scope updates the time.',
    write: true,
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: 'ID of the entry to remind about' },
        remind_at: {
          type: ['string', 'integer'],
          description: 'When to remind: ISO-8601 timestamp with timezone (e.g. 2026-12-18T09:00:00Z) or epoch ms',
        },
        scope: {
          type: 'string',
          enum: ['me', 'everyone'],
          default: 'me',
          description: '"me" reminds only the user; "everyone" reminds everyone in a shared space (auto-falls back to "me" in a solo space).',
        },
        title: { type: 'string', maxLength: 180, description: 'Optional custom reminder label (defaults to the entry title)' },
      },
      required: ['card_id', 'remind_at'],
    },
    run: async (args, w) => {
      const cardId = str(args, 'card_id', { max: 120 })!.trim();
      if (!cardId) throw new ToolError('"card_id" is required.');
      const at = w.now();
      const remindAt = futureTimeMs(args, 'remind_at', at)!;
      const requestedScope = enumArg(args, 'scope', ['me', 'everyone'] as const, 'me');
      const customTitle = str(args, 'title', { optional: true, max: MAX_TITLE_CHARS });

      const cardRow = await w.db
        .prepare(
          `SELECT c.id, c.vault_id, c.deleted, c.payload, c.expires_at, v.chat_settings
           FROM cards c
           JOIN vaults v ON v.id = c.vault_id
           WHERE c.id = ?`,
        )
        .bind(cardId)
        .first<{ id: string; vault_id: string; deleted: number; payload: string; expires_at: number | null; chat_settings: string | null }>();
      if (!cardRow || cardRow.deleted || cardRow.payload.startsWith('e1:')) {
        throw new ToolError(`No visible entry with ID ${cardId}.`);
      }
      const vault = w.scope.vaults.get(cardRow.vault_id);
      if (!vault) throw new ToolError(`No visible entry with ID ${cardId}.`);
      let parsedCard: CardPayload;
      try {
        parsedCard = parsePayload(cardRow.payload);
      } catch {
        throw new ToolError(`No visible entry with ID ${cardId}.`);
      }
      if (isCardEphemeralHidden(parsedCard, cardRow.expires_at, at, jsonColumn(cardRow.chat_settings, parseVaultChatSettings))) {
        throw new ToolError(`No visible entry with ID ${cardId}.`);
      }
      if (!vault.write) throw new ToolError(`"${vault.name}" is open to AI to read only.`);
      if (parsedCard.type === 'tag') throw new ToolError('Cannot set a reminder on a tag.');

      const effectiveScope = vault.feedSpace ? 'me' : await resolveEffectiveScope(w.db, vault.id, requestedScope);
      const title =
        cleanReminderTitle(customTitle ?? '') ||
        (await titleFromPayload(w.db, w.scope, cardRow.payload, at, cardRow.id, cardRow.vault_id));
      const userId = w.caller.user.id;

      const wake = () => (effectiveScope === 'everyone' ? notifyVaultMembers(w.db, [vault.id]) : wakeUsers(w.db, [userId]));

      // Drop stale pending reminders left behind from a prior vault move so they cannot collide or get mutated cross-vault.
      await w.db
        .prepare(`DELETE FROM entry_reminders WHERE card_id = ? AND vault_id != ? AND sent_at IS NULL`)
        .bind(cardId, vault.id)
        .run();

      const updateExisting = async (): Promise<string | null> => {
        const existing =
          effectiveScope === 'everyone'
            ? await w.db
                .prepare(`SELECT id FROM entry_reminders WHERE card_id = ? AND vault_id = ? AND scope = 'everyone' AND sent_at IS NULL LIMIT 1`)
                .bind(cardId, vault.id)
                .first<{ id: string }>()
            : await w.db
                .prepare(`SELECT id FROM entry_reminders WHERE card_id = ? AND vault_id = ? AND user_id = ? AND scope = 'me' AND sent_at IS NULL LIMIT 1`)
                .bind(cardId, vault.id, userId)
                .first<{ id: string }>();
        if (!existing) return null;
        const updated = await w.db
          .prepare(`UPDATE entry_reminders SET remind_at = ?, title = ?, user_id = ?, updated_at = ? WHERE id = ? AND vault_id = ? AND sent_at IS NULL RETURNING id`)
          .bind(remindAt, title, userId, at, existing.id, vault.id)
          .first<{ id: string }>();
        return updated?.id ?? null;
      };

      const existingId = await updateExisting();
      if (existingId) {
        await wake();
        return `Updated reminder for "${title || cardId}" to ${when(remindAt)} (scope: ${effectiveScope}, id: ${existingId}).`;
      }

      const countRow = await w.db
        .prepare(`SELECT COUNT(*) AS n FROM entry_reminders WHERE user_id = ? AND sent_at IS NULL`)
        .bind(userId)
        .first<{ n: number }>();
      if ((countRow?.n ?? 0) >= MAX_ACTIVE_REMINDERS_PER_USER) {
        throw new ToolError(`Too many active reminders (max ${MAX_ACTIVE_REMINDERS_PER_USER}). Cancel some first.`);
      }

      const id = crypto.randomUUID();
      try {
        await w.db
          .prepare(
            `INSERT INTO entry_reminders (id, card_id, vault_id, user_id, scope, remind_at, title, sent_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          )
          .bind(id, cardId, vault.id, userId, effectiveScope, remindAt, title, at, at)
          .run();
      } catch (err) {
        if (isConstraintError(err)) {
          const retriedId = await updateExisting();
          if (retriedId) {
            await wake();
            return `Updated reminder for "${title || cardId}" to ${when(remindAt)} (scope: ${effectiveScope}, id: ${retriedId}).`;
          }
          throw new ToolError('A reminder for this entry already exists in another space.');
        }
        throw err;
      }

      await wake();
      return `Set reminder for "${title || cardId}" at ${when(remindAt)} (scope: ${effectiveScope}, id: ${id}).`;
    },
  },
  {
    name: 'cancel_reminder',
    title: 'Cancel an entry reminder',
    description:
      'Cancels an active entry reminder in a writable space, either by reminder id (from list_reminders / get_card) or by card_id (with optional scope).',
    write: true,
    destructive: true,
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Reminder ID to cancel' },
        card_id: { type: 'string', description: 'Alternative: cancel active reminder(s) on this card ID' },
        scope: { type: 'string', enum: ['me', 'everyone'], description: 'When cancelling by card_id, optionally narrow to "me" or "everyone"' },
      },
    },
    run: async (args, w) => {
      const reminderId = str(args, 'id', { optional: true })?.trim();
      const cardId = str(args, 'card_id', { optional: true })?.trim();
      const scopeFilter = args.scope !== undefined ? enumArg(args, 'scope', ['me', 'everyone'] as const, 'me') : undefined;
      if (!reminderId && !cardId) throw new ToolError('Pass either "id" (reminder ID) or "card_id".');

      const userId = w.caller.user.id;
      const at = w.now();
      const cardRowVisible = (r: {
        vault_id: string;
        card_deleted: number | null;
        card_vault_id: string | null;
        card_payload: string | null;
        card_expires_at: number | null;
        chat_settings: string | null;
      }): boolean => {
        if (r.card_vault_id === null) return true;
        if (r.card_deleted || r.card_vault_id !== r.vault_id || !r.card_payload || r.card_payload.startsWith('e1:')) return false;
        try {
          const parsed = parsePayload(r.card_payload);
          return !isCardEphemeralHidden(parsed, r.card_expires_at, at, jsonColumn(r.chat_settings, parseVaultChatSettings));
        } catch {
          return false;
        }
      };

      if (reminderId) {
        const row = await w.db
          .prepare(
            `SELECT r.id, r.vault_id, r.user_id, r.scope, r.title,
                    c.deleted AS card_deleted, c.vault_id AS card_vault_id, c.payload AS card_payload, c.expires_at AS card_expires_at, v.chat_settings
             FROM entry_reminders r
             LEFT JOIN cards c ON c.id = r.card_id
             LEFT JOIN vaults v ON v.id = r.vault_id
             WHERE r.id = ? AND r.sent_at IS NULL`,
          )
          .bind(reminderId)
          .first<{
            id: string;
            vault_id: string;
            user_id: string;
            scope: 'me' | 'everyone';
            title: string;
            card_deleted: number | null;
            card_vault_id: string | null;
            card_payload: string | null;
            card_expires_at: number | null;
            chat_settings: string | null;
          }>();
        if (!row || !cardRowVisible(row)) throw new ToolError(`No active reminder with ID ${reminderId}.`);
        const vault = w.scope.vaults.get(row.vault_id);
        if (!vault) throw new ToolError(`No active reminder with ID ${reminderId}.`);
        if (row.scope === 'me' && row.user_id !== userId) throw new ToolError(`No active reminder with ID ${reminderId}.`);
        if (!vault.write) throw new ToolError(`"${vault.name}" is open to AI to read only.`);

        const deleted = await w.db
          .prepare(`DELETE FROM entry_reminders WHERE id = ? AND sent_at IS NULL RETURNING id`)
          .bind(row.id)
          .first<{ id: string }>();
        if (!deleted) throw new ToolError(`No active reminder with ID ${reminderId}.`);
        if (row.scope === 'everyone') await notifyVaultMembers(w.db, [row.vault_id]);
        else await wakeUsers(w.db, [userId]);
        return `Canceled reminder "${row.title || row.id}".`;
      }

      const clauses = ['r.card_id = ?', 'r.sent_at IS NULL', `(r.user_id = ? OR r.scope = 'everyone')`];
      const binds: unknown[] = [cardId!, userId];
      if (scopeFilter) {
        clauses.push('r.scope = ?');
        binds.push(scopeFilter);
      }
      const { results: rows } = await w.db
        .prepare(
          `SELECT r.id, r.vault_id, r.scope, r.title,
                  c.deleted AS card_deleted, c.vault_id AS card_vault_id, c.payload AS card_payload, c.expires_at AS card_expires_at, v.chat_settings
           FROM entry_reminders r
           LEFT JOIN cards c ON c.id = r.card_id
           LEFT JOIN vaults v ON v.id = r.vault_id
           WHERE ${clauses.join(' AND ')}`,
        )
        .bind(...binds)
        .all<{
          id: string;
          vault_id: string;
          scope: 'me' | 'everyone';
          title: string;
          card_deleted: number | null;
          card_vault_id: string | null;
          card_payload: string | null;
          card_expires_at: number | null;
          chat_settings: string | null;
        }>();
      const visible = rows.filter((r) => w.scope.vaults.has(r.vault_id) && cardRowVisible(r));
      if (!visible.length) throw new ToolError(`No active reminder found on entry ${cardId}.`);
      for (const r of visible) {
        const vault = w.scope.vaults.get(r.vault_id)!;
        if (!vault.write) throw new ToolError(`"${vault.name}" is open to AI to read only.`);
      }
      const ids = visible.map((r) => r.id);
      await w.db.prepare(`DELETE FROM entry_reminders WHERE id IN ${IN_JSON} AND sent_at IS NULL`).bind(JSON.stringify(ids)).run();
      const everyoneVaults = [...new Set(visible.filter((r) => r.scope === 'everyone').map((r) => r.vault_id))];
      if (everyoneVaults.length) await notifyVaultMembers(w.db, everyoneVaults);
      else await wakeUsers(w.db, [userId]);
      return `Canceled ${visible.length} ${visible.length === 1 ? 'reminder' : 'reminders'} on "${visible[0].title || cardId}".`;
    },
  },
  {
    name: 'list_scheduled',
    title: 'List scheduled entries',
    description:
      'Lists pending scheduled notes and todos waiting to be published automatically at a future time, across spaces open to AI.',
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Optional space name or ID (from list_vaults)' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
      },
    },
    run: async (args, { scope, db, caller }) => {
      const vaultRef = str(args, 'vault', { optional: true });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const max = limit(args, 50, 100);
      const openVaultIds = vault ? [vault.id] : [...scope.vaults.keys()];
      const rows = await loadOpenScheduled(db, caller.user.id, openVaultIds, { max });
      if (!rows.length) {
        return vault ? `There are no scheduled entries in "${vault.name}".` : 'There are no scheduled entries in spaces open to AI.';
      }
      return rows.map((sc) => formatScheduledLine(scope, sc)).join('\n');
    },
  },
  {
    name: 'schedule_card',
    title: 'Schedule a note or todo for later',
    description:
      'Schedules a new note or todo to publish automatically at send_at (ISO-8601 timestamp with timezone or epoch ms) in a writable space, optionally with a notification reminder on publish. Pass id to reschedule or update an existing pending scheduled entry.',
    write: true,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional existing scheduled entry ID to reschedule or update; omit to schedule a new entry' },
        send_at: {
          type: ['string', 'integer'],
          description: 'When to publish: ISO-8601 timestamp with timezone (e.g. 2026-12-18T09:00:00Z) or epoch ms (required when creating)',
        },
        type: { type: 'string', enum: ['note', 'todo'], default: 'note', description: 'New entry only: note or todo' },
        title: { type: 'string', description: 'Entry title (required for todos; optional for notes when markdown is given)' },
        markdown: { type: 'string', description: 'Body Markdown. [[Exact title]] links to an existing card.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Tag names (missing tags are created in the target space)' },
        vault: { type: 'string', description: 'New entry only: space name or ID (defaults to main writable space)' },
        color: colorSchema,
        due: dateSchema,
        start: { ...dateSchema, description: 'Todos only: optional start date on or before due' },
        time: timeSchema,
        repeat: repeatSchema,
        waiting: { type: 'boolean', description: 'Todos only: mark waiting/on hold' },
        remind: { type: 'boolean', default: false, description: 'Also send a reminder notification when published' },
        remind_scope: {
          type: 'string',
          enum: ['me', 'everyone'],
          default: 'me',
          description: 'Who to remind when remind is true ("everyone" auto-falls back to "me" in a solo space)',
        },
      },
    },
    run: async (args, w) => {
      const existingId = str(args, 'id', { optional: true })?.trim();
      const at = w.now();
      const userId = w.caller.user.id;

      if (existingId) {
        const row = await w.db
          .prepare(`SELECT * FROM scheduled_cards WHERE id = ? AND user_id = ? AND sent_at IS NULL`)
          .bind(existingId, userId)
          .first<{
            id: string;
            vault_id: string;
            user_id: string;
            send_at: number;
            payload: string;
            remind: number;
            remind_scope: 'me' | 'everyone';
          }>();
        if (!row || row.payload.startsWith('e1:')) throw new ToolError(`No pending scheduled entry with ID ${existingId}.`);
        const vault = w.scope.vaults.get(row.vault_id);
        if (!vault) throw new ToolError(`No pending scheduled entry with ID ${existingId}.`);
        if (!vault.write) throw new ToolError(`"${vault.name}" is open to AI to read only.`);

        if (args.type !== undefined) throw new ToolError('Cannot change "type" on an existing scheduled entry.');
        if (args.vault !== undefined) throw new ToolError('Cannot change "vault" on an existing scheduled entry.');
        const hasChange =
          args.send_at !== undefined ||
          args.title !== undefined ||
          args.markdown !== undefined ||
          args.tags !== undefined ||
          args.color !== undefined ||
          args.due !== undefined ||
          args.start !== undefined ||
          args.time !== undefined ||
          args.repeat !== undefined ||
          args.waiting !== undefined ||
          args.remind !== undefined ||
          args.remind_scope !== undefined;
        if (!hasChange) throw new ToolError('Nothing to change.');

        const nextSendAt = args.send_at !== undefined ? futureTimeMs(args, 'send_at', at)! : row.send_at;
        let current: CardPayload;
        try {
          current = parsePayload(row.payload);
        } catch {
          throw new ToolError(`No pending scheduled entry with ID ${existingId}.`);
        }
        if (current.viewOnce) throw new ToolError(`No pending scheduled entry with ID ${existingId}.`);
        const nextPayloadObj = { ...current } as CardPayload;
        const created: Card[] = [];

        const rawTitle = str(args, 'title', { optional: true, max: 300 });
        const rawMarkdown = str(args, 'markdown', { optional: true, max: 200_000 });
        const rawTags = names(args, 'tags');
        const color = colorArg(args, 'color', true);
        if (rawTitle !== undefined) nextPayloadObj.title = rawTitle.trim();
        if (rawMarkdown !== undefined) {
          nextPayloadObj.content = preserveAttachments(fromMarkdown(rawMarkdown, resolver(w.scope)), [current.content]);
        }
        if (nextPayloadObj.type === 'todo' && !nextPayloadObj.title) throw new ToolError('"title" cannot be empty on a scheduled todo.');
        if (nextPayloadObj.type === 'note' && !nextPayloadObj.title && !plainText(nextPayloadObj.content, titleOf(w.scope)).trim()) {
          throw new ToolError('A scheduled note needs a "title" or "markdown" body.');
        }
        if (rawTags !== undefined) nextPayloadObj.tags = tagIds(w, rawTags, vault, created);
        if (color !== undefined) nextPayloadObj.color = color;

        if (nextPayloadObj.type === 'todo') {
          if (args.due !== undefined) {
            nextPayloadObj.due = args.due === null ? null : date(args, 'due')!;
            if (nextPayloadObj.due === null) {
              nextPayloadObj.dueTime = null;
              nextPayloadObj.repeat = null;
              if (args.start === undefined) nextPayloadObj.start = null;
            }
          }
          if (args.start !== undefined) nextPayloadObj.start = args.start === null ? null : date(args, 'start')!;
          const dueTime = time(args, 'time');
          const repeats = repeat(args, 'repeat');
          if (dueTime !== undefined) nextPayloadObj.dueTime = dueTime;
          if (repeats !== undefined) nextPayloadObj.repeat = repeats;
          if ((nextPayloadObj.dueTime || nextPayloadObj.repeat) && !nextPayloadObj.due) nextPayloadObj.due = serverToday(w);
          const waiting = bool(args, 'waiting');
          if (waiting !== undefined) nextPayloadObj.waiting = waiting;
          if (nextPayloadObj.start && (!nextPayloadObj.due || nextPayloadObj.start > nextPayloadObj.due)) {
            throw new ToolError('"start" must be on or before "due".');
          }
        } else if (args.due !== undefined || args.start !== undefined || args.time !== undefined || args.repeat !== undefined || args.waiting !== undefined) {
          throw new ToolError('Only scheduled todos have due, start, time, repeat or waiting fields.');
        }

        const nextRemind = bool(args, 'remind') ?? row.remind !== 0;
        const rawScope = args.remind_scope !== undefined ? enumArg(args, 'remind_scope', ['me', 'everyone'] as const, 'me') : row.remind_scope;
        const nextScope = await resolveEffectiveScope(w.db, vault.id, rawScope);

        const payloadJson = JSON.stringify({ ...nextPayloadObj, createdAt: nextSendAt });
        if (utf8Bytes(payloadJson) > MAX_PAYLOAD_BYTES) throw new ToolError('That scheduled entry would be too large.');
        if (created.length) await save(w, created);

        const updated = await w.db
          .prepare(
            `UPDATE scheduled_cards SET send_at = ?, payload = ?, remind = ?, remind_scope = ?, updated_at = ?
             WHERE id = ? AND user_id = ? AND sent_at IS NULL RETURNING id`,
          )
          .bind(nextSendAt, payloadJson, nextRemind ? 1 : 0, nextScope, at, existingId, userId)
          .first<{ id: string }>();
        if (!updated) throw new ToolError('That scheduled entry was already published.');
        await wakeUsers(w.db, [userId]);
        return `Updated scheduled ${nextPayloadObj.type} "${nextPayloadObj.title || '(untitled)'}" for ${when(nextSendAt)} in ${vault.name} (id: ${existingId}).`;
      }

      const sendAt = futureTimeMs(args, 'send_at', at)!;
      const kind = enumArg(args, 'type', ['note', 'todo'] as const, 'note');
      const vault = writableVault(w.scope, str(args, 'vault', { optional: true }));
      const rawTitle = str(args, 'title', { optional: true, max: 300 })?.trim() ?? '';
      const rawMarkdown = str(args, 'markdown', { optional: true, max: 200_000 }) ?? '';
      if (kind === 'todo' && !rawTitle) throw new ToolError('"title" is required for a scheduled todo.');
      if (kind === 'note' && !rawTitle && !rawMarkdown.trim()) throw new ToolError('Give a "title" or "markdown" for the scheduled note.');

      const color = colorArg(args, 'color');
      const created: Card[] = [];
      const resolvedTagIds = tagIds(w, names(args, 'tags') ?? [], vault, created);
      const content = rawMarkdown ? preserveAttachments(fromMarkdown(rawMarkdown, resolver(w.scope)), []) : EMPTY_DOC;

      let payloadObj: CardPayload;
      if (kind === 'todo') {
        const dueTime = time(args, 'time');
        const repeats = repeat(args, 'repeat');
        const due = date(args, 'due', true) ?? (dueTime || repeats ? serverToday(w) : null);
        const start = date(args, 'start', true) ?? null;
        if (start && (!due || start > due)) throw new ToolError('"start" must be on or before "due".');
        const waiting = bool(args, 'waiting') === true;
        const todoPayload: Omit<TodoCard, 'id' | 'vaultId' | 'updatedAt' | 'deleted' | 'seq'> = {
          type: 'todo',
          title: rawTitle,
          content,
          tags: resolvedTagIds,
          status: 'open',
          due,
          ...(due && dueTime ? { dueTime } : {}),
          ...(start ? { start } : {}),
          ...(due && repeats ? { repeat: repeats } : {}),
          ...(waiting ? { waiting: true } : {}),
          ...(color ? { color } : {}),
          completedAt: null,
          createdAt: sendAt,
        };
        payloadObj = todoPayload;
      } else {
        if (args.due !== undefined || args.start !== undefined || args.time !== undefined || args.repeat !== undefined || args.waiting !== undefined) {
          throw new ToolError('Set type: "todo" to use due, start, time, repeat or waiting fields.');
        }
        const notePayload: Omit<NoteCard, 'id' | 'vaultId' | 'updatedAt' | 'deleted' | 'seq'> = {
          type: 'note',
          title: rawTitle,
          content,
          tags: resolvedTagIds,
          ...(color ? { color } : {}),
          createdAt: sendAt,
        };
        payloadObj = notePayload;
      }

      const payloadJson = JSON.stringify(payloadObj);
      if (utf8Bytes(payloadJson) > MAX_PAYLOAD_BYTES) throw new ToolError('That scheduled entry would be too large.');

      const countRow = await w.db
        .prepare(`SELECT COUNT(*) AS n FROM scheduled_cards WHERE user_id = ? AND sent_at IS NULL`)
        .bind(userId)
        .first<{ n: number }>();
      if ((countRow?.n ?? 0) >= MAX_ACTIVE_SCHEDULED_PER_USER) {
        throw new ToolError(`Too many scheduled entries (max ${MAX_ACTIVE_SCHEDULED_PER_USER}). Cancel some first.`);
      }

      const remind = bool(args, 'remind') === true;
      const rawScope = enumArg(args, 'remind_scope', ['me', 'everyone'] as const, 'me');
      const remindScope = await resolveEffectiveScope(w.db, vault.id, rawScope);

      if (created.length) await save(w, created);
      const id = crypto.randomUUID();
      await w.db
        .prepare(
          `INSERT INTO scheduled_cards (id, vault_id, user_id, send_at, payload, remind, remind_scope, sent_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .bind(id, vault.id, userId, sendAt, payloadJson, remind ? 1 : 0, remindScope, at, at)
        .run();
      await wakeUsers(w.db, [userId]);
      return `Scheduled ${kind} "${rawTitle || '(untitled)'}" for ${when(sendAt)} in ${vault.name}${remind ? ` (with ${remindScope} reminder)` : ''} (id: ${id}).`;
    },
  },
  {
    name: 'cancel_scheduled',
    title: 'Cancel a scheduled entry',
    description: 'Cancels a pending scheduled note or todo in a writable space before it is published.',
    write: true,
    destructive: true,
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Scheduled entry ID from list_scheduled' },
      },
      required: ['id'],
    },
    run: async (args, w) => {
      const id = str(args, 'id', { max: 120 })!.trim();
      const userId = w.caller.user.id;
      const row = await w.db
        .prepare(`SELECT id, vault_id, payload FROM scheduled_cards WHERE id = ? AND user_id = ? AND sent_at IS NULL`)
        .bind(id, userId)
        .first<{ id: string; vault_id: string; payload: string }>();
      if (!row || row.payload.startsWith('e1:')) throw new ToolError(`No pending scheduled entry with ID ${id}.`);
      try {
        if (parsePayload(row.payload).viewOnce) throw new ToolError(`No pending scheduled entry with ID ${id}.`);
      } catch (err) {
        if (err instanceof ToolError) throw err;
        throw new ToolError(`No pending scheduled entry with ID ${id}.`);
      }
      const vault = w.scope.vaults.get(row.vault_id);
      if (!vault) throw new ToolError(`No pending scheduled entry with ID ${id}.`);
      if (!vault.write) throw new ToolError(`"${vault.name}" is open to AI to read only.`);

      const deleted = await w.db
        .prepare(`DELETE FROM scheduled_cards WHERE id = ? AND user_id = ? AND sent_at IS NULL RETURNING id`)
        .bind(id, userId)
        .first<{ id: string }>();
      if (!deleted) throw new ToolError(`No pending scheduled entry with ID ${id}.`);
      await wakeUsers(w.db, [userId]);
      const title = (await titleFromPayload(w.db, w.scope, row.payload, w.now(), row.id, row.vault_id)) || id;
      return `Canceled scheduled entry "${title}".`;
    },
  },
];
