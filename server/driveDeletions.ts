import type { Bindings, Database } from './db';
import { deleteFile, DriveFailed, DriveNotConnected, type DriveConfig, type GoogleFetch } from './drive';

/**
 * Deleting photos and files from their owner's Google Drive after their space was deleted with them
 * (`deleteVault`): queued in `drive_deletions` and worked through a batch at a time, right after the delete and on
 * the five-minute schedule, as a space can hold thousands and one request may make only so many calls. One already
 * gone from Drive is done; an owner whose Drive is no longer connected can't be asked, so theirs are let go; one that
 * keeps failing is tried again on each run, for a day. Each goes to Drive's own trash, but for those to `erase`.
 */

/** How many are deleted in one go: each is a call to Drive, and a run may make only so many. */
const BATCH = 40;
/** A day of five-minute runs. */
const MAX_TRIES = 288;

/** Drive's settings for work that isn't answering a request (no page to come back to). */
export function driveConfigFor(env: Bindings, fetcher: GoogleFetch = (input, init) => fetch(input, init)): DriveConfig | null {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = env;
  return clientId && clientSecret ? { clientId, clientSecret, redirectUri: '', fetch: fetcher } : null;
}

/** Deletes the next batch from Drive. Returns how many are left. */
export async function runDriveDeletions(db: Database, config: DriveConfig | null, now: number): Promise<number> {
  if (!config) return 0;
  // Fast indexed check via `idx_drive_deletions_ready` — reads 0 rows when the queue is empty.
  const hasAny = await db.prepare(`SELECT 1 AS yes FROM drive_deletions LIMIT 1`).first<{ yes: number }>();
  if (!hasAny) return 0;
  const { results } = await db
    .prepare(`SELECT owner_id, drive_file_id, tries, erase, linked FROM drive_deletions WHERE queued_at <= ? ORDER BY queued_at, tries LIMIT ?`)
    .bind(now, BATCH)
    .all<{ owner_id: string; drive_file_id: string; tries: number; erase: number; linked: number }>();
  if (!results.length) {
    // Only sweep disconnected owners when queued rows exist and none are immediately ready.
    await db
      .prepare(`DELETE FROM drive_deletions WHERE NOT EXISTS (SELECT 1 FROM drive_accounts WHERE user_id = drive_deletions.owner_id)`)
      .run();
    return (await db.prepare(`SELECT COUNT(*) AS n FROM drive_deletions`).first<{ n: number }>())?.n ?? 0;
  }
  const done: { owner_id: string; drive_file_id: string }[] = [];
  const failed: { owner_id: string; drive_file_id: string }[] = [];
  const unreachable = new Set<string>();
  const throttled = new Map<string, number>();
  for (const row of results) {
    if (unreachable.has(row.owner_id) || throttled.has(row.owner_id)) continue;
    try {
      await deleteFile(db, config, row.owner_id, row.drive_file_id, now, { erase: !!row.erase, linked: !!row.linked });
      done.push(row);
    } catch (err) {
      if (err instanceof DriveNotConnected) {
        unreachable.add(row.owner_id);
      } else if (err instanceof DriveFailed && err.status === 429) {
        // Defer this owner's queued rows without burning tries so transient 429s don't starve other owners.
        throttled.set(row.owner_id, 5 * 60_000);
      } else {
        if (err instanceof DriveFailed && (err.status === undefined || err.status >= 500)) {
          const backoffMs = Math.min(30 * 60_000, 5 * 60_000 * 2 ** Math.min(row.tries, 3));
          throttled.set(row.owner_id, backoffMs);
        }
        failed.push(row);
      }
    }
  }
  await db.batch([
    ...done.map((r) => db.prepare(`DELETE FROM drive_deletions WHERE owner_id = ? AND drive_file_id = ?`).bind(r.owner_id, r.drive_file_id)),
    ...[...unreachable].map((owner) =>
      db
        .prepare(`DELETE FROM drive_deletions WHERE owner_id = ? AND NOT EXISTS (SELECT 1 FROM drive_accounts WHERE user_id = ?)`)
        .bind(owner, owner),
    ),
    ...failed.map((r) =>
      db
        .prepare(`UPDATE drive_deletions SET tries = tries + 1, queued_at = MAX(queued_at, ?) WHERE owner_id = ? AND drive_file_id = ?`)
        .bind(now + 5 * 60_000, r.owner_id, r.drive_file_id),
    ),
    // Defer throttled owners behind ready rows with exponential backoff.
    ...[...throttled].map(([owner, backoffMs]) =>
      db.prepare(`UPDATE drive_deletions SET queued_at = MAX(queued_at, ?) WHERE owner_id = ?`).bind(now + backoffMs, owner),
    ),
    db.prepare(`DELETE FROM drive_deletions WHERE tries >= ?`).bind(MAX_TRIES),
  ]);
  return (await db.prepare(`SELECT COUNT(*) AS n FROM drive_deletions`).first<{ n: number }>())?.n ?? 0;
}
