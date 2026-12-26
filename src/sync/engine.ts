import type { ChatFolder } from '../domain/chatFolders';
import type { NotifyMode } from '../domain/notifications';
import type { AiAccess, CardRecord, Vault } from '../domain/types';
import { count } from '../domain/plural';
import type { CardRepository } from '../storage/repository';
import type { VaultChanges } from '../storage/vaultOps';
import { PUSH_LIMIT, type PullResponse, type PushResult, type SharedResponse } from './protocol';

export class SyncOffline extends Error {}
export class SyncAuthExpired extends Error {}
export class SyncHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface SyncTransport {
  push(records: CardRecord[]): Promise<PushResult[]>;
  pull(since: number): Promise<PullResponse>;
  vaults(): Promise<Vault[]>;
  shared(): Promise<SharedResponse>;
  createVault?(input: VaultChanges & { id?: string }): Promise<Vault>;
  updateVault?(id: string, changes: VaultChanges): Promise<Vault>;
  updateAiDefaultAccess?(access: AiAccess): Promise<{ default_access: AiAccess; vaults: Vault[] }>;
  saveChatFolders?(folders: ChatFolder[]): Promise<{ folders: ChatFolder[] }>;
}

export type SyncState = 'idle' | 'syncing' | 'offline' | 'expired' | 'error';

export interface SyncStatus {
  state: SyncState;
  pending: number;
  lastSyncedAt: number | null;
}

const PERIODIC_MS = 300_000;
const VISIBILITY_SYNC_COOLDOWN_MS = 15_000;
/** How many pulled cards are put away at once, at most a page more (`pull`). */
const PULL_BATCH = 2000;

export class SyncEngine {
  private status: SyncStatus = { state: 'idle', pending: 0, lastSyncedAt: null };
  private listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  private runningGen = 0;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private runGen = 0;
  /** How many times everything new has been fetched: whether a `sync()` did, even one that couldn't send something. */
  pulls = 0;
  /** Told the account's default for its shared spaces' notifications, with each sync that brings it. */
  onNotifyDefault?: (mode: NotifyMode) => void;

  constructor(
    private repo: CardRepository,
    private transport: SyncTransport,
    private debounceMs = 1500,
    private now: () => number = Date.now,
  ) {}

  getStatus = () => this.status;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private publish(change: Partial<SyncStatus>) {
    this.status = { ...this.status, ...change };
    this.listeners.forEach((l) => l());
  }

