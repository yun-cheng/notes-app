import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router';
import { effectiveExpiresAt, formatCountdown, isActiveLiveLocation } from '../domain/chatSettings';
import { displayPhotoId, formatLocation, mediaItems, plainText } from '../domain/content';
import { formatClock } from '../domain/dates';
import type { NoteCard, TodoCard } from '../domain/types';
import { consumeViewOnce, stopLiveLocationTracking, useActiveLiveShares, useViewOnceRecord } from '../state/chatWave';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { useBackToClose } from './backStack';
import { usePhotoUrl } from './editor/photo';
import { useEntryMenu } from './EntryMenu';
import { Icon } from './Icon';
import { mapFocusPath } from './paths';
import { isOwnAuthor } from './spaceMembers';
import { useToast } from './Toast';

/** Subtle countdown badge rendered in BubbleMeta when an entry has a per-entry or space auto-delete timer. */
export function DisappearingMark({ card }: { card: NoteCard | TodoCard }) {
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const exp = effectiveExpiresAt(card, vault?.chat);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!exp) return;
    const rem = exp - Date.now();
    const step = rem < 120_000 ? 5_000 : 30_000;
    const id = window.setInterval(() => setNow(Date.now()), step);
    return () => window.clearInterval(id);
  }, [exp]);

  if (!exp) return null;
  const rem = Math.max(0, exp - now);
  const label = rem === 0 ? 'Expiring…' : formatCountdown(rem);
  return (
    <span className="bubble__disappear" title={`Disappears ${new Date(exp).toLocaleString()}`} aria-label={`Disappears in ${label}`}>
      <Icon name="hourglass" size={11} />
      <span>{label}</span>
    </span>
  );
}

function ViewOnceMediaItem({ media }: { media: ReturnType<typeof mediaItems>[number] }) {
  const mediaId = media.video ? media.video.id : displayPhotoId(media.id, media.facts);
  const { url } = usePhotoUrl(mediaId);
  if (!url) return <p className="prose-note">Loading media…</p>;
  if (media.video) return <video src={url} controls autoPlay playsInline className="view-once-modal__media" />;
  return <img src={url} alt="" className="view-once-modal__media" draggable={false} />;
}

