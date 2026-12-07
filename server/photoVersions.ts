import type { Database } from './db';

/** Where photos were taken (`photo_places`), and what AI read in them (`photo_vision`). */
export type PhotoKind = 'places' | 'vision';

/**
 * The SQL that says `kind` changed in the spaces `vaults` (a query of `vault_id`s) names. It goes in the same batch as
 * the change, before it when the query looks at what's being changed: every write to either table needs it, or devices
 * go on showing what they have.
 */
export const PHOTOS_CHANGED = (kind: PhotoKind, vaults: string) =>
  `INSERT INTO photo_versions (vault_id, kind, version) SELECT DISTINCT vault_id, '${kind}', 1 FROM (${vaults}) WHERE true
   ON CONFLICT (vault_id, kind) DO UPDATE SET version = version + 1`;

/**
 * Stands for all that decides what `GET /photo-places` or `/photo-vision` answers this account: the spaces it's in,
 * whether each is private (to everyone, or by this member's own PIN, when a device keeps none of it) or shares
 * locations, and its version. Read before the answer itself, so a change between
 * the two is asked for again, never missed.
 */
export async function photosVersion(db: Database, kind: PhotoKind, userId: string): Promise<string> {
  const { results } = await db
    .prepare(
      `SELECT v.id, coalesce(n.version, 0) AS version, v.encryption IS NOT NULL OR v.lock = 'pin' OR m.pin_hash IS NOT NULL AS private,
         coalesce(json_extract(v.chat_settings, '$.sharePlaces'), 0) AS shares
       FROM vault_access a JOIN vaults v ON v.id = a.vault_id JOIN vault_members m ON m.vault_id = a.vault_id AND m.user_id = a.user_id
       LEFT JOIN photo_versions n ON n.vault_id = v.id AND n.kind = ?2
       WHERE a.user_id = ?1 ORDER BY v.id`,
    )
    .bind(userId, kind)
    .all<{ id: string; version: number; private: number; shares: number }>();
  const text = results.map((r) => `${r.id} ${r.version} ${kind === 'vision' ? r.private : r.shares}`).join('\n');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${userId}\n${text}`));
  return Array.from(new Uint8Array(hash, 0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
}