  /** Syncs shortly after the latest local change. */
  schedule() {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sync();
    }, this.debounceMs);
  }

  /** Resolves once no sync is running (at once if none is). */
  settled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /** Runs a sync. If one is already running in this lifecycle generation, another follows it. */
  sync(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stopped || this.status.state === 'expired') return Promise.resolve();
    if (this.running && this.runningGen === this.runGen) {
      this.again = true;
      return this.running;
    }
    const gen = this.runGen;
    const run = this.runUntilSettled(gen);
    this.running = run;
    this.runningGen = gen;
    return run;
  }

  /** Stops timers/in-flight work immediately (safe to call even before `start()` finishes). */
  stop() {
    this.stopped = true;
    this.runGen++;
    this.again = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private isStale(gen: number): boolean {
    return this.stopped || this.runGen !== gen;
  }

  private async runUntilSettled(gen: number) {
    try {
      do {
        this.again = false;
        await this.runOnce(gen);
      } while (this.again && !this.isStale(gen) && this.status.state !== 'expired');
    } finally {
      if (this.runningGen === gen) this.running = null;
    }
  }

  private async runOnce(gen: number) {
    if (this.isStale(gen)) return;
    this.publish({ state: 'syncing' });
    let state: SyncState = 'idle';
    try {
      // Flush offline vault creates/updates first so cards written into a new vault push cleanly right after.
      const refusedOps = await this.flushVaultOps(gen);
      if (this.isStale(gen)) return;
      const failed = (await this.push(gen)) + refusedOps;
      if (this.isStale(gen)) return;
      // Vaults first, so a card in a newly private vault is never shown before its lock is known.
      const [vaults, shared] = await Promise.all([this.transport.vaults(), this.transport.shared()]);
      if (this.isStale(gen)) return;
      // Newly shared cards can be older than the cursor, so pull everything again when access grows.
      const accessGrew = await this.repo.applyAccess(vaults, shared.cards, shared.vaults ?? []);
      if (this.isStale(gen)) return;
      if (accessGrew) await this.repo.setCursor(0);
      if (this.isStale(gen)) return;
      await this.repo.putCommentCounts(shared.comments ?? []);
      if (this.isStale(gen)) return;
      if (shared.folders) await this.repo.putChatFolders(shared.folders);
      if (this.isStale(gen)) return;
      if (shared.notify_default !== undefined) this.onNotifyDefault?.(shared.notify_default ?? 'all');
      await this.pull(gen);
      if (this.isStale(gen)) return;
      this.pulls++;
      if (failed) state = 'error';
      else this.publish({ lastSyncedAt: this.now() });
    } catch (err) {
      if (this.isStale(gen)) return;
      if (err instanceof SyncOffline) state = 'offline';
      else if (err instanceof SyncAuthExpired) state = 'expired';
      else {
        console.error('Sync failed', err);
        state = 'error';
      }
    }
    if (this.isStale(gen)) return;
    try {
      const [pushable, vaultOps] = await Promise.all([this.repo.pushable(), this.repo.pendingVaultOps()]);
      if (this.isStale(gen)) return;
      this.publish({ state, pending: pushable.length + vaultOps.length });
    } catch {
      if (!this.isStale(gen)) this.publish({ state: state === 'idle' ? 'error' : state });
    }
  }

  /**
   * Replays queued offline vault creates, updates, and AI default changes before pushing cards. Returns how many the
   * server refused, so the sync shows it failed rather than looking done.
   */
  private async flushVaultOps(gen: number): Promise<number> {
    const ops = await this.repo.pendingVaultOps();
    let refused = 0;
    for (const op of ops) {
      if (this.isStale(gen)) return refused;
      try {
        if (op.op === 'create') {
          if (!this.transport.createVault) continue;
          const saved = await this.transport.createVault({ ...op.changes, id: op.id });
          if (this.isStale(gen)) return refused;
          await this.repo.finishVaultOp(op);
          if (this.isStale(gen)) return refused;
          const left = await this.repo.pendingVaultOps();
          if (this.isStale(gen)) return refused;
          if (!left.some((o) => (o.op === 'create' || o.op === 'update') && o.id === op.id)) {
            await this.repo.putVaults([saved]);
          }
        } else if (op.op === 'update') {
          if (!this.transport.updateVault) continue;
          const saved = await this.transport.updateVault(op.id, op.changes);
          if (this.isStale(gen)) return refused;
          await this.repo.finishVaultOp(op);
          if (this.isStale(gen)) return refused;
          const left = await this.repo.pendingVaultOps();
          if (this.isStale(gen)) return refused;
          if (!left.some((o) => (o.op === 'create' || o.op === 'update') && o.id === op.id)) {
            await this.repo.putVaults([saved]);
          }
        } else if (op.op === 'ai_default') {
          if (!this.transport.updateAiDefaultAccess) continue;
          const res = await this.transport.updateAiDefaultAccess(op.ai_access);
          if (this.isStale(gen)) return refused;
          await this.repo.finishVaultOp(op);
          if (this.isStale(gen)) return refused;
          const left = await this.repo.pendingVaultOps();
          if (this.isStale(gen)) return refused;
          if (!left.length) {
            await this.repo.putVaults(res.vaults);
          }
        } else if (op.op === 'folders') {
          if (!this.transport.saveChatFolders) continue;
          await this.transport.saveChatFolders(op.folders);
          if (this.isStale(gen)) return refused;
          await this.repo.finishVaultOp(op);
        }
      } catch (err) {
        if (this.isStale(gen)) return refused;
        if (err instanceof SyncOffline || err instanceof SyncAuthExpired) throw err;
        if (err instanceof SyncHttpError && err.status >= 400 && err.status < 500) {
          refused++;
          // A refused create stays queued: dropping it would take the space off this device, and every card written in
          // it with it. Any other change refused for good is dropped, so it never blocks later syncs, and the next
          // sync puts the server's version back.
          if (op.op === 'create') continue;
          console.error('Dropping rejected vault op', op, err);
          await this.repo.finishVaultOp(op);
          continue;
        }
        throw err;
      }
    }
    return refused;
  }

  /** Pushes until nothing is left that can be pushed. Returns how many records the server refused. */
  private async push(gen: number): Promise<number> {
    const refused = new Set<string>();
    for (;;) {
      if (this.isStale(gen)) return refused.size;
      const batch = await this.repo.pushable(PUSH_LIMIT, refused);
      if (this.isStale(gen) || !batch.length) return refused.size;
      const results = await this.transport.push(batch);
      if (this.isStale(gen)) return refused.size;
      const byId = new Map(batch.map((r) => [r.id, r]));
      for (const result of results) {
        if (this.isStale(gen)) return refused.size;
        const local = byId.get(result.id);
        if (local) await this.settle(local, result, refused);
      }
      if (results.every((r) => r.status === 'retry')) return refused.size;
    }
  }

  private async settle(local: CardRecord, result: PushResult, refused: Set<string>) {
    switch (result.status) {
      case 'ok':
        await this.repo.markSynced(local.id, local.updated_at, result.seq);
        break;
      case 'conflict_client_won':
        await this.repo.markSynced(local.id, local.updated_at, result.seq);
        await this.repo.saveConflictCopy(result.loser, local);
        break;
      case 'conflict_server_won':
        // An edit made while the push was on its way is newer than what lost: it stays, and the next push settles it.
        if (await this.repo.forceRemote(result.server, local.updated_at)) await this.repo.saveConflictCopy(local, result.server);
        break;
      case 'retry':
        break;
      case 'forbidden':
        // Refused for good, as when this account was made a viewer: the server's version is taken, so the card syncs
        // again, and what was typed here is kept as a copy in the account's own vault.
        if (result.server && (await this.repo.forceRemote(result.server, local.updated_at))) await this.repo.saveConflictCopy(local, result.server, { home: true });
        else refused.add(local.id);
        break;
      default:
        refused.add(local.id);
    }
  }

  /**
   * Takes what changed on the server since the last pull, a page at a time, and puts it away a few pages at once
   * (`PULL_BATCH` cards): each time cards are put away everything on screen is drawn again, so a first sync of
   * thousands, page by page, would draw it dozens of times over.
   */
  private async pull(gen: number) {
    let since = await this.repo.getCursor();
    for (;;) {
      if (this.isStale(gen)) return;
      const records = new Map<string, CardRecord>();
      const gone = new Set<string>();
      let more: boolean;
      do {
        const page = await this.transport.pull(since);
        if (this.isStale(gen)) return;
        // A later page has the newer copy, and a card back after leaving this account's vaults stays.
        for (const r of page.records) {
          records.delete(r.id);
          records.set(r.id, r);
          gone.delete(r.id);
        }
        for (const id of page.gone ?? []) gone.add(id);
        since = page.next;
        more = page.more;
      } while (more && records.size < PULL_BATCH);
      await this.repo.applyRemote([...records.values()]);
      if (this.isStale(gen)) return;
      if (gone.size) await this.repo.dropCards([...gone]);
      if (this.isStale(gen)) return;
      await this.repo.setCursor(since);
      if (!more) return;
    }
  }

  /** Begins syncing now, on reconnect, on return to the app (throttled), and every 5 minutes as a fallback while visible. */
  start(): () => void {
    this.stopped = false;
    this.runGen++;
    let lastVisSyncAt = 0;
    const run = () => void this.sync();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        const now = Date.now();
        if (this.timer || now - lastVisSyncAt >= VISIBILITY_SYNC_COOLDOWN_MS) {
          lastVisSyncAt = now;
          run();
        }
      } else if (this.timer) {
        run();
      }
    };
    // Said at once when the device knows it lost its connection, not at the next sync.
    const onOffline = () => this.status.state !== 'expired' && this.publish({ state: 'offline' });
    window.addEventListener('online', run);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisibility);
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') run();
    }, PERIODIC_MS);
    run();
    return () => {
      this.stop();
      window.removeEventListener('online', run);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(interval);
    };
  }
}

