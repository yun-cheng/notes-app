import type { Database } from './db';
import { DRAFT_DAYS } from './drafts';
import { removeOldFeedReads } from './feedReads';
import { PHOTOS_CHANGED } from './photoVersions';
import { SHOT_DAYS } from './reports';
import { removeOldShots } from './reportsSpace';
import { ALERT_STATE_RETENTION_MS } from './monitoringAlerts';
import { pruneExpiredFeedCards, removeOldFetchLogs } from './spaceFeeds';
import { pruneExpiredDisappearingCards } from './disappearing';
import { TELEMETRY_RETENTION_DAYS } from './telemetry';
import { utcDay } from './translate';

/**
 * Removes what has expired and can never be used again: sessions, one-time sign-in and pairing codes, Drive
 * connection attempts, AI app grants whose refresh token ran out (with their access tokens), the record of
 * reminders sent a week ago, translation counts for days gone by, drafts left 30 days, uploads of big files
 * left unfinished a week, and screenshots of reports done or closed 90 days ago. Run once a day.
 * Public links are left: their page says when one has expired.
 */
export async function removeExpired(db: Database, now: number): Promise<void> {
  await db.batch([
    db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(now),
    db.prepare(`DELETE FROM oauth_codes WHERE expires_at < ?`).bind(now),
    db.prepare(`DELETE FROM oauth_tokens WHERE expires_at < ?`).bind(now),
    db.prepare(`DELETE FROM oauth_grants WHERE refresh_expires_at < ?`).bind(now),
    db
      .prepare(
        `DELETE FROM oauth_clients WHERE created_at < ?
         AND NOT EXISTS (SELECT 1 FROM oauth_codes c WHERE c.client_id = oauth_clients.id)
         AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.id)`,
      )
      .bind(now - 86_400_000),
    db.prepare(`DELETE FROM drive_states WHERE expires_at < ?`).bind(now),
    db.prepare(`DELETE FROM integration_states WHERE expires_at < ?`).bind(now),
    db.prepare(`DELETE FROM integration_sync_leases WHERE expires_at < ?`).bind(now),
    db.prepare(`DELETE FROM integration_synced_links WHERE deleted = 1 AND updated_at < ?`).bind(now - 90 * 86_400_000),
    db.prepare(`DELETE FROM telegram_upload_leases WHERE expires_at < ?`).bind(now),
    db.prepare(`DELETE FROM device_pairings WHERE expires_at < ?`).bind(now),
    // A reminder sent more than a week ago won't be due again.
    db.prepare(`DELETE FROM reminders_sent WHERE sent_at < ?`).bind(now - 7 * 86_400_000),
    // Keep daily translation counts for 90 days so owner /admin usage charts retain history.
    db.prepare(`DELETE FROM translation_counts WHERE day < ?`).bind(utcDay(now - TELEMETRY_RETENTION_DAYS * 86_400_000)),
    db.prepare(`DELETE FROM transcription_seconds WHERE day < ?`).bind(utcDay(now - 86_400_000)),
    db.prepare(`DELETE FROM vision_counts WHERE day < ?`).bind(utcDay(now - 86_400_000)),
    // What AI read in a photo goes with it: one deleted for good takes its row along, and this takes those left from
    // before that, or of a photo never uploaded.
    db
      .prepare(
        PHOTOS_CHANGED(
          'vision',
          `SELECT vault_id FROM photo_vision WHERE updated_at < ? AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = photo_vision.photo_id)`,
        ),
      )
      .bind(now - 7 * 86_400_000),
    db.prepare(`DELETE FROM photo_vision WHERE updated_at < ? AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = photo_vision.photo_id)`).bind(now - 7 * 86_400_000),
    // Prune orphaned photo_places rows (e.g. failed uploads or deleted attachments) after 7 days.
    db
      .prepare(
        PHOTOS_CHANGED(
          'places',
          `SELECT vault_id FROM photo_places WHERE updated_at < ? AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = photo_places.photo_id)`,
        ),
      )
      .bind(now - 7 * 86_400_000),
    db.prepare(`DELETE FROM photo_places WHERE updated_at < ? AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = photo_places.photo_id)`).bind(now - 7 * 86_400_000),
    db.prepare(`DELETE FROM drafts WHERE kind NOT IN ('seen', 'stickers', 'translate') AND updated_at < ?`).bind(now - DRAFT_DAYS * 86_400_000),
    removeOldFeedReads(db, now),
    // Drive keeps a resumable upload's session for a week.
    db.prepare(`DELETE FROM attachment_uploads WHERE created_at < ?`).bind(now - 7 * 86_400_000),
    // Ended call signaling rows are ephemeral; history lives as cards in each space.
    db.prepare(`DELETE FROM calls WHERE state = 'ended' AND ended_at < ?`).bind(now - 86_400_000),
    db.prepare(`DELETE FROM call_signals WHERE created_at < ?`).bind(now - 3_600_000),
    // Expired ephemeral typing indicators.
    db.prepare(`DELETE FROM vault_typing WHERE until_at < ?`).bind(now - 3_600_000),
    // Daily metadata-only monitoring rollups older than 90 days.
    db.prepare(`DELETE FROM mcp_telemetry_daily WHERE day < ?`).bind(utcDay(now - TELEMETRY_RETENTION_DAYS * 86_400_000)),
    db.prepare(`DELETE FROM server_errors_daily WHERE day < ?`).bind(utcDay(now - TELEMETRY_RETENTION_DAYS * 86_400_000)),
    db.prepare(`DELETE FROM product_events_daily WHERE day < ?`).bind(utcDay(now - TELEMETRY_RETENTION_DAYS * 86_400_000)),
    db.prepare(`DELETE FROM client_errors_daily WHERE day < ?`).bind(utcDay(now - TELEMETRY_RETENTION_DAYS * 86_400_000)),
    db.prepare(`DELETE FROM active_users_daily WHERE day < ?`).bind(utcDay(now - TELEMETRY_RETENTION_DAYS * 86_400_000)),
    db.prepare(`DELETE FROM slow_requests_daily WHERE day < ?`).bind(utcDay(now - TELEMETRY_RETENTION_DAYS * 86_400_000)),
    db.prepare(`DELETE FROM monitoring_alerts_sent WHERE last_sent_at < ?`).bind(now - ALERT_STATE_RETENTION_MS),
    db.prepare(`DELETE FROM entry_reminders WHERE sent_at IS NOT NULL AND sent_at < ?`).bind(now - 7 * 86_400_000),
    db.prepare(`DELETE FROM scheduled_cards WHERE sent_at IS NOT NULL AND sent_at < ?`).bind(now - 7 * 86_400_000),
    db.prepare(`DELETE FROM space_feed_items WHERE feed_id IS NULL AND created_at < ?`).bind(now - 180 * 86_400_000),
    db.prepare(`DELETE FROM space_feed_items WHERE last_seen_at > 0 AND last_seen_at < ?`).bind(now - 180 * 86_400_000),
    removeOldFetchLogs(db),
    db.prepare(`DELETE FROM feed_briefings WHERE generated_at < ?`).bind(now - 14 * 86_400_000),
    db.prepare(`DELETE FROM feed_ai_counts WHERE day < ?`).bind(utcDay(now - TELEMETRY_RETENTION_DAYS * 86_400_000)),
    db.prepare(`DELETE FROM feed_card_ai WHERE card_id IN (SELECT id FROM cards WHERE deleted = 1)`),
    db.prepare(`DELETE FROM feed_feedback WHERE card_id IN (SELECT id FROM cards WHERE deleted = 1 AND updated_at < ?)`).bind(now - 30 * 86_400_000),
    db.prepare(`DELETE FROM card_view_once WHERE card_id IN (SELECT id FROM cards WHERE deleted = 1)`),
    db.prepare(`DELETE FROM folder_invite_links WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR (expires_at IS NOT NULL AND expires_at < ?)`).bind(now - 30 * 86_400_000, now - 30 * 86_400_000),
    db.prepare(`DELETE FROM drive_deletions WHERE NOT EXISTS (SELECT 1 FROM drive_accounts WHERE user_id = drive_deletions.owner_id)`),
  ]);
  await removeOldShots(db, now - SHOT_DAYS * 86_400_000, now);
  await pruneExpiredFeedCards(db, now);
  await pruneExpiredDisappearingCards(db, now);
}
