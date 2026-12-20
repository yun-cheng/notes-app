import { offeredIn } from '../src/domain/tagScope';
import type { Database } from './db';
import { FEED_TOOLS } from './mcpFeedTools';
import {
  cardInVault,
  loadCardComments,
  loadCardReminders,
  renderCard,
  summary,
  tagUseCount,
  type Scope,
  type ScopeVault,
  type Tool,
} from './mcpHelpers';
import { READ_TOOLS } from './mcpReadTools';
import { formatReminderLine, formatScheduledLine, loadOpenReminders, loadOpenScheduled } from './mcpRemindersTools';
import { ResourceNotFoundError, type ResourceContent, type ResourceDef, type ResourceTemplateDef } from './mcpRpc';
import { loadScope, loadScopeForTool } from './mcpScope';
import type { AiCaller } from './oauth';

/**
 * MCP Resources (`resources/list`, `resources/templates/list`, `resources/read`).
 * Enforces the exact same AI-access boundaries as MCP tools: closed, PIN-locked (without explicit opt-in),
 * and end-to-end encrypted spaces are never listed or readable.
 */

export const RESOURCE_TEMPLATES: readonly ResourceTemplateDef[] = [
  {
    uriTemplate: 'notes://vault/{id}',
    name: 'space',
    title: 'Space overview',
    description: 'Overview, pinned entries, open todos, recent entries, and tags for one space open to AI.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'notes://card/{id}',
    name: 'card',
    title: 'Card',
    description: 'Full Markdown content, metadata, tags, pages, comments, and backlinks of one visible card.',
    mimeType: 'text/markdown',
  },
];

export async function listResources(db: Database, caller: AiCaller, now: () => number = Date.now): Promise<ResourceDef[]> {
  const scope = await loadScope(db, caller.user.id, false, now);
  const resources: ResourceDef[] = [
    {
      uri: 'notes://briefing',
      name: 'daily-briefing',
      title: 'Daily briefing',
      description: 'Digest of overdue and upcoming todos, pinned entries, recent updates, and open comments across spaces open to AI.',
      mimeType: 'text/markdown',
    },
    {
      uri: 'notes://vaults',
      name: 'spaces',
      title: 'Spaces open to AI',
      description: 'Spaces currently open to AI, with IDs and read/write permissions.',
      mimeType: 'text/markdown',
    },
    {
      uri: 'notes://todos/open',
      name: 'open-todos',
      title: 'Open todos',
      description: 'Actionable open todos across spaces open to AI, soonest due first.',
      mimeType: 'text/markdown',
    },
    {
      uri: 'notes://reminders',
      name: 'reminders',
      title: 'Upcoming reminders & scheduled entries',
      description: 'Active per-entry reminders and pending scheduled entries across spaces open to AI.',
      mimeType: 'text/markdown',
    },
    {
      uri: 'notes://feeds/digest',
      name: 'feed-digest',
      title: 'AI Personal Newsroom digest',
      description: 'AI-ranked feed stories, clusters, and trending topics from Feed-Linked Spaces open to AI.',
      mimeType: 'text/markdown',
    },
  ];
  for (const vault of scope.vaults.values()) {
    resources.push({
      uri: `notes://vault/${encodeURIComponent(vault.id)}`,
      name: vault.name,
      title: `Space: ${vault.name}`,
      description: `Overview, open todos, tags, and recent entries in "${vault.name}" (${vault.write ? 'read and write' : 'read only'}${vault.shared ? ', shared' : ''}).`,
      mimeType: 'text/markdown',
    });
  }
  return resources;
}

const findTool = (pool: readonly Tool[], name: string) => {
  const tool = pool.find((t) => t.name === name);
  if (!tool) throw new Error(`Missing tool: ${name}`);
  return tool;
};
const readTool = (name: string) => findTool(READ_TOOLS, name);

function renderVaultOverview(scope: Scope, vault: ScopeVault): string {
  const entries = scope.index.live.filter((c) => !c.archived && !c.template && c.type !== 'tag' && cardInVault(scope, c, vault));
  const pinned = entries.filter((c) => !!c.pinnedAt).sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
  const todos = scope.index.todos.filter((t) => cardInVault(scope, t, vault));
  const openTodos = todos
    .filter((t) => t.status === 'open' && !t.waiting)
    .sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.createdAt - b.createdAt);
  const waitingCount = todos.filter((t) => t.status === 'open' && !!t.waiting).length;
  const recent = entries.slice(0, 25);
  const tags = scope.index.tags.filter((t) => offeredIn(t, vault.id, scope.sharedInto)).slice(0, 30);

  const lines: string[] = [
    `# ${vault.name}`,
    '',
    `ID: ${vault.id} · Access: ${vault.write ? 'read and write' : 'read only'}${vault.shared ? ' · Shared' : ''} · Live entries: ${entries.length}`,
    '',
  ];

  if (pinned.length) {
    lines.push(`## Pinned (${pinned.length})`, ...pinned.slice(0, 10).map((c) => summary(scope, c)), '');
  }

  lines.push(`## Open todos (${openTodos.length})`);
  lines.push(...(openTodos.length ? openTodos.slice(0, 25).map((t) => summary(scope, t)) : ['(none)']), '');
  if (waitingCount) lines.push(`Waiting todos on hold: ${waitingCount}`, '');

  lines.push(`## Recent entries (${recent.length}${entries.length > recent.length ? ` of ${entries.length}` : ''})`);
  lines.push(...(recent.length ? recent.map((c) => summary(scope, c)) : ['(none)']), '');

  if (tags.length) {
    lines.push(
      `## Tags offered here (${tags.length})`,
      ...tags.map((t) => {
        const count = tagUseCount(scope, t.id);
        return `- ${t.title} (id: ${t.id}, ${count} ${count === 1 ? 'card' : 'cards'})`;
      }),
      '',
    );
  }

  return lines.join('\n').trim();
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ResourceNotFoundError('Resource not found.');
  }
}

