import { heldBy, planSweep, type Holder, type StoredAttachment } from '../domain/attachments';
import type { Card } from '../domain/types';
import { isSealed } from '../storage/repository';
import { SyncOffline } from '../sync/engine';
import type { DeleteResult } from '../sync/http';

/** The server's side of it (`src/sync/http.ts`), here to be stood in for in tests. */
export interface AttachmentApi {
  list(): Promise<StoredAttachment[]>;
  mark(change: { trash: { id: string; from: string | null; name: string | null }[]; keep: string[] }): Promise<unknown>;
  remove(id: string): Promise<DeleteResult>;
}

/** What this device can read and judge right now (`SweepInput`'s). */
export interface SweepView {
  /** Whether the last sync finished with nothing left to send: until then, the entries here may be behind. */
  ready: boolean;
  cards: () => Iterable<Card>;
  /** Every card readable here, read from storage now, not as last drawn: checked again before deleting for good. */
  fresh: () => Promise<Iterable<Card>>;
  judges: (vaultId: string) => boolean;
  mayDelete: boolean;
}

/** What a sealed one is, as the Trash shows it, which the server's list can't say. */
export type Described = Pick<StoredAttachment, 'mime' | 'name' | 'size' | 'width' | 'height' | 'duration'>;

export interface KeeperState {
  /** Photos and files in the Trash, newest there first; null until the server's been asked. */
  trash: StoredAttachment[] | null;
  /** Why the list may be out of date. */
  problem: 'offline' | 'error' | null;
}

const HOLDERS = 'attachmentHolders';
/** Photos and files copied to be sealed or opened (`resealVault`), each with its copy, waiting to be deleted. */
const REPLACED = 'replacedAttachments';

/** One replaced, and its copy: null for a video's still that couldn't be copied, which no copy waits for. */
type Replaced = { id: string; by: string | null };
/** A sweep after a sync at most this often; the Trash asks for one whenever it opens. */
const EVERY_MS = 10 * 60_000;

/**
 * Keeps the server's photos and files in step with the entries: after a sync, at most every 10 minutes, it sends
 * those no entry holds to the Trash, brings back those held again, and deletes those 30 days there (`planSweep`),
 * from Drive and this device. The Trash shows what it found, to put back or delete at once.
 */
export class AttachmentKeeper {
  private state: KeeperState = { trash: null, problem: null };
  private listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  private metaQueue: Promise<unknown> = Promise.resolve();
  private last = 0;
  private view: (() => SweepView) | null = null;
  /** What each sealed one turned out to be, opened here. */
  private described = new Map<string, Described>();

  constructor(
    private api: AttachmentApi,
    private meta: { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void> },
    private forget: (id: string) => Promise<void>,
    private now: () => number = Date.now,
    /** What a sealed one is, from its start (`PhotoService.sealedFacts`); null in a vault locked here. */
    private describe: (id: string) => Promise<Described | null> = async () => null,
  ) {}

  getState = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private publish(change: Partial<KeeperState>) {
    this.state = { ...this.state, ...change };
    this.listeners.forEach((l) => l());
  }

  /**
   * Shows the Trash. The server knows nothing of a sealed one but its size, so each is opened here to say what it is,
   * and shown again once it's known.
   */
  private show(all: StoredAttachment[]) {
    const trash = all.filter((a) => a.trashed_at !== null).sort((a, b) => b.trashed_at! - a.trashed_at!);
    const told = () => trash.map((a) => (a.sealed ? { ...a, ...this.described.get(a.id) } : a));
    this.publish({ trash: told(), problem: null });
    const shown = this.state.trash;
    const unknown = trash.filter((a) => a.sealed && !this.described.has(a.id));
    if (!unknown.length) return;
    void Promise.all(
      unknown.map(async (a) => {
        const facts = await this.describe(a.id).catch(() => null);
        if (facts) this.described.set(a.id, facts);
        return !!facts;
      }),
    ).then((found) => {
      // Unless a newer list has been shown since.
      if (found.some(Boolean) && this.state.trash === shown) this.publish({ trash: told() });
    });
  }

