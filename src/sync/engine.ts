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

const PERIODIC_MS = 60_000;
/** How many pulled cards are put away at once, at most a page more (`pull`). */
const PULL_BATCH = 2000;

export class SyncEngine {
  private status: SyncStatus = { state: 'idle', pending: 0, lastSyncedAt: null };
  private listeners = new Set<() => void>();
  private running: Promise<void> | null = null;
  private again = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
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

  /** Runs a sync. If one is already running, another follows it. */
  sync(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.status.state === 'expired') return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.runUntilSettled().finally(() => (this.running = null));
    return this.running;
  }

  private async runUntilSettled() {
    do {
      this.again = false;
      await this.runOnce();
    } while (this.again && this.status.state !== 'expired');
  }

  private async runOnce() {
    this.publish({ state: 'syncing' });
    let state: SyncState = 'idle';
    try {
      // Flush offline vault creates/updates first so cards written into a new vault push cleanly right after.
      const refusedOps = await this.flushVaultOps();
      const failed = (await this.push()) + refusedOps;
      // Vaults first, so a card in a newly private vault is never shown before its lock is known.
      const [vaults, shared] = await Promise.all([this.transport.vaults(), this.transport.shared()]);
      // Newly shared cards can be older than the cursor, so pull everything again when access grows.
      if (await this.repo.applyAccess(vaults, shared.cards, shared.vaults ?? [])) await this.repo.setCursor(0);
      await this.repo.putCommentCounts(shared.comments ?? []);
      if (shared.folders) await this.repo.putChatFolders(shared.folders);
      if (shared.notify_default !== undefined) this.onNotifyDefault?.(shared.notify_default ?? 'all');
      await this.pull();
      if (failed) state = 'error';
      else this.publish({ lastSyncedAt: this.now() });
    } catch (err) {
      if (err instanceof SyncOffline) state = 'offline';
      else if (err instanceof SyncAuthExpired) state = 'expired';
      else {
        console.error('Sync failed', err);
        state = 'error';
      }
    }
    const [pushable, vaultOps] = await Promise.all([this.repo.pushable(), this.repo.pendingVaultOps()]);
    this.publish({ state, pending: pushable.length + vaultOps.length });
  }

  /**
   * Replays queued offline vault creates, updates, and AI default changes before pushing cards. Returns how many the
   * server refused, so the sync shows it failed rather than looking done.
   */
  private async flushVaultOps(): Promise<number> {
    const ops = await this.repo.pendingVaultOps();
    let refused = 0;
    for (const op of ops) {
      try {
        if (op.op === 'create') {
          if (!this.transport.createVault) continue;
          const saved = await this.transport.createVault({ ...op.changes, id: op.id });
          await this.repo.finishVaultOp(op);
          if (!(await this.repo.pendingVaultOps()).some((o) => (o.op === 'create' || o.op === 'update') && o.id === op.id)) {
            await this.repo.putVaults([saved]);
          }
        } else if (op.op === 'update') {
          if (!this.transport.updateVault) continue;
          const saved = await this.transport.updateVault(op.id, op.changes);
          await this.repo.finishVaultOp(op);
          if (!(await this.repo.pendingVaultOps()).some((o) => (o.op === 'create' || o.op === 'update') && o.id === op.id)) {
            await this.repo.putVaults([saved]);
          }
        } else if (op.op === 'ai_default') {
          if (!this.transport.updateAiDefaultAccess) continue;
          const res = await this.transport.updateAiDefaultAccess(op.ai_access);
          await this.repo.finishVaultOp(op);
          if (!(await this.repo.pendingVaultOps()).length) {
            await this.repo.putVaults(res.vaults);
          }
        } else if (op.op === 'folders') {
          if (!this.transport.saveChatFolders) continue;
          await this.transport.saveChatFolders(op.folders);
          await this.repo.finishVaultOp(op);
        }
      } catch (err) {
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
  private async push(): Promise<number> {
    const refused = new Set<string>();
    for (;;) {
      const batch = await this.repo.pushable(PUSH_LIMIT, refused);
      if (!batch.length) return refused.size;
      const results = await this.transport.push(batch);
      const byId = new Map(batch.map((r) => [r.id, r]));
      for (const result of results) {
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
  private async pull() {
    let since = await this.repo.getCursor();
    for (;;) {
      const records = new Map<string, CardRecord>();
      const gone = new Set<string>();
      let more: boolean;
      do {
        const page = await this.transport.pull(since);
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
      if (gone.size) await this.repo.dropCards([...gone]);
      await this.repo.setCursor(since);
      if (!more) return;
    }
  }

  /** Begins syncing now, on reconnect, on return to the app, and once a minute while visible. */
  start(): () => void {
    const run = () => void this.sync();
    const onVisibility = () => {
      if (document.visibilityState === 'visible' || this.timer) run();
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
      window.removeEventListener('online', run);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisibility);
      clearInterval(interval);
      if (this.timer) clearTimeout(this.timer);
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
