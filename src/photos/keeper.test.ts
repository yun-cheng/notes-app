import { describe, expect, it, vi } from 'vitest';
import type { StoredAttachment } from '../domain/attachments';
import { doc, note } from '../domain/testFixtures';
import type { Card } from '../domain/types';
import { SEALED } from '../storage/repository';
import { AttachmentKeeper, type AttachmentApi } from './keeper';

const DAY = 86_400_000;

/** The server, as far as the keeper sees it: it trashes, keeps and deletes as told. */
function fakeServer(rows: StoredAttachment[], clock: { now: number }) {
  const removed: string[] = [];
  const api: AttachmentApi = {
    list: async () => rows.map((r) => ({ ...r })),
    mark: async ({ trash, keep }) => {
      for (const t of trash) Object.assign(rows.find((r) => r.id === t.id)!, { trashed_at: clock.now, trashed_from: t.from });
      for (const id of keep) Object.assign(rows.find((r) => r.id === id)!, { trashed_at: null, trashed_from: null });
    },
    remove: async (id) => {
      removed.push(id);
      rows.splice(rows.findIndex((r) => r.id === id), 1);
      return 'ok';
    },
  };
  return { api, removed };
}

const row = (id: string): StoredAttachment => ({ id, vault_id: 'v', mime: 'image/jpeg', size: 1, name: null, created_at: 0, trashed_at: null, trashed_from: null });
const holding = (id: string, photo: string): Card => note(id, '', { content: doc({ type: 'photo', attrs: { id: photo } }) });

function setup(cards: Card[]) {
  const clock = { now: DAY };
  const rows = [row('a'), row('b')];
  const server = fakeServer(rows, clock);
  const meta = new Map<string, unknown>();
  const forgotten: string[] = [];
  const keeper = new AttachmentKeeper(server.api, { get: async (k) => meta.get(k), set: async (k, v) => void meta.set(k, v) }, async (id) => void forgotten.push(id), () => clock.now);
  const view = { cards, mayDelete: true, ready: true, stored: null as Card[] | null };
  keeper.watch(() => ({ ready: view.ready, cards: () => view.cards, fresh: async () => view.stored ?? view.cards, judges: () => true, mayDelete: view.mayDelete }));
  return { keeper, clock, rows, server, forgotten, view };
}

