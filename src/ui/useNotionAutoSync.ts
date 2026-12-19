import { useEffect, useRef } from 'react';
import { canPostWithRole, isFeedSpace, slowSecondsFor } from '../domain/chatSettings';
import { useCards } from '../state/CardsContext';
import { claimIntegrationSyncLease, fetchNotionStatus, releaseIntegrationSyncLease } from '../sync/http';
import { useAuthor } from './useSaveEntry';
import { useViewOnly } from './viewOnly';

const INITIAL_DELAY_MS = 6_000;
const AUTO_SYNC_INTERVAL_MS = 10 * 60_000;
const LEASE_HEARTBEAT_MS = 25_000;

/**
 * Keeps linked Notion pages & databases fresh in the background while the app is open, using the generalized
 * desktop-first priority lease (`mac_desktop > web_desktop > mobile_app > web_mobile`) so desktop owns background
 * polling & media uploads and mobile automatically fails over only when no desktop is active.
 * Loads zero Notion sync code unless Notion is actually connected.
 */
export function useNotionAutoSync() {
  const { index, repo, photos, engine, accountId, vaults, locked, keyring, sharedInto } = useCards();
  const author = useAuthor();
  const viewOnly = useViewOnly();

  const latestRef = useRef({ index, repo, photos, engine, accountId, vaults, locked, keyring, sharedInto, author, viewOnly });
  latestRef.current = { index, repo, photos, engine, accountId, vaults, locked, keyring, sharedInto, author, viewOnly };

  useEffect(() => {
    let stopped = false;
    let leaseTimer: number | undefined;
    let syncTimer: number | undefined;
    let deviceId: string | null = null;
    let isLeader = false;
    let running = false;
    let booted = false;
    let onVisibility: (() => void) | null = null;

    const isSameAccount = () => !stopped && latestRef.current.accountId === accountId;

    const release = () => {
      if (deviceId && isLeader) {
        isLeader = false;
        if (latestRef.current.accountId === accountId) {
          void releaseIntegrationSyncLease('notion', deviceId);
        }
      }
    };

    const startBoot = async () => {
      if (booted || !isSameAccount()) return;
      try {
        const status = await fetchNotionStatus().catch(() => null);
        if (!isSameAccount()) return;
        if (status === null) {
          // Offline / transient server error on startup: retry once connectivity returns.
          window.addEventListener('online', onOnlineRetry, { once: true });
          return;
        }
        if (!status.connected) return;
        booted = true;

        const [notionMod, coordMod] = await Promise.all([
          import('../integrations/notionSync'),
          import('../telegram/coordinator'),
        ]);
        if (!isSameAccount()) return;

        deviceId = coordMod.telegramDeviceId();
        const platform = coordMod.detectWebTelegramPlatform();

        const heartbeat = async () => {
          if (!isSameAccount() || !deviceId) return;
          const cur = latestRef.current;
          const eligible =
            !cur.viewOnly &&
            notionMod.isNotionAutoSyncEnabled() &&
            (typeof document === 'undefined' || document.visibilityState === 'visible');
          if (!eligible) {
            release();
            return;
          }
          const res = await claimIntegrationSyncLease('notion', deviceId, platform);
          if (!isSameAccount()) {
            if (res?.isLeader && latestRef.current.accountId === accountId) {
              void releaseIntegrationSyncLease('notion', deviceId);
            }
            return;
          }
          isLeader = res ? res.isLeader : false;
        };

        const runCycle = async () => {
          if (!isSameAccount() || running) return;
          const cur = latestRef.current;
          if (cur.viewOnly || !notionMod.isNotionAutoSyncEnabled()) return;
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
          running = true;
          try {
            await heartbeat();
            if (!isSameAccount() || !isLeader) return;
            const links = await notionMod.loadSyncedNotionLinks(cur.repo);
            if (!isSameAccount() || !isLeader) return;
            for (const link of links) {
              if (!isSameAccount() || !isLeader) break;
              const latest = latestRef.current;
              const vault = latest.vaults.find(
                (v) =>
                  v.id === link.vaultId &&
                  !v.withheld &&
                  !latest.locked.has(v.id) &&
                  (!v.encryption || !!latest.keyring.key(v.id)) &&
                  !isFeedSpace(v) &&
                  canPostWithRole(v.role, v.chat) &&
                  !slowSecondsFor(v.role, v.chat),
              );
              if (!vault) continue;
              await notionMod
                .syncNotionSource(
                  {
                    index: latest.index,
                    repo: latest.repo,
                    photos: latest.photos,
                    sync: () => void latest.engine.sync(),
                    accountId: latest.accountId,
                    author: latest.author,
                    sharedInto: latest.sharedInto,
                  },
                  { id: link.id, type: link.type, title: link.title },
                  vault,
                  link,
                  { auto: true },
                )
                .catch(() => undefined);
            }
          } catch {
            // Silent background task — never trigger global unhandledrejection toast.
          } finally {
            running = false;
          }
        };

        leaseTimer = window.setInterval(() => void heartbeat(), LEASE_HEARTBEAT_MS);
        syncTimer = window.setInterval(() => void runCycle(), AUTO_SYNC_INTERVAL_MS);
        onVisibility = () => void heartbeat();
        window.addEventListener('pagehide', release);
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
        await runCycle();
      } catch {
        // Silent background task — never trigger global unhandledrejection toast.
      }
    };

    const onOnlineRetry = () => {
      void startBoot();
    };

    const boot = window.setTimeout(() => {
      void startBoot();
    }, INITIAL_DELAY_MS);

    return () => {
      stopped = true;
      window.clearTimeout(boot);
      window.removeEventListener('online', onOnlineRetry);
      if (leaseTimer !== undefined) window.clearInterval(leaseTimer);
      if (syncTimer !== undefined) window.clearInterval(syncTimer);
      window.removeEventListener('pagehide', release);
      if (onVisibility && typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      release();
    };
  }, [accountId]);
}
