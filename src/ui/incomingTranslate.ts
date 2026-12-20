import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { displayTitle } from '../domain/content';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import { effectiveNotify, shouldNotifyVault, type NotifyMode } from '../domain/notifications';
import { extractCardTranslationPieces, matchesSkipLang, translatedSnippet } from '../domain/translatePieces';
import type { Card, Vault } from '../domain/types';
import type { Drafts } from '../state/drafts';
import { readSkipLangs, readSpaceTranslate } from './spaceTranslate';
import { sameLanguageCode, translateEntriesBatch, translatesOnDevice, translationOf } from './translate';

const TRANSLATE_NOTIFY_TIMEOUT_MS = 4_000;
const lastNotifiedByVault = new Map<string, number>();

export interface IncomingNotificationPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
}

export interface IncomingTranslateDeps {
  drafts: Drafts;
  isEncrypted: (vaultId: string) => boolean;
  /** True when the vault is currently locked on this device; defaults to `vault.lock === 'pin'` when omitted. */
  isLocked?: (vaultId: string) => boolean;
  notifyDefault: NotifyMode;
  /** True when the incoming message replies to one of this user's own entries or @mentions them (for `mode: 'replies'`). */
  isReplyToMe?: boolean;
  now?: () => number;
  timeZone?: string;
  /** Override for tests; defaults to checking `document.hasFocus()` and current `/journal?vault=...` URL. */
  isSpaceFocused?: (vaultId: string) => boolean;
  /** Override for tests; defaults to `Notification.permission === 'granted'`. */
  canNotify?: () => boolean;
  /** Override for tests; defaults to Service Worker `showNotification` with `new Notification` fallback. */
  showNotification?: (payload: IncomingNotificationPayload) => Promise<void> | void;
  /** Override for tests; defaults to `translateEntriesBatch`. */
  translateBatch?: typeof translateEntriesBatch;
  /** Override for tests; defaults to `translationOf`. */
  getTranslation?: typeof translationOf;
}

function defaultIsSpaceFocused(vaultId: string): boolean {
  if (typeof document === 'undefined' || typeof window === 'undefined') return false;
  if (!document.hasFocus() || document.visibilityState !== 'visible') return false;
  try {
    const u = new URL(window.location.href);
    return u.pathname === '/journal' && u.searchParams.get('vault') === vaultId;
  } catch {
    return false;
  }
}

function defaultCanNotify(): boolean {
  return typeof Notification !== 'undefined' && Notification.permission === 'granted';
}

async function defaultShowNotification(payload: IncomingNotificationPayload): Promise<void> {
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg?.showNotification) {
        await reg.showNotification(payload.title, {
          body: payload.body,
          tag: payload.tag,
          icon: '/pwa-192x192.png',
          badge: '/pwa-64x64.png',
          data: { url: payload.url },
        });
        return;
      }
    } catch {
      // Fall through to Window Notification API.
    }
  }
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    const n = new Notification(payload.title, {
      body: payload.body,
      tag: payload.tag,
      icon: '/pwa-192x192.png',
    });
    n.onclick = () => {
      window.focus();
      window.location.assign(payload.url);
    };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Resets per-vault local notification throttle state (used in tests and sign-out). */
export function resetIncomingNotifyState(): void {
  lastNotifiedByVault.clear();
}

/**
 * Handles a freshly arrived incoming Telegram message in a linked chat:
 *   1. If whole-space translation is enabled for `vault`, translates it immediately on arrival (even if
 *      another space is open or the tab is in the background) so it's cached in memory, Dexie, and D1.
 *   2. If browser notifications are allowed and the user isn't currently focused on this space, shows a
 *      notification using the translated message (honoring skipLangs, mute, quiet hours, throttle, and PIN/encryption).
 */