/** Full-screen ephemeral reveal modal for a View-Once entry (photo, video, or text). */
function ViewOnceModal({
  card,
  onClose,
}: {
  card: NoteCard | TodoCard;
  onClose: () => void;
}) {
  useBackToClose(onClose);
  const allMedia = mediaItems(card.content);
  const text = [card.title, plainText(card.content)].filter(Boolean).join('\n\n').trim();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return createPortal(
    <div className="dialog-backdrop view-once-modal__backdrop" onClick={onClose}>
      <div
        className="dialog view-once-modal"
        role="dialog"
        aria-modal="true"
        aria-label="View-once entry"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog__head">
          <div className="view-once-modal__title">
            <Icon name="eye" size={16} />
            <span>View once</span>
          </div>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="view-once-modal__body">
          {allMedia.map((m) => (
            <ViewOnceMediaItem key={m.id} media={m} />
          ))}
          {text && <div className="view-once-modal__text">{text}</div>}
        </div>
        <div className="view-once-modal__foot">
          <span className="prose-note">Closes permanently once dismissed.</span>
          <button type="button" className="btn btn--primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Sealed bubble rendered in the chat stream for any `card.viewOnce` entry (note, todo, photo, or video). */
export function ViewOnceBubble({
  card,
  at,
  mine,
  grouped,
}: {
  card: NoteCard | TodoCard;
  at: number;
  mine?: boolean;
  grouped?: boolean;
}) {
  const { accountId, photos } = useServices();
  const toast = useToast();
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const record = useViewOnceRecord(card.id);
  const [reveal, setReveal] = useState(false);
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const mountedRef = useRef(true);
  const menu = useEntryMenu(card);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isAuthor = isOwnAuthor(card.author?.id, accountId, vault?.my_alias_id ? { my_alias_id: vault.my_alias_id } : undefined);
  const shared = (vault?.members ?? 1) > 1;
  const kindLabel = card.type === 'note' && card.media === 'photo' ? 'Photo' : card.type === 'note' && card.media === 'video' ? 'Video' : 'Message';
  const kindIcon = card.type === 'note' && card.media === 'photo' ? 'image' : card.type === 'note' && card.media === 'video' ? 'video' : 'eye';
  const consumed = record?.viewedAt != null;
  const senderOpened = isAuthor && shared && !!record?.viewedByOther;

  const canOpen = isAuthor && shared ? false : !consumed;
  const statusLabel = isAuthor && shared
    ? senderOpened
      ? `View-once ${kindLabel.toLowerCase()} · Opened`
      : `View-once ${kindLabel.toLowerCase()} · Sent`
    : consumed
      ? `View-once ${kindLabel.toLowerCase()} · Opened`
      : `Tap to view ${kindLabel.toLowerCase()} once`;

  const openOnce = () => {
    if (!canOpen || openingRef.current) return;
    const mediaIds = mediaItems(card.content).map((m) => (m.video ? m.video.id : displayPhotoId(m.id, m.facts)));
    if (!mediaIds.length) {
      setReveal(true);
      // Mark consumed immediately on open so refreshing or closing the tab cannot replay view-once content.
      void consumeViewOnce(card.id, accountId);
      return;
    }
    openingRef.current = true;
    setOpening(true);
    // Preload view-once media URLs into PhotoService before marking consumed on the server so GET /attachments/:id
    // succeeds for this single open while subsequent downloads are blocked with 404. If preloading fails or the
    // component unmounts mid-download, never burn the user's only view unseen.
    void Promise.all(mediaIds.map((id) => photos.url(id).catch(() => null))).then((urls) => {
      openingRef.current = false;
      if (!mountedRef.current) return;
      setOpening(false);
      if (urls.some((u) => !u)) {
        toast('Couldn’t load media. Check your connection and try again.');
        return;
      }
      setReveal(true);
      void consumeViewOnce(card.id, accountId);
    });
  };

  const closeModal = () => {
    setReveal(false);
  };

  return (
    <article
      className={`bubble bubble--view-once${mine ? ' is-mine' : ''}${grouped ? ' is-grouped' : ''}${consumed || senderOpened ? ' is-opened' : ''}`}
      data-card-id={card.id}
      onContextMenu={menu.onContextMenu}
    >
      <button
        type="button"
        className="view-once-pill"
        disabled={!canOpen || opening}
        onClick={openOnce}
      >
        <span className="view-once-pill__badge" aria-hidden="true">
          <Icon name={kindIcon} size={16} />
          <span className="view-once-pill__one">1</span>
        </span>
        <span className="view-once-pill__label">{opening ? 'Loading…' : statusLabel}</span>
      </button>
      <span className="bubble__meta">
        <span className="bubble__end">
          {card.silent && (
            <span className="bubble__silent" title="Sent without sound" aria-label="Sent without sound">
              <Icon name="bellOff" size={11} />
            </span>
          )}
          <DisappearingMark card={card} />
          <time dateTime={new Date(at).toISOString()}>{formatClock(at)}</time>
        </span>
      </span>
      {reveal && <ViewOnceModal card={card} onClose={closeModal} />}
      {menu.view}
    </article>
  );
}

/** Rich live-location sharing card rendered inside a chat bubble while sharing or after it ends. */
export function LiveLocationBubble({
  card,
  at,
  mine,
  grouped,
}: {
  card: NoteCard | TodoCard;
  at: number;
  mine?: boolean;
  grouped?: boolean;
}) {
  const { accountId, repo, engine } = useServices();
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const activeShares = useActiveLiveShares();
  const [now, setNow] = useState(() => Date.now());
  const menu = useEntryMenu(card);

  const live = card.liveLocation;
  const loc = card.location;
  const active = isActiveLiveLocation(card, now);
  const isMine = isOwnAuthor(card.author?.id, accountId, vault?.my_alias_id ? { my_alias_id: vault.my_alias_id } : undefined);
  const isTrackedHere = activeShares.some((s) => s.cardId === card.id);

  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(id);
  }, [active]);

  if (!loc || !live) return null;

  const stop = () => {
    if (isTrackedHere) {
      stopLiveLocationTracking(card.id, true);
    } else {
      void repo.update(card.id, { liveLocation: { ...live, active: false, updatedAt: Date.now() } }).then(() => void engine.sync());
    }
  };

  const remainingLabel = active ? `${formatCountdown(live.expiresAt - now)} left` : 'Ended';
  const updatedAgo = Math.max(0, Math.floor((now - live.updatedAt) / 60_000));
  const updatedLabel = updatedAgo < 1 ? 'Updated just now' : `Updated ${updatedAgo}m ago`;

  return (
    <article
      className={`bubble bubble--live-loc${mine ? ' is-mine' : ''}${grouped ? ' is-grouped' : ''}${active ? ' is-live' : ''}`}
      data-card-id={card.id}
      onContextMenu={menu.onContextMenu}
    >
      <div className="live-loc-card">
        <div className="live-loc-card__head">
          <span className={`live-loc-card__dot${active ? ' is-live' : ''}`} aria-hidden="true" />
          <div className="live-loc-card__title-wrap">
            <span className="live-loc-card__title">Live location</span>
            <span className="live-loc-card__sub">
              {remainingLabel} · {updatedLabel}
            </span>
          </div>
        </div>
        <div className="live-loc-card__coords">{loc.label?.trim() || formatLocation(loc)}</div>
        <div className="live-loc-card__actions">
          <Link className="btn btn--quiet live-loc-card__btn" to={mapFocusPath({ lat: loc.lat, lng: loc.lng }, { zoom: 15, cardId: card.id })}>
            <Icon name="map" size={14} />
            <span>Open on Map</span>
          </Link>
          {active && isMine && (
            <button type="button" className="btn btn--quiet live-loc-card__stop" onClick={stop}>
              Stop sharing
            </button>
          )}
        </div>
      </div>
      <span className="bubble__meta">
        <span className="bubble__end">
          {card.silent && (
            <span className="bubble__silent" title="Sent without sound" aria-label="Sent without sound">
              <Icon name="bellOff" size={11} />
            </span>
          )}
          <DisappearingMark card={card} />
          <time dateTime={new Date(at).toISOString()}>{formatClock(at)}</time>
        </span>
      </span>
      {menu.view}
    </article>
  );
}
