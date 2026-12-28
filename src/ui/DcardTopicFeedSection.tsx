import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import {
  formatDcardCountLabel,
  formatDcardImpressionsDisplay,
  formatDcardLikeLabel,
  parseDcardPostUrl,
} from '../domain/dcardParser';
import { formatRelativeFeedTime } from '../domain/feedDisplay';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import {
  fetchDcardTopicViaExtension,
  isDcardExtensionLinkedToVault,
  pingDcardExtension,
  recheckDcardVerificationOnFocus,
  syncDcardPostViaExtension,
  useDcardVerification,
  type DcardTopicPostPreview,
} from './dcardExtensionBridge';
import { FeedAvatar } from './FeedAvatar';
import { normalizeFeedTopic } from '../domain/feedFilters';
import { Icon } from './Icon';
import { cardPath, sheetState } from './paths';
import { useToast } from './Toast';
import { useViewOnly } from './viewOnly';

/**
 * Inline Feeds-page section shown below matching Space posts when a Dcard `#tag` filter is active.
 * Fetches additional live `#topic` posts from Dcard via the Chrome extension (deduplicated against
 * posts already synced in this Space) and imports/opens any clicked post directly inside Notes.
 */
export function DcardTopicFeedSection({
  topic,
  vaultId,
  hasSpaceVerifyBanner = false,
}: {
  topic: string;
  vaultId?: string;
  /** True only when the enclosing Space is actively rendering `.dcard-space-verify-banner` above this feed. */
  hasSpaceVerifyBanner?: boolean;
}) {
  const index = useCardsSelect((v) => v.index);
  const { engine } = useServices();
  const navigate = useNavigate();
  const location = useLocation();
  const toast = useToast();
  const viewOnly = useViewOnly();
  const spaceVerify = useDcardVerification(vaultId);

  const cleanTopic = normalizeFeedTopic(topic);
  const dcardTopicUrl = cleanTopic
    ? `https://www.dcard.tw/topics/${encodeURIComponent(cleanTopic)}`
    : 'https://www.dcard.tw/f';

  const [extInstalled, setExtInstalled] = useState<boolean | null>(null);
  const [extLinked, setExtLinked] = useState(false);
  const [loading, setLoading] = useState(false);
  const [liveItems, setLiveItems] = useState<DcardTopicPostPreview[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [needsVerify, setNeedsVerify] = useState(false);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [pendingOpenPostId, setPendingOpenPostId] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const importSeqRef = useRef(0);
  const importingRef = useRef(false);
  const prevSpaceVerifyRef = useRef(spaceVerify);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Index of already-synced Dcard posts in this Space (or across spaces in unified Feeds) by numeric postId.
  const syncedByPostId = useMemo(() => {
    const map = new Map<string, NoteCard | TodoCard>();
    for (const c of index.byId.values()) {
      if (c.type === 'tag' || c.deleted || c.archived || c.template) continue;
      if (vaultId && c.vaultId !== vaultId) continue;
      if (c.feed?.platform !== 'dcard') continue;
      const extMatch = c.feed.externalId?.match(/^dcard:(\d{6,15})$/);
      const parsed = extMatch ? extMatch[1] : parseDcardPostUrl(c.feed.url)?.postId;
      if (parsed && !map.has(parsed)) map.set(parsed, c);
    }
    return map;
  }, [index, vaultId]);

  const openLocalCard = useCallback(
    (card: NoteCard | TodoCard) => {
      void navigate(cardPath(card), { state: sheetState(location, card) });
    },
    [navigate, location],
  );

  // Open a newly imported live post reactively as soon as `engine.sync()` lands it in `index`.
  useEffect(() => {
    if (!pendingOpenPostId) return;
    const synced = syncedByPostId.get(pendingOpenPostId);
    if (synced) {
      setPendingOpenPostId(null);
      openLocalCard(synced);
    }
  }, [pendingOpenPostId, syncedByPostId, openLocalCard]);

  const dedupedLiveItems = useMemo(() => {
    const seen = new Set<string>();
    const out: DcardTopicPostPreview[] = [];
    for (const item of liveItems) {
      if (!item.postId || seen.has(item.postId)) continue;
      if (syncedByPostId.has(item.postId)) continue;
      seen.add(item.postId);
      out.push(item);
    }
    return out;
  }, [liveItems, syncedByPostId]);

  const loadLiveTopic = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (!cleanTopic) return;
    setLoading(true);
    setError(null);
    setNeedsVerify(false);
    try {
      const status = await pingDcardExtension();
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (!status?.installed) {
        setExtInstalled(false);
        setExtLinked(false);
        setLiveItems([]);
        return;
      }
      setExtInstalled(true);
      setExtLinked(!viewOnly && !!vaultId && isDcardExtensionLinkedToVault(status, vaultId));
      if (status.rateLimitedUntil && status.rateLimitedUntil > Date.now()) {
        setError('Dcard rate-limited requests (429) — loading more tag posts is paused temporarily.');
        return;
      }
      const res = await fetchDcardTopicViaExtension({ topic: cleanTopic, limit: 20, vaultId });
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (!res.ok) {
        if (res.rateLimited) {
          setError(res.error || 'Dcard rate-limited requests (429) — loading more tag posts is paused temporarily.');
        } else if (res.needsVerification) {
          setNeedsVerify(true);
        } else {
          setError(res.error || 'Could not load more Dcard posts for this tag.');
        }
      } else {
        setLiveItems(Array.isArray(res.items) ? res.items : []);
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [cleanTopic, vaultId, viewOnly]);

  useEffect(() => {
    importSeqRef.current++;
    importingRef.current = false;
    setImportingId(null);
    setLiveItems([]);
    setPendingOpenPostId(null);
    void loadLiveTopic();
  }, [loadLiveTopic]);

  // If the Space-wide verification alert clears while this section was waiting on verification, automatically recover & reload.
  useEffect(() => {
    const wasActive = !!prevSpaceVerifyRef.current;
    prevSpaceVerifyRef.current = spaceVerify;
    if (wasActive && !spaceVerify && needsVerify) {
      setNeedsVerify(false);
      void loadLiveTopic();
    }
  }, [spaceVerify, needsVerify, loadLiveTopic]);

  // When rendered outside an admin Dcard Space (e.g. Unified Feeds), re-check extension verification on tab return.
  useEffect(() => {
    if (hasSpaceVerifyBanner || !needsVerify) return;
    let cancelled = false;
    const recheck = () => {
      if (document.visibilityState === 'hidden') return;
      void recheckDcardVerificationOnFocus().then((status) => {
        if (cancelled || !mountedRef.current) return;
        if (status && status.needsVerification === false && !(status.rateLimitedUntil && status.rateLimitedUntil > Date.now())) {
          setNeedsVerify(false);
          void loadLiveTopic();
        }
      });
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      cancelled = true;
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [hasSpaceVerifyBanner, needsVerify, loadLiveTopic]);

  const handleImportAndOpen = async (item: DcardTopicPostPreview) => {
    if (importingRef.current) return;
    const existing = syncedByPostId.get(item.postId);
    if (existing) {
      openLocalCard(existing);
      return;
    }
    const safeUrl = parseDcardPostUrl(item.url)?.canonicalUrl;
    if (!extLinked || !vaultId) {
      if (safeUrl) window.open(safeUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    const seq = ++importSeqRef.current;
    importingRef.current = true;
    setImportingId(item.postId);
    setNeedsVerify(false);
    try {
      const res = await syncDcardPostViaExtension({
        vaultId,
        postId: item.postId,
        forum: item.dcardForum,
        url: safeUrl,
        manual: true,
        includeComments: false,
      });
      if (!mountedRef.current || seq !== importSeqRef.current) return;
      if (!res.ok) {
        if (res.needsVerification) {
          setNeedsVerify(true);
        } else {
          toast(res.error || 'Could not import this Dcard post.');
        }
        return;
      }
      setPendingOpenPostId(item.postId);
      try {
        await engine.sync();
      } catch {
        if (mountedRef.current && seq === importSeqRef.current) {
          setPendingOpenPostId(null);
          toast('Imported post, but could not refresh Space right now.');
        }
        return;
      }
      if (!mountedRef.current || seq !== importSeqRef.current) return;
      toast('Saved post to Space');
      // Bound pending auto-open window so a missed sync can never hijack navigation later.
      window.setTimeout(() => {
        if (mountedRef.current && seq === importSeqRef.current) {
          setPendingOpenPostId((cur) => (cur === item.postId ? null : cur));
        }
      }, 4_000);
    } finally {
      if (seq === importSeqRef.current) {
        importingRef.current = false;
        if (mountedRef.current) setImportingId(null);
      }
    }
  };

  if (!cleanTopic) return null;

  const showInlineVerifyBar = needsVerify && !hasSpaceVerifyBanner;

  return (
    <section className="dcard-topic-feed" aria-label={`More from Dcard #${cleanTopic}`}>
      <div className="dcard-topic-feed__head">
        <span className="dcard-topic-section__label">
          More on Dcard #{cleanTopic}
          {dedupedLiveItems.length > 0 ? ` (${dedupedLiveItems.length})` : ''}
        </span>
        <div className="dcard-topic-feed__actions">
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
        </div>
      </div>

      {showInlineVerifyBar && (
        <div className="dcard-verify-bar" role="status">
          <span>Dcard needs browser verification before loading #{cleanTopic} posts.</span>
          <div className="dcard-verify-bar__actions">
            <a className="btn btn--quiet" href={dcardTopicUrl} target="_blank" rel="noopener noreferrer">
              Open Dcard to verify ↗
            </a>
            <button type="button" className="btn btn--quiet" disabled={loading} onClick={() => void loadLiveTopic()}>
              {loading ? 'Retrying…' : 'Retry'}
            </button>
          </div>
        </div>
      )}

      {loading && dedupedLiveItems.length === 0 ? (
        <p className="prose-note">Fetching #{cleanTopic} posts from Dcard…</p>
      ) : extInstalled === false ? (
        <p className="prose-note">
          Connect the Notes Chrome extension to browse live Dcard #{cleanTopic} posts right inside this feed.
        </p>
      ) : error && dedupedLiveItems.length === 0 ? (
        <p className="prose-note">{error}</p>
      ) : dedupedLiveItems.length > 0 ? (
        <div className="dcard-topic-list">
          {dedupedLiveItems.map((item) => {
            const likeLabel = formatDcardLikeLabel(item.dcardLikeCount);
            const commLabel = formatDcardCountLabel(item.dcardCommentCount);
            const imp = formatDcardImpressionsDisplay(item.dcardImpressions, item.dcardImpressionLabel);
            const age = typeof item.publishedAt === 'number' ? formatRelativeFeedTime(item.publishedAt) : null;
            const busy = importingId === item.postId;
            return (
              <button
                key={item.postId}
                type="button"
                className="dcard-topic-card"
                disabled={busy}
                onClick={() => void handleImportAndOpen(item)}
              >
                <div className="dcard-topic-card__head">
                  <FeedAvatar
                    name={item.author || item.dcardForumName || 'Dcard'}
                    seed={(item.author || item.postId).toLowerCase()}
                    gender={item.dcardAuthorGender}
                    avatarUrl={item.dcardAuthorAvatar}
                    className="feed-comment__avatar"
                  />
                  <span className="dcard-topic-card__author">
                    {item.author || '匿名'}
                    {item.dcardForumName ? ` · ${item.dcardForumName}` : item.dcardForum ? ` · ${item.dcardForum}` : ''}
                  </span>
                  {age && <span className="dcard-topic-card__age">{age.label}</span>}
                </div>
                <div className="dcard-topic-card__title">
                  {busy ? 'Opening in Notes…' : item.title}
                </div>
                {item.text && <p className="dcard-topic-card__excerpt">{item.text}</p>}
                <div className="dcard-topic-card__stats">
                  {likeLabel && (
                    <span className="bubble__feed-stat">
                      <Icon name="heart" size={11} />
                      <span>{likeLabel}</span>
                    </span>
                  )}
                  {commLabel && (
                    <span className="bubble__feed-stat">
                      <Icon name="comment" size={11} />
                      <span>{commLabel}</span>
                    </span>
                  )}
                  {imp && (
                    <span className={`bubble__feed-stat${imp.isViral ? ' dcard-impressions--viral' : ''}`}>
                      <Icon name="eye" size={11} />
                      <span>{imp.compact}</span>
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      ) : !needsVerify ? (
        <p className="prose-note">No additional #{cleanTopic} posts found on Dcard right now.</p>
      ) : hasSpaceVerifyBanner ? (
        <p className="prose-note">Verify Dcard above to load more #{cleanTopic} posts.</p>
      ) : null}
    </section>
  );
}
