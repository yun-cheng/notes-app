import { useState } from 'react';
import { accountInitial, isDemoAccount } from '../auth/account';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { senderColor } from '../domain/senderColor';
import type { Vault } from '../domain/types';
import type { Account } from '../sync/protocol';
import { Icon, type IconName } from './Icon';

/** Whether `src` is an image URL or inline data URL rather than a short emoji/icon string. */
export function isImageAvatar(src: string | null | undefined): src is string {
  return !!src && (src.startsWith('http://') || src.startsWith('https://') || src.startsWith('data:image/'));
}

/**
 * The account's photo/custom emoji in a circle, or its first letter when it has none or the photo won't load (offline).
 * External photos load without a referrer, so Google isn't told which page shows it.
 */
export function Avatar({ account, size = 28 }: { account: Account; size?: number }) {
  const [broken, setBroken] = useState<string | null>(null);
  const style = { width: size, height: size, fontSize: Math.round(size * 0.46) };
  if (isImageAvatar(account.picture) && broken !== account.picture) {
    return <img className="avatar" src={account.picture} alt="" referrerPolicy="no-referrer" style={style} onError={() => setBroken(account.picture!)} />;
  }
  if (account.picture && !isImageAvatar(account.picture)) {
    return (
      <span className="avatar avatar--emoji" aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * 0.62) }}>
        {account.picture}
      </span>
    );
  }
  return (
    <span className={`avatar${isDemoAccount(account) ? ' is-demo' : ''}`} aria-hidden="true" style={style}>
      {accountInitial(account)}
    </span>
  );
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/** First grapheme cluster of a label, uppercased, or `?` when empty. */
export function monogramInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  const first = graphemeSegmenter ? graphemeSegmenter.segment(trimmed)[Symbol.iterator]().next().value?.segment : Array.from(trimmed)[0];
  return first ? first.toUpperCase() : '?';
}

/**
 * True when a space is a peer-named DM (exactly two members, named after its peer) rather than a topical shared space.
 * The server only attaches `peer` to two-member spaces, but the member check is spelled out so this matches Apple's
 * `dmPeer` and Android exactly instead of relying on that server detail.
 */
export function isPeerNamedSpace<T extends Pick<Vault, 'name' | 'peer' | 'members'>>(
  vault: T,
): vault is T & { peer: NonNullable<Vault['peer']> } {
  const name = vault.name.trim().toLowerCase();
  return (vault.members ?? 1) === 2 && !!vault.peer && name.length > 0 && name === vault.peer.name.trim().toLowerCase();
}

export type SpaceAvatarKind =
  | { kind: 'lock' }
  | { kind: 'emoji'; emoji: string }
  | { kind: 'fallback' }
  | { kind: 'peer'; id: string; name: string; picture?: string | null }
  | { kind: 'image'; id: string; name: string; picture: string }
  | { kind: 'monogram'; id: string; name: string };

/**
 * Resolves which visual avatar a space renders in sidebars and headers. The order is shared with Apple and Android so a
 * space looks the same everywhere: custom emoji, then the lock/disguise redactions, then the Telegram group photo, then
 * the peer's avatar (only for a peer-named DM), then a monogram for shared spaces, else the standard icon.
 */
export function resolveSpaceAvatar(
  vault: Pick<Vault, 'id' | 'name' | 'chat' | 'peer' | 'members' | 'hidden' | 'locked_display'>,
  { locked = false, avatarUrl }: { locked?: boolean; avatarUrl?: string | null } = {},
): SpaceAvatarKind {
  const lockedDisplay = locked ? resolveLockedDisplay(vault, true) : null;
  if (lockedDisplay?.showLockIcon) return { kind: 'lock' };
  const customIcon = lockedDisplay ? lockedDisplay.icon : vault.chat?.icon;
  if (customIcon) return { kind: 'emoji', emoji: customIcon };
  if (lockedDisplay?.style === 'disguise' || (locked && vault.hidden)) return { kind: 'fallback' };
  if (avatarUrl) {
    return { kind: 'image', id: vault.id, name: vault.name, picture: avatarUrl };
  }
  if (isPeerNamedSpace(vault)) {
    return { kind: 'peer', id: vault.peer.id, name: vault.peer.name, picture: vault.peer.picture };
  }
  if ((vault.members ?? 1) > 1) {
    return { kind: 'monogram', id: vault.id, name: vault.name };
  }
  return { kind: 'fallback' };
}

/**
 * Any person's avatar (member, anonymous alias, or 1-on-1 peer): circular photo, emoji icon, or colored initial,
 * with an optional green online dot.
 */
export function PersonAvatar({
  id,
  name,
  picture,
  size = 28,
  online = false,
}: {
  id: string;
  name: string;
  picture?: string | null;
  size?: number;
  online?: boolean;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  const initial = monogramInitial(name);
  const baseStyle = { width: size, height: size, fontSize: Math.round(size * 0.46) };
  const inner =
    isImageAvatar(picture) && broken !== picture ? (
      <img className="avatar" src={picture} alt="" referrerPolicy="no-referrer" style={baseStyle} onError={() => setBroken(picture)} />
    ) : picture && !isImageAvatar(picture) ? (
      <span className="avatar avatar--emoji" aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * 0.62) }}>
        {picture}
      </span>
    ) : (
      <span className={`avatar avatar--sender sender--${senderColor(id)}`} aria-hidden="true" style={baseStyle}>
        {initial}
      </span>
    );
  if (!online) return inner;
  return (
    <span className="avatar-wrap" style={{ width: size, height: size }}>
      {inner}
      <span className="avatar-wrap__dot" aria-label="Online" title="Online" />
    </span>
  );
}

/**
 * A space's avatar in the sidebar or header, picked by `resolveSpaceAvatar`: custom emoji, else a Telegram photo, else
 * the peer's avatar in a peer-named DM, else a per-space colored monogram for shared spaces, else the standard icon —
 * with an optional online indicator dot.
 */
export function SpaceAvatar({
  vault,
  fallbackIcon,
  avatarUrl,
  size = 30,
  online = false,
  locked = false,
}: {
  vault: Pick<Vault, 'id' | 'name' | 'chat' | 'peer' | 'members' | 'hidden' | 'locked_display'>;
  fallbackIcon: IconName;
  avatarUrl?: string | null;
  size?: number;
  online?: boolean;
  locked?: boolean;
}) {
  const resolved = resolveSpaceAvatar(vault, { locked, avatarUrl });
  if (resolved.kind === 'lock') {
    return <Icon name="lock" />;
  }
  if (resolved.kind === 'emoji') {
    const emoji = (
      <span className="avatar avatar--emoji avatar--space" aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * 0.6) }}>
        {resolved.emoji}
      </span>
    );
    return online ? (
      <span className="avatar-wrap" style={{ width: size, height: size }}>
        {emoji}
        <span className="avatar-wrap__dot" aria-label="Online" title="Online" />
      </span>
    ) : (
      emoji
    );
  }
  if (resolved.kind === 'peer' || resolved.kind === 'image') {
    return <PersonAvatar id={resolved.id} name={resolved.name} picture={resolved.picture} size={size} online={online} />;
  }
  if (resolved.kind === 'monogram') {
    return <PersonAvatar id={resolved.id} name={resolved.name} size={size} online={online} />;
  }
  if (!online) return <Icon name={fallbackIcon} />;
  return (
    <span className="avatar-wrap avatar-wrap--icon">
      <Icon name={fallbackIcon} />
      <span className="avatar-wrap__dot" aria-label="Online" title="Online" />
    </span>
  );
}
