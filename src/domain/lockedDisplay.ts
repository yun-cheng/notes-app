import type { Vault } from './types';

/**
 * How a locked private space appears in the sidebar, header, and notifications:
 * - `discreet` (default): normal space name & avatar, keeps timestamp & unread badge, hides message preview cleanly.
 * - `disguise`: shows user-chosen locked name, emoji/icon, and preview text while locked so it blends in.
 * - `locked`: classic padlock badge + "Locked" subtitle, while still keeping timestamp & unread badge.
 */
export type LockedDisplayStyle = 'discreet' | 'disguise' | 'locked';

export interface LockedDisplay {
  style?: LockedDisplayStyle;
  name?: string;
  icon?: string;
  preview?: string;
}

const STYLES = new Set<string>(['discreet', 'disguise', 'locked']);

function trimLimit(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!trimmed) return undefined;
  let out = '';
  for (const ch of trimmed) {
    if (out.length + ch.length > max) break;
    out += ch;
  }
  return out.trimEnd() || undefined;
}

/**
 * Validates and normalizes a `locked_display` payload.
 * Returns `null` to clear, a normalized `LockedDisplay` when valid, or `undefined` if malformed.
 */
export function parseLockedDisplay(value: unknown): LockedDisplay | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.style !== undefined && (typeof raw.style !== 'string' || !STYLES.has(raw.style))) return undefined;
  if (raw.name !== undefined && raw.name !== null && typeof raw.name !== 'string') return undefined;
  if (raw.icon !== undefined && raw.icon !== null && typeof raw.icon !== 'string') return undefined;
  if (raw.preview !== undefined && raw.preview !== null && typeof raw.preview !== 'string') return undefined;

  const style = (raw.style as LockedDisplayStyle | undefined) ?? 'discreet';
  const name = style === 'disguise' ? trimLimit(raw.name, 60) : undefined;
  const icon = style === 'disguise' ? trimLimit(raw.icon, 16) : undefined;
  const preview = style === 'disguise' ? trimLimit(raw.preview, 80) : undefined;

  if (style === 'discreet') return null;
  return {
    style,
    ...(name ? { name } : {}),
    ...(icon ? { icon } : {}),
    ...(preview ? { preview } : {}),
  };
}

export interface ResolvedLockedDisplay {
  style: LockedDisplayStyle;
  /** Space name to render while locked (redacted for hidden spaces, disguised if configured). */
  name: string;
  /** Optional emoji/icon override while locked. */
  icon?: string;
  /** Sidebar subtitle while locked (blank in discreet mode, custom in disguise mode, "Locked" in locked mode). */
  preview: string;
  /** Whether to show an explicit padlock avatar instead of the normal/disguised avatar. */
  showLockIcon: boolean;
}

/** Resolves how a vault should appear in the sidebar, header, and notifications when locked vs unlocked. */
export function resolveLockedDisplay(
  vault: Pick<Vault, 'name' | 'hidden' | 'chat' | 'locked_display'>,
  isLocked: boolean,
): ResolvedLockedDisplay {
  const baseIcon = vault.chat?.icon || undefined;
  if (!isLocked) {
    return { style: 'discreet', name: vault.name, icon: baseIcon, preview: '', showLockIcon: false };
  }
  if (vault.hidden) {
    return { style: 'discreet', name: 'Notes', icon: undefined, preview: '', showLockIcon: false };
  }
  const ld = vault.locked_display ? parseLockedDisplay(vault.locked_display) : null;
  const style: LockedDisplayStyle = ld?.style ?? 'discreet';
  if (style === 'disguise') {
    return {
      style,
      name: ld?.name || vault.name,
      icon: ld?.icon || baseIcon,
      preview: ld?.preview ?? '',
      showLockIcon: false,
    };
  }
  if (style === 'locked') {
    return { style, name: vault.name, icon: undefined, preview: 'Locked', showLockIcon: true };
  }
  return { style: 'discreet', name: vault.name, icon: baseIcon, preview: '', showLockIcon: false };
}
