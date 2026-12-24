import type { Database } from './db';
import type { DriveConfig } from './drive';
import { fetchWithTimeout } from './integrationUtils';
import { wakeUsers } from './live';
import { PHOTOS_CHANGED } from './photoVersions';
import type { AccountSummary } from '../src/sync/protocol';

/** What deleting this account would take, for the confirmation: its own vaults, and the vaults of others it's in. */
export async function accountSummary(db: Database, userId: string): Promise<AccountSummary> {
  const owned = await db
    .prepare(
      `SELECT v.id, v.name,
              (SELECT COUNT(*) FROM cards c WHERE c.vault_id = v.id AND c.deleted = 0) AS cards,
              (SELECT COUNT(*) FROM vault_members m WHERE m.vault_id = v.id AND m.user_id != v.owner_id) AS others
       FROM vaults v WHERE v.owner_id = ? ORDER BY v.created_at`,
    )
    .bind(userId)
    .all<{ id: string; name: string; cards: number; others: number }>();
  const joined = await db
    .prepare(`SELECT COUNT(*) AS n FROM vault_members m JOIN vaults v ON v.id = m.vault_id WHERE m.user_id = ? AND v.owner_id != ?`)
    .bind(userId, userId)
    .first<{ n: number }>();
  return { vaults: owned.results, joined: joined?.n ?? 0 };
}

/**
 * Deletes an account and everything it owns, all at once or not at all: its vaults with their entries, history,
 * comments, shares and public links (so people they're shared with lose them too, at their next sync), its place
 * in other people's vaults, its comments and the shares and links it made there, its sessions, AI app and device
 * connections, reminders and Drive connection. Entries it wrote in someone else's vault stay there, as that
 * vault's, with their history no longer naming it. Photos stay in its Google Drive, where it can delete them, and
 * the app's access to them is given back to Google.
 */
export async function deleteAccount(db: Database, drive: DriveConfig | null, userId: string): Promise<void> {
  const owned = `(SELECT id FROM vaults WHERE owner_id = ?1)`;
  const [token, integrationTokens, peers] = await Promise.all([
    db.prepare(`SELECT refresh_token FROM drive_accounts WHERE user_id = ?`).bind(userId).first<{ refresh_token: string }>(),
    db
      .prepare(`SELECT refresh_token FROM user_integrations WHERE user_id = ? AND provider IN ('google_photos', 'google_calendar')`)
      .bind(userId)
      .all<{ refresh_token: string | null }>(),
    // Wake all co-members of owned AND joined shared spaces, plus single-card share recipients for cards owned or shared by this user.
    db
      .prepare(
        `SELECT DISTINCT user_id FROM (
           SELECT m2.user_id FROM vault_members m1
             JOIN vault_members m2 ON m2.vault_id = m1.vault_id
             WHERE m1.user_id = ?1
           UNION
           SELECT cs.target_id AS user_id FROM card_shares cs
             LEFT JOIN cards c ON c.id = cs.card_id
             WHERE cs.target_type = 'user' AND (cs.shared_by = ?1 OR c.vault_id IN ${owned})
           UNION
           SELECT vm.user_id FROM card_shares cs
             JOIN vault_members vm ON vm.vault_id = cs.target_id
             LEFT JOIN cards c ON c.id = cs.card_id
             WHERE cs.target_type = 'vault' AND (cs.shared_by = ?1 OR c.vault_id IN ${owned})
         ) WHERE user_id != ?1`,
      )
      .bind(userId)
      .all<{ user_id: string }>(),
  ]);
  const userReportShots = `(SELECT s.id FROM report_shots s JOIN reports r ON r.id = s.report_id WHERE r.user_id = ?1)`;
  await db.batch(
    [
      `DELETE FROM reminders WHERE vault_id IN ${owned}`,
      `DELETE FROM reminders_sent WHERE subscription_id IN (SELECT id FROM push_subscriptions WHERE user_id = ?1) OR card_id IN (SELECT id FROM cards WHERE vault_id IN ${owned})`,
      `DELETE FROM entry_reminders WHERE user_id = ?1 OR vault_id IN ${owned}`,
      `DELETE FROM scheduled_cards WHERE user_id = ?1 OR vault_id IN ${owned}`,
      // Clean up OCR vision rows for attachments owned by this user (including ones moved into other users' spaces) and report screenshots.
      PHOTOS_CHANGED('vision', `SELECT vault_id FROM photo_vision WHERE photo_id IN (SELECT id FROM attachments WHERE owner_id = ?1 OR id IN ${userReportShots})`),
      `DELETE FROM photo_vision WHERE photo_id IN (SELECT id FROM attachments WHERE owner_id = ?1 OR id IN ${userReportShots}) OR vault_id IN ${owned}`,
      `DELETE FROM attachments WHERE owner_id = ?1 OR vault_id IN ${owned} OR id IN ${userReportShots}`,
      // Where its photos were taken, and the places others kept in its spaces.
      PHOTOS_CHANGED('places', `SELECT vault_id FROM photo_places WHERE user_id = ?1`),
      `DELETE FROM photo_places WHERE user_id = ?1 OR vault_id IN ${owned}`,
      // Cards from elsewhere shared into its vaults stop being shared there.
      `DELETE FROM card_shares WHERE target_type = 'vault' AND target_id IN ${owned}`,
      // Drop view-once viewing traces left by this user in other users' shared spaces, and invalidate cached peer briefings of deleted owned spaces.
      `DELETE FROM card_view_once WHERE user_id = ?1`,
      `DELETE FROM feed_briefings WHERE user_id IN (SELECT user_id FROM vault_members WHERE vault_id IN ${owned})`,
      // Settings history for this account and its own spaces.
      `DELETE FROM settings_changes WHERE (scope != 'space' AND user_id = ?1) OR vault_id IN ${owned}`,
      // With each card go its versions, shares, invites, public links, comments and moves.
      `DELETE FROM cards WHERE vault_id IN ${owned}`,
      // With each vault go its members and invites.
      `DELETE FROM vaults WHERE owner_id = ?1`,
      // What it left in other people's vaults.
      `DELETE FROM comments WHERE author_id = ?1`,
      `DELETE FROM card_shares WHERE shared_by = ?1 OR (target_type = 'user' AND target_id = ?1)`,
      `DELETE FROM card_share_invites WHERE shared_by = ?1`,
      `DELETE FROM public_links WHERE created_by = ?1`,
      `DELETE FROM vault_invites WHERE invited_by = ?1`,
      `DELETE FROM user_feature_prefs WHERE user_id = ?1`,
      // With the user go its sessions, memberships, AI app grants, reports, Drive connection, device pairings, browsers
      // for reminders and translation counts; its versions in other vaults keep their words without its name.
      `DELETE FROM users WHERE id = ?1`,
    ].map((sql) => db.prepare(sql).bind(userId)),
  );
  await wakeUsers(db, peers.results.map((m) => m.user_id));
  if (drive) {
    // Best effort: the app keeps nothing that could use these tokens either way.
    const toRevoke = new Set<string>();
    if (token?.refresh_token) toRevoke.add(token.refresh_token);
    for (const row of integrationTokens.results) {
      if (row.refresh_token) toRevoke.add(row.refresh_token);
    }
    for (const refreshToken of toRevoke) {
      await fetchWithTimeout(
        drive.fetch,
        `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(refreshToken)}`,
        { method: 'POST' },
        5_000,
      ).catch(() => undefined);
    }
  }
}