export type SyncLook = 'synced' | 'sending' | 'offline' | 'trouble';

/**
 * What the sync badge says, given how many cards have changes not yet sent. A sync that only checks for news
 * from other devices still says Synced, so the badge doesn't flicker once a minute.
 */
export function syncSummary({ state }: SyncStatus, waiting: number): { look: SyncLook; label: string; detail: string } {
  const changes = `${count(waiting, 'change')}`;
  switch (state) {
    case 'offline':
      return {
        look: 'offline',
        label: 'Offline',
        detail: waiting
          ? `${changes} saved on this device will sync when you're back online.`
          : "What you write is saved on this device and syncs when you're back online.",
      };
    case 'expired':
      return {
        look: 'trouble',
        label: 'Sign in to sync',
        detail: waiting ? `${changes} saved on this device will sync once you sign in again.` : 'Sign in again to sync with your other devices.',
      };
    case 'error':
      return {
        look: 'trouble',
        label: 'Not synced',
        detail: waiting
          ? `${changes} couldn't be sent. They're safe on this device, and sending them will be tried again.`
          : "The last sync didn't finish. It will be tried again.",
      };
  }
  if (waiting) return { look: 'sending', label: 'Syncing…', detail: `Sending ${changes} to the server.` };
  return { look: 'synced', label: 'Synced', detail: 'Everything on this device is on the server too, for your other devices.' };
}

export function describeSync({ state, pending }: SyncStatus): string {
  const waiting = pending ? `${count(pending, 'change')} waiting` : '';
  switch (state) {
    case 'syncing':
      return 'Syncing…';
    case 'offline':
      return waiting ? `Offline, ${waiting}` : 'Offline';
    case 'expired':
      return 'Sign in again to sync';
    case 'error':
      return "Couldn't sync, will retry";
    default:
      return waiting ? `${waiting[0].toUpperCase()}${waiting.slice(1)}` : 'Synced';
  }
}
