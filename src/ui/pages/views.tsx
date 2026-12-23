import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { effectiveExpiresAt, isFeedCardSensitive } from '../../domain/chatSettings';
import { mediaItems } from '../../domain/content';
import { resolveLockedDisplay } from '../../domain/lockedDisplay';
import { relativeDay, toDateKey } from '../../domain/dates';
import { onEveryPage } from '../../domain/library';
import { sortVaults } from '../../domain/locks';
import { photosMatchingPersonQuery } from '../../domain/photoPeople';
import {
  buildSearch,
  cardKindMask,
  KIND_FILE,
  KIND_LINK,
  KIND_PHOTO,
  matchesKindMask,
  recentSearchesKey,
  type SearchHit,
  type SearchKind,
} from '../../domain/search';
import type { Vault } from '../../domain/types';
import { useCards, useToday } from '../../state/CardsContext';
import { useFeature } from '../../state/features';
import { trackEvent } from '../../state/telemetry';
import { CardRow, Empty, HighlightText, Page } from '../components';
import { matchCommands, usePaletteCommands } from '../CommandPalette';
import { BUILTIN_ALL } from '../../domain/chatFolders';
import { pickFolder, useFolderScope } from '../folderScope';
import { Icon, type IconName } from '../Icon';
import { ARCHIVE_PATH, FILES_PATH, journalPath, LINKS_PATH, MAP_PATH, photosPath, spacePath } from '../paths';
import { usePhotoPeople, useUnlockedVaultIds } from '../photoPeople';
import { usePhotoVision, useSemanticPhotoMatches } from '../photoVision';

/** How many results the search page draws at first, and adds with each Show more: a word's first letters can find thousands. */
const SHOWN = 100;
const MAX_RECENT = 6;

const KIND_LABEL: Record<SearchKind, string> = { all: 'All', note: 'Notes', todo: 'Todos', photo: 'Photos', link: 'Links', file: 'Files', tag: 'Tags' };
const KIND_TABS = (['all', 'note', 'todo', 'photo', 'link', 'file', 'tag'] as const).map((id) => ({ id, label: KIND_LABEL[id] }));

const QUICK_VIEWS: readonly { to: string; icon: IconName; label: string }[] = [
  { to: journalPath({ status: 'today' }), icon: 'today', label: 'Today' },
  { to: journalPath({ status: 'upcoming' }), icon: 'upcoming', label: 'Upcoming' },
  { to: '/calendar', icon: 'calendar', label: 'Calendar' },
  { to: '/timeline', icon: 'timeline', label: 'Timeline' },
  { to: photosPath({}), icon: 'image', label: 'Photos' },
  { to: LINKS_PATH, icon: 'link', label: 'Links' },
  { to: FILES_PATH, icon: 'file', label: 'Files' },
  { to: MAP_PATH, icon: 'map', label: 'Map' },
  { to: ARCHIVE_PATH, icon: 'archive', label: 'Archive' },
  { to: journalPath({ template: true }), icon: 'template', label: 'Templates' },
];

function loadRecent(accountId: string): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(recentSearchesKey(accountId)) ?? '[]');
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

function saveRecent(accountId: string, list: string[]) {
  try {
    localStorage.setItem(recentSearchesKey(accountId), JSON.stringify(list.slice(0, MAX_RECENT)));
  } catch {
    // Ignore storage quota errors.
  }
}

