import type { Card, Vault } from '../domain/types';
import { isSealed } from '../storage/repository';
import {
  claimTelegramUploadLease,
  releaseTelegramUploadLease,
  type SyncedTelegramLink,
  type TelegramDevicePlatform,
} from '../sync/http';
import type { Linked, LinkedChat } from './telegramLive';

const DEVICE_ID_STORAGE_KEY = 'notes:tg:deviceId';
const HEARTBEAT_MS = 45_000;

export const telegramDeviceIdKey = (accountId: string) => `${DEVICE_ID_STORAGE_KEY}:${accountId}`;

/** Detects whether this browser session is a desktop or mobile web client for upload-lease priority. */
export function detectWebTelegramPlatform(): TelegramDevicePlatform {
  if (typeof navigator === 'undefined') return 'web_desktop';
  const ua = navigator.userAgent || '';
  const isMobileUa = /Mobi|Android|iPhone|iPad|iPod/i.test(ua);
  const coarsePointer = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  return isMobileUa || coarsePointer ? 'web_mobile' : 'web_desktop';
}

/** Returns a stable per-account browser device ID for the Telegram upload lease. */
export function telegramDeviceId(accountId?: string): string {
  const storageKey = accountId ? telegramDeviceIdKey(accountId) : DEVICE_ID_STORAGE_KEY;
  try {
    const existing = localStorage.getItem(storageKey);
    if (existing && /^[A-Za-z0-9._:-]{6,120}$/.test(existing)) return existing;
    const created = `web-${crypto.randomUUID()}`;
    localStorage.setItem(storageKey, created);
    return created;
  } catch {
    return `web-${crypto.randomUUID()}`;
  }
}

export interface TelegramCoordinator {
  /** Whether this device currently holds the primary media-upload lease (or server is unreachable). */
  canUploadMedia(): boolean;
  /** Platform reported to the server (`web_desktop` or `web_mobile`). */
  readonly platform: TelegramDevicePlatform;
  /** Forces an immediate lease heartbeat (e.g. after coming back online). */
  refresh(): Promise<void>;
  /** Stops heartbeats and releases the server lease immediately so another device can take over. */
  stop(): void;
}

/**
 * Coordinates Telegram media uploads across multiple signed-in devices:
 * Mac desktop > Web desktop > Mobile app > Mobile web.
 * While a higher-priority device holds the 60s lease, lower-priority devices defer Telegram media downloads
 * and pick up already-uploaded attachments via normal app sync; if desktop closes or sleeps, failover is automatic.
 */
export function startTelegramCoordinator(
  onLeadershipChange: (isLeader: boolean) => void,
  opts?: {
    accountId?: string;
    deviceId?: string;
    platform?: TelegramDevicePlatform;
    claim?: typeof claimTelegramUploadLease;
    release?: typeof releaseTelegramUploadLease;
    heartbeatMs?: number;
  },
): TelegramCoordinator {
  const accountId = opts?.accountId;
  const deviceId = opts?.deviceId ?? telegramDeviceId(accountId);
  const platform = opts?.platform ?? detectWebTelegramPlatform();
  const claim = opts?.claim ?? claimTelegramUploadLease;
  const release = opts?.release ?? releaseTelegramUploadLease;
  const heartbeatMs = opts?.heartbeatMs ?? HEARTBEAT_MS;

  // Start optimistic on desktop (and offline), wait briefly on mobile so an active desktop isn't raced on startup.
  let isLeader = platform !== 'web_mobile';
  let stopped = false;

  const refresh = async () => {
    if (stopped) return;
    const status = await (accountId !== undefined ? claim(deviceId, platform, accountId) : claim(deviceId, platform));
    if (stopped) return;
    // Offline or server unavailable: allow local uploads rather than stalling forever.
    const nextLeader = status ? status.isLeader : true;
    if (nextLeader !== isLeader) {
      isLeader = nextLeader;
      onLeadershipChange(isLeader);
    }
  };

  void refresh();
  const timer = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') void refresh();
  }, heartbeatMs);

  const onVisible = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') void refresh();
  };
  const onPageHide = () => {
    if (!stopped) void (accountId !== undefined ? release(deviceId, accountId) : release(deviceId));
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  if (typeof window !== 'undefined') window.addEventListener('pagehide', onPageHide);

  return {
    platform,
    canUploadMedia: () => isLeader,
    refresh,
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
      if (typeof window !== 'undefined') window.removeEventListener('pagehide', onPageHide);
      void (accountId !== undefined ? release(deviceId, accountId) : release(deviceId));
    },
  };
}

