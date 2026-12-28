import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VaultSealed } from '../crypto/keyring';
import { CardRepository } from './repository';
import { MemoryStore } from './memoryStore';
import type { Journal, JournalOp } from './journal';
import { jsonCodec, type PayloadCodec } from './types';
import { makeBackup } from '../domain/backup';
import type { NoteCard, TodoCard, Vault } from '../domain/types';

const doc = (t: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: t }] }] });

let clock = 1000;
let n = 0;
let store: MemoryStore;
let repo: CardRepository;

beforeEach(async () => {
  clock = 1000;
  n = 0;
  store = new MemoryStore();
  repo = new CardRepository(store, jsonCodec, () => clock++, () => `id${++n}`);
  await repo.init();
});

describe('creation order', () => {
  it('gives cards created in the same millisecond different, increasing creation times', async () => {
    const r = new CardRepository(new MemoryStore(), jsonCodec, () => 5000, () => `c${++n}`);
    await r.init();
    const made = [await r.createTodo({ title: 'milk' }), await r.createTodo({ title: 'eggs' }), await r.createNote({})];
    expect(made.map((c) => c.createdAt)).toEqual([5000, 5001, 5002]);
  });
});

describe('telling the page of changes', () => {
  const heard = () => {
    const live: number[] = [];
    const stop = repo.subscribeCards((records) => live.push(records.filter((r) => !r.deleted).length));
    return { live, stop };
  };
  const make = (count: number) => Promise.all(Array.from({ length: count }, (_, i) => repo.createNote({ title: `n${i}` })));

  it('tells of entries moved to the Trash together once, with all of them gone', async () => {
    const cards = await make(17);
    const { live } = heard();
    await Promise.all(cards.map((c) => repo.setDeleted(c.id, true)));
    expect(live).toEqual([17, 0]);
  });

  it('tells of a change with nothing behind it before it is done', async () => {
    const [card] = await make(1);
    const { live } = heard();
    let before = -1;
    const put = store.putCards.bind(store);
    store.putCards = async (records) => {
      await put(records);
      before = live.length;
    };
    await repo.setDeleted(card.id, true);
    expect(before).toBe(2);
    expect(live).toEqual([1, 0]);
  });

  it('tells of what was saved when the last of them fails, and never holds a change for long', async () => {
    const cards = await make(3);
    const { live, stop } = heard();
    const put = store.putCards.bind(store);
    let release = () => {};
    const stuck = new Promise<void>((resolve) => (release = resolve));
    store.putCards = async (records) => {
      if (records[0].id === cards[2].id) {
        await stuck;
        throw new Error('disk full');
      }
      await put(records);
    };
    const all = Promise.allSettled(cards.map((c) => repo.setDeleted(c.id, true)));
    await vi.waitFor(() => expect(live).toEqual([3, 1]), { timeout: 2000 });
    release();
    expect((await all).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    expect(live).toEqual([3, 1]);
    stop();
    store.putCards = put;
    await repo.setDeleted(cards[2].id, true);
    expect(live).toEqual([3, 1]);
  });
});

describe('changing many entries at once', () => {
  const make = (count: number) => Promise.all(Array.from({ length: count }, (_, i) => repo.createTodo({ title: `t${i}` })));
  const cards = async () => Promise.all((await store.listCards()).map((r) => repo.decode(r)));
  const card = async (id: string) => (await cards()).find((c) => c.id === id);

  it('saves them as one write, and undoes them as one action', async () => {
    const made = await make(17);
    const puts = vi.spyOn(store, 'putCards');
    const action = repo.action();
    await repo.setDeletedAll(made.map((c) => c.id), true);
    expect(puts).toHaveBeenCalledTimes(1);
    expect((await cards()).every((c) => c.deleted)).toBe(true);

    const mine = (await repo.readChanges()).map((row) => row.change).filter((c) => c.group === action);
    expect(mine).toHaveLength(17);
    expect(mine.every((c) => c.fields.join() === 'deleted')).toBe(true);
    expect(await repo.revert(mine.map((c) => c.n), 'undo')).toHaveLength(17);
    expect(puts).toHaveBeenCalledTimes(2);
    expect((await cards()).some((c) => c.deleted)).toBe(false);
  });

  it('undoes two changes to one entry together, the later first, and redoes them', async () => {
    const [a] = await make(1);
    const first = repo.action();
    await repo.updateAll([{ id: a.id, patch: { title: 'second' } }]);
    await repo.updateAll([{ id: a.id, patch: { title: 'third', archived: true } }]);
    const edits = (await repo.readChanges()).map((row) => row.change).filter((c) => c.before);
    expect(edits.some((c) => c.group === first)).toBe(true);
    const ns = edits.map((c) => c.n);
    expect(await repo.revert(ns, 'undo')).toHaveLength(2);
    expect(await card(a.id)).toMatchObject({ title: 't0' });
    expect((await card(a.id)) as TodoCard).not.toHaveProperty('archived', true);
    expect(await repo.revert(ns, 'redo')).toHaveLength(2);
    expect(await card(a.id)).toMatchObject({ title: 'third', archived: true });
  });

  it('changes each as asked, marking a todo done as one edit does, and skips one that is gone', async () => {
    const [a, b] = await make(2);
    await repo.updateAll([
      { id: a.id, patch: { status: 'done' } },
      { id: b.id, patch: { archived: true } },
      { id: 'gone', patch: { archived: true } },
    ]);
    expect(await card(a.id)).toMatchObject({ status: 'done', completedAt: expect.any(Number) });
    expect(await card(b.id)).toMatchObject({ status: 'open', archived: true });
    expect(await store.listCards()).toHaveLength(2);
  });

  it('changes none of them when saving fails, and later work still runs', async () => {
    const made = await make(3);
    vi.spyOn(store, 'putCards').mockRejectedValueOnce(new Error('disk full'));
    await expect(repo.setDeletedAll(made.map((c) => c.id), true)).rejects.toThrow('disk full');
    expect((await cards()).some((c) => c.deleted)).toBe(false);
    await repo.setDeletedAll([made[0].id], true);
    expect((await card(made[0].id))?.deleted).toBe(true);
  });

  it('keeps every edit in the crash journal until they are saved', async () => {
    let kept: JournalOp[] = [];
    const journal: Journal = { load: () => kept, save: (ops) => void (kept = [...ops]) };
    const r = new CardRepository(store, jsonCodec, () => clock++, () => `id${++n}`, journal);
    await r.init();
    const [a, b] = [await r.createNote({ title: 'a' }), await r.createNote({ title: 'b' })];
    const saving = r.updateAll([a, b].map((c) => ({ id: c.id, patch: { archived: true } })));
    expect(kept.map((op) => op.kind === 'update' && op.id)).toEqual([a.id, b.id]);
    await saving;
    expect(kept).toEqual([]);
  });
});

describe('record shape', () => {
  it('keeps everything but the plain fields inside an opaque payload string', async () => {
    const card = await repo.createNote({ title: 'secret title' });
    const [record] = await store.listCards();
    expect(Object.keys(record).sort()).toEqual(['deleted', 'id', 'payload', 'seq', 'updated_at', 'vault_id']);
    expect(typeof record.payload).toBe('string');
    expect(await repo.decode(record)).toEqual(card);
  });
  it('stores whatever the codec produces, so encryption needs no store change', async () => {
    const codec: PayloadCodec = {
      encode: async (p) => btoa(unescape(encodeURIComponent(JSON.stringify(p)))),
      decode: async (d) => JSON.parse(decodeURIComponent(escape(atob(d)))),
    };
    const r = new CardRepository(new MemoryStore(), codec);
    const card = await r.createNote({ title: 'hidden' });
    const [record] = await r.store.listCards();
    expect(record.payload).not.toContain('hidden');
    expect((await r.decode(record)).title).toBe(card.title);
  });
});

describe('updates', () => {
  it('does not lose overlapping saves', async () => {
    const card = await repo.createNote();
    await Promise.all([repo.update(card.id, { title: 'T' }), repo.update(card.id, { content: doc('body') }), repo.update(card.id, { tags: ['t'] })]);
    const saved = await repo.decode((await store.getCard(card.id))!);
    expect(saved.title).toBe('T');
    expect(saved.content).toEqual(doc('body'));
    expect(saved.tags).toEqual(['t']);
    expect(saved.updatedAt).toBeGreaterThan(card.updatedAt);
  });
  it('records and clears completion time', async () => {
    const todo = await repo.createTodo({ title: 'x', due: '2026-11-10' });
    const done = (await repo.update(todo.id, { status: 'done' })) as TodoCard;
    expect(done.completedAt).not.toBeNull();
    const reopened = (await repo.update(todo.id, { status: 'open' })) as TodoCard;
    expect(reopened.completedAt).toBeNull();
    expect(reopened.due).toBe('2026-11-10');
  });
  it('turns a todo into a note and back', async () => {
    const t = await repo.createTodo({ title: 'x', due: '2026-11-10', dueTime: '09:00', done: true });
    const n = await repo.update(t.id, { type: 'note' });
    expect(n?.type).toBe('note');
    expect(['status', 'due', 'dueTime', 'completedAt'].some((k) => k in n!)).toBe(false);
    const back = (await repo.update(t.id, { type: 'todo', status: 'done', due: '2026-11-10' })) as TodoCard;
    expect(back).toMatchObject({ type: 'todo', status: 'done', due: '2026-11-10', title: 'x' });
    expect(back.completedAt).not.toBeNull();
  });
  it('moves the words as the switch lands, after edits made just before, and undoes it exactly', async () => {
    const n = await repo.createNote({ content: doc('old') });
    void repo.update(n.id, { content: doc('buy milk') });
    const undo = await repo.retype(n.id, 'todo');
    expect(await repo.decode((await store.getCard(n.id))!)).toMatchObject({ type: 'todo', title: 'buy milk', status: 'open', due: null });
    expect(undo).toEqual({ type: 'note', title: '', content: doc('buy milk') });
    expect(await repo.update(n.id, undo!)).toMatchObject({ type: 'note', title: '', content: doc('buy milk') });
    expect(await repo.retype(n.id, 'note')).toBeUndefined();
  });
  it('never changes the type of a diary entry or tag', async () => {
    const t = await repo.createTag({ title: 'work' });
    expect((await repo.update(t.id, { type: 'note' }))?.type).toBe('tag');
  });
  it('keeps a tag made for a vault to it, and moves a tag between a vault and every vault', async () => {
    await repo.putVaults([{ id: 'family', name: 'Family', owner_id: 'local', lock: 'none', ai_access: 'off', created_at: 9999, pin: null, hidden: false }]);
    const everywhere = await repo.createTag({ title: 'work' });
    const kept = await repo.createTag({ title: 'trip', vaultId: 'family' });
    const group = await repo.createTag({ title: 'Priority', vaultId: 'family', members: [] });
    expect(everywhere).not.toHaveProperty('scope');
    expect(kept).toMatchObject({ vaultId: 'family', scope: 'vault' });
    expect(group).not.toHaveProperty('scope');
    const own = everywhere.vaultId;
    await repo.setTagScope(everywhere.id, 'family');
    expect(await repo.decode((await store.getCard(everywhere.id))!)).toMatchObject({ vaultId: 'family', scope: 'vault' });
    await repo.setTagScope(kept.id, null);
    const back = await repo.decode((await store.getCard(kept.id))!);
    expect(back?.vaultId).toBe(own);
    expect(back).not.toHaveProperty('scope');
  });
  it('ignores updates to cards that do not exist', async () => {
    expect(await repo.update('nope', { title: 'x' })).toBeUndefined();
  });
  it('soft-deletes and restores', async () => {
    const card = await repo.createNote({ title: 'x' });
    await repo.setDeleted(card.id, true);
    expect((await store.getCard(card.id))!.deleted).toBe(true);
    await repo.setDeleted(card.id, false);
    expect((await store.getCard(card.id))!.deleted).toBe(false);
  });
  it('keeps writing after one write fails', async () => {
    const put = store.putCards.bind(store);
    store.putCards = async () => { throw new Error('disk full'); };
    await expect(repo.createNote({ title: 'a' })).rejects.toThrow('disk full');
    store.putCards = put;
    await expect(repo.createNote({ title: 'b' })).resolves.toMatchObject({ title: 'b' });
  });
});

describe('entries written for another day', () => {
  it('are dated that day, and still saved now', async () => {
    const before = clock;
    const card = await repo.createNote({ title: 'x', createdAt: 5 });
    expect(card.createdAt).toBe(5);
    expect(card.updatedAt).toBeGreaterThanOrEqual(before);
    const todo = await repo.createTodo({ title: 'y', done: true, createdAt: 6 });
    expect(todo).toMatchObject({ createdAt: 6, completedAt: todo.updatedAt });
  });
});

describe('journal', () => {
  const memoryJournal = (): Journal => {
    let ops: JournalOp[] = [];
    return { load: () => JSON.parse(JSON.stringify(ops)), save: (next) => { ops = JSON.parse(JSON.stringify(next)); } };
  };
  const hangAfter = (s: MemoryStore) => {
    s.putCards = () => new Promise<void>(() => undefined);
  };

  it('is empty once writes have landed', async () => {
    const journal = memoryJournal();
    const r = new CardRepository(store, jsonCodec, () => clock++, () => `j${++n}`, journal);
    const card = await r.createNote({ title: 'x' });
    await r.update(card.id, { title: 'y' });
    expect(journal.load()).toEqual([]);
  });

  it('recovers an edit whose write never finished because the page closed', async () => {
    const journal = memoryJournal();
    const first = new CardRepository(store, jsonCodec, () => clock++, () => `j${++n}`, journal);
    const card = await first.createNote({ title: 'before' });
    const realPut = store.putCards.bind(store);
    hangAfter(store);
    void first.update(card.id, { title: 'after' });
    expect(journal.load()).toHaveLength(1);

    store.putCards = realPut;
    const reopened = new CardRepository(store, jsonCodec, () => clock++, () => `j${++n}`, journal);
    await reopened.init();
    const records = await Promise.all((await store.listCards()).map((x) => reopened.decode(x)));
    expect(records.find((c) => c.id === card.id)?.title).toBe('after');
    expect(journal.load()).toEqual([]);
  });

  it('lets go of a diary write left in a journal from before the diary was a vault', async () => {
    const journal = memoryJournal();
    journal.save([{ kind: 'diary', at: 1, date: '2026-11-10', patch: {} } as unknown as JournalOp]);
    const r = new CardRepository(store, jsonCodec, () => clock++, () => `j${++n}`, journal);
    await r.init();
    expect(await store.listCards()).toEqual([]);
    expect(journal.load()).toEqual([]);
  });

  it('does not replay an edit over a newer version', async () => {
    const journal = memoryJournal();
    const r = new CardRepository(store, jsonCodec, () => clock++, () => `j${++n}`, journal);
    const card = await r.createNote({ title: 'old' });
    await r.update(card.id, { title: 'newest' });
    journal.save([{ kind: 'update', at: card.updatedAt, id: card.id, patch: { title: 'stale' } }]);
    await r.init();
    expect((await r.decode((await store.getCard(card.id))!)).title).toBe('newest');
  });
});

describe('vaults', () => {
  const vault = (id: string, created_at: number): Vault => ({ id, name: id, owner_id: 'u', lock: 'none', ai_access: 'off', created_at, pin: null, hidden: false });

  it('writes nothing when a sync finds access unchanged', async () => {
    const vaults = [vault('a', 1), vault('b', 2)];
    expect(await repo.applyAccess(vaults, [])).toBe(true);
    let writes = 0;
    const replace = store.replaceVaults.bind(store);
    store.replaceVaults = async (list) => (writes++, replace(list));
    const list = store.listCards.bind(store);
    store.listCards = async () => (writes++, list());
    expect(await repo.applyAccess([vault('b', 2), vault('a', 1)], [])).toBe(false);
    expect(writes).toBe(0);
    expect(await repo.applyAccess([vault('a', 1)], [])).toBe(false);
    expect(writes).toBe(2);
  });
  it('lets go of a vault’s cards while it’s withheld, and asks for them again once it isn’t', async () => {
    const card = await repo.createNote({ title: 'x', vaultId: 'b' });
    await store.markSynced(card.id, card.updatedAt, 3);
    expect(await repo.applyAccess([vault('a', 1), vault('b', 2)], [])).toBe(true);
    expect(await repo.applyAccess([vault('a', 1), { ...vault('b', 2), withheld: true }], [])).toBe(false);
    expect(await store.getCard(card.id)).toBeUndefined();
    expect((await store.listVaults()).map((v) => v.id)).toEqual(['a', 'b']);
    // Reached again: true, so the next pull starts over and brings its cards back.
    expect(await repo.applyAccess([vault('a', 1), vault('b', 2)], [])).toBe(true);
  });
  it('starts the pull over when a vault saved here is no longer withheld', async () => {
    await repo.applyAccess([vault('a', 1), { ...vault('b', 2), withheld: true }], []);
    await repo.setCursor(40);
    await repo.putVaults([{ ...vault('b', 2), lock: 'pin' }]);
    expect(await repo.getCursor()).toBe(0);
  });
  it('creates cards in a chosen vault', async () => {
    const card = await repo.createNote({ title: 'x', vaultId: 'private' });
    expect(card.vaultId).toBe('private');
    expect((await repo.createNote({ title: 'y' })).vaultId).not.toBe('private');
  });
  it('moves a card, marking it for sync', async () => {
    const card = await repo.createNote({ title: 'x' });
    await store.markSynced(card.id, card.updatedAt, 3);
    await repo.moveToVault(card.id, 'private');
    const record = (await store.getCard(card.id))!;
    expect(record.vault_id).toBe('private');
    expect(record.seq).toBe(3);
    expect((await store.listDirty()).map((r) => r.id)).toEqual([card.id]);
  });
  it('leaves locked vaults out of an export', async () => {
    await store.putVaults([vault('private', 5000)]);
    await repo.createNote({ title: 'open' });
    await repo.createNote({ title: 'secret', vaultId: 'private' });
    const { cards, vaults } = await repo.exportAll(new Set(['private']));
    expect(cards.map((c) => c.title)).toEqual(['open']);
    expect(vaults.map((v) => v.id)).not.toContain('private');
  });
  it('reads the cards of some vaults alone', async () => {
    await store.putVaults([vault('private', 5000)]);
    await repo.createNote({ title: 'open' });
    const gone = await repo.createNote({ title: 'secret', vaultId: 'private' });
    await repo.setDeleted(gone.id, true);
    expect((await repo.cardsIn(['private'])).map((c) => [c.title, c.deleted])).toEqual([['secret', true]]);
  });
  it('tells subscribers when vaults change', async () => {
    const seen: number[] = [];
    const stop = store.subscribeVaults((v) => seen.push(v.length));
    await repo.putVaults([vault('a', 5000)]);
    stop();
    expect(seen).toEqual([1, 2]);
  });
  it('resets pull cursor to 0 when putVaults adds a newly reachable vault', async () => {
    await store.setMeta('cursor', 42);
    await repo.putVaults([vault('shared-new', 5000)]);
    expect(await store.getMeta('cursor')).toBe(0);
  });
  it('skips unsynced seq === 0 local notes in decryptedVaultPayloads', async () => {
    await store.putVaults([vault('enc', 5000)]);
    const synced = await repo.createNote({ title: 'Synced', vaultId: 'enc' });
    await store.markSynced(synced.id, synced.updatedAt, 7);
    await repo.createNote({ title: '', vaultId: 'enc' }); // blank local note with seq === 0
    const payloads = await repo.decryptedVaultPayloads('enc');
    expect(payloads.map((p) => p.id)).toEqual([synced.id]);
    expect(payloads[0].seq).toBe(7);
  });
  it('keeps updatedAt strictly increasing even when the clock does not advance', async () => {
    const frozen = new CardRepository(store, jsonCodec, () => 5000, () => `f${++n}`);
    await frozen.init();
    const card = await frozen.createNote({ title: 'v1' });
    const edited = await frozen.update(card.id, { title: 'v2' });
    expect(edited!.updatedAt).toBeGreaterThan(card.updatedAt);
  });
  it('settled() waits for already-queued writes before subsequent work runs', async () => {
    const order: string[] = [];
    const card = await repo.createNote({ title: 'before' });
    void repo.update(card.id, { title: 'flushed' }).then(() => order.push('write'));
    await repo.settled().then(() => order.push('settled'));
    expect(order).toEqual(['write', 'settled']);
    expect((await repo.decode((await store.getCard(card.id))!)).title).toBe('flushed');
  });
});

describe('backup import', () => {
  it('keeps the newest version of each card', async () => {
    const mine = await repo.createNote({ title: 'mine' });
    const old = { ...mine, title: 'stale', updatedAt: mine.updatedAt - 500 };
    const newer = await repo.createNote({ title: 'second' });
    const newerCopy = { ...newer, title: 'from backup', updatedAt: newer.updatedAt + 500 };
    const added = { ...newer, id: 'fresh', title: 'added' };

    const result = await repo.importBackup(makeBackup([], [old, newerCopy, added]));
    expect(result).toEqual({ added: 1, updated: 1, skipped: 1 });
    const titles = await Promise.all((await store.listCards()).map(async (r) => (await repo.decode(r)).title));
    expect(titles.sort()).toEqual(['added', 'from backup', 'mine']);
  });
  it('moves cards from another vault into this account', async () => {
    const vault = await repo.init();
    const entry: NoteCard = { id: 'n', vaultId: 'foreign', updatedAt: 5, createdAt: 5, deleted: false, seq: 0, title: '', content: doc('hi'), tags: [], type: 'note' };
    await repo.importBackup(makeBackup([], [entry]));
    const [record] = await store.listCards();
    expect(record.vault_id).toBe(vault.id);
    expect(record.id).toBe('n');
  });
  it('keeps the known server version when an import updates a synced card', async () => {
    const card = await repo.createNote({ title: 'x' });
    await store.markSynced(card.id, card.updatedAt, 7);
    await repo.importBackup(makeBackup([], [{ ...card, title: 'y', updatedAt: card.updatedAt + 1 }]));
    expect((await store.getCard(card.id))!.seq).toBe(7);
  });
  it('includes deleted cards in a full export', async () => {
    const card = await repo.createNote({ title: 'x' });
    await repo.setDeleted(card.id, true);
    const { cards, vaults } = await repo.exportAll();
    expect(cards[0].deleted).toBe(true);
    expect(vaults).toHaveLength(1);
  });
});

describe('device', () => {
  it('makes up an ID for this device once, and keeps it', async () => {
    const [first, again] = await Promise.all([repo.deviceId(), repo.deviceId()]);
    expect(first).toMatch(/^id\d+$/);
    expect(again).toBe(first);
    const reopened = new CardRepository(store, jsonCodec, () => clock++, () => `other${++n}`);
    expect(await reopened.deviceId()).toBe(first);
  });
  it('asks again after a failed read', async () => {
    const getMeta = store.getMeta.bind(store);
    store.getMeta = async () => { throw new Error('busy'); };
    await expect(repo.deviceId()).rejects.toThrow('busy');
    store.getMeta = getMeta;
    expect(await repo.deviceId()).toMatch(/^id\d+$/);
  });
});

describe('rewrite', () => {
  it('changes a card from what it holds when it lands, as upkeep that leaves nothing to undo', async () => {
    const card = await repo.createNote({ title: 'Lake', content: doc('old photo') });
    // An edit on its way lands first; the rewrite sees it, and changes only what it means to.
    void repo.update(card.id, { title: 'Lake day' });
    const after = await repo.rewrite(card.id, () => ({ content: doc('new photo') }));
    expect(after).toMatchObject({ title: 'Lake day', content: doc('new photo') });
    expect(JSON.stringify(await store.listChanges())).not.toContain('new photo');
    expect(await repo.rewrite(card.id, () => null)).toMatchObject({ content: doc('new photo') });
  });

  it('skips crash-journaled edits targeting sealed E2EE cards without bricking boot', async () => {
    const card = await repo.createNote({ title: 'Secret' });
    let savedOps: unknown[] = [{ kind: 'update', id: card.id, at: card.updatedAt + 100, patch: { title: 'Stale edit' } }];
    const journal = {
      load: () => savedOps as never,
      save: (ops: readonly unknown[]) => {
        savedOps = [...ops];
      },
    };
    // 1. Sealed on decode (returns null -> sealedCard).
    const sealedDecodeCodec = {
      encode: () => {
        throw new VaultSealed(card.vaultId);
      },
      decode: async () => null,
    };
    const booted1 = new CardRepository(store, sealedDecodeCodec, () => clock++, () => `id${++n}`, journal);
    await expect(booted1.init()).resolves.toBeDefined();
    expect(savedOps).toEqual([]);

    // 2. Plaintext record decoded, but encode throws VaultSealed (e.g. vault was just encrypted/locked).
    savedOps = [{ kind: 'update', id: card.id, at: card.updatedAt + 200, patch: { title: 'Stale edit 2' } }];
    const sealedEncodeCodec = {
      encode: () => {
        throw new VaultSealed(card.vaultId);
      },
      decode: jsonCodec.decode,
    };
    const booted2 = new CardRepository(store, sealedEncodeCodec, () => clock++, () => `id${++n}`, journal);
    await expect(booted2.init()).resolves.toBeDefined();
    expect(savedOps).toEqual([]);
  });

  it('rethrows transient storage errors during journal replay without wiping uncommitted edits', async () => {
    const card = await repo.createNote({ title: 'Unsaved' });
    const initialOps = [{ kind: 'update', id: card.id, at: card.updatedAt + 100, patch: { title: 'Must survive' } }];
    let savedOps: unknown[] = [...initialOps];
    const journal = {
      load: () => savedOps as never,
      save: (ops: readonly unknown[]) => {
        savedOps = [...ops];
      },
    };
    const origPut = store.putCards.bind(store);
    store.putCards = async () => {
      throw new Error('DatabaseClosedError');
    };
    try {
      const booted = new CardRepository(store, jsonCodec, () => clock++, () => `id${++n}`, journal);
      await expect(booted.init()).rejects.toThrow('DatabaseClosedError');
      expect(savedOps).toEqual(initialOps);
    } finally {
      store.putCards = origPut;
    }
  });

  it('replays multiple uncommitted edits to the same card and preserves prior journal if an edit starts before init()', async () => {
    const card = await repo.createNote({ title: 'Start', content: doc('body 0') });
    let savedOps: unknown[] = [
      { kind: 'update', id: card.id, at: card.updatedAt + 10, patch: { title: 'Edit 1' } },
      { kind: 'update', id: card.id, at: card.updatedAt + 20, patch: { content: doc('Edit 2') } },
    ];
    const journal = {
      load: () => savedOps as never,
      save: (ops: readonly unknown[]) => {
        savedOps = [...ops];
      },
    };
    const booted = new CardRepository(store, jsonCodec, () => clock++, () => `id${++n}`, journal);
    // Start a boot-time edit BEFORE init() runs — it must not erase pending prior-session journal entries.
    const other = await repo.createNote({ title: 'Other' });
    const earlyEdit = booted.update(other.id, { title: 'Early' });
    await booted.init();
    await earlyEdit;
    const replayed = await booted.getCard(card.id);
    expect(replayed?.title).toBe('Edit 1');
    expect(replayed?.content).toEqual(doc('Edit 2'));
    expect((await booted.getCard(other.id))?.title).toBe('Early');
  });

  it('keeps newly created encrypted-vault cards out of the plaintext crash journal and handles VaultSealed per card in importBackup', async () => {
    await store.putVaults([
      { id: 'enc-vault', name: 'Enc', owner_id: 'u1', lock: 'none', ai_access: 'off', created_at: 5000, pin: null, hidden: false },
    ]);
    const saved: unknown[][] = [];
    const journal = {
      load: () => [],
      save: (ops: readonly unknown[]) => saved.push([...ops]),
    };
    const encCodec = {
      ...jsonCodec,
      isEncrypted: (vid: string) => vid === 'enc-vault',
    };
    const encRepo = new CardRepository(store, encCodec, () => clock++, () => `enc${++n}`, journal);
    await encRepo.init();
    saved.length = 0;
    const secret = await encRepo.createNote({ title: 'Top Secret', vaultId: 'enc-vault' });
    await encRepo.update(secret.id, { title: 'Still Secret' });
    expect(saved).toEqual([]);

    // importBackup skips externally shared cards (unknown vault_id) and skips sealed cards instead of aborting.
    const sharedRecord = {
      id: 'shared-card-1',
      vault_id: 'external-vault',
      updated_at: 10,
      deleted: false,
      seq: 1,
      payload: JSON.stringify({ type: 'note', title: 'Shared', content: doc('from friend'), tags: [], createdAt: 10 }),
    };
    await store.putCards([sharedRecord]);
    const sealedCodec = {
      encode: async (payload: Parameters<typeof jsonCodec.encode>[0], ctx: { id: string; vaultId: string }) => {
        if (ctx.vaultId === 'enc-vault') throw new VaultSealed('enc-vault');
        return jsonCodec.encode(payload, ctx);
      },
      decode: jsonCodec.decode,
    };
    const restoreRepo = new CardRepository(store, sealedCodec, () => clock++, () => `res${++n}`);
    const res = await restoreRepo.importBackup(
      makeBackup([], [
        { id: 'shared-card-1', vaultId: 'external-vault', type: 'note', title: 'Overwrite attempt', content: doc('x'), tags: [], createdAt: 10, updatedAt: 9999, deleted: false, seq: 0 },
        { id: 'sealed-1', vaultId: 'enc-vault', type: 'note', title: 'Sealed', content: doc('s'), tags: [], createdAt: 10, updatedAt: 9999, deleted: false, seq: 0 },
        { id: 'good-1', vaultId: 'v-main', type: 'note', title: 'Good', content: doc('ok'), tags: [], createdAt: 10, updatedAt: 9999, deleted: false, seq: 0 },
      ]),
    );
    expect(res).toEqual({ added: 1, updated: 0, skipped: 2 });
    expect((await store.getCard('shared-card-1'))?.vault_id).toBe('external-vault');
  });
});