export function SearchPage() {
  const { index, vaults, locked, sharedInto, accountId } = useCards();
  const today = useToday();
  const planningOn = useFeature('planning');
  const templatesOn = useFeature('templates');
  const vision = usePhotoVision();
  const peopleData = usePhotoPeople();
  const unlockedVaults = useUnlockedVaultIds();
  const [params, setParams] = useSearchParams();
  const query = params.get('q') ?? '';
  const trimmed = query.trim();
  const [kind, setKind] = useState<SearchKind>('all');
  const [includeArchived, setIncludeArchived] = useState(false);
  const [recent, setRecent] = useState<string[]>(() => loadRecent(accountId));

  useEffect(() => {
    setRecent(loadRecent(accountId));
  }, [accountId]);

  useEffect(() => {
    if (!trimmed) setKind('all');
  }, [trimmed]);

  useEffect(() => {
    if (trimmed.length < 2) return;
    const t = setTimeout(() => {
      trackEvent('search_used');
      setRecent((prev) => {
        const next = [trimmed, ...prev.filter((x) => x.toLowerCase() !== trimmed.toLowerCase())].slice(0, MAX_RECENT);
        saveRecent(accountId, next);
        return next;
      });
    }, 900);
    return () => clearTimeout(t);
  }, [trimmed, accountId]);

  const engine = useMemo(() => buildSearch(index, vision), [index, vision]);
  const allCommands = usePaletteCommands({ enabled: !!trimmed });
  const matchedCommands = useMemo(() => {
    if (!trimmed) return [];
    // Spaces have their own section above, and we're already on /search.
    const candidates = allCommands.filter((c) => c.id !== 'go-search' && !c.id.startsWith('vault-'));
    return matchCommands(candidates, trimmed).slice(0, 6);
  }, [allCommands, trimmed]);
  const semanticHits = useSemanticPhotoMatches(query);
  const personHits = useMemo(() => (trimmed ? photosMatchingPersonQuery(peopleData, unlockedVaults, query) : new Set<string>()), [peopleData, unlockedVaults, query, trimmed]);
  // Kept to the folder picked above the list of spaces, as the other views across spaces are.
  const scope = useFolderScope();

  const vaultById = useMemo(() => new Map(vaults.map((v) => [v.id, v])), [vaults]);
  const visibleSpaces = useMemo(() => {
    const allowed = scope ? new Set(scope.ids) : null;
    return sortVaults(vaults).filter((v) => !(v.hidden && locked.has(v.id)) && (!allowed || allowed.has(v.id)));
  }, [vaults, locked, scope]);
  const matchedSpaces = useMemo(() => {
    if (!trimmed) return [];
    const q = trimmed.toLowerCase();
    return visibleSpaces.filter((v) => resolveLockedDisplay(v, locked.has(v.id)).name.toLowerCase().includes(q)).slice(0, 5);
  }, [visibleSpaces, trimmed, locked]);

  const vaultChats = useMemo(() => new Map(vaults.map((v) => [v.id, v.chat])), [vaults]);

  const rawHits = useMemo(() => {
    if (!trimmed) return [];
    const now = Date.now();
    const isHiddenEphemeral = (c: (typeof index.live)[number]) => {
      if (c.type === 'tag') return false;
      if (c.viewOnce) return true;
      const chat = vaultChats.get(c.vaultId);
      if (isFeedCardSensitive(c.feed, chat?.feed)) return true;
      const exp = effectiveExpiresAt(c, chat);
      return exp !== null && exp <= now;
    };
    const exact = engine.search(query, { vaultChats, now });
    const seen = new Set(exact.map((h) => h.card.id));
    const merged: SearchHit[] = [...exact];
    if (personHits.size) {
      for (const card of index.live) {
        if (card.type === 'tag' || seen.has(card.id) || isHiddenEphemeral(card)) continue;
        const matched = onEveryPage(card, mediaItems).some((m) => personHits.has(m.id));
        if (matched) {
          seen.add(card.id);
          merged.push({ card, snippet: `Person in photo: ${trimmed}` });
        }
      }
    }
    if (semanticHits.size) {
      const scored: { hit: SearchHit; score: number }[] = [];
      for (const card of index.live) {
        if (card.type === 'tag' || seen.has(card.id) || isHiddenEphemeral(card)) continue;
        let best = 0;
        let bestId = '';
        for (const m of onEveryPage(card, mediaItems)) {
          const s = semanticHits.get(m.id) ?? 0;
          if (s > best) {
            best = s;
            bestId = m.id;
          }
        }
        if (best > 0) {
          seen.add(card.id);
          const v = vision.get(bestId);
          scored.push({ score: best, hit: { card, snippet: v?.summary ? `Similar photo: ${v.summary}` : 'Similar photo' } });
        }
      }
      scored.sort((a, b) => b.score - a.score);
      for (const s of scored) merged.push(s.hit);
    }
    if (!scope) return merged;
    const within = new Set(scope.ids);
    return merged.filter((h) => within.has(h.card.vaultId) || !!sharedInto.get(h.card.id)?.some((v) => within.has(v)));
  }, [engine, query, trimmed, personHits, semanticHits, index.live, vision, scope, sharedInto, vaultChats]);

  const allHits = useMemo(
    () => (includeArchived ? rawHits : rawHits.filter((h) => h.card.type === 'tag' || !h.card.archived)),
    [rawHits, includeArchived],
  );

  const { taggedHits, counts } = useMemo(() => {
    const counts: Record<SearchKind, number> = { all: allHits.length, note: 0, todo: 0, photo: 0, link: 0, file: 0, tag: 0 };
    const taggedHits = allHits.map((hit) => {
      const mask = cardKindMask(hit.card);
      if (hit.card.type === 'note') counts.note++;
      else if (hit.card.type === 'todo') counts.todo++;
      else if (hit.card.type === 'tag') counts.tag++;
      if (mask & KIND_PHOTO) counts.photo++;
      if (mask & KIND_LINK) counts.link++;
      if (mask & KIND_FILE) counts.file++;
      return { hit, mask };
    });
    return { taggedHits, counts };
  }, [allHits]);

  const hits = useMemo(
    () => (kind === 'all' ? allHits : taggedHits.filter(({ hit, mask }) => matchesKindMask(hit.card, mask, kind)).map(({ hit }) => hit)),
    [allHits, taggedHits, kind],
  );

  const [more, setMore] = useState({ query, shown: SHOWN });
  const shown = more.query === query ? more.shown : SHOWN;
  const pinnedTags = useMemo(() => index.tags.filter((t) => t.pinned).slice(0, 8), [index.tags]);
  const setQuery = (next: string) => setParams(next ? { q: next } : {}, { replace: true });
  const showingSpaces = matchedSpaces.length > 0 && kind === 'all';
  const showingCommands = matchedCommands.length > 0 && kind === 'all';
  const spacePills = (list: Vault[]) => (
    <div className="search-pills">
      {list.map((v) => {
        const isLocked = locked.has(v.id);
        const display = resolveLockedDisplay(v, isLocked);
        return (
          <Link
            key={v.id}
            className="chip search-pill-link"
            to={isLocked ? journalPath({ vaultId: v.id }) : spacePath(v, 'written')}
          >
            <Icon name={isLocked && display.showLockIcon ? 'lock' : 'notes'} size={14} />
            {display.name}
          </Link>
        );
      })}
    </div>
  );

  return (
    <Page title="Search" viewOnly={false}>
      <div className="search-box">
        <Icon name="search" size={18} />
        <input
          className="search-box__input"
          type="search"
          autoFocus
          value={query}
          placeholder="Search notes, todos, photos, links, files and spaces"
          aria-label="Search"
          enterKeyHint="search"
          onChange={(e) => setQuery(e.target.value)}
        />
        {query && (
          <button type="button" className="icon-btn search-box__clear" aria-label="Clear search" onClick={() => setQuery('')}>
            <Icon name="close" size={16} />
          </button>
        )}
      </div>

      {trimmed && (
        <div className="search-filters" role="group" aria-label="Filter search results">
          {KIND_TABS.map((tab) => {
            const n = counts[tab.id];
            if (tab.id !== 'all' && n === 0 && kind !== tab.id) return null;
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={kind === tab.id}
                className={`chip filter-chip filter-chip--toggle${kind === tab.id ? ' is-set' : ''}`}
                onClick={() => setKind(tab.id)}
              >
                {tab.label}
                {n > 0 && <span className="search-filters__count">{n}</span>}
              </button>
            );
          })}
          <button
            type="button"
            className={`chip filter-chip filter-chip--toggle${includeArchived ? ' is-set' : ''}`}
            aria-pressed={includeArchived}
            onClick={() => setIncludeArchived((v) => !v)}
          >
            Archived
          </button>
        </div>
      )}

      {scope && (
        <p className="prose-note search-scope">
          In {scope.folder.label} only.{' '}
          <button type="button" className="link-btn" onClick={() => pickFolder(BUILTIN_ALL)}>
            Search every space
          </button>
        </p>
      )}

      {!trimmed && (
        <div className="search-discover">
          {recent.length > 0 && (
            <div className="search-discover__group">
              <div className="setting-value-row">
                <h2 className="search-discover__title">Recent searches</h2>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => {
                    setRecent([]);
                    saveRecent(accountId, []);
                  }}
                >
                  Clear
                </button>
              </div>
              <div className="search-pills">
                {recent.map((q) => (
                  <button key={q} type="button" className="chip search-pill-link" onClick={() => setQuery(q)}>
                    <Icon name="history" size={14} />
                    {q}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="search-discover__group">
            <h2 className="search-discover__title">Jump to</h2>
            <div className="search-pills">
              {QUICK_VIEWS.filter((v) => {
                if ((v.to === '/calendar' || v.to === '/timeline') && !planningOn) return false;
                if (v.label === 'Templates' && !templatesOn) return false;
                return true;
              }).map((v) => (
                <Link key={v.to} className="chip search-pill-link" to={v.to}>
                  <Icon name={v.icon} size={14} />
                  {v.label}
                </Link>
              ))}
            </div>
          </div>

          {pinnedTags.length > 0 && (
            <div className="search-discover__group">
              <h2 className="search-discover__title">Pinned tags</h2>
              <div className="search-pills">
                {pinnedTags.map((t) => (
                  <Link key={t.id} className="chip search-pill-link" to={journalPath({ tagId: t.id })}>
                    <Icon name="tag" size={14} />
                    {t.title}
                  </Link>
                ))}
              </div>
            </div>
          )}

          {visibleSpaces.length > 0 && (
            <div className="search-discover__group">
              <h2 className="search-discover__title">Spaces</h2>
              {spacePills(visibleSpaces.slice(0, 10))}
            </div>
          )}
        </div>
      )}

      {trimmed && showingSpaces && (
        <div className="search-spaces">
          <h2 className="search-discover__title">Spaces</h2>
          {spacePills(matchedSpaces)}
        </div>
      )}

      {trimmed && showingCommands && (
        <div className="search-section">
          <h2 className="search-discover__title">Commands</h2>
          <div className="list search-results search-commands">
            {matchedCommands.map((cmd) => (
              <button key={cmd.id} type="button" className="row row--link search-command-row" onClick={cmd.run}>
                <span className="row__icon">
                  <Icon name={cmd.icon ?? 'search'} size={18} />
                </span>
                <span className="row__body">
                  <span className="row__head">
                    <span className="row__title">
                      <HighlightText text={cmd.label} query={trimmed} />
                    </span>
                    <span className="row__meta">{cmd.group}</span>
                  </span>
                </span>
                <span className="row__chevron" aria-hidden="true">
                  <Icon name="right" size={16} />
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {trimmed && !hits.length && !showingSpaces && !showingCommands && (
        <Empty>
          No results for “{trimmed}”
          {kind !== 'all' ? ` in ${KIND_LABEL[kind].toLowerCase()}` : ''}.
        </Empty>
      )}

      {hits.length > 0 && (
        <div className="search-section">
          {(showingCommands || showingSpaces) && <h2 className="search-discover__title">Entries</h2>}
          <div className="list search-results">
            {hits.slice(0, shown).map((h) => {
              const spaceName = vaultById.get(h.card.vaultId)?.name;
              const dateStr = relativeDay(toDateKey(new Date(h.card.createdAt)), today);
              const meta = [spaceName, h.card.type !== 'tag' && h.card.archived ? 'Archived' : null, dateStr].filter(Boolean).join(' · ');
              return <CardRow key={h.card.id} card={h.card} detail={h.snippet} meta={meta} highlight={trimmed} />;
            })}
          </div>
        </div>
      )}

      {hits.length > shown && (
        <button type="button" className="btn btn--quiet stream__more" onClick={() => setMore({ query, shown: shown + SHOWN })}>
          Show more results ({hits.length - shown} left)
        </button>
      )}
    </Page>
  );
}
