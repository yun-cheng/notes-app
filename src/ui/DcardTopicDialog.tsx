import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import {
  formatDcardCountLabel,
  formatDcardImpressionsDisplay,
  formatDcardLikeLabel,
  parseDcardPostUrl,
} from '../domain/dcardParser';
import { feedPreviewExcerpt, formatRelativeFeedTime } from '../domain/feedDisplay';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCards, useServices } from '../state/CardsContext';
import { useBackToClose } from './backStack';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import {
  fetchDcardTopicViaExtension,
  isDcardExtensionLinkedToVault,
  pingDcardExtension,
  syncDcardPostViaExtension,
  type DcardTopicPostPreview,
} from './dcardExtensionBridge';
import { FeedAvatar } from './FeedAvatar';
import { Icon } from './Icon';
import { cardPath, sheetState } from './paths';
import { useToast } from './Toast';

function isSafeTopicName(raw: string): boolean {
  const clean = raw.replace(/^[#＃]+/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return !!clean && clean !== '.' && clean !== '..' && !clean.includes('/') && !clean.includes('\\');
}

/**
 * In-app Dcard `#topic` browser: shows matching posts already synced in this Space right away
 * and fetches live `#topic` posts from Dcard via the Chrome extension (with 1-click import & open in-app).
 */
export function DcardTopicDialog({
  topic,
  vaultId,
  currentCardId,
  onClose,
}: {
  topic: string;
  vaultId: string;
  currentCardId?: string;
  onClose: () => void;
}) {
  const { index } = useCards();
  const { engine } = useServices();
  const location = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const dialogRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const importingRef = useRef(false);
  const backdrop = useBackdropClose(onClose);
  useDialogFocus(dialogRef);
  useBackToClose(onClose);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current++;
    };
  }, []);

  const [extInstalled, setExtInstalled] = useState(false);
  const [extLinked, setExtLinked] = useState(false);
  const [loading, setLoading] = useState(false);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [pendingOpenPostId, setPendingOpenPostId] = useState<string | null>(null);
  const [verifyNotice, setVerifyNotice] = useState<{ message: string; url: string; retryTopic?: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [liveItems, setLiveItems] = useState<DcardTopicPostPreview[]>([]);

  const cleanTopic = topic.replace(/^[#＃]+/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  const topicValid = isSafeTopicName(cleanTopic);
  const topicLow = cleanTopic.toLowerCase();
  const dcardTopicUrl = topicValid ? `https://www.dcard.tw/topics/${encodeURIComponent(cleanTopic)}` : 'https://www.dcard.tw/f';

  const syncedByPostId = useMemo(() => {
    const map = new Map<string, NoteCard | TodoCard>();
    for (const c of index.byId.values()) {
      if (c.type === 'tag' || c.deleted || c.vaultId !== vaultId || c.feed?.platform !== 'dcard') continue;
      const ext = c.feed.externalId ?? '';
      if (ext.startsWith('dcard:')) map.set(ext.slice('dcard:'.length), c);
    }
    return map;
  }, [index, vaultId]);

  const dedupedLiveItems = useMemo(() => {
    const out: DcardTopicPostPreview[] = [];
    const seen = new Set<string>();
    for (const it of liveItems) {
      if (!it?.postId || seen.has(it.postId)) continue;
      seen.add(it.postId);
      out.push(it);
    }
    return out;
  }, [liveItems]);

  // Posts already in this Space that carry this topic tag OR matched the live Dcard topic feed
  // (so synced cards without `dcardTopics` populated yet never vanish from both sections).
  const localMatches = useMemo(() => {
    const byId = new Map<string, NoteCard | TodoCard>();
    for (const c of index.byId.values()) {
      if (c.type === 'tag' || c.deleted || c.vaultId !== vaultId || c.feed?.platform !== 'dcard') continue;
      const topics = Array.isArray(c.feed.dcardTopics) ? c.feed.dcardTopics : [];
      if (topics.some((t) => t.trim().toLowerCase() === topicLow)) {
        byId.set(c.id, c);
      }
    }
    for (const it of dedupedLiveItems) {
      const synced = syncedByPostId.get(it.postId);
      if (synced && !byId.has(synced.id)) byId.set(synced.id, synced);
    }
    const out = [...byId.values()];
    out.sort((a, b) => (b.feed?.dcardLikeCount ?? 0) - (a.feed?.dcardLikeCount ?? 0) || b.createdAt - a.createdAt);
    return out;
  }, [index, vaultId, topicLow, dedupedLiveItems, syncedByPostId]);

  const remoteOnly = useMemo(
    () => dedupedLiveItems.filter((it) => !syncedByPostId.has(it.postId)),
    [dedupedLiveItems, syncedByPostId],
  );

  const openLocalCard = useCallback(
    (card: NoteCard | TodoCard) => {
      onClose();
      if (card.id !== currentCardId) {
        void navigate(cardPath(card), { state: sheetState(location, card) });
      }
    },
    [onClose, currentCardId, navigate, location],
  );

  // Reactively open a freshly imported topic post as soon as `engine.sync()` hydrates it into the live `index`.
  useEffect(() => {
    if (!pendingOpenPostId || !mountedRef.current) return;
    const synced = syncedByPostId.get(pendingOpenPostId);
    if (synced) {
      setPendingOpenPostId(null);
      openLocalCard(synced);
    }
  }, [pendingOpenPostId, syncedByPostId, openLocalCard]);

  const loadLiveTopic = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (!topicValid) {
      setError('Invalid Dcard topic name.');
      return;
    }
    setLoading(true);
    setError(null);
    setVerifyNotice(null);
    try {
      const status = await pingDcardExtension();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (!status?.installed) {
        setExtInstalled(false);
        setExtLinked(false);
        return;
      }
      setExtInstalled(true);
      setExtLinked(isDcardExtensionLinkedToVault(status, vaultId));
      const res = await fetchDcardTopicViaExtension({ topic: cleanTopic, limit: 20 });
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (!res.ok) {
        if (res.needsVerification) {
          setVerifyNotice({
            message: `Dcard asked for browser verification before loading #${cleanTopic}.`,
            url: dcardTopicUrl,
            retryTopic: true,
          });
        } else {
          setError(res.error || 'Could not load Dcard posts for this tag.');
        }
      } else {
        setLiveItems(Array.isArray(res.items) ? res.items : []);
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [cleanTopic, topicValid, dcardTopicUrl, vaultId]);

  useEffect(() => {
    void loadLiveTopic();
  }, [loadLiveTopic]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const backdrops = document.querySelectorAll('.dialog-backdrop');
      const topBackdrop = backdrops[backdrops.length - 1];
      if (!topBackdrop || !dialogRef.current || !topBackdrop.contains(dialogRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const handleImportAndOpen = async (item: DcardTopicPostPreview) => {
    if (importingRef.current) return;
    const existing = syncedByPostId.get(item.postId);
    if (existing) {
      openLocalCard(existing);
      return;
    }
    const safeUrl = parseDcardPostUrl(item.url)?.canonicalUrl;
    if (!extLinked) {
      if (safeUrl) window.open(safeUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    importingRef.current = true;
    setImportingId(item.postId);
    setVerifyNotice(null);
    try {
      const res = await syncDcardPostViaExtension({
        vaultId,
        postId: item.postId,
        forum: item.dcardForum,
        url: safeUrl,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        if (res.needsVerification) {
          setVerifyNotice({
            message: 'Dcard asked for browser verification before opening this post.',
            url: safeUrl || dcardTopicUrl,
            retryTopic: false,
          });
        } else {
          toast(res.error || 'Could not import this Dcard post.');
        }
        return;
      }
      setPendingOpenPostId(item.postId);
      await engine.sync();
      if (mountedRef.current) toast('Saved post to Space');
    } finally {
      importingRef.current = false;
      if (mountedRef.current) setImportingId(null);
    }
  };

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="dialog dcard-topic-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`#${cleanTopic} posts`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dcard-topic-dialog__head">
          <div className="dcard-topic-dialog__title-wrap">
            <h2>#{cleanTopic}</h2>
            <span className="muted">Dcard topic</span>
          </div>
          <div className="dcard-topic-dialog__actions">
            {extInstalled && (
              <button
                type="button"
                className="btn btn--quiet"
                disabled={loading}
                onClick={() => void loadLiveTopic()}
              >
                <Icon name="sync" size={13} />
                <span>{loading ? 'Loading…' : 'Refresh'}</span>
              </button>
            )}
            <a
              className="btn btn--quiet"
              href={dcardTopicUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Dcard ↗
            </a>
            <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
              <Icon name="close" size={16} />
            </button>
          </div>
        </div>

        <div className="dcard-topic-dialog__body">
          {localMatches.length > 0 && (
            <section className="dcard-topic-section" aria-label="In this Space">
              <div className="dcard-topic-section__label">In this Space ({localMatches.length})</div>
              <div className="dcard-topic-list">
                {localMatches.map((card) => {
                  const likeLabel = formatDcardLikeLabel(card.feed?.dcardLikeCount);
                  const commLabel = formatDcardCountLabel(card.feed?.dcardCommentCount);
                  const imp = formatDcardImpressionsDisplay(card.feed?.dcardImpressions, card.feed?.dcardImpressionLabel);
                  const excerpt = feedPreviewExcerpt(card.content, card.feed?.images, 140, { platform: 'dcard' });
                  const age = formatRelativeFeedTime(card.createdAt);
                  return (
                    <button
                      key={card.id}
                      type="button"
                      className={`dcard-topic-card${card.id === currentCardId ? ' is-current' : ''}`}
                      onClick={() => openLocalCard(card)}
                    >
                      <div className="dcard-topic-card__head">
                        <FeedAvatar
                          name={card.feed?.author || card.feed?.dcardForumName || 'Dcard'}
                          seed={card.feed?.author || 'dcard'}
                          gender={card.feed?.dcardAuthorGender}
                          avatarUrl={card.feed?.dcardAuthorAvatar}
                          className="dcard-quoted-post__avatar"
                        />
                        <span className="dcard-topic-card__author">
                          {card.feed?.author || '匿名'}
                          {card.feed?.dcardForumName ? ` › ${card.feed.dcardForumName}` : ''}
                        </span>
                        <span className="dcard-topic-card__age">
                          {card.id === currentCardId ? 'Current' : age.label}
                        </span>
                      </div>
                      <div className="dcard-topic-card__title">{card.title}</div>
                      {excerpt && <p className="dcard-topic-card__excerpt">{excerpt}</p>}
                      <div className="dcard-topic-card__stats">
                        {likeLabel && (
                          <span className="dcard-quoted-post__stat">
                            <Icon name="heart" size={11} />
                            <span>{likeLabel}</span>
                          </span>
                        )}
                        {commLabel && (
                          <span className="dcard-quoted-post__stat">
                            <Icon name="comment" size={11} />
                            <span>{commLabel}</span>
                          </span>
                        )}
                        {imp && (
                          <span className={`dcard-quoted-post__stat${imp.isViral ? ' dcard-impressions--viral' : ''}`}>
                            <Icon name="eye" size={11} />
                            <span>{imp.compact}</span>
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          <section className="dcard-topic-section" aria-label="More from Dcard">
            <div className="dcard-topic-section__label">
              More from Dcard{remoteOnly.length > 0 ? ` (${remoteOnly.length})` : ''}
            </div>
            {verifyNotice && (
              <div className="dcard-verify-bar" role="status">
                <span>{verifyNotice.message}</span>
                <div className="dcard-verify-bar__actions">
                  <a
                    className="btn btn--quiet"
                    href={verifyNotice.url}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open Dcard to verify ↗
                  </a>
                  {verifyNotice.retryTopic && (
                    <button type="button" className="btn btn--quiet" onClick={() => void loadLiveTopic()}>
                      Retry
                    </button>
                  )}
                </div>
              </div>
            )}
            {loading && remoteOnly.length === 0 ? (
              <p className="prose-note">Fetching #{cleanTopic} posts from Dcard via Chrome extension…</p>
            ) : error && remoteOnly.length === 0 ? (
              <p className="prose-note">{error}</p>
            ) : !extInstalled ? (
              <p className="prose-note">
                Install the Chrome extension to browse live Dcard posts for #{cleanTopic} directly inside Notes, or{' '}
                <a href={dcardTopicUrl} target="_blank" rel="noopener noreferrer">
                  open #{cleanTopic} on Dcard ↗
                </a>
                .
              </p>
            ) : remoteOnly.length === 0 ? (
              !verifyNotice && (
                <p className="prose-note">
                  {localMatches.length > 0
                    ? 'All fetched posts for this tag are already in your Space above.'
                    : 'No additional posts returned for this tag right now.'}
                </p>
              )
            ) : (
              <div className="dcard-topic-list">
                {remoteOnly.map((item) => {
                  const likeLabel = formatDcardLikeLabel(item.dcardLikeCount);
                  const commLabel = formatDcardCountLabel(item.dcardCommentCount);
                  const imp = formatDcardImpressionsDisplay(item.dcardImpressions, item.dcardImpressionLabel);
                  const busy = importingId === item.postId;
                  return (
                    <button
                      key={item.postId}
                      type="button"
                      className="dcard-topic-card"
                      disabled={importingId !== null}
                      onClick={() => void handleImportAndOpen(item)}
                    >
                      <div className="dcard-topic-card__head">
                        <FeedAvatar
                          name={item.author || item.dcardForumName || 'Dcard'}
                          seed={item.author || 'dcard'}
                          gender={item.dcardAuthorGender}
                          avatarUrl={item.dcardAuthorAvatar}
                          className="dcard-quoted-post__avatar"
                        />
                        <span className="dcard-topic-card__author">
                          {item.author || '匿名'}
                          {item.dcardForumName ? ` › ${item.dcardForumName}` : ''}
                        </span>
                        <span className="dcard-topic-card__age">
                          {busy ? 'Opening…' : extLinked ? 'Open in app' : 'Dcard ↗'}
                        </span>
                      </div>
                      <div className="dcard-topic-card__title">{item.title}</div>
                      {item.text && <p className="dcard-topic-card__excerpt">{item.text}</p>}
                      <div className="dcard-topic-card__stats">
                        {likeLabel && (
                          <span className="dcard-quoted-post__stat">
                            <Icon name="heart" size={11} />
                            <span>{likeLabel}</span>
                          </span>
                        )}
                        {commLabel && (
                          <span className="dcard-quoted-post__stat">
                            <Icon name="comment" size={11} />
                            <span>{commLabel}</span>
                          </span>
                        )}
                        {imp && (
                          <span className={`dcard-quoted-post__stat${imp.isViral ? ' dcard-impressions--viral' : ''}`}>
                            <Icon name="eye" size={11} />
                            <span>{imp.compact}</span>
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>
    </div>,
    document.body,
  );
}
