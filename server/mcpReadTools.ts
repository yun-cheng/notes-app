import { parseVaultChatSettings } from '../src/domain/chatSettings';
import { jsonColumn } from './db';
import { cardPages, linkUrls, photoIds, plainText, walk } from '../src/domain/content';
import { addDays, toDateKey } from '../src/domain/dates';
import { parsePayload } from '../src/domain/payload';
import { decodeEmbedding, SEMANTIC_MIN_SCORE, semanticPhotoMatches } from '../src/domain/photoVision';
import { isStack } from '../src/domain/stacks';
import { offeredIn } from '../src/domain/tagScope';
import type { Card, CardPayload, TagCard, TodoCard } from '../src/domain/types';
import { downloadFile, DriveFailed, DriveNotConnected } from './drive';
import { formatReminderLine, formatScheduledLine, loadOpenReminders, loadOpenScheduled } from './mcpRemindersTools';
import { ToolError } from './mcpRpc';
import { embedSearchQuery } from './photoVision';
import {
  AI_READABLE_HOME,
  body,
  bool,
  cardInVault,
  cardVaultNames,
  closedVaultIds,
  date,
  dateSchema,
  enumArg,
  filterTagIds,
  findVault,
  intArg,
  isCardEphemeralHidden,
  limit,
  loadCardComments,
  loadCardReminders,
  parseVisibleCardRow,
  renderCard,
  safeDisplayTitle,
  searchFor,
  serverToday,
  str,
  summary,
  tagUseCount,
  titleOf,
  visibleCard,
  when,
  type RawCardRow,
  type Writer,
  type Tool,
} from './mcpHelpers';

const IN_JSON = '(SELECT value FROM json_each(?))';

const MAX_MCP_TEXT_BYTES = 2 * 1024 * 1024;
const READABLE_MIMES = new Set([
  'application/json',
  'application/ld+json',
  'application/xml',
  'application/javascript',
  'application/typescript',
  'application/x-javascript',
  'application/x-yaml',
  'application/yaml',
  'application/csv',
  'application/toml',
  'application/sql',
  'application/x-sh',
]);
const READABLE_EXT = /\.(?:txt|md|markdown|csv|tsv|json|jsonl|ya?ml|xml|html?|css|scss|m?js|cjs|tsx?|jsx|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|sql|sh|bash|zsh|log|ini|toml|cfg|conf|env\.example)$/i;

function isTextReadableAttachment(mime: string, name: string | null): boolean {
  const cleanMime = mime.split(';')[0].trim().toLowerCase();
  if (cleanMime.startsWith('text/') || READABLE_MIMES.has(cleanMime)) return true;
  if ((cleanMime === 'application/octet-stream' || !cleanMime) && name && READABLE_EXT.test(name)) return true;
  return false;
}

/** Whether a file node with `attachmentId` sits on any page of `card`. */
function attachesFile(card: Card, attachmentId: string): boolean {
  let found = false;
  for (const doc of [card.content, ...cardPages(card)]) {
    walk(doc, (n) => {
      if (n.type === 'file' && n.attrs?.id === attachmentId) found = true;
    });
    if (found) return true;
  }
  return false;
}

/**
 * The name of the open space whose live card attaches `attachmentId`, or null when no card visible to AI holds it
 * (moved to a closed space, trashed, or never attached), so a known ID alone never unlocks a file.
 */
async function findAttachmentSpace(w: Writer, attachmentId: string, attachmentVaultId: string): Promise<string | null> {
  const { db, scope } = w;
  const openIds = [...scope.vaults.keys()];
  if (!openIds.length) return null;
  const nowMs = w.now();
  const { results: holders } = await db
    .prepare(
      `SELECT c.id, c.vault_id, c.updated_at, c.deleted, c.seq, c.payload, c.expires_at, v.chat_settings
       FROM cards c
       JOIN vaults v ON v.id = c.vault_id
       JOIN users o ON o.id = v.owner_id
       WHERE c.deleted = 0 AND c.vault_id = ? AND c.payload NOT LIKE 'e1:%' AND instr(c.payload, ?) > 0
         AND (c.expires_at IS NULL OR c.expires_at > ?)
         AND v.encryption IS NULL
         AND (
           c.vault_id IN ${IN_JSON}
           OR (
             ${AI_READABLE_HOME}
             AND c.vault_id NOT IN ${IN_JSON}
             AND EXISTS (
               SELECT 1 FROM card_shares s
               WHERE s.card_id = c.id AND s.target_type = 'vault' AND s.target_id IN ${IN_JSON}
             )
           )
         )
       LIMIT 20`,
    )
    .bind(
      attachmentVaultId,
      attachmentId,
      nowMs,
      JSON.stringify(openIds),
      w.caller.user.id,
      nowMs,
      JSON.stringify(closedVaultIds(scope)),
      JSON.stringify(openIds),
    )
    .all<RawCardRow & { chat_settings: string | null }>();

  for (const row of holders) {
    const parsed = parseVisibleCardRow(row, nowMs, jsonColumn(row.chat_settings, parseVaultChatSettings));
    if (!parsed) continue;
    if (attachesFile(parsed.card, attachmentId)) return scope.vaults.get(parsed.card.vaultId)?.name ?? 'a space shared with AI';
  }
  return null;
}

