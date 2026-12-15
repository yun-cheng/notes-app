import { ARCHIVE_DONE_OPTIONS, formatDuration, SPACE_LAYOUT_OPTIONS } from './chatSettings';
import { NOTIFY_MODES, type NotifyMode, type VaultNotify } from './notifications';

export type SettingsScope = 'space' | 'member' | 'account';

/**
 * One change to a setting, as the server keeps it (`settings_changes`): a space's for everyone in it, a member's own
 * there, or an account's own; who made it, and the AI app it came through, if any. A PIN or key is said only as
 * there or not.
 */
export interface SettingsChange {
  id: string;
  at: number;
  scope: SettingsScope;
  vault_id: string | null;
  vault_name?: string | null;
  user_id: string;
  actor_id: string;
  actor_name?: string | null;
  via: string | null;
  field: string;
  before: unknown;
  after: unknown;
}

const AI: Record<string, string> = { default: 'Default', off: 'Off', read: 'Read', write: 'Read and write' };
const onOff = (v: unknown) => (v ? 'On' : 'Off');
const notifyWords = (v: unknown) => {
  const n = v as VaultNotify | null;
  return n?.mode ? NOTIFY_MODES[n.mode] : 'Default';
};
const archiveWords = (v: unknown) => (typeof v === 'number' && v > 0 ? (ARCHIVE_DONE_OPTIONS.find((o) => o.days === v)?.label ?? `After ${v} days`) : 'Never');
const layoutWords = (v: unknown) => SPACE_LAYOUT_OPTIONS.find((o) => o.id === v)?.label ?? 'List';
const roleWords = (v: unknown) => {
  const r = v as { who: string; role: string } | null;
  return r ? `${r.who} (${r.role})` : '';
};

/** A change in words: what it did, and from what to what when that says more. */
export function describeSettingsChange(c: SettingsChange): { what: string; from?: string; to?: string } {
  const { before: b, after: a } = c;
  switch (c.field) {
    case 'name':
      return { what: 'Renamed the space', from: String(b ?? ''), to: String(a ?? '') };
    case 'description':
      return { what: a ? 'Changed the description' : 'Took the description off', to: a ? String(a) : undefined };
    case 'defaultLayout':
      return { what: 'Default layout', from: layoutWords(b), to: layoutWords(a) };
    case 'onlyAdminsPost':
      return { what: 'Only admins can post', from: onOff(b), to: onOff(a) };
    case 'onlyAdminsPin':
      return { what: 'Only admins can pin', from: onOff(b), to: onOff(a) };
    case 'slowModeSeconds':
      return { what: 'Slow mode', from: b ? formatDuration(Number(b)) : 'Off', to: a ? formatDuration(Number(a)) : 'Off' };
    case 'archiveDoneDays':
      return { what: 'Archive done todos', from: archiveWords(b), to: archiveWords(a) };
    case 'sharePlaces':
      return { what: 'Share photo locations', from: onOff(b), to: onOff(a) };
    case 'ai_access':
      return { what: 'AI access', from: AI[String(b)] ?? String(b), to: AI[String(a)] ?? String(a) };
    case 'ai_session': {
      const next = a as { access?: string; minutes?: number } | null;
      if (next?.access) {
        const label = AI[next.access] ?? next.access;
        return { what: `Opened temporary AI access (${label}, ${next.minutes ?? 5} min)` };
      }
      return { what: 'Revoked temporary AI access' };
    }
    case 'cloud_translate':
      return { what: 'Cloud translation (Gemma 4)', from: onOff(b), to: onOff(a) };
    case 'photo_ocr':
      return { what: 'Photo search & OCR', from: onOff(b), to: onOff(a) };
    case 'private':
      return { what: a ? 'Made the space private' : 'Took the space’s PIN off' };
    case 'encrypted':
      return { what: a ? 'Encrypted the space end to end' : 'Stopped encrypting the space' };
    case 'members_need_pin':
      return { what: a ? 'Asked everyone for a PIN of their own' : 'No longer asks everyone for a PIN' };
    case 'own_pin':
      return { what: a ? 'Locked it with their own PIN' : 'Took their own PIN off' };
    case 'hidden':
      return { what: a ? 'Hid the space' : 'Stopped hiding the space' };
    case 'notify':
      return { what: 'Notifications', from: notifyWords(b), to: notifyWords(a) };
    case 'pinned':
      return { what: a ? 'Pinned the space to the top' : 'Unpinned the space' };
    case 'member':
      return !b ? { what: 'Added someone', to: roleWords(a) } : !a ? { what: 'Removed someone', from: roleWords(b) } : { what: 'Changed someone’s role', from: roleWords(b), to: roleWords(a) };
    case 'notify_default':
      return { what: 'Default notifications for shared spaces', from: NOTIFY_MODES[b as NotifyMode] ?? 'All messages', to: NOTIFY_MODES[a as NotifyMode] ?? 'All messages' };
    case 'ai_default':
      return { what: 'Default AI access for open spaces', from: AI[String(b)], to: AI[String(a)] };
    case 'ai_settings':
      return { what: a ? 'Let AI apps change settings' : 'Stopped AI apps changing settings' };
    case 'folders':
      return { what: 'Changed the folders' };
    case 'space_deleted':
      return { what: 'Deleted a space', from: typeof b === 'string' ? b : undefined };
    default:
      return { what: `Changed ${c.field}` };
  }
}

/**
 * The settings a change can be taken back for with one press, by setting them again as they were: the plain ones.
 * Locks, encryption and people aren't: each needs its own steps, from the space's settings.
 */
export const REVERTIBLE = new Set(['name', 'description', 'defaultLayout', 'onlyAdminsPost', 'onlyAdminsPin', 'slowModeSeconds', 'archiveDoneDays', 'sharePlaces', 'ai_access', 'cloud_translate', 'photo_ocr', 'notify', 'pinned', 'notify_default', 'ai_default', 'folders']);