  /** Where the entries come from, kept current by whoever has them. */
  watch(view: () => SweepView) {
    this.view = view;
  }

  /**
   * Sweeps, unless one ran in the last 10 minutes; `now` sweeps anyway. One already running is waited for. Before a
   * sync has finished, it only fetches the list to show.
   */
  sweep(now = false): Promise<void> {
    if (this.running) return this.running;
    if (!this.view || (!now && this.now() - this.last < EVERY_MS)) return Promise.resolve();
    const initial = this.view();
    if (initial.ready) this.last = this.now();
    this.running = this.run().finally(() => (this.running = null));
    return this.running;
  }

  private serializeMeta<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.metaQueue.then(fn);
    this.metaQueue = run.catch(() => undefined);
    return run;
  }

  /** Chunks `api.mark` calls into batches of at most 500 items (`trash.length + keep.length <= 500`) to stay within server limits. */
  private async markChunked(trash: { id: string; from: string | null; name: string | null }[], keep: string[]): Promise<void> {
    const MAX_BATCH = 500;
    let ti = 0;
    let ki = 0;
    while (ti < trash.length || ki < keep.length) {
      const tSlice = trash.slice(ti, ti + MAX_BATCH);
      ti += tSlice.length;
      const kBudget = MAX_BATCH - tSlice.length;
      const kSlice = kBudget > 0 ? keep.slice(ki, ki + kBudget) : [];
      ki += kSlice.length;
      if (tSlice.length || kSlice.length) {
        await this.api.mark({ trash: tSlice, keep: kSlice });
      }
    }
  }

  /** Notes photos and files replaced by copies (`resealVault`), to delete at the next sweep once their copies are up. */
  async replaced(pairs: Replaced[]): Promise<void> {
    if (!pairs.length) return;
    await this.serializeMeta(async () => {
      const kept = await this.pendingReplaced();
      // A copy replaced in turn (encrypted, then not, before the first copy went up): the first waits for the newest.
      const newest = new Map(pairs.map((p) => [p.id, p.by]));
      const followed = kept.map((k) => (k.by && newest.has(k.by) ? { ...k, by: newest.get(k.by)! } : k));
      await this.meta.set(REPLACED, [...followed.filter((k) => !newest.has(k.id)), ...pairs]);
    });
  }

  private async pendingReplaced(): Promise<Replaced[]> {
    const kept = await this.meta.get(REPLACED);
    return Array.isArray(kept) ? (kept as Replaced[]) : [];
  }

  /**
   * Deletes the ones replaced by copies, straight away rather than after 30 days in the Trash, as each copy is in its
   * place: once the copy is on the server, and no entry here holds the old one. One an entry here still holds (a
   * template's copy in another vault) is left to the usual sweep. Answers whether any went.
   */
  /** Reads every card freshly and verifies no encrypted vault locked mid-sweep; returns null if deletion isn't safe. */
  private async safeFreshHeld(view: SweepView): Promise<Set<string> | null> {
    if (!view.mayDelete) return null;
    const cards = [...(await view.fresh())];
    // Re-check view after async IDB read: if an encrypted vault locked mid-read, `cards` may hold sealed stubs.
    const after = this.view?.();
    if (!after?.mayDelete || cards.some((c) => isSealed(c))) return null;
    return new Set(cards.flatMap((c) => heldBy(c).map((h) => h.id)));
  }

  private async dropReplaced(view: SweepView, stored: StoredAttachment[]): Promise<boolean> {
    const pairs = await this.pendingReplaced();
    if (!pairs.length || !view.mayDelete) return false;
    const there = new Map(stored.map((a) => [a.id, a]));
    const ready = pairs.filter((p) => !p.by || there.has(p.by));
    // Reading every card is for those whose copies are up, not for every sweep while one waits.
    if (!ready.length) return false;
    const held = await this.safeFreshHeld(view);
    if (!held) return false;
    const done = new Set(ready.filter((p) => held.has(p.id) || !there.has(p.id)).map((p) => p.id));
    const going = ready.filter((p) => !done.has(p.id)).map((p) => p.id);
    const toTrash = going.filter((id) => there.get(id)!.trashed_at === null);
    if (toTrash.length) await this.markChunked(toTrash.map((id) => ({ id, from: null, name: null })), []);
    for (const id of going) {
      const result = await this.api.remove(id);
      if (result === 'ok' || result === 'gone') await this.forget(id);
      if (result === 'ok' || result === 'gone' || result === 'in_use') done.add(id);
    }
    // Re-read & write serialized so pairs queued by resealVaults while deletions were in flight aren't dropped.
    await this.serializeMeta(async () => {
      const latest = await this.pendingReplaced();
      await this.meta.set(REPLACED, latest.filter((p) => !done.has(p.id)));
    });
    return going.length > 0;
  }

  private async run() {
    try {
      let stored = await this.api.list();
      // Re-read view AFTER async network fetch so vault lock/sync state is never stale.
      let view = this.view?.();
      if (!view) return;
      if (!view.ready) return this.show(stored);
      // Surface currently trashed items right away on first load so Trash thumbnails begin hydrating
      // immediately instead of waiting for IDB holder reads + full-vault sweep over thousands of cards.
      const showedInitial = this.state.trash === null;
      if (showedInitial) this.show(stored);
      const dropped = await this.dropReplaced(view, stored);
      if (dropped) {
        stored = await this.api.list();
        view = this.view?.();
        if (!view?.ready) return this.show(stored);
      }
      const kept = await this.meta.get(HOLDERS);
      const holders = new Map<string, Holder>(kept && typeof kept === 'object' ? (Object.entries(kept) as [string, Holder][]) : []);
      const plan = planSweep({ stored, cards: view.cards(), judges: view.judges, mayDelete: view.mayDelete, holders, now: this.now() });
      if (plan.remove.length) {
        // The entries drawn may be a moment behind what the sync just brought; deleting for good waits for none.
        const held = await this.safeFreshHeld(view);
        if (!held) {
          plan.remove = [];
        } else {
          plan.keep.push(...plan.remove.filter((id) => held.has(id)));
          plan.remove = plan.remove.filter((id) => !held.has(id));
        }
      }
      // A sealed one's name stays on the device: the server keeps none for it.
      const sealed = new Set(stored.filter((a) => a.sealed).map((a) => a.id));
      const trash = plan.trash.map((t) => (sealed.has(t.id) ? { ...t, name: null } : t));
      if (trash.length || plan.keep.length) await this.markChunked(trash, plan.keep);
      for (const id of plan.remove) {
        const result = await this.api.remove(id);
        if (result === 'ok' || result === 'gone') await this.forget(id);
      }
      await this.meta.set(HOLDERS, Object.fromEntries(plan.holders));
      const changed = plan.trash.length > 0 || plan.keep.length > 0 || plan.remove.length > 0;
      if (changed) {
        this.show(await this.api.list());
      } else if (!showedInitial || dropped) {
        this.show(stored);
      }
    } catch (err) {
      this.publish({ problem: err instanceof SyncOffline ? 'offline' : 'error' });
      if (!(err instanceof SyncOffline)) console.error('Checking photos and files failed', err);
    }
  }

  /** Takes one out of the Trash, once it's back in an entry. Offline, the next sweep finds it held and does it. */
  async restore(id: string): Promise<void> {
    if (this.state.trash) this.publish({ trash: this.state.trash.filter((a) => a.id !== id) });
    await this.api.mark({ trash: [], keep: [id] }).catch(() => undefined);
  }

  /** Deletes one in the Trash for good, now. */
  async deleteForever(id: string): Promise<DeleteResult> {
    const result = await this.api.remove(id);
    if (result === 'ok' || result === 'gone') {
      await this.forget(id);
      if (this.state.trash) this.publish({ trash: this.state.trash.filter((a) => a.id !== id) });
    } else if (result === 'in_use') {
      this.show(await this.api.list());
    }
    return result;
  }
}
