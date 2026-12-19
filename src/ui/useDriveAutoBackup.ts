import { useEffect, useRef } from 'react';
import { makeBackup } from '../domain/backup';
import type { Vault } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { isSealed } from '../storage/repository';
import { SyncHttpError } from '../sync/engine';
import {
  claimIntegrationSyncLease,
  fetchDriveBackupStatus,
  releaseIntegrationSyncLease,
  uploadDriveBackup,
} from '../sync/http';
import { useViewOnly } from './viewOnly';

const DRIVE_AUTOBACKUP_PREFIX = 'notes:drive:autobackup:';
const DRIVE_AUTOBACKUP_EVENT = 'notes:drive-autobackup-changed';
const INITIAL_DELAY_MS = 25_000;
const CHECK_INTERVAL_MS = 60 * 60_000;
const BACKUP_CADENCE_MS = 24 * 60 * 60_000;

/** Returns vault IDs that must never be uploaded in plaintext to server-hosted backups (locked, PIN/biometric, withheld, or E2E). */
export function cloudExcludedVaultIds(vaults: readonly Vault[], locked: ReadonlySet<string>): Set<string> {
  const excluded = new Set(locked);
  for (const v of vaults) {
    if (v.encryption || v.lock !== 'none' || v.withheld) excluded.add(v.id);
  }
  return excluded;
}

export function isDriveAutoBackupEnabled(accountId: string): boolean {
  if (!accountId) return false;
  try {
    return localStorage.getItem(`${DRIVE_AUTOBACKUP_PREFIX}${accountId}`) === 'on';
  } catch {
    return false;
  }
}

export function setDriveAutoBackupEnabled(accountId: string, enabled: boolean): void {
  if (!accountId) return;
  try {
    localStorage.setItem(`${DRIVE_AUTOBACKUP_PREFIX}${accountId}`, enabled ? 'on' : 'off');
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(DRIVE_AUTOBACKUP_EVENT));
  } catch {
    // Ignore storage restrictions.
  }
}

/**
 * Desktop-first daily automatic backup snapshot to the user's connected Google Drive using our priority lease
 * (`drive_backup`), so only one active desktop uploads a snapshot once every 24 hours.
 * Always excludes PIN-locked and E2E-encrypted spaces so decrypted private data never touches the server.
 */
export function useDriveAutoBackup() {
  const { repo, vaults, locked, accountId } = useCards();
  const viewOnly = useViewOnly();
  const latestRef = useRef({ repo, vaults, locked, viewOnly, accountId });
  latestRef.current = { repo, vaults, locked, viewOnly, accountId };

  useEffect(() => {
    let stopped = false;
    let running = false;
    let tooLargeForSession = false;
    let timer: number | undefined;

    const runCheck = async () => {
      if (running) return;
      running = true;
      try {
        const cur = latestRef.current;
        const startedAccount = cur.accountId;
        if (stopped || !startedAccount || !cur.vaults.length || tooLargeForSession || cur.viewOnly || !isDriveAutoBackupEnabled(startedAccount)) return;
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;

        // Reuse shared desktop platform detection & device ID from the coordinator module.
        const coordMod = await import('../telegram/coordinator');
        if (stopped || latestRef.current.accountId !== startedAccount) return;
        const platform = coordMod.detectWebTelegramPlatform();
        // Desktop-only: never upload multi-MB backups over mobile cellular.
        if (platform !== 'web_desktop') return;

        const status = await fetchDriveBackupStatus().catch(() => null);
        if (stopped || latestRef.current.accountId !== startedAccount || !status?.driveConnected) return;
        if (status.lastBackupAt && Date.now() - status.lastBackupAt < BACKUP_CADENCE_MS) return;

        const deviceId = coordMod.telegramDeviceId();
        const lease = await claimIntegrationSyncLease('drive_backup', deviceId, platform);
        if (stopped || latestRef.current.accountId !== startedAccount || !lease?.isLeader) {
          if (lease?.isLeader && latestRef.current.accountId === startedAccount) {
            void releaseIntegrationSyncLease('drive_backup', deviceId);
          }
          return;
        }

        try {
          const latest = latestRef.current;
          if (stopped || latest.accountId !== startedAccount || !latest.vaults.length) return;
          const excluded = cloudExcludedVaultIds(latest.vaults, latest.locked);
          const { vaults: expVaults, cards } = await latest.repo.exportAll(excluded);
          if (stopped || latestRef.current.accountId !== startedAccount) return;
          // Re-filter against the freshly exported vault records in case a space gained encryption/lock or was sealed mid-export.
          const storeExcluded = cloudExcludedVaultIds(expVaults, latestRef.current.locked);
          const safeVaults = expVaults.filter((v) => !storeExcluded.has(v.id));
          const safeCards = cards.filter((c) => !storeExcluded.has(c.vaultId) && !isSealed(c));
          if (safeCards.length === 0) return;
          const json = JSON.stringify(makeBackup(safeVaults, safeCards));
          if (stopped || latestRef.current.accountId !== startedAccount) return;
          const day = new Date().toISOString().slice(0, 10);
          await uploadDriveBackup(json, `notes-backup-${day}.json`);
        } catch (err) {
          if (err instanceof SyncHttpError && err.status === 413) tooLargeForSession = true;
        } finally {
          if (latestRef.current.accountId === startedAccount) {
            void releaseIntegrationSyncLease('drive_backup', deviceId);
          }
        }
      } catch {
        // Silent background task — never trigger global unhandledrejection toast.
      } finally {
        running = false;
      }
    };

    const onToggle = () => void runCheck();
    window.addEventListener(DRIVE_AUTOBACKUP_EVENT, onToggle);

    const boot = window.setTimeout(() => {
      void runCheck();
      timer = window.setInterval(() => void runCheck(), CHECK_INTERVAL_MS);
    }, INITIAL_DELAY_MS);

    return () => {
      stopped = true;
      window.removeEventListener(DRIVE_AUTOBACKUP_EVENT, onToggle);
      window.clearTimeout(boot);
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [accountId]);
}
