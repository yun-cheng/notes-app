import { useEffect, useRef, useState } from 'react';
import { fetchTrendingGifs, searchGifs } from '../sync/http';
import type { GifItem } from '../sync/protocol';
import { Icon } from './Icon';

/**
 * GIFs tab inside the unified Emoji | Stickers | GIFs composer tray.
 * Loads trending GIFs on open, debounces search queries against `/api/gifs/search`, supports pagination,
 * and falls back cleanly when no GIF provider key is configured on the server (including sending a pasted GIF URL).
 */
export function GifPickerPane({
  busy,
  onSendGif,
}: {
  busy: boolean;
  onSendGif: (gif: GifItem) => Promise<boolean>;
}) {
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<GifItem[]>([]);
  const [nextPos, setNextPos] = useState<string | null>(null);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [provider, setProvider] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [customUrl, setCustomUrl] = useState('');
  const reqId = useRef(0);

  useEffect(() => {
    const id = ++reqId.current;
    const q = query.trim();
    const delay = q ? 280 : 0;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError(null);
      const req = q ? searchGifs(q, undefined, 24) : fetchTrendingGifs(undefined, 24);
      req
        .then((res) => {
          if (reqId.current !== id) return;
          setConfigured(res.configured);
          setProvider(res.provider);
          setItems(res.items);
          setNextPos(res.next);
        })
        .catch((err) => {
          if (reqId.current !== id) return;
          setError(err instanceof Error ? err.message : 'Could not load GIFs.');
        })
        .finally(() => {
          if (reqId.current === id) setLoading(false);
        });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [query]);

  const loadMore = async () => {
    if (!nextPos || loadingMore) return;
    const id = reqId.current;
    setLoadingMore(true);
    try {
      const q = query.trim();
      const res = q ? await searchGifs(q, nextPos, 24) : await fetchTrendingGifs(nextPos, 24);
      if (reqId.current !== id) return;
      setItems((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...res.items.filter((x) => !seen.has(x.id))];
      });
      setNextPos(res.next);
    } catch {
      // Keep already-loaded items visible.
    } finally {
      if (reqId.current === id) setLoadingMore(false);
    }
  };

  const sendDirectUrl = () => {
    const clean = customUrl.trim();
    if (!/^https:\/\//i.test(clean)) return;
    const mime = /\.mp4(?:$|\?)/i.test(clean) ? 'video/mp4' : /\.webp(?:$|\?)/i.test(clean) ? 'image/webp' : 'image/gif';
    void onSendGif({
      id: `url:${clean}`,
      title: 'GIF',
      previewUrl: clean,
      url: clean,
      mime,
      width: 320,
      height: 240,
    }).then((ok) => {
      if (ok) setCustomUrl('');
    });
  };

  return (
    <>
      <div className="sticker-picker__bar">
        <div className="sticker-picker__search-pill">
          <Icon name="search" size={15} />
          <input
            type="search"
            className="sticker-picker__search-field"
            placeholder="Search GIFs…"
            aria-label="Search GIFs"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="sticker-picker__search-close"
              aria-label="Clear GIF search"
              onClick={() => setQuery('')}
            >
              <Icon name="close" size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="sticker-picker__body gif-picker__body">
        {loading ? (
          <div className="sticker-picker__empty">
            <p>Loading GIFs…</p>
          </div>
        ) : error ? (
          <div className="sticker-picker__empty">
            <p>{error}</p>
          </div>
        ) : configured === false ? (
          <div className="sticker-picker__empty gif-picker__setup">
            <p>GIF search isn’t configured on this server yet.</p>
            <p className="sticker-picker__hint">Set `TENOR_API_KEY`, `KLIPY_API_KEY`, or `GIPHY_API_KEY` on the server — or send any HTTPS GIF URL below.</p>
            <div className="gif-picker__url-row">
              <input
                type="url"
                className="text-input"
                placeholder="https://…/funny.gif"
                aria-label="GIF URL"
                value={customUrl}
                onChange={(e) => setCustomUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    sendDirectUrl();
                  }
                }}
              />
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || !/^https:\/\//i.test(customUrl.trim())}
                onClick={sendDirectUrl}
              >
                Send
              </button>
            </div>
          </div>
        ) : items.length === 0 ? (
          <div className="sticker-picker__empty">
            <p>{query.trim() ? `No GIFs match “${query.trim()}”.` : 'No trending GIFs right now.'}</p>
          </div>
        ) : (
          <>
            <div className="gif-picker__grid">
              {items.map((gif) => (
                <button
                  key={gif.id}
                  type="button"
                  className="gif-picker__tile"
                  disabled={busy}
                  title={gif.title}
                  aria-label={`Send GIF: ${gif.title}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => void onSendGif(gif)}
                >
                  <img
                    src={gif.previewUrl}
                    alt={gif.title}
                    loading="lazy"
                    decoding="async"
                    style={{ aspectRatio: `${gif.width} / ${gif.height}` }}
                  />
                </button>
              ))}
            </div>
            {nextPos && (
              <div className="gif-picker__more">
                <button type="button" className="btn btn--quiet" disabled={loadingMore} onClick={() => void loadMore()}>
                  {loadingMore ? 'Loading…' : 'Load more'}
                </button>
              </div>
            )}
            {provider && <div className="gif-picker__credit">Powered by {provider === 'tenor' ? 'Tenor' : provider === 'klipy' ? 'Klipy' : 'GIPHY'}</div>}
          </>
        )}
      </div>
    </>
  );
}