describe('AttachmentKeeper', () => {
  it('deletes one replaced by a sealed copy at once, once the copy is up and no entry holds it', async () => {
    const t = setup([holding('n', 'b2'), holding('m', 'b'), holding('k', 'a2')]);
    t.rows.push({ ...row('a2'), sealed: 1 });
    // b was copied to b1, and b1, which never went up, to b2: b waits for b2.
    await t.keeper.replaced([{ id: 'b', by: 'b1' }]);
    await t.keeper.replaced([{ id: 'a', by: 'a2' }, { id: 'b1', by: 'b2' }]);
    await t.keeper.sweep(true);
    // a's copy is up and nothing holds a; b's copy isn't up yet, and an entry still holds b.
    expect(t.server.removed).toEqual(['a']);
    expect(t.forgotten).toEqual(['a']);
    t.rows.push(row('b2'));
    t.view.cards = [holding('n', 'b2'), holding('k', 'a2')];
    await t.keeper.sweep(true);
    expect(t.server.removed).toEqual(['a', 'b']);
    expect(t.keeper.getState().trash).toEqual([]);
  });

  it('keeps newly replaced pairs queued while earlier deletions are in flight', async () => {
    const t = setup([holding('k', 'a2'), holding('m', 'c')]);
    t.rows.push(row('a2'), row('c'));
    await t.keeper.replaced([{ id: 'a', by: 'a2' }]);
    const origRemove = t.server.api.remove;
    t.server.api.remove = async (id) => {
      if (id === 'a') await t.keeper.replaced([{ id: 'c', by: 'c2' }]);
      return origRemove(id);
    };
    await t.keeper.sweep(true);
    expect(t.server.removed).toEqual(['a']);
    t.rows.push(row('c2'));
    t.view.cards = [holding('k', 'a2'), holding('m', 'c2')];
    await t.keeper.sweep(true);
    expect(t.server.removed).toEqual(['a', 'c']);
  });

  it('says what a sealed one in the Trash is, from the device, and sends the server no name for it', async () => {
    const clock = { now: DAY };
    const rows = [{ ...row('s'), mime: 'application/octet-stream', size: 90, sealed: 1 }];
    const marked: unknown[] = [];
    const server = fakeServer(rows, clock);
    const api: AttachmentApi = { ...server.api, mark: async (change) => (marked.push(change), server.api.mark(change)) };
    const meta = new Map<string, unknown>([['attachmentHolders', { s: { card: 'n', name: 'Lease.pdf' } }]]);
    const keeper = new AttachmentKeeper(api, { get: async (k) => meta.get(k), set: async (k, v) => void meta.set(k, v) }, async () => undefined, () => clock.now, async (id) =>
      id === 's' ? { mime: 'application/pdf', name: 'Lease.pdf', size: 60, width: null, height: null, duration: null } : null,
    );
    keeper.watch(() => ({ ready: true, cards: () => [], fresh: async () => [], judges: () => true, mayDelete: true }));
    await keeper.sweep();
    expect(marked).toEqual([{ trash: [{ id: 's', from: 'n', name: null }], keep: [] }]);
    await vi.waitFor(() => expect(keeper.getState().trash![0]).toMatchObject({ id: 's', mime: 'application/pdf', name: 'Lease.pdf', size: 60, trashed_from: 'n' }));
  });

  it('sends a photo taken out of its entry to the Trash, naming the entry, and deletes it 30 days on', async () => {
    const t = setup([holding('n', 'a'), holding('m', 'b')]);
    await t.keeper.sweep();
    expect(t.keeper.getState().trash).toEqual([]);
    // The photo is taken out of its entry.
    t.view.cards = [note('n', '', { content: doc() }), holding('m', 'b')];
    t.clock.now += 11 * 60_000;
    await t.keeper.sweep();
    expect(t.keeper.getState().trash!.map((a) => [a.id, a.trashed_from])).toEqual([['a', 'n']]);
    // Not before the 30 days, and not with a vault locked here.
    t.clock.now += 29 * DAY;
    await t.keeper.sweep();
    expect(t.server.removed).toEqual([]);
    t.clock.now += DAY;
    t.view.mayDelete = false;
    await t.keeper.sweep();
    expect(t.server.removed).toEqual([]);
    t.view.mayDelete = true;
    t.clock.now += 11 * 60_000;
    await t.keeper.sweep();
    expect(t.server.removed).toEqual(['a']);
    expect(t.forgotten).toEqual(['a']);
    expect(t.keeper.getState().trash).toEqual([]);
  });

  it('only fetches the list before a sync has finished, and checks storage again before deleting for good', async () => {
    const t = setup([holding('m', 'b')]);
    t.clock.now += DAY;
    t.view.ready = false;
    await t.keeper.sweep(true);
    expect(t.rows.every((r) => r.trashed_at === null)).toBe(true);
    expect(t.keeper.getState().trash).toEqual([]);
    t.view.ready = true;
    await t.keeper.sweep();
    expect(t.keeper.getState().trash!.map((a) => a.id)).toEqual(['a']);
    // 30 days on, the sync has just brought an entry holding it, not drawn yet.
    t.clock.now += 30 * DAY;
    t.view.stored = [holding('m', 'b'), holding('n', 'a')];
    await t.keeper.sweep();
    expect(t.server.removed).toEqual([]);
    expect(t.rows.find((r) => r.id === 'a')!.trashed_at).toBeNull();
  });

  it('sweeps at most every 10 minutes unless asked, and puts back or deletes at once', async () => {
    const t = setup([holding('m', 'b')]);
    t.clock.now += DAY;
    await t.keeper.sweep();
    expect(t.rows.find((r) => r.id === 'a')!.trashed_at).not.toBeNull();
    t.rows.push(row('c'));
    await t.keeper.sweep();
    expect(t.rows.find((r) => r.id === 'c')!.trashed_at).toBeNull();
    await t.keeper.sweep(true);
    expect(t.keeper.getState().trash!.map((a) => a.id).sort()).toEqual(['a', 'c']);
    await t.keeper.restore('a');
    expect(t.rows.find((r) => r.id === 'a')!.trashed_at).toBeNull();
    expect(await t.keeper.deleteForever('c')).toBe('ok');
    expect(t.forgotten).toEqual(['c']);
    expect(t.keeper.getState().trash).toEqual([]);
  });

  it('aborts deletions if a vault locks while listing or if fresh() returns a sealed card', async () => {
    // 1. Vault locks while api.list() is in flight: neither dropReplaced nor 30-day removal may delete.
    const t = setup([]);
    t.rows[0].trashed_at = 1;
    t.rows.push(row('b2'));
    await t.keeper.replaced([{ id: 'b', by: 'b2' }]);
    const origList = t.server.api.list;
    t.server.api.list = async () => {
      const out = await origList();
      t.view.mayDelete = false;
      return out;
    };
    t.clock.now = 40 * DAY;
    await t.keeper.sweep(true);
    expect(t.server.removed).toEqual([]);
    expect(t.forgotten).toEqual([]);

    // 2. mayDelete is true, but fresh() returns a sealed card (locked vault race): safeFreshHeld aborts deletion.
    t.server.api.list = origList;
    t.view.mayDelete = true;
    t.view.stored = [Object.assign(note('locked-1', '', { content: doc() }), { [SEALED]: true })];
    await t.keeper.sweep(true);
    expect(t.server.removed).toEqual([]);
    expect(t.forgotten).toEqual([]);
  });

  it('chunks api.mark calls to <= 500 items so large vaults never hit server 400 limits', async () => {
    const t = setup([]);
    t.rows.length = 0;
    for (let i = 0; i < 620; i++) t.rows.push(row(`att-${i}`));
    const batchSizes: number[] = [];
    const origMark = t.server.api.mark;
    t.server.api.mark = async (change) => {
      batchSizes.push(change.trash.length + change.keep.length);
      return origMark(change);
    };
    t.clock.now += DAY;
    await t.keeper.sweep(true);
    expect(batchSizes).toEqual([500, 120]);
  });

  it('publishes initial trashed items immediately after api.list() before meta/planSweep finish', async () => {
    const clock = { now: DAY };
    const rows = [{ ...row('t1'), trashed_at: DAY - 1000, trashed_from: 'card-1' }];
    const server = fakeServer(rows, clock);
    let releaseMeta!: () => void;
    const metaBlocked = new Promise<void>((r) => {
      releaseMeta = r;
    });
    const keeper = new AttachmentKeeper(
      server.api,
      {
        get: async () => {
          await metaBlocked;
          return undefined;
        },
        set: async () => undefined,
      },
      async () => undefined,
      () => clock.now,
    );
    keeper.watch(() => ({ ready: true, cards: () => [], fresh: async () => [], judges: () => true, mayDelete: true }));
    const sweepPromise = keeper.sweep(true);
    await vi.waitFor(() => expect(keeper.getState().trash?.map((a) => a.id)).toEqual(['t1']));
    releaseMeta();
    await sweepPromise;
    expect(keeper.getState().trash?.map((a) => a.id)).toEqual(['t1']);
  });
});
