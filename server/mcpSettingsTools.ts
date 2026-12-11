import { isVaultAdmin, parseVaultChatSettings } from '../src/domain/chatSettings';
import { NOTIFY_MODES, parseVaultNotify } from '../src/domain/notifications';
import { ToolError } from './mcpRpc';
import { aiMayChangeSettings, bool, enumArg, SETTINGS_REFUSED, settingsVault, str, type Tool } from './mcpHelpers';
import { setNotifyDefault, updateVault } from './vaults';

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
      const vault = await settingsVault(w, str(args, 'vault_id')!, { write: true });
      const mode = enumArg(args, 'mode', ['default', 'all', 'replies', 'off'] as const, 'default');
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
      const mode = enumArg(args, 'mode', ['all', 'replies', 'off'] as const, 'all');
      await setNotifyDefault(w.db, w.caller.user.id, mode, { id: w.caller.user.id, via: w.caller.app }, w.now());
      return `The default for shared spaces is now: ${NOTIFY_MODES[mode]}.`;
    },
  },
];
