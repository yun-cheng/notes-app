import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { formatDuration, isVaultAdmin } from '../domain/chatSettings';
import { effectiveNotify, type VaultNotify } from '../domain/notifications';
import type { Vault } from '../domain/types';
import { useServices } from '../state/CardsContext';
import { fetchVaultInviteLinks, fetchVaultPeople } from '../sync/http';
import type { Member, SpacePresenceResponse } from '../sync/protocol';
import { Avatar, SpaceAvatar } from './Avatar';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { FILES_PATH, libraryPath, MAP_PATH, PHOTOS_PATH } from './paths';
import { formatLastSeen } from './spacePresence';
import { useToast } from './Toast';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { currentVisualViewport, onVisualViewportChange } from './useVisualViewport';
import { useNotifyDefault } from '../state/notifyDefault';

const ROLE_LABEL: Record<string, string> = {
  owner: 'Owner',
  admin: 'Admin',
  editor: 'Editor',
  viewer: 'Viewer',
};

/**
 * Anchored Room Info popover opened by clicking `N members` / presence in a space header without leaving the chat.
 * Displays room description, live online status & members list, quick notification switch, invite-link copy, and
 * shortcuts to Photos / Files / Map / Space settings.
 */
export function RoomInfoPopover({
  vault,
  anchor,
  presence,
  onClose,
}: {
  vault: Vault;
  anchor: DOMRect;
  presence: SpacePresenceResponse | null;
  onClose: () => void;
}) {
  const { repo, engine } = useServices();
  const toast = useToast();
  const notifyDefault = useNotifyDefault();
  const [members, setMembers] = useState<Member[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [copyingInvite, setCopyingInvite] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const vaultIdRef = useRef(vault.id);
  vaultIdRef.current = vault.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useBackToClose(onClose);
  useDialogFocus(boxRef);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    fetchVaultPeople(vault.id)
      .then((res) => {
        if (alive) setMembers(res.members);
      })
      .catch(() => {
        if (alive) setMembers([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [vault.id]);

  useEffect(() => {
    const inAnchor = (x: number, y: number) => x >= anchor.left && x <= anchor.right && y >= anchor.top && y <= anchor.bottom;
    const onDown = (e: PointerEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        // If clicking the trigger button that opened this popover, swallow its follow-up click so it closes instead of immediately reopening.
        if (inAnchor(e.clientX, e.clientY)) {
          const swallow = (clickEvent: MouseEvent) => {
            clickEvent.preventDefault();
            clickEvent.stopPropagation();
            window.removeEventListener('click', swallow, true);
          };
          window.addEventListener('click', swallow, true);
          window.setTimeout(() => window.removeEventListener('click', swallow, true), 400);
        }
        onClose();
      }
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
    };
  }, [onClose, anchor]);
  useEscapeToClose(onClose);
  const [vv, setVv] = useState(() => currentVisualViewport());
  useEffect(() => {
    const update = () => setVv(currentVisualViewport());
    const unsub = onVisualViewportChange(update);
    window.addEventListener('resize', update);
    return () => {
      unsub();
      window.removeEventListener('resize', update);
    };
  }, []);

  const presenceById = new Map((presence?.members ?? []).map((m) => [m.id, m]));
  const onlineCount = (presence?.members ?? []).filter((m) => !m.isYou && m.online === true).length;
  const admin = isVaultAdmin(vault.role);
  const encrypted = !!vault.encryption;
  const effective = effectiveNotify(vault.notify, notifyDefault);
  const currentMode = effective.mode;

  const setNotifyMode = (mode: VaultNotify['mode']) => {
    if (encrypted && mode === 'replies') return;
    const next: VaultNotify = { ...vault.notify, mode, mutedUntil: null };
    void repo
      .updateVaultLocal(vault.id, { notify: next })
      .then(() => {
        void engine.sync();
        toast(mode === 'off' ? 'Notifications muted' : mode === 'replies' ? 'Only replies & mentions' : 'All notifications on');
      })
      .catch(() => toast("Couldn't save notification setting."));
  };

  const copyInviteLink = async () => {
    if (copyingInvite) return;
    setCopyingInvite(true);
    const activeVaultId = vault.id;
    try {
      const links = await fetchVaultInviteLinks(activeVaultId);
      if (!mountedRef.current || vaultIdRef.current !== activeVaultId) return;
      const token = links.find((l) => l.role === 'editor')?.token ?? links[0]?.token;
      if (!token) {
        toast('No active invite link yet — create one in Space settings');
        return;
      }
      const url = `${window.location.origin}/join/${encodeURIComponent(token)}`;
      try {
        await navigator.clipboard.writeText(url);
        if (mountedRef.current) toast('Invite link copied');
      } catch {
        if (mountedRef.current) toast('Could not copy automatically — open Space settings to copy');
      }
    } catch {
      if (mountedRef.current) toast('Could not load invite links');
    } finally {
      if (mountedRef.current) setCopyingInvite(false);
    }
  };

  const width = Math.min(340, vv.width - 24);
  const left = Math.max(12, Math.min(anchor.left, vv.width - width - 12));
  const top = Math.max(vv.top + 8, Math.min(anchor.bottom + 8, vv.bottom - 180));
  const maxHeight = Math.max(160, Math.min(520, Math.round(vv.bottom - top - 12)));

  return createPortal(
    <div
      ref={boxRef}
      className="room-info-popover"
      role="dialog"
      aria-modal="true"
      tabIndex={-1}
      aria-label={`${vault.name} room info`}
      style={{ top: `${top}px`, left: `${left}px`, width: `${width}px`, maxHeight: `${maxHeight}px` }}
    >
      <div className="room-info__head">
        <SpaceAvatar vault={vault} fallbackIcon="comment" size={38} online={onlineCount > 0} />
        <div className="room-info__title-wrap">
          <div className="room-info__name">{vault.name}</div>
          <div className="room-info__sub">
            {vault.members ?? members?.length ?? 1} {(vault.members ?? members?.length ?? 1) === 1 ? 'member' : 'members'}
            {onlineCount > 0 ? ` · ${onlineCount} online` : ''}
            {vault.encryption ? ' · Encrypted' : ''}
          </div>
        </div>
        <button type="button" className="icon-btn" aria-label="Close room info" onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
      </div>

      {vault.chat?.description && <p className="room-info__desc">{vault.chat.description}</p>}

      {(vault.chat?.autoDeleteSeconds || vault.chat?.slowModeSeconds || vault.chat?.onlyAdminsPost) && (
        <div className="room-info__badges">
          {vault.chat.autoDeleteSeconds ? (
            <span className="room-info__badge">
              <Icon name="hourglass" size={12} /> Auto-delete {formatDuration(vault.chat.autoDeleteSeconds)}
            </span>
          ) : null}
          {vault.chat.slowModeSeconds ? (
            <span className="room-info__badge">
              <Icon name="clock" size={12} /> Slow mode {formatDuration(vault.chat.slowModeSeconds)}
            </span>
          ) : null}
          {vault.chat.onlyAdminsPost ? <span className="room-info__badge">Only admins post</span> : null}
        </div>
      )}

      <div className="room-info__quick">
        <div className="room-info__seg" role="group" aria-label="Notifications">
          {(['all', 'replies', 'off'] as const).map((m) => (
            <button
              key={m}
              type="button"
              disabled={encrypted && m === 'replies'}
              title={encrypted && m === 'replies' ? 'Replies-only isn’t available on encrypted spaces' : undefined}
              className={`room-info__seg-btn${currentMode === m ? ' is-active' : ''}`}
              onClick={() => setNotifyMode(m)}
            >
              {m === 'all' ? 'All' : m === 'replies' ? 'Replies' : 'Muted'}
            </button>
          ))}
        </div>
        {admin && !vault.id.startsWith('reports-') && (
          <button type="button" className="btn btn--quiet room-info__invite" disabled={copyingInvite} onClick={() => void copyInviteLink()}>
            <Icon name="link" size={14} />
            <span>{copyingInvite ? 'Copying…' : 'Copy invite'}</span>
          </button>
        )}
      </div>

      <div className="room-info__shortcuts">
        <Link className="room-info__shortcut" to={libraryPath(PHOTOS_PATH, { vaultId: vault.id })} onClick={onClose}>
          <Icon name="image" size={14} /> Photos
        </Link>
        <Link className="room-info__shortcut" to={libraryPath(FILES_PATH, { vaultId: vault.id })} onClick={onClose}>
          <Icon name="file" size={14} /> Files
        </Link>
        <Link className="room-info__shortcut" to={libraryPath(MAP_PATH, { vaultId: vault.id })} onClick={onClose}>
          <Icon name="map" size={14} /> Map
        </Link>
      </div>

      <div className="room-info__members">
        <div className="room-info__section-title">Members</div>
        {loading && <div className="room-info__empty">Loading members…</div>}
        {!loading && (!members || members.length === 0) && <div className="room-info__empty">No members loaded.</div>}
        {!loading && members && members.length > 0 && (
          <ul className="room-info__list">
            {members.map((m) => {
              const p = presenceById.get(m.user_id);
              const isOnline = p?.online === true;
              const status = m.isYou ? 'You' : isOnline ? 'Online' : p?.lastSeenAt ? formatLastSeen(p.lastSeenAt) : '';
              return (
                <li key={m.user_id} className="room-info__member">
                  <span className="room-info__member-avatar">
                    <Avatar account={{ id: m.user_id, name: m.name, email: m.email, picture: m.picture }} size={26} />
                    {isOnline && <span className="room-info__online-dot" aria-label="Online" />}
                  </span>
                  <span className="room-info__member-body">
                    <span className="room-info__member-name">{m.name}</span>
                    {status && <span className={`room-info__member-status${isOnline ? ' is-online' : ''}`}>{status}</span>}
                  </span>
                  <span className="room-info__member-role">{ROLE_LABEL[m.role] ?? m.role}</span>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="room-info__foot">
        <Link className="btn btn--quiet room-info__settings" to={`/vault/${encodeURIComponent(vault.id)}`} state={{ fromSpace: true }} onClick={onClose}>
          <Icon name="settings" size={14} />
          <span>Space settings</span>
        </Link>
      </div>
    </div>,
    document.body,
  );
}
