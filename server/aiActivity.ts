import { displayTitle } from '../src/domain/content';
import { parsePayload } from '../src/domain/payload';
import type { SettingsChange, SettingsScope } from '../src/domain/settingsChanges';
import type { Card } from '../src/domain/types';
import type { AiActivityItem, AiActivityResponse, AiCardAction } from '../src/sync/protocol';
import type { Database } from './db';

interface SettingActivityRow {
  id: string;
  at: number;
  scope: SettingsScope;
  vault_id: string | null;
  vault_name: string | null;
  user_id: string;
  actor_id: string;
  actor_name: string | null;
  via: string | null;
  field: string;
  before: string | null;
  after: string | null;
  is_latest: number;
}

interface CardVersionActivityRow {
  version_id: number;
  card_id: string;
  started_at: number;
  saved_at: number;
  payload: string;
  via: string;
  version_deleted: number | null;
  vault_id: string;
  card_deleted: number;
  vault_name: string | null;
  vault_encryption: string | null;
  prev_payload: string | null;
  prev_deleted: number | null;
  has_prev: number;
  is_latest: number;
}

const parseJson = (v: string | null): unknown => {
  if (v === null) return null;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return null;
  }
};

/**
 * Loads recent card edits and settings changes made by AI apps on `userId`'s behalf, plus 7-day per-app totals.
 * Pass `max = 0` to load only the lightweight 7-day counts.
 */
