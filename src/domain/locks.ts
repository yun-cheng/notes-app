import { verifyPin } from './pin';
import type { Vault } from './types';

export type UnlockResult = 'ok' | 'wrong' | 'throttled';

/** Dispatched synchronously on `window` right before open vaults lock so editors can flush pending keystrokes first. */
export const BEFORE_LOCK_EVENT = 'notes:before-lock';

function notifyBeforeLock() {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(BEFORE_LOCK_EVENT));
  }
}

/** Opening and forgetting the keys of end-to-end encrypted vaults, alongside their locks. */
export interface VaultKeyHooks {
  /** Unwraps the vault key with the PIN. False if the PIN is wrong. */
  unlock(vault: Vault, pin: string): Promise<boolean>;
  /** Uses a key kept on this device for fingerprint unlock. False if there isn't one. */
  unlockStored(vault: Vault): Promise<boolean>;
  forget(vaultId: string): void;
  forgetAll(): void;
}

const noKeys: VaultKeyHooks = { unlock: async () => true, unlockStored: async () => true, forget: () => undefined, forgetAll: () => undefined };

const AUTO_LOCK_MS = 5 * 60_000;
const FREE_ATTEMPTS = 5;
const THROTTLE_MS = 30_000;
const FILE_PICKER_BLUR_WINDOW_MS = 1_500;

let blurSuppressedCount = 0;

/**
 * Runs an async OS prompt (such as WebAuthn Touch ID / Windows Hello) without triggering blur-based auto-lock.
 */
export async function suppressWindowBlur<T>(fn: () => Promise<T>): Promise<T> {
  blurSuppressedCount += 1;
  try {
    return await fn();
  } finally {
    blurSuppressedCount = Math.max(0, blurSuppressedCount - 1);
  }
}

/** Which private vaults are open on this device. Held only in memory, so a reload locks everything. */
export class VaultLocks {
  private open: ReadonlySet<string> = new Set();
  private listeners = new Set<() => void>();
  private failures = 0;
  private blockedUntil = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lockOnBlur = false;
  /** Per-unlock-operation abort tracker so `lockExcept(V)` never aborts an in-flight unlock of `V` itself. */
  private inFlight = new Set<{ ids: ReadonlySet<string>; aborted: Set<string> }>();

  constructor(
    private now: () => number = Date.now,
    private autoLockMs: number | null = AUTO_LOCK_MS,
    private keys: VaultKeyHooks = noKeys,
  ) {}

  getOpen = () => this.open;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private set(next: ReadonlySet<string>) {
    this.open = next;
    this.listeners.forEach((l) => l());
  }

  isThrottled() {
    return this.now() < this.blockedUntil;
  }

  private markOpen(id: string) {
    this.set(new Set([...this.open, id]));
    this.touch();
  }

  /** Opens a vault whose key, if it has one, is already in the keyring, such as after recovery. */
  unlockVerified(id: string) {
    this.failures = 0;
    this.markOpen(id);
  }

  private isHidden(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  }

  private trackUnlock(ids: readonly string[]) {
    const op = { ids: new Set(ids), aborted: new Set<string>() };
    this.inFlight.add(op);
    return op;
  }

  private abortInFlight(predicate: (id: string) => boolean) {
    for (const op of this.inFlight) {
      for (const id of op.ids) {
        if (predicate(id)) op.aborted.add(id);
      }
    }
  }

  /** Opens a vault after another check, such as a fingerprint. An encrypted vault also needs its key kept on this device. */
  async unlockWithDevice(vault: Vault): Promise<boolean> {
    const op = this.trackUnlock([vault.id]);
    try {
      if (vault.encryption && !(await this.keys.unlockStored(vault))) return false;
      if (op.aborted.has(vault.id) || this.isHidden()) {
        if (vault.encryption && !this.open.has(vault.id)) this.keys.forget(vault.id);
        return false;
      }
      this.unlockVerified(vault.id);
      return true;
    } finally {
      this.inFlight.delete(op);
    }
  }