export async function handleIncomingTelegramCard(
  card: Card,
  vault: Vault,
  deps: IncomingTranslateDeps,
): Promise<void> {
  if (card.type === 'tag' || card.deleted || card.archived || card.template || card.service) return;

  const now = (deps.now ?? Date.now)();
  if (typeof card.expiresAt === 'number' && card.expiresAt > 0 && card.expiresAt <= now) return;

  const config = readSpaceTranslate(deps.drafts, vault.id);
  const skipLangs = readSkipLangs(deps.drafts);
  const encrypted = !!vault.encryption || deps.isEncrypted(vault.id);
  const isVaultLocked = deps.isLocked ? deps.isLocked(vault.id) : vault.lock === 'pin';
  const pieces = card.viewOnce ? null : extractCardTranslationPieces(card, undefined, now);
  const translateBatch = deps.translateBatch ?? translateEntriesBatch;
  const getTranslation = deps.getTranslation ?? translationOf;

  const isPrivate = encrypted || vault.lock === 'pin';
  // 1. Eagerly translate on arrival whenever space translation is enabled — NEVER for locked/withheld/view-once cards,
  // so locked PIN & hidden spaces never fire network requests or populate un-wiped caches while locked.
  const server = !encrypted && vaultAllowsCloudTranslate(vault);
  let translateWork: Promise<unknown> | null = null;
  if (config.enabled && pieces && !isVaultLocked && !vault.withheld && !card.viewOnce && (server || translatesOnDevice())) {
    translateWork = translateBatch([{ cardId: card.id, pieces }], {
      to: config.to,
      server,
      keep: !isPrivate,
      vaultId: vault.id,
      skipLangs,
    }).catch(() => null);
  }

  // 2. Check whether we should show a notification for this incoming message.
  const canNotify = deps.canNotify ?? defaultCanNotify;
  const isFocused = deps.isSpaceFocused ?? defaultIsSpaceFocused;
  // Locked hidden spaces stay completely silent (no notifications or deep links to /vaults/hidden).
  if ((vault.hidden && isVaultLocked) || !canNotify() || isFocused(vault.id)) {
    if (translateWork) await translateWork;
    return;
  }

  const notify = effectiveNotify(vault.notify, deps.notifyDefault);
  const lastNotifiedAt = lastNotifiedByVault.get(vault.id) ?? null;
  const timeZone =
    deps.timeZone ??
    vault.notify?.timeZone ??
    (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC');

  if (!shouldNotifyVault(notify, { isReplyToMe: !!deps.isReplyToMe, lastNotifiedAt, now, timeZone })) {
    if (translateWork) await translateWork;
    return;
  }

  const hidden = isPrivate;
  const display = resolveLockedDisplay(vault, isPrivate);
  let body: string;
  if (hidden) {
    if (vault.hidden) {
      body = 'New message';
    } else if (display.style === 'disguise') {
      body = display.preview || 'New message';
    } else if (display.style === 'locked') {
      body = encrypted ? 'New encrypted message' : 'New private message';
    } else {
      body = 'New message';
    }
  } else if (card.viewOnce) {
    body =
      card.type === 'note' && card.media === 'photo'
        ? 'View-once photo'
        : card.type === 'note' && card.media === 'video'
          ? 'View-once video'
          : 'View-once message';
  } else {
    if (translateWork) {
      await withTimeout(translateWork, TRANSLATE_NOTIFY_TIMEOUT_MS);
    }
    const tr = config.enabled && pieces ? getTranslation(card.id) : undefined;
    const translated =
      tr &&
      tr !== 'working' &&
      pieces &&
      tr.source === pieces.join('\n') &&
      sameLanguageCode(tr.to, config.to) &&
      !matchesSkipLang(tr.from, skipLangs)
        ? translatedSnippet(tr.pieces)
        : '';
    if (translated) {
      body = translated;
    } else {
      const preview = displayTitle(card);
      body = preview && preview !== 'Untitled' ? preview.slice(0, 140) : card.location ? 'Shared a location' : 'New message';
    }
  }

  const spaceTitle = display.name || 'Notes';
  const senderName = vault.hidden || display.style === 'disguise' ? '' : card.author?.name?.trim();
  const title = senderName && senderName !== spaceTitle ? `${senderName} in ${spaceTitle}` : spaceTitle;
  const url = vault.hidden ? '/vaults/hidden' : `/journal?vault=${encodeURIComponent(vault.id)}`;
  const tag = vault.hidden ? 'chat:private' : `chat:${vault.id}`;

  lastNotifiedByVault.set(vault.id, now);
  const show = deps.showNotification ?? defaultShowNotification;
  await show({ title, body, tag, url });
}