export async function loadAiActivity(
  db: Database,
  userId: string,
  appFilter: string | null,
  max: number,
  nowMs: number,
): Promise<AiActivityResponse> {
  const cutoff7d = nowMs - 7 * 86_400_000;

  const [{ results: cardRows }, { results: settingRows }, { results: cardCounts }, { results: settingCounts }] = await Promise.all([
    max > 0
      ? db
          .prepare(
            `SELECT v.id AS version_id, v.card_id, v.started_at, v.saved_at, v.payload, v.via, v.deleted AS version_deleted,
                    c.vault_id, c.deleted AS card_deleted,
                    va.name AS vault_name, va.encryption AS vault_encryption,
                    (SELECT pv.payload FROM card_versions pv WHERE pv.card_id = v.card_id AND pv.id < v.id ORDER BY pv.id DESC LIMIT 1) AS prev_payload,
                    (SELECT pv.deleted FROM card_versions pv WHERE pv.card_id = v.card_id AND pv.id < v.id ORDER BY pv.id DESC LIMIT 1) AS prev_deleted,
                    EXISTS (SELECT 1 FROM card_versions pv WHERE pv.card_id = v.card_id AND pv.id < v.id) AS has_prev,
                    NOT EXISTS (SELECT 1 FROM card_versions nv WHERE nv.card_id = v.card_id AND nv.id > v.id) AS is_latest
             FROM card_versions v
             JOIN cards c ON c.id = v.card_id
             LEFT JOIN vaults va ON va.id = c.vault_id
             WHERE v.author_id = ? AND v.via IS NOT NULL
               AND (? IS NULL OR v.via = ?)
               AND EXISTS (SELECT 1 FROM vault_access m WHERE m.vault_id = c.vault_id AND m.user_id = ?)
             ORDER BY v.saved_at DESC, v.id DESC
             LIMIT ?`,
          )
          .bind(userId, appFilter, appFilter, userId, max)
          .all<CardVersionActivityRow>()
      : Promise.resolve({ results: [] as CardVersionActivityRow[] }),
    max > 0
      ? db
          .prepare(
            `SELECT s.id, s.at, s.scope, s.vault_id, va.name AS vault_name, s.user_id, s.actor_id, u.name AS actor_name, s.via, s.field, s.before, s.after,
                    NOT EXISTS (
                      SELECT 1 FROM settings_changes ns
                      WHERE ns.scope = s.scope AND ns.field = s.field
                        AND ((ns.vault_id IS NULL AND s.vault_id IS NULL) OR ns.vault_id = s.vault_id)
                        AND (s.scope = 'space' OR ns.user_id = s.user_id)
                        AND (ns.at > s.at OR (ns.at = s.at AND ns.rowid > s.rowid))
                    ) AS is_latest
             FROM settings_changes s
             LEFT JOIN vaults va ON va.id = s.vault_id
             LEFT JOIN users u ON u.id = s.actor_id
             WHERE s.actor_id = ? AND s.via IS NOT NULL
               AND (? IS NULL OR s.via = ?)
               AND ((s.scope = 'space' AND EXISTS (SELECT 1 FROM vault_access m WHERE m.vault_id = s.vault_id AND m.user_id = ?))
                    OR (s.scope != 'space' AND s.user_id = ?))
             ORDER BY s.at DESC, s.rowid DESC
             LIMIT ?`,
          )
          .bind(userId, appFilter, appFilter, userId, userId, max)
          .all<SettingActivityRow>()
      : Promise.resolve({ results: [] as SettingActivityRow[] }),
    db
      .prepare(
        `SELECT v.via, COUNT(*) AS n
         FROM card_versions v
         JOIN cards c ON c.id = v.card_id
         WHERE v.author_id = ? AND v.via IS NOT NULL AND v.saved_at >= ?
           AND EXISTS (SELECT 1 FROM vault_access m WHERE m.vault_id = c.vault_id AND m.user_id = ?)
         GROUP BY v.via`,
      )
      .bind(userId, cutoff7d, userId)
      .all<{ via: string; n: number }>(),
    db
      .prepare(
        `SELECT s.via, COUNT(*) AS n
         FROM settings_changes s
         WHERE s.actor_id = ? AND s.via IS NOT NULL AND s.at >= ?
           AND ((s.scope = 'space' AND EXISTS (SELECT 1 FROM vault_access m WHERE m.vault_id = s.vault_id AND m.user_id = ?))
                OR (s.scope != 'space' AND s.user_id = ?))
         GROUP BY s.via`,
      )
      .bind(userId, cutoff7d, userId, userId)
      .all<{ via: string; n: number }>(),
  ]);

  const items: AiActivityItem[] = [];
  for (const r of cardRows) {
    const action: AiCardAction =
      r.version_deleted === 1
        ? 'trashed'
        : r.has_prev && r.prev_deleted === 1
          ? 'restored'
          : !r.has_prev
            ? 'created'
            : 'edited';
    const locked = !!r.vault_encryption || r.payload.startsWith('e1:');
    let title: string | null = null;
    let cardType: 'note' | 'todo' | 'tag' | null = null;
    if (!locked) {
      try {
        const payload = parsePayload(r.payload);
        const card = { ...payload, id: r.card_id, vaultId: r.vault_id, updatedAt: r.saved_at, deleted: !!r.version_deleted, seq: 0 } as Card;
        title = displayTitle(card);
        cardType = payload.type === 'todo' || payload.type === 'tag' ? payload.type : 'note';
      } catch {
        title = null;
      }
    }
    const canAttachUndo = !locked && !!r.is_latest && (!r.prev_payload || !r.prev_payload.startsWith('e1:'));
    items.push({
      kind: 'card',
      id: `v:${r.version_id}`,
      at: r.saved_at,
      via: r.via,
      action,
      card_id: r.card_id,
      version_id: r.version_id,
      vault_id: r.vault_id,
      vault_name: r.vault_name,
      title,
      card_type: cardType,
      deleted: !!r.card_deleted,
      locked,
      ...(canAttachUndo
        ? {
            undo: {
              started_at: r.started_at,
              after_payload: r.payload,
              after_deleted: !!r.version_deleted,
              before: r.prev_payload !== null ? { payload: r.prev_payload, deleted: !!r.prev_deleted } : null,
            },
          }
        : {}),
    });
  }

  for (const r of settingRows) {
    const { is_latest: isLatest, before, after, ...rest } = r;
    const change: SettingsChange = { ...rest, before: parseJson(before), after: parseJson(after) };
    items.push({
      kind: 'setting',
      id: `s:${change.id}`,
      at: change.at,
      via: change.via ?? 'AI app',
      change,
      is_latest: !!isLatest,
    });
  }

  items.sort((a, b) => b.at - a.at);
  const counts_7d: Record<string, number> = {};
  for (const row of [...cardCounts, ...settingCounts]) {
    counts_7d[row.via] = (counts_7d[row.via] ?? 0) + Number(row.n);
  }

  return { items: items.slice(0, max), counts_7d };
}
