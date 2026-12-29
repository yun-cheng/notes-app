import type { ChatFolder } from '../domain/chatFolders';
import { EMPTY_DOC, type AiAccess, type Card, type CardAuthor, type CardColor, type CardFeedSource, type CardLocation, type CardPayload, type CardRecord, type CardReply, type JSONNode, type LiveLocation, type MediaKind, type PreviewStyle, type Repeat, type SentTranslation, type TelegramSource, type Vault } from '../domain/types';
import { AI_DEFAULT_ACCESS_KEY, CHAT_FOLDERS_KEY, PENDING_VAULT_OPS_KEY, applyVaultChanges, enqueueVaultOp, newLocalVault, overlayPendingVaults, spaceName, type PendingVaultOp, type VaultChanges } from './vaultOps';
import type { Backup } from '../domain/backup';
import type { Reactions } from '../domain/reactions';
import { CONFLICT_COPY_SUFFIX, sameJson } from '../domain/conflictCopy';
import { canRedo, canUndo, changedFields, isTextChange, revertCard, type Change, type ChangeEntry } from '../domain/changes';
import { isBlank, storedPages } from '../domain/content';
import { VaultSealed } from '../crypto/keyring';
import { isEncryptedPayload } from '../crypto/vaultKeys';
import { rehomeCards } from '../domain/rehome';
import { changeType, retypePatch, type EntryType } from '../domain/retype';
import { noJournal, type CardPatch, type Journal, type JournalOp } from './journal';
import type { CommentCount, SharedCard, VaultShare } from '../sync/protocol';
import type { CardStore, PayloadCodec } from './types';

/** Marks a stand-in for a card that couldn't be decrypted. It must never be written back. */
export const SEALED = Symbol('sealed');

/** What a card in a locked encrypted vault looks like to the app: nothing but its ID, vault and dates. */
function sealedCard(record: CardRecord): Card {
  const card: Card = { id: record.id, vaultId: record.vault_id, updatedAt: record.updated_at, deleted: record.deleted, seq: record.seq, createdAt: 0, type: 'note', title: '', content: EMPTY_DOC, tags: [] };
  return Object.assign(card, { [SEALED]: true });
}

export const isSealed = (card: Card) => (card as { [SEALED]?: boolean })[SEALED] === true;

/** One thing the user did: every write asked for in the same breath. Its changes are logged, and undone, together. */
interface Action {
  id: string;
  /** Named by the caller with `action()`, to undo it later. Its changes stay their own, never joined to typing. */
  explicit: boolean;
  /** Done by the app on its own, by a setting, rather than by someone's hand (`ChangeEntry.auto`). */
  auto?: boolean;
}