  /** The PIN opens an encrypted vault only if it unwraps the vault key, which checks it too. */
  private async matches(vault: Vault, pin: string): Promise<boolean> {
    if (vault.encryption) return this.keys.unlock(vault, pin);
    return !!vault.pin && (await verifyPin(pin, vault.pin));
  }

  async tryUnlock(vault: Vault, pin: string): Promise<UnlockResult> {
    if (this.isThrottled()) return 'throttled';
    const op = this.trackUnlock([vault.id]);
    try {
      if (await this.matches(vault, pin)) {
        if (op.aborted.has(vault.id) || this.isHidden()) {
          if (vault.encryption && !this.open.has(vault.id)) this.keys.forget(vault.id);
          return 'wrong';
        }
        this.unlockVerified(vault.id);
        return 'ok';
      }
      if (op.aborted.has(vault.id) || this.isHidden()) return 'wrong';
      return this.recordFailure();
    } finally {
      this.inFlight.delete(op);
    }
  }

  /** Tries a PIN against several vaults at once, for finding a hidden vault without naming it. */
  async tryUnlockAny(vaults: Vault[], pin: string): Promise<UnlockResult> {
    if (this.isThrottled()) return 'throttled';
    const op = this.trackUnlock(vaults.map((v) => v.id));
    try {
      const matches = await Promise.all(vaults.map((v) => this.matches(v, pin).catch(() => false)));
      const found = vaults.filter((_, i) => matches[i]);
      const hidden = this.isHidden();
      const kept: Vault[] = [];
      for (const v of found) {
        if (hidden || op.aborted.has(v.id)) {
          if (v.encryption && !this.open.has(v.id)) this.keys.forget(v.id);
        } else {
          kept.push(v);
        }
      }
      if (!kept.length) {
        if (hidden || found.length > 0 || op.aborted.size > 0) return 'wrong';
        return this.recordFailure();
      }
      kept.forEach((v) => this.unlockVerified(v.id));
      return 'ok';
    } finally {
      this.inFlight.delete(op);
    }
  }

  private recordFailure(): UnlockResult {
    if (++this.failures >= FREE_ATTEMPTS) {
      this.blockedUntil = this.now() + THROTTLE_MS;
      this.failures = 0;
    }
    return 'wrong';
  }

  lock(id: string) {
    this.abortInFlight((vid) => vid === id);
    if (this.open.has(id)) notifyBeforeLock();
    this.keys.forget(id);
    if (this.open.has(id)) {
      this.set(new Set([...this.open].filter((v) => v !== id)));
      this.touch();
    }
  }

  /** Locks every open vault other than `keepId` (or all of them when `keepId` is null). */
  lockExcept(keepId: string | null) {
    if (keepId === null) {
      this.lockAll();
      return;
    }
    this.abortInFlight((vid) => vid !== keepId);
    if (!this.open.size) return;
    const locking = [...this.open].filter((id) => id !== keepId);
    if (!locking.length) return;
    notifyBeforeLock();
    const next = new Set<string>(this.open.has(keepId) ? [keepId] : []);
    for (const id of locking) this.keys.forget(id);
    this.set(next);
    this.touch();
  }

