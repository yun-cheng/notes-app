import 'fake-indexeddb/auto';
import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { buildIndex, cardText, getIndexDelta, updateIndex } from './cardIndex';
import { buildSearch, cardKindMask, KIND_LINK, KIND_PHOTO } from './search';
import { base, doc, link, note, p, tag, text } from './testFixtures';
import { EMPTY_DOC, type Card, type CardRecord, type NoteCard, type TodoCard } from './types';
import { DexieStore } from '../storage/dexieStore';

const TOPICS = [
  'architecture',
  'performance',
  'groceries',
  'travel',
  'kyoto',
  'quarterly',
  'budget',
  'recipes',
  'reading',
  'workout',
  'gardening',
  'photos',
];

function buildSyntheticVault(total = 2000): { cards: Card[]; locked: Set<string> } {
  const cards: Card[] = [];
  const locked = new Set(['v-locked']);
  const tagCount = 20;
  for (let i = 0; i < tagCount; i++) {
    cards.push(tag(`tag-${String(i).padStart(2, '0')}`, `Tag${i} ${TOPICS[i % TOPICS.length]}`, i < 5));
  }

  for (let i = tagCount; i < total; i++) {
    const id = `c-${String(i).padStart(4, '0')}`;
    const createdAt = 1_700_000_000_000 + i * 60_000;
    const updatedAt = createdAt + (i % 7) * 1000;
    const topicA = TOPICS[i % TOPICS.length];
    const topicB = TOPICS[(i * 5 + 3) % TOPICS.length];
    const tagIds = i % 3 === 0 ? [`tag-${String(i % tagCount).padStart(2, '0')}`] : [];
    const inLocked = i % 25 === 0;
    const vaultId = inLocked ? 'v-locked' : i % 4 === 0 ? 'v-shared' : 'v-main';
    const deleted = !inLocked && i % 40 === 0;
    const archived = !inLocked && !deleted && i % 30 === 0;

    if (i % 5 === 0) {
      const todo: TodoCard = {
        ...base,
        id,
        vaultId,
        type: 'todo',
        title: `Todo ${i} ${topicA}`,
        content: doc(p(text(`Follow up on ${topicA} and ${topicB} milestone ${i}`))),
        tags: tagIds,
        status: i % 10 === 0 ? 'done' : 'open',
        due: i % 2 === 0 ? '2026-12-20' : null,
        completedAt: i % 10 === 0 ? updatedAt : null,
        createdAt,
        updatedAt,
        deleted,
        archived,
      };
      cards.push(todo);
    } else {
      const hasLink = !inLocked && i > tagCount + 5 && i % 20 === 0;
      const hasPhoto = i % 17 === 0;
      const hasUrl = i % 19 === 0;
      const bodyNodes = [
        p(
          text(`Journal entry ${i} covering ${topicA} with details about ${topicB}${hasUrl ? ' https://example.com/notes/' + i : ''}`),
          ...(hasLink ? [text(' see '), link(`c-${String(i - 3).padStart(4, '0')}`, 'linked note')] : []),
        ),
        ...(hasPhoto ? [{ type: 'photo', attrs: { id: `photo-${i}` } }] : []),
      ];
      const n: NoteCard = {
        ...note(id, `Entry ${i} ${topicA}`, {
          vaultId,
          tags: tagIds,
          createdAt,
          updatedAt,
          deleted,
          archived,
          content: doc(...bodyNodes),
        }),
        ...(i % 35 === 0 ? { pages: [doc(p(text(`Back page notes for ${topicB} item ${i}`)))] } : {}),
      };
      cards.push(n);
    }
  }

  cards.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { cards, locked };
}