export async function readResource(db: Database, caller: AiCaller, uri: string, now: () => number): Promise<ResourceContent[]> {
  if (uri === 'notes://briefing') {
    const tool = readTool('get_daily_briefing');
    const scope = await loadScopeForTool(db, caller.user.id, tool, {}, now);
    const text = await tool.run({}, { scope, db, caller, now });
    return [{ uri, mimeType: 'text/markdown', text }];
  }

  if (uri === 'notes://vaults') {
    const tool = readTool('list_vaults');
    const scope = await loadScopeForTool(db, caller.user.id, tool, {}, now);
    const text = await tool.run({}, { scope, db, caller, now });
    return [{ uri, mimeType: 'text/markdown', text }];
  }

  if (uri === 'notes://todos/open') {
    const tool = readTool('list_todos');
    const scope = await loadScopeForTool(db, caller.user.id, tool, { status: 'open' }, now);
    const text = await tool.run({ status: 'open' }, { scope, db, caller, now });
    return [{ uri, mimeType: 'text/markdown', text }];
  }

  if (uri === 'notes://reminders') {
    const scope = await loadScope(db, caller.user.id, false, now);
    const openVaultIds = [...scope.vaults.keys()];
    const [reminders, scheduled] = await Promise.all([
      loadOpenReminders(db, caller.user.id, openVaultIds, { max: 50, nowMs: now() }),
      loadOpenScheduled(db, caller.user.id, openVaultIds, { max: 50 }),
    ]);
    const lines = [
      '# Upcoming reminders & scheduled entries',
      '',
      `## Entry reminders (${reminders.length})`,
      ...(reminders.length ? reminders.map((r) => formatReminderLine(scope, r)) : ['(none)']),
      '',
      `## Scheduled entries (${scheduled.length})`,
      ...(scheduled.length ? scheduled.map((sc) => formatScheduledLine(scope, sc)) : ['(none)']),
    ];
    return [{ uri, mimeType: 'text/markdown', text: lines.join('\n') }];
  }

  if (uri === 'notes://feeds/digest') {
    const tool = findTool(FEED_TOOLS, 'get_feed_digest');
    const scope = await loadScope(db, caller.user.id, false, now);
    const text = await tool.run({}, { scope, db, caller, now });
    return [{ uri, mimeType: 'text/markdown', text }];
  }

  if (uri.startsWith('notes://vault/')) {
    const id = decodeSegment(uri.slice('notes://vault/'.length));
    if (!id || id.includes('/')) throw new ResourceNotFoundError('Resource not found.');
    // Check vault access via lightweight metadata before loading account cards.
    const metaScope = await loadScope(db, caller.user.id, false, now);
    if (!metaScope.vaults.has(id)) throw new ResourceNotFoundError('Resource not found.');
    const scope = await loadScope(db, caller.user.id, true, now);
    const vault = scope.vaults.get(id);
    if (!vault) throw new ResourceNotFoundError('Resource not found.');
    return [{ uri, mimeType: 'text/markdown', text: renderVaultOverview(scope, vault) }];
  }

  if (uri.startsWith('notes://card/')) {
    const id = decodeSegment(uri.slice('notes://card/'.length));
    if (!id || id.includes('/')) throw new ResourceNotFoundError('Resource not found.');
    const tool = readTool('get_card');
    const scope = await loadScopeForTool(db, caller.user.id, tool, { id }, now);
    const card = scope.index.byId.get(id);
    if (!card) throw new ResourceNotFoundError('Resource not found.');
    const [comments, reminders] = await Promise.all([
      loadCardComments(db, caller.user.id, card.id),
      loadCardReminders(db, caller.user.id, card.id, card.vaultId, scope.vaults.has(card.vaultId)),
    ]);
    return [{ uri, mimeType: 'text/markdown', text: renderCard(scope, card, comments, reminders) }];
  }

  throw new ResourceNotFoundError(`Resource not found: ${uri}`);
}
