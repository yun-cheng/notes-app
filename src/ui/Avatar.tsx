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
  const initial = (name.trim()[0] || '?').toUpperCase();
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
 * A space's avatar in the sidebar or header: its custom emoji icon if set, else the other person's avatar in a
 * 2-member shared space, else the standard space icon — with an optional online indicator dot.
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
  const lockedDisplay = locked ? resolveLockedDisplay(vault, true) : null;
  if (lockedDisplay?.showLockIcon) {
    return <Icon name="lock" />;
  }
  const customIcon = lockedDisplay ? lockedDisplay.icon : vault.chat?.icon;
  if (customIcon) {
    const emoji = (
      <span className="avatar avatar--emoji avatar--space" aria-hidden="true" style={{ width: size, height: size, fontSize: Math.round(size * 0.6) }}>
        {customIcon}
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
  if (lockedDisplay?.style === 'disguise' || (locked && vault.hidden)) {
    return <Icon name={fallbackIcon} />;
  }
  if (vault.peer) {
    return <PersonAvatar id={vault.peer.id} name={vault.peer.name} picture={vault.peer.picture} size={size} online={online} />;
  }
  if (avatarUrl) {
    return <PersonAvatar id={vault.id} name={vault.name} picture={avatarUrl} size={size} online={online} />;
  }
  if (!online) return <Icon name={fallbackIcon} />;
  return (
    <span className="avatar-wrap avatar-wrap--icon">
      <Icon name={fallbackIcon} />
      <span className="avatar-wrap__dot" aria-label="Online" title="Online" />
    </span>
  );
}