describe('2,000-card performance budgets and incremental correctness', () => {
  it('builds and incrementally updates a 2,000-card index within budget while preserving untouched references', () => {
    const { cards, locked } = buildSyntheticVault(2000);

    const tBuild0 = performance.now();
    const initial = buildIndex(cards, locked);
    const buildMs = performance.now() - tBuild0;

    expect(initial.live.length).toBeGreaterThan(1800);
    expect(initial.lockedCards.size).toBeGreaterThan(50);
    expect(buildMs).toBeLessThan(250);

    // Edit an existing live non-todo note (most common hot path) 10 times.
    let prevIndex = initial;
    let prevCards = cards;
    const targetPos = prevCards.findIndex((c) => c.type === 'note' && !c.deleted && !c.archived && !locked.has(c.vaultId));
    expect(targetPos).toBeGreaterThanOrEqual(0);

    const tEdit0 = performance.now();
    for (let step = 0; step < 10; step++) {
      const old = prevCards[targetPos] as NoteCard;
      const edited: NoteCard = {
        ...old,
        title: `Edited entry step ${step}`,
        content: doc(p(text(`Updated body content for step ${step} uniquetoken${step}`))),
        updatedAt: old.updatedAt + 5000 + step,
      };
      const nextCards = prevCards.slice();
      nextCards[targetPos] = edited;
      const nextIndex = updateIndex(prevIndex, prevCards, nextCards, locked);

      // Untouched derived arrays must keep exact referential equality across note edits.
      expect(nextIndex.todos).toBe(prevIndex.todos);
      expect(nextIndex.trash).toBe(prevIndex.trash);
      expect(nextIndex.tags).toBe(prevIndex.tags);
      expect(nextIndex.tagGroups).toBe(prevIndex.tagGroups);
      expect(getIndexDelta(nextIndex)?.openChanged).toHaveLength(1);

      prevIndex = nextIndex;
      prevCards = nextCards;
    }
    const avgEditMs = (performance.now() - tEdit0) / 10;

    // Parity check against a full rebuild after 10 incremental edits.
    const fresh = buildIndex(prevCards, locked);
    expect(prevIndex.live.map((c) => c.id)).toEqual(fresh.live.map((c) => c.id));
    expect(prevIndex.entriesByCreated.map((c) => c.id)).toEqual(fresh.entriesByCreated.map((c) => c.id));
    expect(prevIndex.todos.map((c) => c.id)).toEqual(fresh.todos.map((c) => c.id));
    expect(prevIndex.trash.map((c) => c.id)).toEqual(fresh.trash.map((c) => c.id));
    expect(prevIndex.archivedCount).toBe(fresh.archivedCount);
    expect(avgEditMs).toBeLessThan(25);

    // Newly arrived card in an already-locked vault updates locked metadata incrementally without touching live lists.
    const lockedArrival = note('z-locked-new', 'Secret arrival', {
      vaultId: 'v-locked',
      createdAt: 1_900_000_000_000,
      updatedAt: 1_900_000_000_000,
    });
    const withLocked = [...prevCards, lockedArrival];
    const afterLocked = updateIndex(prevIndex, prevCards, withLocked, locked);
    expect(afterLocked.live).toBe(prevIndex.live);
    expect(afterLocked.entriesByCreated).toBe(prevIndex.entriesByCreated);
    expect(afterLocked.todos).toBe(prevIndex.todos);
    expect(afterLocked.byId).toBe(prevIndex.byId);
    expect(afterLocked.lockedCards.get('z-locked-new')).toBe('v-locked');
    expect(afterLocked.lockedLastAt.get('v-locked')).toBe(1_900_000_000_000);
    const freshLocked = buildIndex(withLocked, locked);
    expect(afterLocked.lockedCards.size).toBe(freshLocked.lockedCards.size);
    expect(afterLocked.lockedLastAt.get('v-locked')).toBe(freshLocked.lockedLastAt.get('v-locked'));
    expect(afterLocked.lockedActivity.get('v-locked')).toEqual(freshLocked.lockedActivity.get('v-locked'));

    console.info(`[perf] 2000-card buildIndex=${buildMs.toFixed(2)}ms updateIndex(avg10)=${avgEditMs.toFixed(2)}ms`);
  });

  it('builds and queries search over 2,000 cards within budget with cached text and kind masks', () => {
    const { cards, locked } = buildSyntheticVault(2000);
    const index = buildIndex(cards, locked);

    // Cold buildSearch (populates per-card WeakMap text caches).
    const tCold0 = performance.now();
    const coldSearch = buildSearch(index);
    const coldBuildMs = performance.now() - tCold0;

    // Single-card edit + warm buildSearch (reuses WeakMap text caches for the other 1,999 cards).
    const targetPos = cards.findIndex((c) => c.type === 'note' && !c.deleted && !c.archived && !locked.has(c.vaultId));
    const edited: NoteCard = {
      ...(cards[targetPos] as NoteCard),
      title: 'Zebrafish milestone',
      content: doc(p(text('Unique benchphrase xylophone42 in warm search'))),
      updatedAt: (cards[targetPos] as NoteCard).updatedAt + 9999,
    };
    const nextCards = cards.slice();
    nextCards[targetPos] = edited;
    const nextIndex = updateIndex(index, cards, nextCards, locked);

    const tWarm0 = performance.now();
    const warmSearch = buildSearch(nextIndex);
    const warmBuildMs = performance.now() - tWarm0;

    const tQuery0 = performance.now();
    const uniqueHit = warmSearch.search('xylophone42');
    const multiTermHits = warmSearch.search('kyoto architecture');
    const tagHits = warmSearch.search('Tag0');
    const queryMs = performance.now() - tQuery0;

    expect(uniqueHit.map((h) => h.card.id)).toEqual([edited.id]);
    expect(multiTermHits.length).toBeGreaterThan(0);
    expect(tagHits.length).toBeGreaterThan(0);
    // Locked vault cards remain strictly invisible to search.
    expect(warmSearch.search('v-locked')).toEqual([]);
    // Cold search keeps its own immutable snapshot (does not see later edits).
    expect(coldSearch.search('xylophone42')).toEqual([]);
    expect(cardText(nextIndex, edited)).toContain('xylophone42');

    // Cached cardKindMask pass over all live cards.
    let photos = 0;
    let links = 0;
    for (const c of nextIndex.live) {
      const m = cardKindMask(c);
      if (m & KIND_PHOTO) photos++;
      if (m & KIND_LINK) links++;
    }
    const tMask0 = performance.now();
    let photosCached = 0;
    for (const c of nextIndex.live) {
      if (cardKindMask(c) & KIND_PHOTO) photosCached++;
    }
    const cachedMaskMs = performance.now() - tMask0;

    expect(photosCached).toBe(photos);
    expect(photos).toBeGreaterThan(50);
    expect(links).toBeGreaterThan(50);
    expect(coldBuildMs).toBeLessThan(1500);
    expect(warmBuildMs).toBeLessThan(1500);
    expect(queryMs).toBeLessThan(100);
    expect(cachedMaskMs).toBeLessThan(20);

    console.info(
      `[perf] 2000-card buildSearch(cold)=${coldBuildMs.toFixed(2)}ms buildSearch(warm)=${warmBuildMs.toFixed(2)}ms queries(3)=${queryMs.toFixed(2)}ms cardKindMask(2000 cached)=${cachedMaskMs.toFixed(2)}ms`,
    );
  });

  it('handles 2,000-record DexieStore hydration, mirror listCards, and large-batch applyRemote merge cleanly', async () => {
    const dx = new DexieStore(`perf-${Math.random()}`);
    const makeRec = (i: number, seq: number, title = `Card ${i}`): CardRecord => ({
      id: `rec-${String(i).padStart(4, '0')}`,
      vault_id: 'v-main',
      updated_at: 1_700_000_000_000 + i,
      deleted: false,
      seq,
      payload: JSON.stringify({ type: 'note', title, content: EMPTY_DOC, tags: [], createdAt: 1_700_000_000_000 + i }),
    });

    const initialBatch = Array.from({ length: 2000 }, (_, i) => makeRec(i, i + 1));
    await dx.applyRemote(initialBatch);

    let mirror: CardRecord[] = [];
    const tHydrate0 = performance.now();
    const stop = dx.subscribe((records) => {
      mirror = records;
    });
    await vi.waitFor(() => expect(mirror).toHaveLength(2000));
    const hydrateMs = performance.now() - tHydrate0;

    // `listCards()` should serve from the in-memory mirror without re-reading IndexedDB.
    const toArraySpy = vi.spyOn((dx as unknown as { db: { cards: { toArray: () => Promise<unknown> } } }).db.cards, 'toArray');
    const listed = await dx.listCards();
    expect(listed).toHaveLength(2000);
    expect(toArraySpy).not.toHaveBeenCalled();
    toArraySpy.mockRestore();

    // Empty remote/delete batches short-circuit cleanly.
    await dx.applyRemote([]);
    await dx.deleteCards([]);
    expect(mirror).toHaveLength(2000);

    // Large batch (50 records: 30 updates + 20 new inserts out of ID order) uses O(N + M log M) merge.
    const updates = Array.from({ length: 30 }, (_, k) => makeRec(k * 50, 5000 + k, `Updated ${k}`));
    const inserts = Array.from({ length: 20 }, (_, k) => makeRec(2019 - k, 6000 + k, `Inserted ${k}`));
    const tBatch0 = performance.now();
    await dx.applyRemote([...inserts, ...updates]);
    const batchMs = performance.now() - tBatch0;

    expect(mirror).toHaveLength(2020);
    for (let i = 1; i < mirror.length; i++) {
      expect(mirror[i - 1].id < mirror[i].id).toBe(true);
    }
    expect((await dx.getCard('rec-0000'))?.seq).toBe(5000);
    expect((await dx.getCard('rec-2019'))?.seq).toBe(6000);

    // Large delete batch (25 records).
    await dx.deleteCards(Array.from({ length: 25 }, (_, k) => `rec-${String(k).padStart(4, '0')}`));
    expect(mirror).toHaveLength(1995);

    stop();
    await dx.destroy();

    console.info(`[perf] 2000-record DexieStore hydrate=${hydrateMs.toFixed(2)}ms applyRemote(50)=${batchMs.toFixed(2)}ms`);
  });
});