export const READ_TOOLS: Tool[] = [
  {
    name: 'list_vaults',
    title: 'List spaces',
    description: 'Lists the spaces open to AI, with each space ID and whether you may edit it. Spaces closed to AI are counted but not named.',
    inputSchema: { type: 'object', properties: {} },
    cards: false,
    run: async (_args, { scope }) => {
      const lines = [...scope.vaults.values()].map(
        (v) =>
          `- ${v.name} (id: ${v.id}, ${v.write ? 'read and write' : 'read only'}${v.shared ? ', shared' : ''}${v.tempUntil ? `, temporary until ${when(v.tempUntil)}` : ''})`,
      );
      // Hidden closed spaces are excluded from the count so AI cannot infer their existence.
      const closed = scope.all.filter((v) => !scope.vaults.has(v.id) && !v.hidden).length;
      if (closed) lines.push(`${closed} other ${closed === 1 ? 'space is' : 'spaces are'} closed to AI.`);
      return lines.join('\n') || 'No space is open to AI. The user can open one in the app, under Settings → Privacy and security → AI apps.';
    },
  },
  {
    name: 'list_tags',
    title: 'List tags and tag groups',
    description: 'Lists all tag groups (with one/many choice, ordering and member tags in order) and ungrouped tags (with space scope, pinned status and card counts).',
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Optional space name or ID: only list tags offered in this space' },
      },
    },
    run: async (args, { scope }) => {
      const vaultRef = str(args, 'vault', { optional: true });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const { groups, loose } = scope.index.tagGroups;
      const lines: string[] = [];
      const formatTag = (t: TagCard, showScope: boolean) => {
        const count = tagUseCount(scope, t.id);
        const meta = [
          `id: ${t.id}`,
          `${count} ${count === 1 ? 'card' : 'cards'}`,
          t.pinned && 'pinned',
          t.color && `color: ${t.color}`,
          showScope && (t.scope === 'vault' ? `vault: ${cardVaultNames(scope, t).join(', ') || 'this space'}` : 'all spaces'),
        ].filter(Boolean);
        return `- ${t.title} (${meta.join(', ')})`;
      };
      for (const group of groups) {
        const members = vault ? group.members.filter((m) => offeredIn(m, vault.id, scope.sharedInto)) : group.members;
        if (vault && !members.length) continue;
        lines.push(`## Group: ${group.title} (id: ${group.id}, ${group.choice}-choice${group.ordered ? ', ordered' : ''})`);
        lines.push(...(members.length ? members.map((m) => formatTag(m, false)) : ['- (no tags)']));
        lines.push('');
      }
      const shownLoose = vault ? loose.filter((t) => offeredIn(t, vault.id, scope.sharedInto)) : loose;
      if (shownLoose.length) {
        if (lines.length) lines.push('## Other tags');
        lines.push(...shownLoose.map((t) => formatTag(t, true)));
      }
      return lines.join('\n').trim() || (vault ? `No tags are offered in "${vault.name}".` : 'There are no tags yet.');
    },
  },
  {
    name: 'search_cards',
    title: 'Search cards',
    description:
      'Full-text search over notes, todos, stacks and tags, with filters for space, tag, written date range, archived state and templates. With an empty query, lists cards newest first (by updated or created date). Archived cards and templates are excluded by default.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to find. Prefixes match.' },
        type: { type: 'string', enum: ['note', 'todo', 'tag', 'stack'] },
        vault: { type: 'string', description: 'Only cards in this space (by name like Diary, or space ID from list_vaults)' },
        tag: { type: 'string', description: 'Only cards carrying this tag (by name or tag ID from list_tags)' },
        created_after: { ...dateSchema, description: 'Only cards written on or after this date (UTC)' },
        created_before: { ...dateSchema, description: 'Only cards written on or before this date (UTC)' },
        archived: { type: 'string', enum: ['exclude', 'include', 'only'], default: 'exclude', description: 'Whether to exclude, include, or show only archived cards' },
        templates: { type: 'string', enum: ['exclude', 'include', 'only'], default: 'exclude', description: 'Whether to exclude, include, or show only template cards' },
        sort: { type: 'string', enum: ['updated', 'created'], default: 'updated', description: 'Order when query is empty: most recently updated or written' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
    },
    run: async (args, { scope }) => {
      const query = str(args, 'query', { optional: true, max: 500 }) ?? '';
      const type = str(args, 'type', { optional: true });
      if (type !== undefined && !['note', 'todo', 'tag', 'stack'].includes(type)) throw new ToolError('"type" must be note, todo, tag or stack.');
      const vaultRef = str(args, 'vault', { optional: true });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const tagRef = str(args, 'tag', { optional: true });
      const tagIdsWanted = tagRef?.trim() ? filterTagIds(scope, tagRef, vault) : undefined;
      const createdAfter = date(args, 'created_after', true);
      const createdBefore = date(args, 'created_before', true);
      const archived = enumArg(args, 'archived', ['exclude', 'include', 'only'] as const, 'exclude');
      const templates = enumArg(args, 'templates', ['exclude', 'include', 'only'] as const, 'exclude');
      const sort = enumArg(args, 'sort', ['updated', 'created'] as const, 'updated');
      const max = limit(args, 20, 50);

      const matchesType = (card: Card) => {
        if (!type) return true;
        if (type === 'stack') return isStack(card);
        if (type === 'note') return card.type === 'note' && !isStack(card);
        return card.type === type;
      };
      const matchesFlag = (flag: boolean | undefined, mode: 'exclude' | 'include' | 'only') =>
        mode === 'include' || (mode === 'only' ? !!flag : !flag);
      const matchesDate = (card: Card) => {
        if (!createdAfter && !createdBefore) return true;
        const day = toDateKey(new Date(card.createdAt));
        return (!createdAfter || day >= createdAfter) && (!createdBefore || day <= createdBefore);
      };
      const matchesFilters = (card: Card) =>
        matchesType(card) &&
        cardInVault(scope, card, vault) &&
        (!tagIdsWanted || card.tags.some((id) => tagIdsWanted.has(id))) &&
        matchesFlag(card.archived, archived) &&
        matchesFlag(card.template, templates) &&
        matchesDate(card);

      let shown: { card: Card; snippet: string }[];
      if (query.trim()) {
        shown = searchFor(scope.index)
          .search(query)
          .filter((h) => matchesFilters(h.card))
          .slice(0, max)
          .map((h) => ({ card: h.card, snippet: h.snippet }));
      } else {
        const ordered = sort === 'created' ? [...scope.index.live].sort((a, b) => b.createdAt - a.createdAt) : scope.index.live;
        const title = titleOf(scope);
        shown = ordered
          .filter(matchesFilters)
          .slice(0, max)
          .map((card) => ({ card, snippet: plainText(card.content, title).slice(0, 140) }));
      }
      const filtered = !!(type || vault || tagIdsWanted || createdAfter || createdBefore || archived !== 'exclude' || templates !== 'exclude');
      if (!shown.length) return query ? `Nothing matches "${query}".` : filtered ? 'No cards match those filters.' : 'There are no cards yet.';
      return shown.map((h) => `${summary(scope, h.card)}${h.snippet ? `\n  ${h.snippet}` : ''}`).join('\n');
    },
  },
  {
    name: 'get_card',
    title: 'Read a card',
    description: 'Reads one card as Markdown, with its fields, tags, pages, stack info, comments, reactions and backlinks.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    run: async (args, { scope, db, caller }) => {
      const card = visibleCard(scope, str(args, 'id', { max: 200 }));
      const [comments, reminders] = await Promise.all([
        loadCardComments(db, caller.user.id, card.id),
        loadCardReminders(db, caller.user.id, card.id, card.vaultId, scope.vaults.has(card.vaultId)),
      ]);
      return renderCard(scope, card, comments, reminders);
    },
  },
  {
    name: 'list_todos',
    title: 'List todos',
    description:
      'Lists todos, soonest due first. Filter by status (open, waiting, done, all), space, tag and due-date range. "open" lists actionable open todos (pass status: "waiting" for waiting/on-hold todos, or include_waiting: true to include them).',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['open', 'waiting', 'done', 'all'], default: 'open' },
        include_waiting: { type: 'boolean', default: false, description: 'When status is "open", also include waiting/on-hold todos' },
        vault: { type: 'string', description: 'Only todos in this space (by name or space ID from list_vaults)' },
        tag: { type: 'string', description: 'Only todos carrying this tag (by name or tag ID from list_tags)' },
        due_after: { ...dateSchema, description: 'Only todos due on or after this date' },
        due_before: { ...dateSchema, description: 'Only todos due on or before this date' },
        include_undated: { type: 'boolean', default: true, description: 'Include todos with no due date when no range is given' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
      },
    },
    run: async (args, { scope }) => {
      const status = enumArg(args, 'status', ['open', 'waiting', 'done', 'all'] as const, 'open');
      const includeWaiting = bool(args, 'include_waiting') === true;
      const vaultRef = str(args, 'vault', { optional: true });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const tagRef = str(args, 'tag', { optional: true });
      const tagIdsWanted = tagRef?.trim() ? filterTagIds(scope, tagRef, vault) : undefined;
      const after = date(args, 'due_after', true);
      const before = date(args, 'due_before', true);
      const ranged = !!(after || before);
      const undated = bool(args, 'include_undated') !== false && !ranged;

      const scoped = scope.index.todos
        .filter((t) => cardInVault(scope, t, vault))
        .filter((t) => !tagIdsWanted || t.tags.some((id) => tagIdsWanted.has(id)));

      const matchesStatus = (t: TodoCard) => {
        if (status === 'all') return true;
        if (status === 'done') return t.status === 'done';
        if (status === 'waiting') return t.status === 'open' && !!t.waiting;
        return t.status === 'open' && (includeWaiting || !t.waiting);
      };

      const todos = scoped
        .filter(matchesStatus)
        .filter((t) => (t.due === null ? undated : (!after || t.due >= after) && (!before || t.due <= before)))
        .sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.createdAt - b.createdAt)
        .slice(0, limit(args, 100, 200));

      const omittedWaiting = status === 'open' && !includeWaiting ? scoped.filter((t) => t.status === 'open' && !!t.waiting).length : 0;
      const lines = todos.map((t: TodoCard) => summary(scope, t));
      if (!lines.length && !omittedWaiting) return 'No todos match.';
      if (!lines.length) lines.push('No actionable open todos match.');
      if (omittedWaiting) {
        lines.push(`(${omittedWaiting} waiting ${omittedWaiting === 1 ? 'todo' : 'todos'} omitted; pass status: "waiting" or include_waiting: true to see ${omittedWaiting === 1 ? 'it' : 'them'}.)`);
      }
      return lines.join('\n');
    },
  },
  {
    name: 'list_trash',
    title: 'List trashed cards',
    description: 'Lists cards in the Trash across spaces open to AI, newest first. Use trash_card with restore: true to recover one.',
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Optional space name or ID to narrow to' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
    },
    run: async (args, { scope }) => {
      const vaultRef = str(args, 'vault', { optional: true });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const items = scope.index.trash.filter((c) => cardInVault(scope, c, vault)).slice(0, limit(args, 20, 50));
      if (!items.length) return vault ? `The Trash has no cards from "${vault.name}".` : 'The Trash is empty.';
      return items.map((c) => summary(scope, c)).join('\n');
    },
  },
  {
    name: 'get_card_history',
    title: 'List a card’s version history',
    description: 'Lists saved historical versions of a visible card (newest first) with version IDs, timestamps, authors, and which AI app made each edit. Pass a version_id to get_card_version to read its content.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card ID' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      },
      required: ['id'],
    },
    run: async (args, { scope, db, caller }) => {
      const card = visibleCard(scope, str(args, 'id', { max: 200 }));
      const max = limit(args, 20, 100);
      const { results } = await db
        .prepare(
          `SELECT v.id, v.started_at, v.saved_at,
             CASE
               WHEN v.author_id IS NULL THEN NULL
               WHEN m.user_id IS NOT NULL THEN COALESCE(m.alias, u.name)
               WHEN v.author_id = ? THEN u.name
               WHEN EXISTS (SELECT 1 FROM card_shares cs WHERE cs.card_id = ? AND cs.target_type = 'user' AND cs.target_id = v.author_id) THEN u.name
               ELSE 'Former member'
             END AS author,
             v.via, v.deleted
           FROM card_versions v
           LEFT JOIN users u ON u.id = v.author_id
           LEFT JOIN vault_members m ON m.vault_id = ? AND m.user_id = v.author_id
           WHERE v.card_id = ? AND v.payload NOT LIKE 'e1:%'
           ORDER BY v.id DESC LIMIT ?`,
        )
        .bind(caller.user.id, card.id, card.vaultId, card.id, max)
        .all<{ id: number; started_at: number; saved_at: number; author: string | null; via: string | null; deleted: number | null }>();
      const title = safeDisplayTitle(scope, card);
      if (!results.length) return `No version history is stored yet for "${title}".`;
      const lines = [`# History of "${title}" (id: ${card.id})`, ''];
      for (const v of results) {
        const who = [v.author ?? 'Unknown', v.via ? `via ${v.via}` : null, v.deleted ? 'trashed' : null].filter(Boolean).join(', ');
        lines.push(`- version_id: ${v.id} · saved ${when(v.saved_at)} (${who})`);
      }
      return lines.join('\n');
    },
  },
  {
    name: 'get_card_version',
    title: 'Read one historical version of a card',
    description: 'Reads the title and Markdown body (including pages) of a specific past version of a visible card, using a version_id from get_card_history.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card ID' },
        version_id: { type: 'integer', minimum: 1, description: 'Version ID from get_card_history' },
      },
      required: ['id', 'version_id'],
    },
    run: async (args, { scope, db, caller, now }) => {
      const card = visibleCard(scope, str(args, 'id', { max: 200 }));
      const versionId = intArg(args, 'version_id', { min: 1 });
      const row = await db
        .prepare(
          `SELECT v.id, v.saved_at, v.payload, v.via, v.deleted,
             CASE
               WHEN v.author_id IS NULL THEN NULL
               WHEN m.user_id IS NOT NULL THEN COALESCE(m.alias, u.name)
               WHEN v.author_id = ? THEN u.name
               WHEN EXISTS (SELECT 1 FROM card_shares cs WHERE cs.card_id = ? AND cs.target_type = 'user' AND cs.target_id = v.author_id) THEN u.name
               ELSE 'Former member'
             END AS author
           FROM card_versions v
           LEFT JOIN users u ON u.id = v.author_id
           LEFT JOIN vault_members m ON m.vault_id = ? AND m.user_id = v.author_id
           WHERE v.card_id = ? AND v.id = ? AND v.payload NOT LIKE 'e1:%'`,
        )
        .bind(caller.user.id, card.id, card.vaultId, card.id, versionId)
        .first<{ id: number; saved_at: number; payload: string; via: string | null; deleted: number | null; author: string | null }>();
      const cardLabel = safeDisplayTitle(scope, card);
      if (!row) throw new ToolError(`No version ${versionId} was found for "${cardLabel}".`);
      let payload: CardPayload;
      try {
        payload = parsePayload(row.payload);
      } catch {
        throw new ToolError(`Version ${versionId} of "${cardLabel}" could not be read.`);
      }
      if (isCardEphemeralHidden(payload, null, now())) {
        throw new ToolError(`No version ${versionId} was found for "${cardLabel}".`);
      }
      const snapshot = { ...payload, id: card.id, vaultId: card.vaultId, updatedAt: row.saved_at, deleted: !!row.deleted, seq: 0 } as Card;
      const lines = [
        `# ${safeDisplayTitle(scope, snapshot)} (version ${row.id})`,
        `Saved: ${when(row.saved_at)} · Author: ${row.author ?? 'Unknown'}${row.via ? ` (via ${row.via})` : ''}${row.deleted ? ' · Trashed' : ''}`,
        '',
        body(scope, snapshot.content),
      ];
      cardPages(snapshot).forEach((page, i) => lines.push('', `## Page ${i + 2}`, '', body(scope, page)));
      return lines.join('\n');
    },
  },
  {
    name: 'list_links',
    title: 'List saved links',
    description: 'Lists web URLs saved across notes and todos in spaces open to AI, newest first. Filter optionally by space, tag, or substring query.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional substring to match in the URL or card title' },
        vault: { type: 'string', description: 'Optional space name or ID' },
        tag: { type: 'string', description: 'Optional tag name or ID' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
      },
    },
    run: async (args, { scope }) => {
      const q = str(args, 'query', { optional: true, max: 300 })?.trim().toLowerCase() ?? '';
      const vaultRef = str(args, 'vault', { optional: true });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const tagRef = str(args, 'tag', { optional: true });
      const tagIdsWanted = tagRef?.trim() ? filterTagIds(scope, tagRef, vault) : undefined;
      const max = limit(args, 30, 100);

      const lines: string[] = [];
      for (const card of scope.index.live) {
        if (card.archived || card.template || card.type === 'tag') continue;
        if (!cardInVault(scope, card, vault)) continue;
        if (tagIdsWanted && !card.tags.some((id) => tagIdsWanted.has(id))) continue;
        const urls = [...new Set([card.content, ...cardPages(card)].flatMap(linkUrls))];
        if (!urls.length) continue;
        const cardTitle = safeDisplayTitle(scope, card);
        const vaultLabel = cardVaultNames(scope, card).join(', ');
        for (const url of urls) {
          if (q && !url.toLowerCase().includes(q) && !cardTitle.toLowerCase().includes(q)) continue;
          lines.push(`- ${url} — in "${cardTitle}" (card id: ${card.id}${vaultLabel ? `, vault: ${vaultLabel}` : ''}, ${toDateKey(new Date(card.createdAt))})`);
          if (lines.length >= max) break;
        }
        if (lines.length >= max) break;
      }
      return lines.length ? lines.join('\n') : 'No saved links match.';
    },
  },
  {
    name: 'search_photos',
    title: 'Search photos by meaning, description, or visible text',
    description:
      'Searches AI-indexed photos across non-encrypted spaces open to AI by visual descriptions, labels, OCR text, and semantic similarity (catching synonyms and natural-language queries), returning each matching photo’s details and parent card.',
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words or natural-language description to match (leave empty for recent indexed photos)' },
        vault: { type: 'string', description: 'Optional space name or ID' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
    },
    run: async (args, w) => {
      const { scope, db } = w;
      const rawQuery = str(args, 'query', { optional: true, max: 300 })?.trim() ?? '';
      const q = rawQuery.toLowerCase();
      const vaultRef = str(args, 'vault', { optional: true });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const max = limit(args, 20, 50);

      const targetVaultIds = vault ? [vault.id] : [...scope.vaults.keys()];
      if (!targetVaultIds.length) return 'No spaces are open to AI.';

      interface VisionSearchRow {
        photo_id: string;
        vault_id: string;
        summary: string;
        labels: string;
        ocr: string;
        embedding: string | null;
        updated_at: number;
      }

      const { results } = await db
        .prepare(
          `SELECT pv.photo_id, pv.vault_id, pv.summary, pv.labels, pv.ocr, pv.embedding, pv.updated_at
           FROM photo_vision pv
           JOIN vaults v ON v.id = pv.vault_id
           WHERE pv.vault_id IN ${IN_JSON} AND v.encryption IS NULL AND v.lock = 'none' AND v.photo_ocr = 1
           ORDER BY pv.updated_at DESC
           LIMIT 500`,
        )
        .bind(JSON.stringify(targetVaultIds))
        .all<VisionSearchRow>();

      const words = q ? q.split(/\s+/).filter(Boolean) : [];
      const keywordHits: VisionSearchRow[] = [];
      const keywordIds = new Set<string>();
      for (const r of results) {
        if (!words.length) {
          keywordHits.push(r);
          keywordIds.add(r.photo_id);
          continue;
        }
        const hay = `${r.summary} ${r.labels} ${r.ocr}`.toLowerCase();
        if (words.every((word) => hay.includes(word))) {
          keywordHits.push(r);
          keywordIds.add(r.photo_id);
        }
      }

      // Blend semantic similarity hits (synonyms & cross-lingual queries) when Workers AI and stored embeddings exist.
      const semanticScores = new Map<string, number>();
      const semanticHits: VisionSearchRow[] = [];
      if (rawQuery && w.ai && keywordHits.length < max) {
        const vectors = new Map<string, Int8Array>();
        const byId = new Map<string, VisionSearchRow>();
        for (const r of results) {
          if (keywordIds.has(r.photo_id) || !r.embedding) continue;
          const vec = decodeEmbedding(r.embedding);
          if (vec) {
            vectors.set(r.photo_id, vec);
            byId.set(r.photo_id, r);
          }
        }
        if (vectors.size) {
          const qEmb = await embedSearchQuery(db, w.ai, w.caller.user.id, rawQuery, w.now());
          const qVec = decodeEmbedding(qEmb);
          if (qVec) {
            const matches = semanticPhotoMatches(qVec, vectors, SEMANTIC_MIN_SCORE);
            for (const [photoId, score] of matches) {
              const row = byId.get(photoId);
              if (row) {
                semanticScores.set(photoId, score);
                semanticHits.push(row);
              }
            }
          }
        }
      }

      const matched = [...keywordHits, ...semanticHits].slice(0, max);
      if (!matched.length) return rawQuery ? `No indexed photos match "${rawQuery}".` : 'No indexed photos found in open spaces.';

      // Map each matched photo ID back to its live, non-viewOnce, non-expired parent card (never surface trashed/expired photo OCR).
      const nowMs = w.now();
      const wantedIds = [...new Set(matched.map((m) => m.photo_id))];
      const wantedSet = new Set(wantedIds);
      const cardByPhoto = new Map<string, Card>();
      const { results: candidateRows } = await db
        .prepare(
          `SELECT c.id, c.vault_id, c.updated_at, c.deleted, c.seq, c.payload, c.expires_at, v.chat_settings
           FROM cards c
           JOIN vaults v ON v.id = c.vault_id
           WHERE c.deleted = 0 AND c.vault_id IN ${IN_JSON} AND c.payload NOT LIKE 'e1:%'
             AND (c.expires_at IS NULL OR c.expires_at > ?)
             AND EXISTS (SELECT 1 FROM json_each(?) WHERE instr(c.payload, value) > 0)
           LIMIT 200`,
        )
        .bind(JSON.stringify(targetVaultIds), nowMs, JSON.stringify(wantedIds))
        .all<RawCardRow & { chat_settings: string | null }>();
      for (const r of candidateRows) {
        const parsed = parseVisibleCardRow(r, nowMs, jsonColumn(r.chat_settings, parseVaultChatSettings));
        if (!parsed) continue;
        const { card } = parsed;
        for (const doc of [card.content, ...cardPages(card)]) {
          for (const pid of photoIds(doc)) {
            if (wantedSet.has(pid) && !cardByPhoto.has(pid)) cardByPhoto.set(pid, card);
          }
        }
      }

      const liveMatched = matched.filter((m) => cardByPhoto.has(m.photo_id));
      if (!liveMatched.length) return rawQuery ? `No indexed photos match "${rawQuery}".` : 'No indexed photos found in open spaces.';

      return liveMatched
        .map((m) => {
          const card = cardByPhoto.get(m.photo_id)!;
          const space = scope.vaults.get(m.vault_id)?.name ?? m.vault_id;
          const semScore = semanticScores.get(m.photo_id);
          const parts = [
            `photo: ${m.photo_id}`,
            `vault: ${space}`,
            semScore !== undefined ? `similar: ${Math.round(semScore * 100)}%` : null,
            `card: "${safeDisplayTitle(scope, card)}" (id: ${card.id}, ${toDateKey(new Date(card.createdAt))})`,
          ].filter(Boolean);
          const details = [m.summary, m.labels ? `labels: ${m.labels}` : '', m.ocr ? `text: ${m.ocr.slice(0, 120)}` : ''].filter(Boolean).join(' · ');
          return `- ${details || '(no description)'} (${parts.join(', ')})`;
        })
        .join('\n');
    },
  },
  {
    name: 'read_attachment',
    title: 'Read a text file attachment',
    description:
      'Reads the UTF-8 text content of a non-encrypted text-based file attachment (Markdown, plain text, CSV, JSON, YAML, XML, or source code) in a space open to AI. Use the attachment ID shown in get_card links like [name](attachment:<id>).',
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Attachment ID from a card’s attachment:<id> link' },
        max_chars: { type: 'integer', minimum: 100, maximum: 50000, default: 20000, description: 'Maximum characters to return (default 20000)' },
      },
      required: ['id'],
    },
    run: async (args, w) => {
      const id = str(args, 'id', { max: 120 })!.trim();
      const maxChars = intArg(args, 'max_chars', { min: 100, max: 50_000, fallback: 20_000 });

      const row = await w.db
        .prepare(
          `SELECT a.id, a.owner_id, a.vault_id, a.drive_file_id, a.mime, a.size, a.name, a.sealed
           FROM attachments a
           JOIN vaults v ON v.id = a.vault_id
           WHERE a.id = ? AND a.sealed = 0 AND a.trashed_at IS NULL AND a.drive_file_id != '' AND v.encryption IS NULL`,
        )
        .bind(id)
        .first<{ id: string; owner_id: string; vault_id: string; drive_file_id: string; mime: string; size: number; name: string | null; sealed: number }>();

      const holderVaultName = row ? await findAttachmentSpace(w, row.id, row.vault_id) : null;
      if (!row || !holderVaultName) throw new ToolError(`No readable attachment with ID "${id}" is visible in spaces open to AI.`);
      if (!isTextReadableAttachment(row.mime, row.name)) {
        throw new ToolError(`"${row.name ?? row.id}" (${row.mime}) is not a plain-text file. Only text, Markdown, CSV, JSON, YAML, XML, and code files can be read directly.`);
      }
      if (row.size > MAX_MCP_TEXT_BYTES) {
        throw new ToolError(`"${row.name ?? row.id}" is larger than 2 MB and cannot be read inline.`);
      }
      if (!w.drive) throw new ToolError('Attachment storage (Google Drive) is not configured on this server.');

      let res: Response;
      try {
        res = await downloadFile(w.db, w.drive, row.owner_id, row.drive_file_id, w.now(), `bytes=0-${MAX_MCP_TEXT_BYTES}`);
      } catch (err) {
        if (err instanceof DriveNotConnected) throw new ToolError('The space owner has not connected Google Drive, so this attachment cannot be read.');
        if (err instanceof DriveFailed) throw new ToolError('Could not download the attachment right now. Try again shortly.');
        throw err;
      }

      const buf = new Uint8Array(await res.arrayBuffer());
      const contentRangeTotal = Number(/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1] ?? 0);
      if (buf.byteLength > MAX_MCP_TEXT_BYTES || contentRangeTotal > MAX_MCP_TEXT_BYTES) {
        throw new ToolError(`"${row.name ?? row.id}" is larger than 2 MB and cannot be read inline.`);
      }
      for (let i = 0; i < Math.min(buf.length, 4096); i++) {
        if (buf[i] === 0) throw new ToolError(`"${row.name ?? row.id}" appears to contain binary data and cannot be read as text.`);
      }

      const fullText = new TextDecoder('utf-8', { fatal: false }).decode(buf);
      const clipped = fullText.length > maxChars;
      const bodyText = clipped ? fullText.slice(0, maxChars) : fullText;
      const lines = [
        `# Attachment: ${row.name ?? row.id}`,
        `ID: ${row.id} · Space: ${holderVaultName} · Type: ${row.mime} · Size: ${buf.byteLength} bytes`,
        '',
        bodyText,
      ];
      if (clipped) lines.push('', `(Truncated at ${maxChars} of ${fullText.length} characters; pass a larger max_chars up to 50000 if needed.)`);
      return lines.join('\n');
    },
  },
  {
    name: 'get_daily_briefing',
    title: 'Daily briefing and space digest',
    description:
      'Returns a structured digest across spaces open to AI (or one space): overdue todos, todos due today and upcoming, upcoming entry reminders, scheduled entries, waiting count, pinned entries, recently updated entries, and cards with unresolved comments.',
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Optional space name or ID' },
        days: { type: 'integer', minimum: 1, maximum: 30, default: 7, description: 'Lookahead/lookback window in days (default 7)' },
      },
    },
    run: async (args, w) => {
      const { scope, db } = w;
      const vaultRef = str(args, 'vault', { optional: true });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const days = intArg(args, 'days', { min: 1, max: 30, fallback: 7 });
      const today = serverToday(w);
      const horizon = addDays(today, days);
      const sinceMs = w.now() - days * 86_400_000;
      const horizonMs = w.now() + days * 86_400_000;
      const openVaultIds = vault ? [vault.id] : [...scope.vaults.keys()];

      const todos = scope.index.todos.filter((t) => cardInVault(scope, t, vault));
      const openTodos = todos.filter((t) => t.status === 'open' && !t.waiting);
      const waitingCount = todos.filter((t) => t.status === 'open' && !!t.waiting).length;
      const overdue = openTodos.filter((t) => t.due !== null && t.due < today).sort((a, b) => a.due!.localeCompare(b.due!));
      const dueToday = openTodos.filter((t) => t.due === today);
      const upcoming = openTodos.filter((t) => t.due !== null && t.due > today && t.due <= horizon).sort((a, b) => a.due!.localeCompare(b.due!));

      const entries = scope.index.live.filter((c) => !c.archived && !c.template && c.type !== 'tag' && cardInVault(scope, c, vault));
      const pinned = entries.filter((c) => !!c.pinnedAt).sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
      const recent = entries.filter((c) => c.updatedAt >= sinceMs).slice(0, 10);

      // Unresolved comments on visible cards only (including cards shared into an open space), plus upcoming entry reminders & scheduled entries.
      const visibleIds = new Set(entries.map((c) => c.id));
      const sharedVisibleIds = entries.filter((c) => !scope.vaults.has(c.vaultId)).map((c) => c.id);
      const [commentResults, reminders, scheduled] = await Promise.all([
        visibleIds.size
          ? db
              .prepare(
                `SELECT k.card_id, COUNT(*) AS open
                 FROM comments k JOIN cards c ON c.id = k.card_id
                 WHERE k.resolved_at IS NULL AND k.body NOT LIKE 'e1:%' AND c.deleted = 0
                   AND (c.vault_id IN ${IN_JSON} OR c.id IN ${IN_JSON})
                 GROUP BY k.card_id ORDER BY open DESC LIMIT 20`,
              )
              .bind(JSON.stringify(openVaultIds), JSON.stringify(sharedVisibleIds))
              .all<{ card_id: string; open: number }>()
              .then((r) => r.results)
          : Promise.resolve([] as { card_id: string; open: number }[]),
        loadOpenReminders(db, w.caller.user.id, openVaultIds, { beforeMs: horizonMs, max: 20, nowMs: w.now() }),
        loadOpenScheduled(db, w.caller.user.id, openVaultIds, { beforeMs: horizonMs, max: 15 }),
      ]);
      const openComments = commentResults.filter((r) => visibleIds.has(r.card_id));

      const lines = [`# Briefing for ${today}${vault ? ` — ${vault.name}` : ' — All open spaces'} (${days}-day window)`, ''];
      const section = (heading: string, list: string[], empty: string) => {
        lines.push(`## ${heading}`);
        lines.push(...(list.length ? list : [empty]), '');
      };

      section(`Overdue todos (${overdue.length})`, overdue.slice(0, 20).map((t) => summary(scope, t)), '(none)');
      section(`Due today (${dueToday.length})`, dueToday.slice(0, 20).map((t) => summary(scope, t)), '(none)');
      section(`Upcoming in next ${days} days (${upcoming.length})`, upcoming.slice(0, 20).map((t) => summary(scope, t)), '(none)');
      if (reminders.length) section(`Upcoming entry reminders (${reminders.length})`, reminders.map((r) => formatReminderLine(scope, r)), '(none)');
      if (scheduled.length) section(`Scheduled entries (${scheduled.length})`, scheduled.map((sc) => formatScheduledLine(scope, sc)), '(none)');
      if (waitingCount) lines.push(`Waiting todos on hold: ${waitingCount}`, '');
      if (pinned.length) section(`Pinned (${pinned.length})`, pinned.slice(0, 10).map((c) => summary(scope, c)), '(none)');
      section(`Recently updated (${recent.length})`, recent.map((c) => summary(scope, c)), '(none)');
      if (openComments.length) {
        section(
          `Cards with open comments (${openComments.length})`,
          openComments.map((r) => {
            const c = scope.index.byId.get(r.card_id)!;
            return `${summary(scope, c)} — ${r.open} open ${r.open === 1 ? 'comment' : 'comments'}`;
          }),
          '(none)',
        );
      }
      return lines.join('\n').trim();
    },
  },
];
