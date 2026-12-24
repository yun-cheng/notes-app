import { BUILTIN_ALL, BUILTIN_FEEDS, BUILTIN_PERSONAL, BUILTIN_SHARED, parseChatFolders, type ChatFolder } from '../src/domain/chatFolders';
import { isVaultAdmin, parseVaultChatSettings } from '../src/domain/chatSettings';
import { NOTIFY_MODES, parseVaultNotify } from '../src/domain/notifications';
import { ToolError, type Json } from './mcpRpc';
import { aiMayChangeSettings, bool, closedVaultIds, findVault, idList, requiredEnumArg, SETTINGS_REFUSED, settingsVault, str, type Scope, type Tool } from './mcpHelpers';
import { getChatFolders, setChatFolders, setNotifyDefault, updateVault } from './vaults';

const RESERVED_FOLDER_IDS = new Set([BUILTIN_ALL, BUILTIN_FEEDS, BUILTIN_SHARED, BUILTIN_PERSONAL]);

function makeFolderId(name: string, existing: readonly ChatFolder[]): string {
  const taken = new Set(existing.map((f) => f.id));
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (base && !RESERVED_FOLDER_IDS.has(base) && !taken.has(base)) return base;
  for (let i = 2; i <= 50; i++) {
    const candidate = base ? `${base}-${i}` : `folder-${i}`;
    if (!RESERVED_FOLDER_IDS.has(candidate) && !taken.has(candidate)) return candidate;
  }
  return `f-${crypto.randomUUID().slice(0, 12)}`;
}

function resolveOpenVaultIds(scope: Scope, args: Json, key: string): string[] | undefined {
  const refs = idList(args, key, 200);
  if (!refs) return undefined;
  return [...new Set(refs.map((ref) => findVault(scope, ref).id))];
}

/**
 * Settings tools (since 2026-12-05): only plain settings, and only once the user lets AI apps change settings.
 * Never AI access, PINs, encryption, hiding, people or the account: an app must not raise its own reach or share notes.
 */