  lockAll() {
    this.abortInFlight(() => true);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.open.size) notifyBeforeLock();
    this.keys.forgetAll();
    if (this.open.size) this.set(new Set());
  }

  /** Restarts the idle timer. */
  touch() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = this.open.size && this.autoLockMs !== null ? setTimeout(() => this.lockAll(), this.autoLockMs) : null;
  }

  /** How long open vaults stay open with nothing done, or `null` to lock only on leaving the space/app (Settings). */
  setAutoLock(ms: number | null) {
    this.autoLockMs = ms;
    this.touch();
  }

  /** Whether unfocusing the browser window locks open private vaults immediately ("Leaving the space"). */
  setLockOnBlur(enabled: boolean) {
    this.lockOnBlur = enabled;
  }

  /** Locks on going to the background, on window blur when enabled, and after the idle time set (five minutes unless changed). */
  start(): () => void {
    let filePickerPending = false;
    let filePickerOpen = false;
    let filePickerTimer: ReturnType<typeof setTimeout> | null = null;
    const clearPickerTimer = () => {
      if (filePickerTimer) {
        clearTimeout(filePickerTimer);
        filePickerTimer = null;
      }
    };
    const onDocumentClick = (e: MouseEvent) => {
      if (e.target instanceof HTMLInputElement && e.target.type === 'file') {
        filePickerPending = true;
        clearPickerTimer();
        filePickerTimer = setTimeout(() => {
          filePickerPending = false;
          filePickerTimer = null;
        }, FILE_PICKER_BLUR_WINDOW_MS);
      }
    };
    const onFocus = () => {
      filePickerPending = false;
      filePickerOpen = false;
      clearPickerTimer();
    };
    const onBlur = () => {
      if (!this.lockOnBlur || (!this.open.size && !this.inFlight.size)) return;
      // Clicking into an embedded iframe within the same page keeps document focus.
      if (typeof document.hasFocus === 'function' && document.hasFocus()) return;
      if (blurSuppressedCount > 0) return;
      if (filePickerPending || filePickerOpen) {
        filePickerPending = false;
        filePickerOpen = true;
        clearPickerTimer();
        return;
      }
      this.lockAll();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        filePickerPending = false;
        filePickerOpen = false;
        clearPickerTimer();
        this.lockAll();
      }
    };
    const onActivity = () => this.touch();
    document.addEventListener('click', onDocumentClick, true);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pointerdown', onActivity);
    window.addEventListener('keydown', onActivity);
    return () => {
      clearPickerTimer();
      document.removeEventListener('click', onDocumentClick, true);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pointerdown', onActivity);
      window.removeEventListener('keydown', onActivity);
      this.lockAll();
    };
  }
}

/** A vault with a PIN that this device hasn't opened. */
export function lockedVaultIds(vaults: Vault[], open: ReadonlySet<string>): Set<string> {
  return new Set(vaults.filter((v) => v.lock === 'pin' && !open.has(v.id)).map((v) => v.id));
}


/**
 * Vaults this device can't read all of: locked here, holding a card it couldn't open, or encrypted with no key here,
 * as when another device has just encrypted one this device had open. Which of their photos are held can't be told
 * here, so the attachment sweep leaves them alone.
 */
export function unreadVaultIds(
  locked: ReadonlySet<string>,
  vaults: Vault[],
  cards: Iterable<{ vaultId: string }>,
  sealed: (card: { vaultId: string }) => boolean,
  hasKey: (vaultId: string) => boolean,
): Set<string> {
  const unread = new Set(locked);
  for (const card of cards) if (sealed(card)) unread.add(card.vaultId);
  for (const v of vaults) if (v.encryption && !hasKey(v.id)) unread.add(v.id);
  return unread;
}

/** Each account's first vault. It holds new cards, so it always stays open. */
export const isDefaultVault = (vault: Vault) => vault.id === `vault-${vault.owner_id}`;

/** Each account's built-in Reports space, which also cannot be locked on the server. */
export const isReportsVault = (vault: Vault) => vault.id === `reports-${vault.owner_id}`;

/** The spaces an account comes with (Personal, Quick notes, Diary, Reports), which the app relies on: never deleted. */
export const isBuiltInVault = (vault: Vault) => ['vault-', 'notes-', 'diary-', 'reports-'].some((p) => vault.id === `${p}${vault.owner_id}`);

/** Oldest first, which puts the default vault at the top. */
export const sortVaults = (vaults: Vault[]) => [...vaults].sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
