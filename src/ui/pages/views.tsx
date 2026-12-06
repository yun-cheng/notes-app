import { useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { mediaItems } from '../../domain/content';
import { onEveryPage } from '../../domain/library';
import { photosMatchingPersonQuery } from '../../domain/photoPeople';
import { buildSearch, type SearchHit } from '../../domain/search';
import { useCards } from '../../state/CardsContext';
import { CardRow, Empty, Page } from '../components';
import { BUILTIN_ALL } from '../../domain/chatFolders';
import { pickFolder, useFolderScope } from '../folderScope';
import { usePhotoPeople, useUnlockedVaultIds } from '../photoPeople';
import { usePhotoVision, useSemanticPhotoMatches } from '../photoVision';

/** How many results the search page draws at first, and adds with each Show more: a word's first letters can find thousands. */
const SHOWN = 100;

export function SearchPage() {
  const { index, sharedInto } = useCards();
  const vision = usePhotoVision();
  const peopleData = usePhotoPeople();
  const unlockedVaults = useUnlockedVaultIds();
  const [params, setParams] = useSearchParams();
  const query = params.get('q') ?? '';
  const engine = useMemo(() => buildSearch(index, vision), [index, vision]);
  const semanticHits = useSemanticPhotoMatches(query);
  const personHits = useMemo(() => (query.trim() ? photosMatchingPersonQuery(peopleData, unlockedVaults, query) : new Set<string>()), [peopleData, unlockedVaults, query]);
  // Kept to the folder picked above the list of spaces, as the other views across spaces are.
  const scope = useFolderScope();
  const hits = useMemo(() => {
    const exact = engine.search(query);
    const seen = new Set(exact.map((h) => h.card.id));
    const merged: SearchHit[] = [...exact];
    if (personHits.size) {
      for (const card of index.live) {
        if (card.type === 'tag' || seen.has(card.id)) continue;
        const matched = onEveryPage(card, mediaItems).some((m) => personHits.has(m.id));
        if (matched) {
          seen.add(card.id);
          merged.push({ card, snippet: `Person in photo: ${query.trim()}` });
        }
      }
    }
    if (semanticHits.size) {
      const scored: { hit: SearchHit; score: number }[] = [];
      for (const card of index.live) {
        if (card.type === 'tag' || seen.has(card.id)) continue;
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
  }, [engine, query, personHits, semanticHits, index.live, vision, scope, sharedInto]);
  const [more, setMore] = useState({ query, shown: SHOWN });
  const shown = more.query === query ? more.shown : SHOWN;
  return (
    <Page title="Search">
      <input
        className="search-input"
        type="search"
        autoFocus
        value={query}
        placeholder="Search notes, photos, todos and tags"
        aria-label="Search"
        enterKeyHint="search"
        onChange={(e) => setParams(e.target.value ? { q: e.target.value } : {}, { replace: true })}
      />
      {scope && (
        <p className="prose-note search-scope">
          In {scope.folder.label} only.{' '}
          <button type="button" className="link-btn" onClick={() => pickFolder(BUILTIN_ALL)}>
            Search every space
          </button>
        </p>
      )}
      {query.trim() && !hits.length && <Empty>No results for “{query.trim()}”.</Empty>}
      {hits.length > 0 && (
        <div className="list">
          {hits.slice(0, shown).map((h) => (
            <CardRow key={h.card.id} card={h.card} detail={h.snippet} />
          ))}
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
