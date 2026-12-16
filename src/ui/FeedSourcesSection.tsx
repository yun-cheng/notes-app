import { useEffect, useState, type FormEvent } from 'react';
import { isVaultAdmin } from '../domain/chatSettings';
import { detectFeedPlatform, FEED_PLATFORMS, feedPlatformLabel } from '../domain/feedParser';
import type { FeedPlatform, Vault } from '../domain/types';
import { useServices } from '../state/CardsContext';
import {
  createSpaceFeed,
  deleteSpaceFeed,
  listSpaceFeeds,
  syncSpaceFeedNow,
  updateSpaceFeed,
  type SpaceFeedItem,
} from '../sync/http';
import { Section } from './components';
import { Icon } from './Icon';
import { useToast } from './Toast';

const INTERVAL_OPTIONS = [
  { minutes: 15, label: 'Every 15 min' },
  { minutes: 30, label: 'Every 30 min' },
  { minutes: 60, label: 'Every hour' },
  { minutes: 360, label: 'Every 6 hours' },
] as const;

function formatRelativePoll(at: number | null): string {
  if (!at) return 'Not synced yet';
  const diff = Math.max(0, Date.now() - at);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function FeedSourcesSection({ vault }: { vault: Vault }) {
  const { engine } = useServices();
  const toast = useToast();
  const admin = isVaultAdmin(vault.role);
  const [feeds, setFeeds] = useState<SpaceFeedItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState<'rss' | 'push'>('rss');
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [platform, setPlatform] = useState<FeedPlatform>('instagram');
  const [platformTouched, setPlatformTouched] = useState(false);
  const [intervalMinutes, setIntervalMinutes] = useState(30);
  const [submitting, setSubmitting] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [revealedToken, setRevealedToken] = useState<{ feedId: string; title: string; token: string; pushUrl: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!admin || vault.encryption) {
      setLoading(false);
      return;
    }
    let live = true;
    setLoading(true);
    void listSpaceFeeds(vault.id)
      .then((list) => {
        if (live) setFeeds(list);
      })
      .catch(() => {
        if (live) setFeeds([]);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [admin, vault.id, vault.encryption]);

  if (!admin) return null;

  if (vault.encryption) {
    return (
      <Section title="Feed sources">
        <p className="prose-note">
          Feed sources aren’t available on end-to-end encrypted spaces because feeds sync on the server. Create a regular
          space (for example “Instagram” or “News”) to follow RSS, RSSHub, or social bridges.
        </p>
      </Section>
    );
  }

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (mode === 'rss' && !url.trim()) {
      setError('Paste an RSS, Atom, JSON Feed, or RSSHub URL.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await createSpaceFeed(vault.id, {
        kind: mode,
        ...(mode === 'rss' ? { url: url.trim(), intervalMinutes } : {}),
        ...(title.trim() ? { title: title.trim() } : {}),
        platform,
      });
      setFeeds((cur) => [res.feed, ...cur]);
      setUrl('');
      setTitle('');
      setPlatformTouched(false);
      if (mode === 'push' && res.token && res.pushUrl) {
        setRevealedToken({ feedId: res.feed.id, title: res.feed.title, token: res.token, pushUrl: res.pushUrl });
        toast('Push bridge created — copy your token now');
      } else {
        const count = res.imported ?? 0;
        if (count > 0) void engine.sync();
        if (res.feed.lastError) {
          toast(`Feed added, but first sync failed: ${res.feed.lastError}`);
        } else {
          toast(count > 0 ? `Feed added · imported ${count} ${count === 1 ? 'post' : 'posts'}` : 'Feed added');
        }
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add feed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSync = async (feed: SpaceFeedItem) => {
    setSyncingId(feed.id);
    try {
      const res = await syncSpaceFeedNow(vault.id, feed.id);
      setFeeds((cur) => cur.map((f) => (f.id === feed.id ? res.feed : f)));
      if (res.imported > 0) void engine.sync();
      if (res.feed.lastError) {
        toast(`Sync error: ${res.feed.lastError}`);
      } else {
        toast(res.imported > 0 ? `Imported ${res.imported} new ${res.imported === 1 ? 'post' : 'posts'}` : 'Already up to date');
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not sync feed.');
    } finally {
      setSyncingId(null);
    }
  };

  const handleTogglePause = async (feed: SpaceFeedItem) => {
    try {
      const res = await updateSpaceFeed(vault.id, feed.id, { paused: !feed.paused });
      setFeeds((cur) => cur.map((f) => (f.id === feed.id ? res.feed : f)));
      toast(res.feed.paused ? 'Feed paused' : 'Feed resumed');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not update feed.');
    }
  };

  const handleRotate = async (feed: SpaceFeedItem) => {
    try {
      const res = await updateSpaceFeed(vault.id, feed.id, { rotateToken: true });
      setFeeds((cur) => cur.map((f) => (f.id === feed.id ? res.feed : f)));
      if (res.token && res.pushUrl) {
        setRevealedToken({ feedId: res.feed.id, title: res.feed.title, token: res.token, pushUrl: res.pushUrl });
        toast('New bridge token generated');
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not rotate token.');
    }
  };

  const handleRemove = async (feed: SpaceFeedItem) => {
    try {
      await deleteSpaceFeed(vault.id, feed.id);
      setFeeds((cur) => cur.filter((f) => f.id !== feed.id));
      if (revealedToken?.feedId === feed.id) setRevealedToken(null);
      toast('Feed removed');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not remove feed.');
    }
  };

  const copyText = (value: string, label: string) => {
    void navigator.clipboard?.writeText(value).then(
      () => toast(`${label} copied`),
      () => toast('Could not copy to clipboard'),
    );
  };

  const curlSnippet = revealedToken
    ? `curl -X POST "${revealedToken.pushUrl}" \\\n  -H "Authorization: Bearer ${revealedToken.token}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"items":[{"externalId":"demo-1","author":"@natgeo","text":"Hello from my social feed!","url":"https://instagram.com/p/demo"}]}'`
    : '';

  return (
    <Section title="Feed sources">
      <p className="prose-note">
        Pull posts into this space from RSS / Atom / JSON feeds (including self-hosted <strong>RSSHub</strong> or{' '}
        <strong>RSS-Bridge</strong> routes for Instagram, Threads, X, Facebook, YouTube, Reddit, and Bluesky), or create
        a <strong>Push bridge</strong> token for scripts like <code>instagrapi</code> or <code>twikit</code>.
      </p>

      <div className="feed-cfg__tabs" role="tablist" aria-label="Feed source type">
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'rss'}
          className={`feed-cfg__tab${mode === 'rss' ? ' is-active' : ''}`}
          onClick={() => {
            setMode('rss');
            setError(null);
          }}
        >
          RSS / RSSHub URL
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === 'push'}
          className={`feed-cfg__tab${mode === 'push' ? ' is-active' : ''}`}
          onClick={() => {
            setMode('push');
            setError(null);
          }}
        >
          Push bridge token
        </button>
      </div>

      <form className="feed-cfg__form" onSubmit={(e) => void handleAdd(e)}>
        {mode === 'rss' && (
          <input
            type="url"
            className="text-input"
            aria-label="Feed URL"
            placeholder="https://your-rsshub.example/instagram/user/natgeo?format=json"
            value={url}
            disabled={submitting}
            onChange={(e) => {
              const next = e.target.value;
              setUrl(next);
              if (!platformTouched && next.trim()) {
                setPlatform(detectFeedPlatform(next, title));
              }
            }}
          />
        )}
        <div className="feed-cfg__row">
          <input
            type="text"
            className="text-input"
            aria-label="Feed label"
            placeholder={mode === 'rss' ? 'Label (optional, e.g. @natgeo)' : 'Bridge name (e.g. My IG Home Feed)'}
            value={title}
            maxLength={120}
            disabled={submitting}
            onChange={(e) => setTitle(e.target.value)}
          />
          <select
            aria-label="Platform"
            value={platform}
            disabled={submitting}
            onChange={(e) => {
              setPlatform(e.target.value as FeedPlatform);
              setPlatformTouched(true);
            }}
          >
            {FEED_PLATFORMS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          {mode === 'rss' && (
            <select
              aria-label="Poll interval"
              value={intervalMinutes}
              disabled={submitting}
              onChange={(e) => setIntervalMinutes(Number(e.target.value))}
            >
              {INTERVAL_OPTIONS.map((opt) => (
                <option key={opt.minutes} value={opt.minutes}>
                  {opt.label}
                </option>
              ))}
            </select>
          )}
          <button type="submit" className="btn btn--primary" disabled={submitting}>
            {submitting ? 'Adding…' : mode === 'rss' ? 'Add & sync' : 'Create bridge'}
          </button>
        </div>
        {error && <p className="feed-cfg__error">{error}</p>}
      </form>

      {revealedToken && (
        <div className="feed-cfg__token" role="region" aria-label="Bridge token">
          <div className="feed-cfg__token-head">
            <strong>{revealedToken.title} — save this token now (shown once)</strong>
            <button type="button" className="btn btn--quiet" onClick={() => setRevealedToken(null)}>
              Done
            </button>
          </div>
          <div className="feed-cfg__token-line">
            <code>{revealedToken.token}</code>
            <button type="button" className="btn" onClick={() => copyText(revealedToken.token, 'Token')}>
              Copy token
            </button>
          </div>
          <div className="feed-cfg__token-line">
            <code>{revealedToken.pushUrl}</code>
            <button type="button" className="btn" onClick={() => copyText(revealedToken.pushUrl, 'Push URL')}>
              Copy URL
            </button>
          </div>
          <details className="feed-cfg__curl">
            <summary>Example curl request</summary>
            <pre>{curlSnippet}</pre>
            <button type="button" className="btn" onClick={() => copyText(curlSnippet, 'curl snippet')}>
              Copy curl
            </button>
          </details>
        </div>
      )}

      {loading ? (
        <p className="prose-note">Loading feeds…</p>
      ) : feeds.length === 0 ? (
        <p className="prose-note">No feeds connected to this space yet.</p>
      ) : (
        <ul className="feed-cfg__list">
          {feeds.map((feed) => (
            <li key={feed.id} className="feed-cfg__item">
              <div className="feed-cfg__item-main">
                <div className="feed-cfg__item-top">
                  <span className={`bubble__feed-badge bubble__feed-badge--${feed.platform}`}>
                    {feedPlatformLabel(feed.platform)}
                  </span>
                  <strong className="feed-cfg__item-title">{feed.title}</strong>
                  {feed.paused && <span className="feed-cfg__pill">Paused</span>}
                </div>
                {feed.url && <div className="feed-cfg__item-url">{feed.url}</div>}
                <div className="feed-cfg__item-meta">
                  <span>{feed.kind === 'push' ? 'Push bridge' : `Every ${feed.intervalMinutes}m`}</span>
                  <span>·</span>
                  <span>{formatRelativePoll(feed.lastPolledAt)}</span>
                  <span>·</span>
                  <span>{feed.lastItemCount} imported</span>
                </div>
                {feed.lastError && <div className="feed-cfg__error">{feed.lastError}</div>}
              </div>
              <div className="feed-cfg__item-actions">
                {feed.kind === 'rss' ? (
                  <button
                    type="button"
                    className="btn"
                    disabled={syncingId === feed.id}
                    onClick={() => void handleSync(feed)}
                  >
                    <Icon name="sync" size={14} />
                    <span>{syncingId === feed.id ? 'Syncing…' : 'Sync'}</span>
                  </button>
                ) : (
                  <button type="button" className="btn" onClick={() => void handleRotate(feed)}>
                    Rotate token
                  </button>
                )}
                <button type="button" className="btn btn--quiet" onClick={() => void handleTogglePause(feed)}>
                  {feed.paused ? 'Resume' : 'Pause'}
                </button>
                <button type="button" className="btn btn--quiet" onClick={() => void handleRemove(feed)}>
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
