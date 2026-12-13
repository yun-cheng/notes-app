import { useEffect, useRef } from 'react';
import { canPostWithRole, slowSecondsFor } from '../domain/chatSettings';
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
  const { index, repo, photos, engine, accountId, vaults, locked, sharedInto } = useCards();
  const author = useAuthor();
  const viewOnly = useViewOnly();

  const latestRef = useRef({ index, repo, photos, engine, accountId, vaults, locked, sharedInto, author, viewOnly });
  latestRef.current = { index, repo, photos, engine, accountId, vaults, locked, sharedInto, author, viewOnly };

  useEffect(() => {
    let stopped = false;
    let leaseTimer: number | undefined;
    let syncTimer: number | undefined;
    let deviceId: string | null = null;
    let isLeader = false;
    let running = false;

    const release = () => {
      if (deviceId) void releaseIntegrationSyncLease('notion', deviceId);
    };

    const boot = window.setTimeout(async () => {
      if (stopped) return;
      const status = await fetchNotionStatus().catch(() => null);
      if (stopped || !status?.connected) return;

      const [notionMod, coordMod] = await Promise.all([
        import('../integrations/notionSync'),
        import('../telegram/coordinator'),
      ]);
      if (stopped) return;

      deviceId = coordMod.telegramDeviceId();
      const platform = coordMod.detectWebTelegramPlatform();

      const heartbeat = async () => {
        if (stopped || !deviceId) return;
        const res = await claimIntegrationSyncLease('notion', deviceId, platform);
        if (stopped) return;
        isLeader = res ? res.isLeader : false;
      };

      const runCycle = async () => {
        if (stopped || running) return;
        const cur = latestRef.current;
        if (cur.viewOnly || !notionMod.isNotionAutoSyncEnabled()) return;
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
        await heartbeat();
        if (stopped || !isLeader) return;

        running = true;
        try {
          const links = await notionMod.loadSyncedNotionLinks(cur.repo);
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
