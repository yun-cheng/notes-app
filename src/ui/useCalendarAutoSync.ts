import { useEffect, useRef } from 'react';
import { canPostWithRole, slowSecondsFor } from '../domain/chatSettings';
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
  const { index, repo, engine, accountId, vaults, locked, sharedInto } = useCards();
  const author = useAuthor();
  const viewOnly = useViewOnly();

  const latestRef = useRef({ index, repo, engine, accountId, vaults, locked, sharedInto, author, viewOnly });
  latestRef.current = { index, repo, engine, accountId, vaults, locked, sharedInto, author, viewOnly };

  useEffect(() => {
    let stopped = false;
    let leaseTimer: number | undefined;
    let syncTimer: number | undefined;
    let deviceId: string | null = null;
    let isLeader = false;
    let running = false;

    const release = () => {
      if (deviceId && isLeader) {
        isLeader = false;
        void releaseIntegrationSyncLease('google_calendar', deviceId);
      }
    };

    const boot = window.setTimeout(async () => {
      if (stopped) return;
      // Single lightweight status check on startup so users who never connected a calendar incur 1 request, not 3.
      const gcalStatus = await fetchGoogleCalendarStatus().catch(() => null);
      if (stopped || (!gcalStatus?.connected && !gcalStatus?.hasLinks)) return;

      const [calMod, coordMod] = await Promise.all([
        import('../integrations/calendarSync'),
        import('../telegram/coordinator'),
      ]);
      if (stopped) return;

      deviceId = coordMod.telegramDeviceId();
      const platform = coordMod.detectWebTelegramPlatform();

      const heartbeat = async () => {
        if (stopped || !deviceId) return;
        const cur = latestRef.current;
        const eligible =
          !cur.viewOnly &&
          calMod.isCalendarAutoSyncEnabled() &&
          (typeof document === 'undefined' || document.visibilityState === 'visible');
        if (!eligible) {
          release();
          return;
        }
        const res = await claimIntegrationSyncLease('google_calendar', deviceId, platform);
        if (stopped) return;
        isLeader = res ? res.isLeader : false;
      };

      const runCycle = async () => {
        if (stopped || running) return;
        const cur = latestRef.current;
        if (cur.viewOnly || !calMod.isCalendarAutoSyncEnabled()) return;
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
        await heartbeat();
        if (stopped || !isLeader) return;

        running = true;
        try {
          let links = await calMod.loadSyncedCalendarLinks(cur.repo);
          for (const link of links) {
            if (stopped || !isLeader) break;
            const latest = latestRef.current;
            const vault = latest.vaults.find(
              (v) =>
                v.id === link.vaultId &&
                !v.withheld &&
                !latest.locked.has(v.id) &&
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
                  accountId: latest.accountId,
                  author: latest.author,
                  sharedInto: latest.sharedInto,
                },
                vault,
                link,
                { tagWithCalendarName: true, auto: true },
              )
              .catch(() => null);
            if (out?.nextLink) {
              links = await calMod.saveSyncedCalendarLink(latest.repo, links, out.nextLink);
            }
          }
        } finally {
          running = false;
        }
      };

      await runCycle();
      if (stopped) return;
      leaseTimer = window.setInterval(() => void heartbeat(), LEASE_HEARTBEAT_MS);
      syncTimer = window.setInterval(() => void runCycle(), AUTO_SYNC_INTERVAL_MS);
      window.addEventListener('pagehide', release);
    }, INITIAL_DELAY_MS);

    return () => {
      stopped = true;
      window.clearTimeout(boot);
      if (leaseTimer !== undefined) window.clearInterval(leaseTimer);
      if (syncTimer !== undefined) window.clearInterval(syncTimer);
      window.removeEventListener('pagehide', release);
      release();
    };
  }, [accountId]);
}