export interface ReconcileResult {
  next: Linked;
  changed: boolean;
  /** Chat IDs newly adopted from another device (may need peer cache warm-up before `iterHistory`). */
  adopted: string[];
  /** Local links missing from server (so existing chats linked before sync are seeded to the server). */
  pushToServer: { chatId: string; link: LinkedChat }[];
}

/**
 * Pure reconciliation between local `telegram:linked` state and the server's synced linked-chat registry:
 * - Adopts chats linked on another device (inferring `last` from already-synced cards so history isn't re-fetched).
 * - Mirrors intentional unlinks (`deleted: true` newer than local `since`) so unlinking on desktop unlinks on mobile too.
 * - Seeds pre-existing local links that haven't been registered on the server yet.
 */
export function reconcileSyncedLinks(
  local: Linked,
  remote: readonly SyncedTelegramLink[],
  vaults: readonly Vault[],
  cards: ReadonlyMap<string, Card>,
  opts?: { isVaultSealed?: (vaultId: string) => boolean },
): ReconcileResult {
  const next: Linked = { ...local };
  const remoteByChat = new Map(remote.map((r) => [r.chatId, r]));
  const adopted: string[] = [];
  let changed = false;

  // Precompute max & min synced Telegram message ID per vault so adopted chats resume without re-fetching history.
  // Include deleted tombstones ("Keep in Telegram") so trashed newest messages aren't re-fetched on other devices.
  const maxMsgByVault = new Map<string, number>();
  const minMsgByVault = new Map<string, number>();
  for (const card of cards.values()) {
    if (isSealed(card) || !card.telegram) continue;
    const prevMax = maxMsgByVault.get(card.vaultId) ?? 0;
    if (card.telegram.id > prevMax) maxMsgByVault.set(card.vaultId, card.telegram.id);
    const prevMin = minMsgByVault.get(card.vaultId);
    if (prevMin === undefined || card.telegram.id < prevMin) minMsgByVault.set(card.vaultId, card.telegram.id);
  }

  for (const r of remote) {
    const cur = next[r.chatId];
    const localUpdatedAt = cur ? (cur.updatedAt ?? cur.since ?? 0) : 0;
    if (r.deleted) {
      if (cur && r.updatedAt > localUpdatedAt) {
        delete next[r.chatId];
        changed = true;
      }
      continue;
    }

    if (!cur) {
      const vault = vaults.find((v) => !v.withheld && (v.id === r.vaultId || v.chat?.telegram?.chat === r.chatId));
      if (!vault) continue;
      // Wait until an encrypted vault is unlocked before adopting so we don't infer `last: 0` from sealed card shells.
      if (opts?.isVaultSealed?.(vault.id)) continue;
      const last = maxMsgByVault.get(vault.id) ?? 0;
      const oldest = r.mode === 'scroll' ? minMsgByVault.get(vault.id) : undefined;
      next[r.chatId] = {
        peer: r.peerId,
        name: r.name || vault.name,
        vault: vault.id,
        last,
        since: r.since,
        mode: r.mode,
        ...(oldest !== undefined ? { oldest } : {}),
        complete: r.mode === 'scroll' ? false : (last > 0 ? true : undefined),
        updatedAt: r.updatedAt,
      };
      adopted.push(r.chatId);
      changed = true;
    } else if (cur.mode !== r.mode && r.updatedAt > localUpdatedAt) {
      next[r.chatId] = { ...cur, mode: r.mode, updatedAt: r.updatedAt };
      changed = true;
    }
  }

  const pushToServer: { chatId: string; link: LinkedChat }[] = [];
  for (const [chatId, link] of Object.entries(next)) {
    if (!remoteByChat.has(chatId)) {
      pushToServer.push({ chatId, link });
    }
  }

  return { next, changed, adopted, pushToServer };
}