// Not from `newId`, which names cards.
const newAction = (): Action => ({ id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`, explicit: false });

/** The change log keeps this many changes; older ones are in each entry's own history on the server. */
export const LOG_LIMIT = 500;
const TRIM_EVERY = 50;
/** Typing saves this close together are one change, until it has grown this long. */
const JOIN_GAP = 5 * 60_000;
const JOIN_SPAN = 30 * 60_000;

/** A change with the card it was made to, as that card is now. */
export interface ChangeRow {
  change: Change;
  current: Card | undefined;
}

export interface ImportResult {
  added: number;
  updated: number;
  skipped: number;
}

/** All card writes go through here, one at a time, so overlapping saves can't overwrite each other. */
/** What a new entry can start with besides its words: a tint, previews, being a template, a location, author, or reply. */
interface EntryExtras {
  color?: CardColor;
  preview?: PreviewStyle;
  template?: boolean;
  location?: CardLocation | null;
  liveLocation?: LiveLocation | null;
  silent?: boolean;
  expiresAt?: number | null;
  viewOnce?: boolean;
  author?: CardAuthor | null;
  replyTo?: CardReply | null;
  pinnedAt?: number | null;
  reactions?: Reactions | null;
  telegram?: TelegramSource | null;
  feed?: CardFeedSource | null;
  forwardedFrom?: string | null;
  editedAt?: number | null;
  sentTranslation?: SentTranslation | null;
  archived?: boolean;
  service?: boolean | 'pinned';
  call?: import('../domain/calls').CallInfo | null;
}

/** Only those set, so an entry without them looks as entries always have. */
const extras = ({ color, preview, template, location, liveLocation, silent, expiresAt, viewOnce, author, replyTo, pinnedAt, reactions, telegram, feed, forwardedFrom, editedAt, sentTranslation, archived, service, call }: EntryExtras) => ({
  ...(color ? { color } : {}),
  ...(preview ? { preview } : {}),
  ...(template ? { template: true } : {}),
  ...(location ? { location } : {}),
  ...(liveLocation ? { liveLocation } : {}),
  ...(silent ? { silent: true } : {}),
  ...(expiresAt ? { expiresAt } : {}),
  ...(viewOnce ? { viewOnce: true } : {}),
  ...(author ? { author } : {}),
  ...(replyTo ? { replyTo } : {}),
  ...(pinnedAt ? { pinnedAt } : {}),
  ...(reactions && Object.keys(reactions).length ? { reactions } : {}),
  ...(telegram ? { telegram } : {}),
  ...(feed ? { feed } : {}),
  ...(forwardedFrom ? { forwardedFrom } : {}),
  ...(editedAt ? { editedAt } : {}),
  ...(sentTranslation ? { sentTranslation } : {}),
  ...(archived ? { archived: true } : {}),
  ...(service ? { service } : {}),
  ...(call ? { call } : {}),
});

/** The longest a change waits to be drawn together with those asked for after it. */
const HOLD_MS = 250;

export class CardRepository {
  private queue: Promise<unknown> = Promise.resolve();
  /** Work asked for and not done yet, the one running included. */
  private unfinished = 0;
  private whenIdle = new Set<() => void>();
  private vault: Vault | null = null;
  private uncommitted: JournalOp[] = [];
  private pendingReplay: JournalOp[] | null = null;
  private replayed = false;
  /** Cards known to be in encrypted vaults. Their edits skip the plaintext journal. */
  private encryptedIds = new Set<string>();
  /** Called after any local change, so sync can be scheduled. */
  onChange: (() => void) | null = null;
  private metaListeners = new Set<() => void>();
  subscribeMeta(listener: () => void): () => void {
    this.metaListeners.add(listener);
    return () => this.metaListeners.delete(listener);
  }
  private notifyMeta() {
    this.metaListeners.forEach((l) => l());
  }
  private pending: Action | null = null;
  private logged = 0;

  constructor(
    readonly store: CardStore,
    private codec: PayloadCodec,
    private now: () => number = Date.now,
    readonly newId: () => string = () => crypto.randomUUID(),
    private journal: Journal = noJournal,
    /** The account's own main vault, which new cards go into. Other vaults may be older, if shared. */
    private mainVaultId?: string,
  ) {}

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    this.unfinished++;
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => this.finished(),
      () => this.finished(),
    );
    return run;
  }

  private finished() {
    if (!--this.unfinished) this.whenIdle.forEach((tell) => tell());
  }

  /**
   * Calls back with every record now and after any change, as the store does, but once for changes asked for together:
   * each told on its own draws the whole page again, and looks for seconds as if only some had changed. A change with
   * nothing behind it is told at once, and none waits longer than `HOLD_MS`.
   */
  subscribeCards(listener: (records: CardRecord[]) => void): () => void {
    let held: CardRecord[] | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let told = false;
    const tell = () => {
      clearTimeout(timer);
      timer = undefined;
      if (!held) return;
      const records = held;
      held = null;
      told = true;
      listener(records);
    };
    const stop = this.store.subscribe((records) => {
      held = records;
      // The first are what the app opens with, so they never wait.
      if (!told || this.unfinished < 2) tell();
      else timer ??= setTimeout(tell, HOLD_MS);
    });
    this.whenIdle.add(tell);
    return () => {
      stop();
      this.whenIdle.delete(tell);
      clearTimeout(timer);
    };
  }

  private async defaultVault(): Promise<Vault> {
    if (this.vault) return this.vault;
    const vaults = await this.store.listVaults();
    let vault = vaults.find((v) => v.id === this.mainVaultId) ?? vaults.sort((a, b) => a.created_at - b.created_at)[0];
    if (!vault) {
      vault = { id: this.newId(), name: 'Personal', owner_id: 'local', lock: 'none', ai_access: 'off', created_at: this.now(), pin: null, hidden: false };
      await this.store.putVaults([vault]);
    }
    this.vault = vault;
    return vault;
  }

  init(): Promise<Vault> {
    return this.enqueue(async () => {
      const vault = await this.defaultVault();
      await this.replayJournal();
      await this.store.trimChanges(LOG_LIMIT);
      return vault;
    });
  }

  /** The action that writes asked for right now belong to. It ends with this turn of the event loop. */
  private acting(): Action {
    if (!this.pending) {
      this.pending = newAction();
      queueMicrotask(() => (this.pending = null));
    }
    return this.pending;
  }

  /**
   * Names the action under way, so it can be undone later by that name. Call it right before the writes, which
   * must all be asked for without waiting in between: `const action = repo.action(); await Promise.all(...)`. `more`
   * has the writes asked for next join an earlier one, for a long import saved as it goes.
   */
  action({ auto = false, more }: { auto?: boolean; more?: string } = {}): string {
    const action = this.acting();
    if (more) action.id = more;
    action.explicit = true;
    if (auto) action.auto = true;
    return action.id;
  }

  private ensurePendingReplay(): void {
    if (!this.replayed && this.pendingReplay === null) {
      this.pendingReplay = this.journal.load();
    }
  }

  private saveJournal(): void {
    this.journal.save(this.replayed ? this.uncommitted : [...(this.pendingReplay ?? []), ...this.uncommitted]);
  }

  private scrubJournalForEncrypted(ids?: ReadonlySet<string>): void {
    const match = (op: JournalOp) => op.kind === 'update' && (ids ? ids.has(op.id) : this.encryptedIds.has(op.id));
    let changed = false;
    const nextUncommitted = this.uncommitted.filter((op) => !match(op));
    if (nextUncommitted.length !== this.uncommitted.length) {
      this.uncommitted = nextUncommitted;
      changed = true;
    }
    if (this.pendingReplay) {
      const nextPending = this.pendingReplay.filter((op) => !match(op));
      if (nextPending.length !== this.pendingReplay.length) {
        this.pendingReplay = nextPending;
        changed = true;
      }
    }
    if (changed) this.saveJournal();
  }

  private async replayJournal(): Promise<void> {
    // Only edits are journaled. A diary write from before the diary was a vault, or an edit targeting a card
    // that is now sealed in a locked E2EE vault, is skipped cleanly so a stale journal never bricks boot.
    // Transient storage/IDB errors (e.g. StrictMode close mid-init) propagate without wiping uncommitted ops.
    this.ensurePendingReplay();
    const ops = this.pendingReplay ?? [];
    // Track each card's initial persisted timestamp before replay so 2nd+ uncommitted edits to the same card aren't skipped.
    const initialUpdatedAt = new Map<string, number>();
    for (const op of ops) {
      if (op.kind !== 'update') continue;
      const card = await this.read(op.id);
      if (!card || isSealed(card) || this.secret(op.id, card.vaultId)) continue;
      if (!initialUpdatedAt.has(op.id)) initialUpdatedAt.set(op.id, card.updatedAt);
      if (initialUpdatedAt.get(op.id)! >= op.at) continue;
      try {
        await this.applyUpdate(card, op.patch, newAction());
      } catch (err) {
        if (err instanceof VaultSealed) {
          console.warn('Skipping crash-journal entry for sealed card', op.id);
          continue;
        }
        throw err;
      }
    }
    this.replayed = true;
    this.pendingReplay = null;
    this.saveJournal();
  }

  /** Records `ops` synchronously before queueing the real write, and forgets them once that write lands. */
  private journaled<T>(ops: JournalOp[], work: () => Promise<T>): Promise<T> {
    this.ensurePendingReplay();
    this.uncommitted.push(...ops);
    this.saveJournal();
    return this.enqueue(work).finally(() => {
      const landed = new Set(ops);
      this.uncommitted = this.uncommitted.filter((op) => !landed.has(op));
      this.saveJournal();
    });
  }

  /** Synchronous decode fast path; returns `null` when async WebCrypto decryption is required. */
  decodeSync(record: CardRecord): Card | null {
    if (!this.codec.decodeSync) return null;
    if (this.codec.isEncrypted?.(record.vault_id)) this.encryptedIds.add(record.id);
    else this.encryptedIds.delete(record.id);
    const payload = this.codec.decodeSync(record.payload, { id: record.id, vaultId: record.vault_id });
    if (payload === undefined) return null;
    if (!payload) return sealedCard(record);
    return { ...payload, id: record.id, vaultId: record.vault_id, updatedAt: record.updated_at, deleted: record.deleted, seq: record.seq } as Card;
  }

  async decode(record: CardRecord): Promise<Card> {
    if (this.codec.isEncrypted?.(record.vault_id)) this.encryptedIds.add(record.id);
    else this.encryptedIds.delete(record.id);
    return this.unpack(record);
  }

  /** Reads a record without taking it for where its card is now, which an old record in the change log may not say. */
  private async unpack(record: CardRecord): Promise<Card> {
    const payload = await this.codec.decode(record.payload, { id: record.id, vaultId: record.vault_id });
    if (!payload) return sealedCard(record);
    return { ...payload, id: record.id, vaultId: record.vault_id, updatedAt: record.updated_at, deleted: record.deleted, seq: record.seq } as Card;
  }

  private async encode(card: Card): Promise<CardRecord> {
    if (this.codec.isEncrypted?.(card.vaultId)) this.encryptedIds.add(card.id);
    else this.encryptedIds.delete(card.id);
    return this.pack(card, card.vaultId);
  }

  /** The card as a record stored the way `vaultId` stores its cards. */
  private async pack(card: Card, vaultId: string): Promise<CardRecord> {
    if (isSealed(card)) throw new Error('A locked card cannot be saved');
    const { id, vaultId: _own, updatedAt, deleted, seq, ...payload } = card;
    const expiresAt = typeof card.expiresAt === 'number' && Number.isFinite(card.expiresAt) && card.expiresAt > 0 ? card.expiresAt : undefined;
    return {
      id,
      vault_id: vaultId,
      updated_at: updatedAt,
      deleted,
      seq,
      payload: await this.codec.encode(payload as CardPayload, { id, vaultId }),
      ...(expiresAt !== undefined ? { expires_at: expiresAt } : {}),
      ...(card.silent ? { silent: true } : {}),
    };
  }

  /** The journal is plaintext, so edits to encrypted cards skip it, trading crash safety for secrecy. */
  private secret(id: string, vaultId?: string): boolean {
    return this.encryptedIds.has(id) || (!!vaultId && !!this.codec.isEncrypted?.(vaultId));
  }

  /** Resolves once every write already queued on this repository has finished. */
  settled(): Promise<void> {
    return this.enqueue(async () => undefined);
  }

  /** Guarantees every local mutation gets a strictly newer timestamp so in-flight `markSynced` never drops same-ms edits. */
  private nextUpdatedAt(prev: number): number {
    return Math.max(this.now(), prev + 1);
  }

  /**
   * Changes a card as `change` says of it as it's stored at that moment, in turn with every other write, so nothing
   * written meanwhile is lost; and not as anyone's action: it's the app's own upkeep (holding a photo's copy in place
   * of the photo), not a change to undo. `change` answers null to leave it as it is.
   */
  rewrite(id: string, change: (card: Card) => CardPatch | null): Promise<Card | undefined> {
    return this.enqueue(async () => {
      const card = await this.read(id);
      if (!card || isSealed(card)) return card;
      const patch = change(card);
      return patch ? this.write({ ...card, ...patch, updatedAt: this.nextUpdatedAt(card.updatedAt) } as Card) : card;
    });
  }

  /** Decodes every synced readable card in a vault into plaintext payloads for crash-safe E2EE decryption upload. */
  decryptedVaultPayloads(vaultId: string): Promise<{ id: string; payload: string; updated_at: number; seq?: number }[]> {
    return this.enqueue(async () => {
      const out: { id: string; payload: string; updated_at: number; seq?: number }[] = [];
      for (const record of await this.store.listCards()) {
        // Local-only unsynced cards (e.g. blank drafts with seq === 0) don't exist on the server; `recodeVault` handles them locally.
        if (record.vault_id !== vaultId || record.seq === 0) continue;
        const card = await this.decode(record);
        if (isSealed(card)) continue;
        const { id, vaultId: _own, updatedAt, deleted: _del, seq, ...payload } = card;
        out.push({ id, payload: JSON.stringify(payload), updated_at: Math.max(updatedAt, this.now()), ...(seq > 0 ? { seq } : {}) });
      }
      return out;
    });
  }

  /** Stores every readable card in a vault again, after its encryption was turned on or off. */
  recodeVault(vaultId: string, synced?: ReadonlyMap<string, { seq: number; updated_at: number }>): Promise<number> {
    return this.enqueue(async () => {
      const records: CardRecord[] = [];
      const alreadySynced: { id: string; updated_at: number; seq: number }[] = [];
      for (const record of await this.store.listCards()) {
        if (record.vault_id !== vaultId) continue;
        const card = await this.decode(record);
        if (isSealed(card)) continue;
        const s = synced?.get(card.id);
        const nextCard = s ? { ...card, seq: s.seq, updatedAt: s.updated_at } : card;
        records.push(await this.encode(nextCard));
        if (s) alreadySynced.push({ id: card.id, updated_at: s.updated_at, seq: s.seq });
      }
      if (records.length) {
        await this.store.putCards(records);
        for (const s of alreadySynced) await this.store.markSynced(s.id, s.updated_at, s.seq);
        this.onChange?.();
      }
      if (this.codec.isEncrypted?.(vaultId)) {
        this.scrubJournalForEncrypted(new Set(records.map((r) => r.id)));
      }
      // Logged changes are stored the way the vault stored its cards then, which is no longer how it does.
      await this.forget((entry) => entry.after.vault_id === vaultId || entry.beforeVault === vaultId);
      return records.length;
    });
  }

  /** Whether a card with this ID is on this device and not deleted: not in the Trash, and not undone. */
  async isKept(id: string): Promise<boolean> {
    const record = await this.store.getCard(id);
    return !!record && !record.deleted;
  }

  /** Reads and decodes a single card by ID from the local store, if present. */
  getCard(id: string): Promise<Card | undefined> {
    return this.read(id);
  }

  private async read(id: string): Promise<Card | undefined> {
    const record = await this.store.getCard(id);
    return record && this.decode(record);
  }

  /** Saves a card. With an `action`, the change from `before` (the card as it was, if it was) goes in the change log. */
  private async write(card: Card, action?: Action, before?: Card): Promise<Card> {
    const record = await this.encode(card);
    const prior = action && (await this.store.getCard(card.id));
    await this.store.putCards([record]);
    if (action) {
      try {
        await this.log(action, prior, prior && (before ?? (await this.unpack(prior))), card, record);
      } catch (err) {
        // The card is saved; only its place in the history is lost.
        console.error('Logging a change failed', err);
      }
    }
    this.onChange?.();
    return card;
  }

  /** Saves several cards as one write and one action: all of them or, if it fails, none. */
  private async writeAll(changes: { before: Card; card: Card }[], action: Action): Promise<void> {
    if (!changes.length) return;
    const records = await Promise.all(changes.map(({ card }) => this.encode(card)));
    const priors = await Promise.all(records.map((r) => this.store.getCard(r.id)));
    await this.store.putCards(records);
    try {
      const entries = changes.flatMap(({ before, card }, i) => {
        const prior = priors[i];
        const fields = prior && !isBlank(before) ? changedFields(before, card) : [];
        return prior && fields.length ? [this.logEntry(action, prior, card.updatedAt, records[i], fields)] : [];
      });
      await this.store.putChanges(entries);
      const trims = Math.floor(this.logged / TRIM_EVERY);
      this.logged += entries.length;
      if (Math.floor(this.logged / TRIM_EVERY) > trims) await this.store.trimChanges(LOG_LIMIT);
    } catch (err) {
      // The cards are saved; only their place in the history is lost.
      console.error('Logging changes failed', err);
    }
    this.onChange?.();
  }

  private logEntry(action: Action, prior: CardRecord | null, at: number, after: CardRecord, fields: string[]): ChangeEntry {
    return { at, until: at, group: action.id, cardId: after.id, before: prior, after, fields, ...(action.auto ? { auto: true } : {}) };
  }

  private async log(action: Action, prior: CardRecord | undefined, before: Card | undefined, card: Card, record: CardRecord): Promise<void> {
    // A card opened and left empty isn't there yet as far as the user can tell, so its first words make it.
    const made = !prior || !before || isBlank(before);
    if (made && isBlank(card)) return;
    const fields = made ? [] : changedFields(before, card);
    if (!made && !fields.length) return;
    const typed = !action.explicit && (made || isTextChange(fields));
    const at = card.updatedAt;

    const last = typed && !made ? await this.store.lastChange() : undefined;
    if (
      last?.joins &&
      last.undoneAt === undefined &&
      last.cardId === card.id &&
      // Nothing from another device landed in between.
      last.after.updated_at === prior!.updated_at &&
      last.after.vault_id === record.vault_id &&
      at - last.until <= JOIN_GAP &&
      at - last.at <= JOIN_SPAN
    ) {
      const joined = last.before ? [...new Set([...last.fields, ...fields])].sort() : [];
      await this.store.putChanges([{ ...last, after: record, until: at, fields: joined }]);
      return;
    }

    const entry = this.logEntry(action, made ? null : prior!, at, record, fields);
    if (typed) entry.joins = true;
    const moved = entry.before && entry.before.vault_id !== record.vault_id;
    if (moved) {
      entry.beforeVault = prior!.vault_id;
      entry.before = await this.pack(before!, record.vault_id);
    }
    await this.store.putChanges([entry]);
    if (moved) await this.forgetReadable(card.id, record.vault_id);
    if (++this.logged % TRIM_EVERY === 0) await this.store.trimChanges(LOG_LIMIT);
  }

  private async forget(match: (entry: ChangeEntry) => boolean): Promise<void> {
    const gone = (await this.store.listChanges()).filter(match).map((entry) => entry.n!);
    if (gone.length) await this.store.deleteChanges(gone);
  }

  /** After a card went into an encrypted vault, drops what the log holds of it from before, which anyone could read. */
  private async forgetReadable(cardId: string, vaultId: string): Promise<void> {
    if (!this.codec.isEncrypted?.(vaultId)) return;
    await this.forget((entry) => entry.cardId === cardId && !this.codec.isEncrypted?.(entry.after.vault_id));
  }

  // The change log: what this device changed, newest last, for the history and for undo.

  /** A logged change with its cards readable, if their vault's key is open. */
  /** Log records already read, by what's stored and the keys open then: the log is read again at each change to it. */
  private opened = new Map<string, Card>();

  async decodeChange(entry: ChangeEntry): Promise<Change> {
    const { before: beforeRecord, beforeVault, after: afterRecord, joins: _joins, n, ...rest } = entry;
    // Kept only with a codec that says when its keys change; without one, what was read can't be trusted later.
    const generation = this.codec.getGeneration?.();
    const open = async (record: CardRecord) => {
      const key = generation === undefined ? null : `${generation}|${record.id}|${record.updated_at}|${record.deleted}|${record.vault_id}|${record.payload}`;
      const known = key && this.opened.get(key);
      if (known) return known;
      let card: Card;
      try {
        card = await this.unpack(record);
      } catch {
        // Stored under a key that has since changed. It can't be read again.
        card = sealedCard(record);
      }
      if (key) {
        if (this.opened.size > 4000) this.opened.clear();
        this.opened.set(key, card);
      }
      return card;
    };
    const after = await open(afterRecord);
    const before = beforeRecord && { ...(await open(beforeRecord)), vaultId: beforeVault ?? beforeRecord.vault_id };
    return { ...rest, n: n!, before, after, sealed: isSealed(after) || (!!before && isSealed(before)) };
  }

  /** The whole log, oldest first, each change with its card as it is now. It waits for writes under way. */
  readChanges(): Promise<ChangeRow[]> {
    return this.enqueue(async () => {
      const cards = new Map<string, Promise<Card | undefined>>();
      const current = (id: string) => cards.get(id) ?? cards.set(id, this.read(id)).get(id)!;
      return Promise.all(
        (await this.store.listChanges()).map(async (entry) => ({ change: await this.decodeChange(entry), current: await current(entry.cardId) })),
      );
    });
  }

  /**
   * Takes logged changes back, or puts undone ones back, and gives the ones it did. A change is left alone when
   * its card no longer holds what the change (or its undo) left, or can't be read or written right now. The
   * reverting write isn't itself logged: the change is marked undone instead, and can be redone.
   */
  revert(ns: number[], direction: 'undo' | 'redo'): Promise<number[]> {
    return this.enqueue(async () => {
      const done: number[] = [];
      // Saved together once all are worked out, so a card two changes touched is read from here the second time.
      const cards = new Map<string, Card>();
      const records = new Map<string, CardRecord>();
      const entries: ChangeEntry[] = [];
      const moved = new Map<string, string>();
      let stamp: number | undefined;
      // Newest first to undo, oldest first to redo, so two changes to one card come off in order.
      for (const n of [...new Set(ns)].sort((a, b) => (direction === 'undo' ? b - a : a - b))) {
        const entry = await this.store.getChange(n);
        const current = entry && (cards.get(entry.cardId) ?? (await this.read(entry.cardId)));
        if (!entry || !current || isSealed(current)) continue;
        const change = await this.decodeChange(entry);
        if (!(direction === 'undo' ? canUndo(change, current) : canRedo(change, current))) continue;
        const at = this.nextUpdatedAt(current.updatedAt);
        const next = { ...revertCard(current, change, direction), updatedAt: at };
        try {
          records.set(next.id, await this.encode(next));
        } catch {
          continue;
        }
        cards.set(next.id, next);
        stamp ??= at;
        const { undoneAt: _was, ...live } = entry;
        entries.push(direction === 'undo' ? { ...entry, undoneAt: stamp } : { ...live, redoneAt: stamp });
        if (next.vaultId !== current.vaultId) moved.set(next.id, next.vaultId);
        done.push(n);
      }
      if (!done.length) return done;
      try {
        await this.store.putCards([...records.values()]);
      } catch (err) {
        console.error('Putting changes back failed', err);
        return [];
      }
      await this.store.putChanges(entries);
      for (const [id, vaultId] of moved) await this.forgetReadable(id, vaultId);
      this.onChange?.();
      return done;
    });
  }

  /**
   * Takes back a change this device didn't make, read from the server's history, as undo would: only the fields
   * it set, and only while the card still holds what it left. Unlike undo this is a change of its own in the
   * log, so it can be undone in turn. Gives the action it's logged as, or nothing when it can't be done.
   */
  takeBack(change: Change): Promise<string | undefined> {
    const action = this.acting();
    action.explicit = true;
    return this.enqueue(async () => {
      const current = await this.read(change.cardId);
      if (!current || isSealed(current) || !canUndo(change, current)) return undefined;
      await this.write({ ...revertCard(current, change, 'undo'), updatedAt: this.nextUpdatedAt(current.updatedAt) }, action, current);
      return action.id;
    });
  }

  private lastCreated = 0;

  /** Creation times never repeat, so entries saved together keep the order they were typed in. */
  private async newEnvelope(id: string, vaultId?: string, createdAt?: number) {
    const target = vaultId ?? (await this.defaultVault()).id;
    const at = Math.max(this.now(), this.lastCreated + 1);
    this.lastCreated = at;
    // An entry written for another day says so in `createdAt`; it was still saved now.
    return { id, vaultId: target, updatedAt: at, createdAt: createdAt ?? at, deleted: false, seq: 0 };
  }

  /** `createdAt` writes it on another day than today. */
  /** With `stack`, a stack of those entries; with `template`, a template. */
  createNote(
    init: { id?: string; title?: string; content?: JSONNode; pages?: JSONNode[]; stack?: string[]; media?: MediaKind | null; batch?: string | null; tags?: string[]; vaultId?: string; createdAt?: number } & EntryExtras = {},
  ): Promise<Card> {
    const id = init.id ?? this.newId();
    if (init.vaultId && this.codec.isEncrypted?.(init.vaultId)) this.encryptedIds.add(id);
    const action = this.acting();
    return this.enqueue(async () =>
      this.write(
        {
          ...(await this.newEnvelope(id, init.vaultId, init.createdAt)),
          type: 'note',
          title: init.title ?? '',
          content: init.content ?? EMPTY_DOC,
          tags: init.tags ?? [],
          ...(init.pages?.length ? { pages: init.pages } : {}),
          ...(init.stack ? { stack: init.stack } : {}),
          ...(init.media ? { media: init.media } : {}),
          ...(init.batch ? { batch: init.batch } : {}),
          ...extras(init),
        },
        action,
      ),
    );
  }

  createTodo(init: {
    id?: string;
    title: string;
    due?: string | null;
    dueTime?: string | null;
    start?: string | null;
    repeat?: Repeat | null;
    content?: JSONNode;
    /** A pasted card's pages after the first. */
    pages?: JSONNode[];
    tags?: string[];
    vaultId?: string;
    done?: boolean;
    /** Open, but waiting on someone or something. */
    waiting?: boolean;
    createdAt?: number;
  } & EntryExtras): Promise<Card> {
    const id = init.id ?? this.newId();
    if (init.vaultId && this.codec.isEncrypted?.(init.vaultId)) this.encryptedIds.add(id);
    const action = this.acting();
    return this.enqueue(async () => {
      const envelope = await this.newEnvelope(id, init.vaultId, init.createdAt);
      return this.write({
        ...envelope,
        type: 'todo',
        title: init.title,
        content: init.content ?? EMPTY_DOC,
        ...(init.pages?.length ? { pages: init.pages } : {}),
        tags: init.tags ?? [],
        status: init.done ? 'done' : 'open',
        due: init.due ?? null,
        // Left off when unset, so todos without them look as they always have to the other apps.
        ...(init.due && init.dueTime ? { dueTime: init.dueTime } : {}),
        ...(init.start ? { start: init.start } : {}),
        ...(init.due && init.repeat ? { repeat: init.repeat } : {}),
        ...(init.waiting && !init.done ? { waiting: true } : {}),
        ...extras(init),
        completedAt: init.done ? envelope.updatedAt : null,
      }, action);
    });
  }

  /** A tag, or with `members`, a tag group. */
  /** With `vaultId`, a tag kept to that vault; without, one for every vault, in the account's own vault. */
  createTag(init: { title: string; id?: string; vaultId?: string; members?: string[]; choice?: 'one' | 'many'; ordered?: boolean }): Promise<Card> {
    const id = init.id ?? this.newId();
    if (init.vaultId && this.codec.isEncrypted?.(init.vaultId)) this.encryptedIds.add(id);
    const group = init.members ? { members: init.members, choice: init.choice ?? 'many', ordered: init.ordered ?? false } : {};
    const scope = init.vaultId && !init.members ? { scope: 'vault' as const } : {};
    const action = this.acting();
    return this.enqueue(async () =>
      this.write({ ...(await this.newEnvelope(id, init.vaultId)), type: 'tag', title: init.title, content: EMPTY_DOC, tags: [], pinned: false, ...group, ...scope }, action),
    );
  }

  update(id: string, patch: CardPatch): Promise<Card | undefined> {
    const action = this.acting();
    const work = async () => {
      const card = await this.read(id);
      return card && this.applyUpdate(card, patch, action);
    };
    return this.secret(id) ? this.enqueue(work) : this.journaled([{ kind: 'update', at: this.now(), id, patch }], work);
  }

  /**
   * Computes a patch against the latest stored card inside the write queue so long async operations
   * (e.g. downloading preview images to Drive) never clobber edits made while the work was in flight.
   * Returns `undefined` when the card no longer exists, was deleted, or `build` returns nullish.
   */
  patchWith(id: string, build: (card: Card) => CardPatch | null | undefined): Promise<Card | undefined> {
    const action = this.acting();
    return this.enqueue(async () => {
      const card = await this.read(id);
      if (!card || card.deleted || isSealed(card)) return undefined;
      const patch = build(card);
      if (!patch) return undefined;
      return this.applyUpdate(card, patch, action);
    });
  }

  /**
   * Turns a note into a todo or back, and gives the patch that undoes it. Its words move (`retypePatch`) as the
   * change lands, after any edit still on its way, so nothing typed just before is lost.
   */
  retype(id: string, type: EntryType): Promise<CardPatch | undefined> {
    const action = this.acting();
    const work = async () => {
      const card = await this.read(id);
      const change = card && (card.type === 'note' || card.type === 'todo') ? retypePatch(card, type) : null;
      if (!card || !change) return undefined;
      await this.applyUpdate(card, { type }, action);
      return change.undo;
    };
    return this.secret(id) ? this.enqueue(work) : this.journaled([{ kind: 'update', at: this.now(), id, patch: { type } }], work);
  }

  /** Changes several cards as one write and one action: an edit to thousands is as quick to save as to one. */
  updateAll(steps: { id: string; patch: CardPatch }[]): Promise<void> {
    const action = this.acting();
    action.explicit = true;
    const at = this.now();
    const ops = steps.filter(({ id }) => !this.secret(id)).map(({ id, patch }): JournalOp => ({ kind: 'update', at, id, patch }));
    return this.journaled(ops, async () => {
      const changes = await Promise.all(
        steps.map(async ({ id, patch }) => {
          const before = await this.read(id);
          return before ? [{ before, card: this.updated(before, patch) }] : [];
        }),
      );
      await this.writeAll(changes.flat(), action);
    });
  }

  private applyUpdate(card: Card, patch: CardPatch, action: Action): Promise<Card> {
    return this.write(this.updated(card, patch), action, card);
  }

  private updated(card: Card, { type, ...patch }: CardPatch): Card {
    let base = card;
    if (type && type !== card.type && (card.type === 'note' || card.type === 'todo')) {
      // Words move as `retypePatch` says, unless the patch brings its own (an undo, a restore).
      const { title, content } = retypePatch(card, type)!.patch;
      base = { ...changeType(card, type), title, content } as Card;
    }
    const next = { ...base, ...patch, updatedAt: this.nextUpdatedAt(card.updatedAt) } as Card;
    if (next.type === 'todo' && patch.status) next.completedAt = patch.status === 'done' ? this.now() : null;
    return next;
  }

  setDeleted(id: string, deleted: boolean): Promise<void> {
    const action = this.acting();
    return this.enqueue(async () => {
      const card = await this.read(id);
      if (card) await this.write({ ...card, deleted, updatedAt: this.nextUpdatedAt(card.updatedAt) }, action, card);
    });
  }

  /** Puts several cards in the Trash, or takes them out, as one write and one action. */
  setDeletedAll(ids: string[], deleted: boolean): Promise<void> {
    const action = this.acting();
    action.explicit = true;
    return this.enqueue(async () => {
      const cards = await Promise.all(ids.map((id) => this.read(id)));
      const changes = cards.flatMap((before) => (before ? [{ before, card: { ...before, deleted, updatedAt: this.nextUpdatedAt(before.updatedAt) } }] : []));
      await this.writeAll(changes, action);
    });
  }

  moveToVault(id: string, vaultId: string): Promise<void> {
    const action = this.acting();
    // Mark as secret immediately so any synchronous follow-up `update(id, ...)` before the queued move lands
    // skips the plaintext crash journal instead of leaking the card's restored fields to localStorage.
    if (this.codec.isEncrypted?.(vaultId)) {
      this.encryptedIds.add(id);
      this.scrubJournalForEncrypted(new Set([id]));
    }
    return this.enqueue(async () => {
      const card = await this.read(id);
      if (card && card.vaultId !== vaultId) await this.write({ ...card, vaultId, updatedAt: this.nextUpdatedAt(card.updatedAt) }, action, card);
    });
  }

  /**
   * Keeps a tag to `vaultId`, moving it there so everyone in that vault has it, or with null makes it one for every
   * vault, back in the account's own vault. One change, so undo puts back both.
   */
  setTagScope(id: string, vaultId: string | null): Promise<void> {
    const action = this.acting();
    return this.enqueue(async () => {
      const card = await this.read(id);
      if (card?.type !== 'tag') return;
      const { scope: _, ...rest } = card;
      const next: Card = vaultId ? { ...rest, vaultId, scope: 'vault' } : { ...rest, vaultId: (await this.defaultVault()).id };
      if (next.vaultId !== card.vaultId || next.scope !== card.scope) await this.write({ ...next, updatedAt: this.nextUpdatedAt(card.updatedAt) }, action, card);
    });
  }

  /** Saves vaults as changed here. Any newly reachable or un-withheld vault resets the pull cursor so older cards aren't missed. */
  putVaults(vaults: Vault[]): Promise<void> {
    return this.enqueue(async () => {
      const known = new Map((await this.store.listVaults()).map((v) => [v.id, v]));
      await this.store.putVaults(vaults);
      if (vaults.some((v) => !v.withheld && (!known.has(v.id) || known.get(v.id)?.withheld))) await this.store.setMeta('cursor', 0);
    });
  }

  private device: Promise<string> | null = null;

  /**
   * What this device signs its changes with, so history can tell them from other devices'. Made up once and kept
   * beside the change log, so it lasts as long as the log does.
   */
  deviceId(): Promise<string> {
    return (this.device ??= (async () => {
      const kept = await this.store.getMeta('device');
      if (typeof kept === 'string') return kept;
      await this.store.setMeta('device', this.newId());
      // Read back, in case another tab made one in the same moment.
      return (await this.store.getMeta('device')) as string;
    })().catch((err: unknown) => {
      // Asked again next time: one failed read mustn't stop pushes and History for the rest of the session.
      this.device = null;
      throw err;
    }));
  }

  getMeta(key: string): Promise<unknown> {
    return this.store.getMeta(key);
  }

  setMeta(key: string, value: unknown): Promise<void> {
    return this.store.setMeta(key, value);
  }

  /** Open comments on each card, from the last sync, written only when they change so nothing redraws for nothing. */
  async putCommentCounts(counts: CommentCount[]): Promise<void> {
    if (JSON.stringify((await this.store.getMeta('commentCounts')) ?? []) !== JSON.stringify(counts)) await this.store.setMeta('commentCounts', counts);
  }

  /** Everything outside `locked`, so a backup can't be used to read a vault that is still locked. */
  async exportAll(locked: ReadonlySet<string> = new Set()): Promise<{ vaults: Vault[]; cards: Card[] }> {
    await this.queue;
    const [vaults, records] = await Promise.all([this.store.listVaults(), this.store.listCards()]);
    const cards = await Promise.all(records.filter((r) => !locked.has(r.vault_id)).map((r) => this.decode(r)));
    return { vaults: vaults.filter((v) => !locked.has(v.id)), cards };
  }

  /** The cards in these vaults, the Trash's too, read and opened without opening any other vault's. */
  async cardsIn(vaultIds: readonly string[]): Promise<Card[]> {
    await this.queue;
    const wanted = new Set(vaultIds);
    return Promise.all((await this.store.listCards()).filter((r) => wanted.has(r.vault_id)).map((r) => this.decode(r)));
  }

  /** Merges a backup, keeping whichever version of each card is newest. Cards targeting locked spaces are skipped safely. */
  importBackup(backup: Backup, locked: ReadonlySet<string> = new Set()): Promise<ImportResult> {
    return this.enqueue(async () => {
      const vault = await this.defaultVault();
      const known = new Set((await this.store.listVaults()).map((v) => v.id));
      const incoming = rehomeCards(backup.cards, known, vault.id);

      const existing = new Map((await this.store.listCards()).map((r) => [r.id, r]));
      const result: ImportResult = { added: 0, updated: 0, skipped: 0 };
      const records: CardRecord[] = [];
      for (const card of incoming) {
        const current = existing.get(card.id);
        if (locked.has(card.vaultId) || (current && (locked.has(current.vault_id) || !known.has(current.vault_id)))) {
          result.skipped++;
          continue;
        }
        if (current && current.updated_at >= card.updatedAt) {
          result.skipped++;
          continue;
        }
        let encoded: CardRecord;
        try {
          encoded = await this.encode({ ...card, deleted: !!card.deleted, seq: current?.seq ?? 0 });
        } catch (err) {
          if (err instanceof VaultSealed) {
            result.skipped++;
            continue;
          }
          throw err;
        }
        if (current) result.updated++;
        else result.added++;
        records.push(encoded);
      }
      if (records.length) {
        await this.store.putCards(records);
        this.onChange?.();
      }
      return result;
    });
  }

  // Sync. These share the write queue, so a remote change can't land in the middle of a local edit.

  /** Records waiting to be pushed. A blank card that never reached the server stays local. */
  pushable(limit = Infinity, exclude: ReadonlySet<string> = new Set()): Promise<CardRecord[]> {
    return this.enqueue(async () => {
      const out: CardRecord[] = [];
      for (const record of await this.store.listDirty()) {
        if (out.length >= limit) break;
        if (exclude.has(record.id)) continue;
        let next = record;
        // Written as plaintext before this device learned the vault is encrypted: encrypt it now, or wait for the key.
        if (this.codec.isEncrypted?.(record.vault_id) && !record.payload.startsWith('e1:')) {
          const card = await this.decode(record);
          try {
            next = await this.encode(card);
          } catch {
            continue;
          }
          await this.store.putCards([next]);
          await this.forget((entry) => entry.cardId === record.id && !isEncryptedPayload(entry.after.payload));
        } else if (this.codec.isEncrypted && !this.codec.isEncrypted(record.vault_id) && record.payload.startsWith('e1:')) {
          // Written as ciphertext offline before another device turned encryption off: decode if key is still open and push plaintext.
          const card = await this.decode(record);
          if (!isSealed(card)) {
            next = await this.encode(card);
            await this.store.putCards([next]);
          }
        }
        if (await this.staysLocal(next)) continue;
        out.push(next);
      }
      return out;
    });
  }

  /** A blank card that never reached the server: it isn't sent, so it isn't waiting to be either. */
  private async staysLocal(record: CardRecord): Promise<boolean> {
    if (record.seq !== 0) return false;
    try {
      return isBlank(await this.decode(record));
    } catch {
      return false;
    }
  }

  /**
   * Of these cards with unsent changes, the ones that will be sent: what the sync badge counts and the clock on an
   * entry shows. Without this, a new note left blank said Syncing… for good.
   */
  async waiting(ids: string[]): Promise<string[]> {
    const records = await Promise.all(ids.map((id) => this.store.getCard(id)));
    const local = await Promise.all(records.map((r) => (r ? this.staysLocal(r) : true)));
    return ids.filter((_, i) => !local[i]);
  }

  /**
   * Takes the server's word on what this account can see: its vaults, and cards shared with it, along with the
   * cards shared into its vaults, which show there too. Cards it can no longer see are removed from the device.
   * Returns true if access grew.
   */
  applyAccess(vaults: Vault[], shared: SharedCard[], vaultShares: VaultShare[] = []): Promise<boolean> {
    return this.enqueue(async () => {
      const knownVaultShares = await this.store.getMeta('vaultShares');
      if (JSON.stringify(knownVaultShares ?? []) !== JSON.stringify(vaultShares)) await this.store.setMeta('vaultShares', vaultShares);
      const [known, knownShared, rawOps, storedDefault] = await Promise.all([
        this.store.listVaults(),
        this.store.getMeta('shared') as Promise<SharedCard[] | undefined>,
        this.store.getMeta(PENDING_VAULT_OPS_KEY) as Promise<PendingVaultOp[] | undefined>,
        this.store.getMeta(AI_DEFAULT_ACCESS_KEY) as Promise<AiAccess | undefined>,
      ]);
      const pendingOps = Array.isArray(rawOps) ? rawOps : [];
      const effectiveVaults = overlayPendingVaults(vaults, known, pendingOps, storedDefault ?? 'write');
      // A vault withheld until this account sets the PIN its owner asks for is listed, but its cards aren't here.
      const vaultIds = new Set(effectiveVaults.filter((v) => !v.withheld).map((v) => v.id));
      const readOnlyVaults = new Set(
        effectiveVaults
          .filter((v) => !v.withheld && (v.role === 'viewer' || (v.role === 'editor' && !!v.chat?.onlyAdminsPost)))
          .map((v) => v.id),
      );
      const sharedIds = new Set(shared.map((s) => s.card_id));
      // A never-synced draft (seq 0) in a space where write access was revoked can never be pushed, so treat it as out of reach to rescue/clear.
      const outOfReach = (r: CardRecord) => (!vaultIds.has(r.vault_id) && !sharedIds.has(r.id)) || (r.seq === 0 && readOnlyVaults.has(r.vault_id));

      // Most syncs change nothing here. Then only cards made on this device and not yet accepted can be out of
      // reach, and nothing is written, so the app has nothing to redraw.
      const byId = <T>(list: T[], id: (item: T) => string) => JSON.stringify([...list].sort((a, b) => id(a).localeCompare(id(b))));
      if (byId(known, (v) => v.id) === byId(effectiveVaults, (v) => v.id) && byId(knownShared ?? [], (s) => s.card_id) === byId(shared, (s) => s.card_id)) {
        const stray = (await this.store.listDirty()).filter(outOfReach).map((r) => r.id);
        if (stray.length) await this.dropStored(stray);
        return false;
      }

      // A withheld vault counts as reached once it no longer is, so its cards, older than the cursor, are pulled again.
      const reached = (list: Vault[]) => list.filter((v) => !v.withheld).map((v) => `v:${v.id}`);
      const before = new Set([...reached(known), ...(knownShared ?? []).map((s) => `c:${s.card_id}`)]);
      const after = [...reached(effectiveVaults), ...shared.map((s) => `c:${s.card_id}`)];
      const gone = (await this.store.listCards()).filter(outOfReach).map((r) => r.id);
      await this.store.replaceVaults(effectiveVaults);
      await this.store.setMeta('shared', shared);
      if (this.vault && !vaultIds.has(this.vault.id)) this.vault = null;
      const encrypted = new Set(effectiveVaults.filter((v) => v.encryption).map((v) => v.id));
      if (gone.length) {
        // Rescue unsynced local work from spaces or shared cards this account previously had access to (never from
        // encrypted spaces, including one encrypted since the last sync, whose words must stay out of the default space).
        const knownById = new Map(known.map((v) => [v.id, v]));
        const knownSharedIds = new Set((knownShared ?? []).map((s) => s.card_id));
        const goneSet = new Set(gone);
        const dirtyLost = (await this.store.listDirty()).filter((r) => {
          if (!goneSet.has(r.id) || r.payload.startsWith('e1:') || encrypted.has(r.vault_id) || this.codec.isEncrypted?.(r.vault_id)) return false;
          if (knownSharedIds.has(r.id)) return true;
          const prev = knownById.get(r.vault_id);
          return !!prev && !prev.withheld && !prev.encryption;
        });
        for (const lostRecord of dirtyLost) {
          const card = await this.decode(lostRecord);
          if (isSealed(card) || card.deleted || card.type === 'tag' || isBlank(card)) continue;
          if (!(await this.writeConflictCopy(card, true))) break;
        }
        await this.store.deleteCards(gone);
      }
      // The log goes with the cards it's about, and keeps nothing readable from a vault that has since been encrypted.
      const lost = new Set(gone);
      await this.forget((entry) => lost.has(entry.cardId) || (encrypted.has(entry.after.vault_id) && !isEncryptedPayload(entry.after.payload)));
      return after.some((key) => !before.has(key));
    });
  }

  /** Pending vault creates/updates queued locally while offline (flushed by SyncEngine before pushing cards). */
  pendingVaultOps(): Promise<PendingVaultOp[]> {
    return this.enqueue(async () => {
      const ops = (await this.store.getMeta(PENDING_VAULT_OPS_KEY)) as PendingVaultOp[] | undefined;
      return Array.isArray(ops) ? ops : [];
    });
  }

  /** Creates a vault locally right away and queues it for sync, so it can be used offline immediately. */
  createVaultLocal(ownerId: string, asked: VaultChanges): Promise<Vault> {
    const id = asked.id ?? this.newId();
    const changes = { ...asked, name: spaceName(asked.name) };
    return this.enqueue(async () => {
      const defaultAi = ((await this.store.getMeta(AI_DEFAULT_ACCESS_KEY)) as AiAccess | undefined) ?? 'write';
      const vault = newLocalVault(id, ownerId, changes, this.now(), defaultAi);
      const ops = ((await this.store.getMeta(PENDING_VAULT_OPS_KEY)) as PendingVaultOp[] | undefined) ?? [];
      await this.store.putVaults([vault]);
      await this.store.setMeta(PENDING_VAULT_OPS_KEY, enqueueVaultOp(ops, { op: 'create', id, changes }));
      this.onChange?.();
      return vault;
    });
  }

  /** Updates a vault locally right away and queues the patch for sync. */
  updateVaultLocal(id: string, changes: VaultChanges): Promise<Vault> {
    return this.enqueue(async () => {
      const current = (await this.store.listVaults()).find((v) => v.id === id);
      if (!current) throw new Error('Space not found');
      const defaultAi = ((await this.store.getMeta(AI_DEFAULT_ACCESS_KEY)) as AiAccess | undefined) ?? 'write';
      const updated = applyVaultChanges(current, changes, defaultAi);
      const ops = ((await this.store.getMeta(PENDING_VAULT_OPS_KEY)) as PendingVaultOp[] | undefined) ?? [];
      await this.store.putVaults([updated]);
      await this.store.setMeta(PENDING_VAULT_OPS_KEY, enqueueVaultOp(ops, { op: 'update', id, changes }));
      this.onChange?.();
      return updated;
    });
  }

  /**
   * Keeps the server's answer to starting or ending a timed AI session on a stored vault: only the session's two
   * fields, so edits still waiting to sync stay as they are.
   */
  setTempAiLocal(id: string, from: Pick<Vault, 'ai_temp_access' | 'ai_access_until'>): Promise<void> {
    return this.enqueue(async () => {
      const current = (await this.store.listVaults()).find((v) => v.id === id);
      if (!current) return;
      await this.store.putVaults([{ ...current, ai_temp_access: from.ai_temp_access ?? null, ai_access_until: from.ai_access_until ?? null }]);
    });
  }

  /** Updates the account's default AI access locally and queues it for sync. */
  setAiDefaultLocal(ownerId: string, access: AiAccess): Promise<Vault[]> {
    return this.enqueue(async () => {
      const vaults = await this.store.listVaults();
      const changed: Vault[] = [];
      for (const v of vaults) {
        if (v.owner_id === ownerId && v.lock === 'none' && !v.encryption && !v.ai_access_override && v.ai_access !== access) {
          changed.push({ ...v, ai_access: access });
        }
      }
      if (changed.length) await this.store.putVaults(changed);
      await this.store.setMeta(AI_DEFAULT_ACCESS_KEY, access);
      const ops = ((await this.store.getMeta(PENDING_VAULT_OPS_KEY)) as PendingVaultOp[] | undefined) ?? [];
      await this.store.setMeta(PENDING_VAULT_OPS_KEY, enqueueVaultOp(ops, { op: 'ai_default', ai_access: access }));
      this.onChange?.();
      return await this.store.listVaults();
    });
  }

  /** Updates custom chat folders locally and queues them for sync. */
  setChatFoldersLocal(folders: ChatFolder[]): Promise<ChatFolder[]> {
    return this.enqueue(async () => {
      await this.store.setMeta(CHAT_FOLDERS_KEY, folders);
      const ops = ((await this.store.getMeta(PENDING_VAULT_OPS_KEY)) as PendingVaultOp[] | undefined) ?? [];
      await this.store.setMeta(PENDING_VAULT_OPS_KEY, enqueueVaultOp(ops, { op: 'folders', folders }));
      this.notifyMeta();
      this.onChange?.();
      return folders;
    });
  }

  /** Stores synced chat folders from the server unless a local folder edit is still pending. */
  putChatFolders(folders: ChatFolder[]): Promise<void> {
    return this.enqueue(async () => {
      const ops = ((await this.store.getMeta(PENDING_VAULT_OPS_KEY)) as PendingVaultOp[] | undefined) ?? [];
      if (ops.some((o) => o.op === 'folders')) return;
      const current = (await this.store.getMeta(CHAT_FOLDERS_KEY)) as ChatFolder[] | undefined;
      if (JSON.stringify(current ?? []) === JSON.stringify(folders)) return;
      await this.store.setMeta(CHAT_FOLDERS_KEY, folders);
      this.notifyMeta();
    });
  }

  /** Marks a pending vault op as synced, preserving any newer edits merged while it was in flight. */
  finishVaultOp(sent: PendingVaultOp): Promise<void> {
    return this.enqueue(async () => {
      const ops = ((await this.store.getMeta(PENDING_VAULT_OPS_KEY)) as PendingVaultOp[] | undefined) ?? [];
      const next: PendingVaultOp[] = [];
      for (const item of ops) {
        if (sent.op === 'ai_default' && item.op === 'ai_default') {
          if (item.ai_access !== sent.ai_access) next.push(item);
        } else if (sent.op === 'folders' && item.op === 'folders') {
          if (JSON.stringify(item.folders) !== JSON.stringify(sent.folders)) next.push(item);
        } else if ((sent.op === 'create' || sent.op === 'update') && item.op === sent.op && item.id === sent.id) {
          // If the user edited the vault again while this request was in flight, keep the newer delta as an update.
          if (JSON.stringify(item.changes) !== JSON.stringify(sent.changes)) {
            const remaining: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(item.changes)) {
              if (JSON.stringify(v) !== JSON.stringify((sent.changes as Record<string, unknown>)[k])) remaining[k] = v;
            }
            if (Object.keys(remaining).length) next.push({ op: 'update', id: item.id, changes: remaining as VaultChanges });
          }
        } else {
          next.push(item);
        }
      }
      await this.store.setMeta(PENDING_VAULT_OPS_KEY, next);
    });
  }

  /** Removes cards that someone moved out of this account's reach, along with their place in the log. */
  dropCards(ids: string[]): Promise<void> {
    return this.enqueue(() => this.dropStored(ids));
  }

  private async dropStored(ids: string[]) {
    await this.store.deleteCards(ids);
    const lost = new Set(ids);
    await this.forget((entry) => lost.has(entry.cardId));
  }

  applyRemote(records: CardRecord[]): Promise<void> {
    return this.enqueue(() => this.store.applyRemote(records));
  }

  /** Takes the server's version of a card. Given `ifUpdatedAt`, an edit made since then stays instead, and this says false. */
  forceRemote(record: CardRecord, ifUpdatedAt?: number): Promise<boolean> {
    return this.enqueue(() => this.store.forceRemote(record, ifUpdatedAt));
  }

  markSynced(id: string, updatedAt: number, seq: number): Promise<void> {
    return this.enqueue(() => this.store.markSynced(id, updatedAt, seq));
  }

  async getCursor(): Promise<number> {
    return Number((await this.store.getMeta('cursor')) ?? 0);
  }

  setCursor(seq: number): Promise<void> {
    return this.store.setMeta('cursor', seq);
  }

  /** Writes a conflict copy of `loser`, either in its own vault or in this account's default vault (`home`). Returns false if `home` is encrypted and locked. */
  private async writeConflictCopy(loser: Card, home: boolean): Promise<boolean> {
    const pages = storedPages(loser);
    const at = this.now();
    const title = `${loser.title.trim() || 'Untitled'}${CONFLICT_COPY_SUFFIX}`;
    const common = {
      id: this.newId(),
      vaultId: home ? (await this.defaultVault()).id : loser.vaultId,
      updatedAt: at,
      createdAt: loser.createdAt,
      deleted: false,
      seq: 0,
      title,
      content: loser.content,
      ...(pages.length ? { pages } : {}),
      tags: loser.tags,
      // Someone else's words stay theirs, even in a copy this device made.
      ...(loser.author ? { author: loser.author } : {}),
    };
    try {
      await this.write(
        loser.type === 'todo'
          ? { ...common, type: 'todo', status: loser.status, due: loser.due, dueTime: loser.dueTime, repeat: loser.repeat, completedAt: loser.completedAt }
          : { ...common, type: 'note' },
      );
      return true;
    } catch (err) {
      // If this account's default space is encrypted and currently locked, don't wedge sync forever.
      if (home && err instanceof VaultSealed) return false;
      throw err;
    }
  }

  /**
   * Keeps the losing side of a conflict as its own card, when it holds text the winner doesn't. `home` puts it in this
   * account's own vault, for an edit the server refused in a vault it can no longer change; never out of an encrypted
   * vault, whose words would be stored readable there.
   */
  saveConflictCopy(loserRecord: CardRecord, winnerRecord: CardRecord, { home = false } = {}): Promise<void> {
    return this.enqueue(async () => {
      const [loser, winner] = await Promise.all([this.decode(loserRecord), this.decode(winnerRecord)]);
      if (loser.deleted || loser.type === 'tag' || isBlank(loser)) return;
      if (home && this.codec.isEncrypted?.(loser.vaultId)) return;
      // Its other pages count too: an edit on page 2 is as much the losing side's words as one on page 1.
      const pages = storedPages(loser);
      if (loser.title === winner.title && sameJson([loser.content, pages], [winner.content, storedPages(winner)])) return;
      await this.writeConflictCopy(loser, home);
    });
  }
}
