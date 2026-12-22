import { useEffect, useRef } from 'react';
import { canPostWithRole, isFeedSpace, slowSecondsFor } from '../domain/chatSettings';
import { useCards } from '../state/CardsContext';
import {
  claimIntegrationSyncLease,
  fetchGoogleCalendarStatus,
  releaseIntegrationSyncLease,
} from '../sync/http';
import { useAuthor } from './useSaveEntry';
import { useViewOnly } from './viewOnly';

const INITIAL_DELAY_MS = 9_000;
const AUTO_SYNC_INTERVAL_MS = 10 * 60_000;
const LEASE_HEARTBEAT_MS = 25_000;

/**
 * Desktop-first background auto-sync for linked Google Calendars and `.ics` feeds, using our generalized priority lease
 * (`mac_desktop > web_desktop > mobile_app > web_mobile`) so desktop owns background calendar syncing and mobile only
 * fails over when no desktop is active. Loads zero calendar sync code unless a calendar source is connected.
 */
export function useCalendarAutoSync() {
  const { index, repo, engine, accountId, vaults, locked, keyring, sharedInto } = useCards();
  const author = useAuthor();
  const viewOnly = useViewOnly();

  const latestRef = useRef({ index, repo, engine, accountId, vaults, locked, keyring, sharedInto, author, viewOnly });
  latestRef.current = { index, repo, engine, accountId, vaults, locked, keyring, sharedInto, author, viewOnly };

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
    const isVaultOpen = (vaultId: string) => {
      const cur = latestRef.current;
      const v = cur.vaults.find((x) => x.id === vaultId);
      return !!v && !v.withheld && !cur.locked.has(vaultId) && (!v.encryption || !!cur.keyring.key(vaultId));
    };

    const release = () => {
      if (deviceId && isLeader) {
        isLeader = false;
        void releaseIntegrationSyncLease('google_calendar', deviceId, accountId);
      }
    };

    const startBoot = async () => {
      if (booted || !isSameAccount()) return;
      try {
        // Single lightweight status check on startup so users who never connected a calendar incur 1 request, not 3.
        const gcalStatus = await fetchGoogleCalendarStatus(accountId).catch(() => null);
        if (!isSameAccount()) return;
        if (gcalStatus === null) {
          // Offline / transient server error on startup: retry once when the browser comes back online.
          window.addEventListener('online', onOnlineRetry, { once: true });
          return;
        }
        if (!gcalStatus.connected && !gcalStatus.hasLinks) return;
        booted = true;

        const [calMod, coordMod] = await Promise.all([
          import('../integrations/calendarSync'),
          import('../telegram/coordinator'),
        ]);
        if (!isSameAccount()) return;

        deviceId = coordMod.telegramDeviceId(accountId);
        const platform = coordMod.detectWebTelegramPlatform();

        const heartbeat = async () => {
          if (!isSameAccount() || !deviceId) return;
          const cur = latestRef.current;
          const eligible =
            !cur.viewOnly &&
            calMod.isCalendarAutoSyncEnabled() &&
            (typeof document === 'undefined' || document.visibilityState === 'visible');
          if (!eligible) {
            release();
            return;
          }
          const res = await claimIntegrationSyncLease('google_calendar', deviceId, platform, accountId);
          if (!isSameAccount()) {
            if (res?.isLeader) void releaseIntegrationSyncLease('google_calendar', deviceId, accountId);
            return;
          }
          isLeader = res ? res.isLeader : false;
        };

        const runCycle = async () => {
          if (!isSameAccount() || running) return;
          const cur = latestRef.current;
          if (cur.viewOnly || !calMod.isCalendarAutoSyncEnabled()) return;
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
          running = true;
          try {
            await heartbeat();
            if (!isSameAccount() || !isLeader) return;
            let links = await calMod.loadSyncedCalendarLinks(cur.repo, {
              accountId,
              isCancelled: () => !isSameAccount() || !isLeader,
            });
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
              const out = await calMod
                .syncCalendarSource(
                  {
                    index: latest.index,
                    repo: latest.repo,
                    sync: () => void latest.engine.sync(),
                    accountId,
                    author: latest.author,
                    sharedInto: latest.sharedInto,
                    isCancelled: () => !isSameAccount() || !isLeader,
                    isVaultOpen,
                  },
                  vault,
                  link,
                  { tagWithCalendarName: true, auto: true },
                )
                .catch(() => null);
              if (!isSameAccount() || !isLeader) break;
              if (out?.nextLink) {
                links = await calMod.saveSyncedCalendarLink(latestRef.current.repo, links, out.nextLink, {
                  accountId,
                  onlyIfPresent: true,
                  isCancelled: () => !isSameAccount() || !isLeader,
                });
              }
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