export const SETTINGS_TOOLS: Tool[] = [
  {
    name: 'get_space_settings',
    title: 'Show a space’s settings',
    description: 'Shows a space’s settings: its name, description and room rules, archiving of done todos, and the user’s own notifications for it and whether it’s pinned, with whether AI apps may change them.',
    cards: false,
    inputSchema: { type: 'object', properties: { vault_id: { type: 'string', description: 'The space’s id, from list_vaults.' } }, required: ['vault_id'] },
    run: async (args, w) => {
      const vault = await settingsVault(w, str(args, 'vault_id')!);
      const chat = vault.chat ?? {};
      const allowed = await aiMayChangeSettings(w);
      const notify = vault.notify?.mode ? NOTIFY_MODES[vault.notify.mode] : 'Default';
      return [
        `${vault.name} (id: ${vault.id}), you are its ${vault.role ?? 'owner'}`,
        `Description: ${chat.description ?? '(none)'}`,
        `Default layout: ${chat.defaultLayout ?? 'list'}`,
        `Only admins can post: ${chat.onlyAdminsPost ? 'on' : 'off'}; only admins can pin: ${chat.onlyAdminsPin ? 'on' : 'off'}; slow mode: ${chat.slowModeSeconds ? `${chat.slowModeSeconds}s` : 'off'}`,
        `Archive done todos: ${chat.archiveDoneDays ? `after ${chat.archiveDoneDays} days` : 'never'}`,
        `Cloud AI features (read-only): translation ${vault.cloud_translate === false ? 'off' : 'on'}; photo OCR ${vault.photo_ocr === false ? 'off' : 'on'}`,
        `Your notifications: ${notify}; pinned: ${vault.pinned_at ? 'yes' : 'no'}`,
        allowed ? 'AI apps may change these settings.' : 'AI apps may not change settings: the user can allow it in the app, Settings → Privacy and security → AI apps.',
      ].join('\n');
    },
  },
  {
    name: 'update_space_settings',
    title: 'Change a space’s settings',
    description:
      'Changes a space’s own settings, for everyone in it: its name, description, room rules (only admins post or pin, slow mode) and archiving of done todos. Needs the user to have let AI apps change settings, read and write access to the space, and the user to be its owner or an admin. Give only what changes.',
    write: true,
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        vault_id: { type: 'string' },
        name: { type: 'string', maxLength: 80 },
        description: { type: 'string', maxLength: 280, description: 'Empty takes it off.' },
        default_layout: { type: 'string', enum: ['list', 'board', 'calendar', 'timeline', 'map', 'photos', 'links', 'files'], description: 'Which layout opens first when opening this space.' },
        only_admins_post: { type: 'boolean' },
        only_admins_pin: { type: 'boolean' },
        slow_mode_seconds: { type: 'integer', minimum: 0, maximum: 3600, description: '0 is off.' },
        archive_done_days: { type: 'integer', minimum: 0, maximum: 365, description: 'Days a done todo is left before it’s archived; 0 is never.' },
      },
      required: ['vault_id'],
    },
    run: async (args, w) => {
      const vault = await settingsVault(w, str(args, 'vault_id')!, { write: true });
      if (!isVaultAdmin(vault.role)) throw new ToolError(`Only the owner or an admin of "${vault.name}" can change its settings.`);
      const name = str(args, 'name', { optional: true, max: 80 })?.trim();
      const description = str(args, 'description', { optional: true, max: 280 });
      const defaultLayout = str(args, 'default_layout', { optional: true });
      const num = (key: string) => (args[key] === undefined ? undefined : typeof args[key] === 'number' ? (args[key] as number) : NaN);
      const patch: Record<string, unknown> = {};
      if (description !== undefined) patch.description = description.trim() || null;
      if (defaultLayout !== undefined) patch.defaultLayout = defaultLayout;
      if (bool(args, 'only_admins_post') !== undefined) patch.onlyAdminsPost = bool(args, 'only_admins_post');
      if (bool(args, 'only_admins_pin') !== undefined) patch.onlyAdminsPin = bool(args, 'only_admins_pin');
      if (num('slow_mode_seconds') !== undefined) patch.slowModeSeconds = num('slow_mode_seconds');
      if (num('archive_done_days') !== undefined) patch.archiveDoneDays = num('archive_done_days');
      const chat = Object.keys(patch).length ? parseVaultChatSettings({ ...vault.chat, ...patch }) : undefined;
      if (Object.keys(patch).length && chat === undefined) throw new ToolError('Those settings aren’t valid: check the numbers’ ranges.');
      if (name === '') throw new ToolError('A space needs a name.');
      if (name === undefined && chat === undefined) throw new ToolError('Give at least one setting to change.');
      const result = await updateVault(w.db, w.caller.user.id, vault.id, { ...(name ? { name } : {}), ...(chat !== undefined ? { chat } : {}) }, { id: w.caller.user.id, via: w.caller.app }, w.now());
      if (!('vault' in result)) throw new ToolError(`"${vault.name}" couldn’t be changed.`);
      return `Changed the settings of "${result.vault.name}". The user sees it in the app’s settings history, and can change it back there.`;
    },
  },
  {
    name: 'set_space_notifications',
    title: 'Set the user’s notifications for a space',
    description: 'Sets how the user is told of new messages in a shared space: default (the user’s default), all, replies (only replies to them) or off. The user’s own setting; needs them to have let AI apps change settings.',
    write: true,
    cards: false,
    inputSchema: { type: 'object', properties: { vault_id: { type: 'string' }, mode: { type: 'string', enum: ['default', 'all', 'replies', 'off'] } }, required: ['vault_id', 'mode'] },
    run: async (args, w) => {
      const vault = await settingsVault(w, str(args, 'vault_id', { max: 200 })!, { write: true });
      const mode = requiredEnumArg(args, 'mode', ['default', 'all', 'replies', 'off'] as const);
      if (mode === 'replies' && vault.encryption) throw new ToolError(`"${vault.name}" is encrypted, so its notifications can’t tell replies apart.`);
      const notify = parseVaultNotify({ ...(vault.notify ?? {}), mode: mode === 'default' ? undefined : mode, ...(mode === 'off' ? { mutedUntil: null } : {}) }) ?? null;
      const result = await updateVault(w.db, w.caller.user.id, vault.id, { notify }, { id: w.caller.user.id, via: w.caller.app }, w.now());
      if (!('vault' in result)) throw new ToolError(`"${vault.name}" couldn’t be changed.`);
      return `Notifications for "${vault.name}": ${mode === 'default' ? 'as the user’s default' : NOTIFY_MODES[mode]}.`;
    },
  },
  {
    name: 'pin_space',
    title: 'Pin a space to the top',
    description: 'Pins a space to the top of the user’s list of spaces, or unpins it with pinned: false. Needs the user to have let AI apps change settings.',
    write: true,
    cards: false,
    inputSchema: { type: 'object', properties: { vault_id: { type: 'string' }, pinned: { type: 'boolean', default: true } }, required: ['vault_id'] },
    run: async (args, w) => {
      const vault = await settingsVault(w, str(args, 'vault_id')!, { write: true });
      const pinned = bool(args, 'pinned') !== false;
      const result = await updateVault(w.db, w.caller.user.id, vault.id, { pinned_at: pinned ? w.now() : null }, { id: w.caller.user.id, via: w.caller.app }, w.now());
      if (!('vault' in result)) throw new ToolError(`"${vault.name}" couldn’t be changed.`);
      return pinned ? `Pinned "${vault.name}" to the top.` : `Unpinned "${vault.name}".`;
    },
  },
  {
    name: 'set_notification_default',
    title: 'Set the default notifications for shared spaces',
    description: 'Sets the user’s default for being told of new messages in shared spaces: all, replies or off. Spaces with a setting of their own keep it. Needs the user to have let AI apps change settings.',
    write: true,
    cards: false,
    inputSchema: { type: 'object', properties: { mode: { type: 'string', enum: ['all', 'replies', 'off'] } }, required: ['mode'] },
    run: async (args, w) => {
      if (!(await aiMayChangeSettings(w))) throw new ToolError(SETTINGS_REFUSED);
      const mode = requiredEnumArg(args, 'mode', ['all', 'replies', 'off'] as const);
      await setNotifyDefault(w.db, w.caller.user.id, mode, { id: w.caller.user.id, via: w.caller.app }, w.now());
      return `The default for shared spaces is now: ${NOTIFY_MODES[mode]}.`;
    },
  },
  {
    name: 'list_folders',
    title: 'List sidebar folders',
    description:
      'Lists the user’s custom sidebar folders and the AI-open spaces inside each folder. Spaces closed to AI are omitted without naming them.',
    cards: false,
    inputSchema: { type: 'object', properties: {} },
    run: async (_args, w) => {
      const [folders, allowed] = await Promise.all([getChatFolders(w.db, w.caller.user.id), aiMayChangeSettings(w)]);
      const closedIds = new Set(closedVaultIds(w.scope));
      // Omit folders that hold ONLY closed/hidden spaces so list_folders + manage_folder(delete) cannot act as a hidden-space oracle.
      const visibleFolders = folders.filter((f) => {
        const hasOpen = f.vaultIds.some((vid) => w.scope.vaults.has(vid));
        const hasClosed = f.vaultIds.some((vid) => closedIds.has(vid));
        return hasOpen || !hasClosed;
      });
      if (!visibleFolders.length) {
        return `No custom sidebar folders exist yet.${allowed ? ' You can create one with manage_folder.' : ''}`;
      }
      const lines: string[] = [];
      for (const f of visibleFolders) {
        const openSpaces = f.vaultIds
          .map((vid) => w.scope.vaults.get(vid))
          .filter((v): v is NonNullable<typeof v> => !!v);
        lines.push(`## ${f.name} (id: ${f.id})`);
        if (openSpaces.length) {
          for (const v of openSpaces) {
            lines.push(`- ${v.name} (id: ${v.id}, ${v.write ? 'read and write' : 'read only'}${v.shared ? ', shared' : ''})`);
          }
        } else {
          lines.push('- (no open spaces in this folder)');
        }
        lines.push('');
      }
      lines.push(
        allowed
          ? 'AI apps may organize folders with manage_folder.'
          : 'AI apps may not change folders: the user can allow it in Settings → Privacy and security → AI apps → Let AI apps change settings.',
      );
      return lines.join('\n').trim();
    },
  },
  {
    name: 'manage_folder',
    title: 'Create, edit, reorder, or delete a sidebar folder',
    description:
      'Organizes the user’s custom sidebar folders (tabs grouping spaces): create a folder, rename or update which open spaces belong to it, reorder folders, or delete an empty/open-only folder. Needs the user to have let AI apps change settings. Each change is logged in settings history and can be undone.',
    write: true,
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'delete', 'reorder'], description: 'Folder operation to perform' },
        id: { type: 'string', description: 'Folder ID (from list_folders), required for update and delete' },
        name: { type: 'string', maxLength: 40, description: 'Folder tab name (required for create, optional rename for update)' },
        vault_ids: {
          type: 'array',
          items: { type: 'string' },
          description: 'Space IDs or names open to AI (for create: initial spaces; for update: replaces the open spaces in this folder)',
        },
        add_vault_ids: { type: 'array', items: { type: 'string' }, description: 'For update: open space IDs or names to add to this folder' },
        remove_vault_ids: { type: 'array', items: { type: 'string' }, description: 'For update: open space IDs or names to remove from this folder' },
        order: { type: 'array', items: { type: 'string' }, description: 'For reorder: folder IDs in the desired order' },
      },
      required: ['action'],
    },
    run: async (args, w) => {
      if (!(await aiMayChangeSettings(w))) throw new ToolError(SETTINGS_REFUSED);
      const action = requiredEnumArg(args, 'action', ['create', 'update', 'delete', 'reorder'] as const);
      const current = await getChatFolders(w.db, w.caller.user.id);
      const closedIds = new Set(closedVaultIds(w.scope));
      const isClosedOnly = (f: ChatFolder) =>
        !f.vaultIds.some((vid) => w.scope.vaults.has(vid)) && f.vaultIds.some((vid) => closedIds.has(vid));
      let next: ChatFolder[];
      let reply: string;

      if (action === 'create') {
        const name = str(args, 'name', { max: 40 })!.trim();
        if (!name) throw new ToolError('A folder needs a name.');
        const vaultIds = resolveOpenVaultIds(w.scope, args, 'vault_ids') ?? [];
        const id = makeFolderId(name, current);
        next = [...current, { id, name, vaultIds }];
        reply = `Created folder "${name}" (id: ${id}) with ${vaultIds.length} ${vaultIds.length === 1 ? 'space' : 'spaces'}.`;
      } else if (action === 'update') {
        const id = str(args, 'id', { max: 64 })!.trim();
        const existing = current.find((f) => f.id === id);
        if (!existing || isClosedOnly(existing)) throw new ToolError(`No folder with id "${id}" was found. Use list_folders.`);
        const newName = str(args, 'name', { optional: true, max: 40 })?.trim();
        if (newName === '') throw new ToolError('A folder needs a name.');
        const replaceOpen = resolveOpenVaultIds(w.scope, args, 'vault_ids');
        const addOpen = resolveOpenVaultIds(w.scope, args, 'add_vault_ids');
        const removeOpen = resolveOpenVaultIds(w.scope, args, 'remove_vault_ids');
        if (newName === undefined && !replaceOpen && !addOpen && !removeOpen) {
          throw new ToolError('Give name, vault_ids, add_vault_ids, or remove_vault_ids to update.');
        }
        // Silently preserve actual closed/private/encrypted spaces already in this folder so AI can neither see nor remove them.
        const hiddenIds = existing.vaultIds.filter((vid) => closedIds.has(vid));
        let openIds = replaceOpen ? [...replaceOpen] : existing.vaultIds.filter((vid) => w.scope.vaults.has(vid));
        if (addOpen) {
          for (const vid of addOpen) if (!openIds.includes(vid)) openIds.push(vid);
        }
        if (removeOpen) {
          const rm = new Set(removeOpen);
          openIds = openIds.filter((vid) => !rm.has(vid));
        }
        const updated: ChatFolder = { id: existing.id, name: newName ?? existing.name, vaultIds: [...openIds, ...hiddenIds] };
        next = current.map((f) => (f.id === id ? updated : f));
        reply = `Updated folder "${updated.name}" (id: ${updated.id}).`;
      } else if (action === 'delete') {
        const id = str(args, 'id', { max: 64 })!.trim();
        const existing = current.find((f) => f.id === id);
        if (!existing || isClosedOnly(existing)) throw new ToolError(`No folder with id "${id}" was found. Use list_folders.`);
        if (existing.vaultIds.some((vid) => closedIds.has(vid))) {
          throw new ToolError(`"${existing.name}" cannot be deleted by AI. Manage it in the app.`);
        }
        next = current.filter((f) => f.id !== id);
        reply = `Deleted folder "${existing.name}" (id: ${id}).`;
      } else {
        const order = idList(args, 'order', 20);
        if (!order?.length) throw new ToolError('"order" must be a list of folder IDs.');
        const byId = new Map(current.map((f) => [f.id, f]));
        const ordered: ChatFolder[] = [];
        for (const id of order) {
          const found = byId.get(id);
          if (!found || isClosedOnly(found)) throw new ToolError(`No folder with id "${id}" was found. Use list_folders.`);
          ordered.push(found);
          byId.delete(id);
        }
        next = [...ordered, ...byId.values()];
        reply = `Reordered folders: ${next
          .filter((f) => !isClosedOnly(f))
          .map((f) => f.name)
          .join(', ')}.`;
      }

      const validated = parseChatFolders(next);
      if (!validated) throw new ToolError('That folder change exceeds the limit (at most 20 folders, 200 spaces each, 40-character names).');
      await setChatFolders(w.db, w.caller.user.id, validated, { id: w.caller.user.id, via: w.caller.app }, w.now());
      return `${reply} The user sees this in Settings history and AI Activity, and can undo it with one click.`;
    },
  },
];
