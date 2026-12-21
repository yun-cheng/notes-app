import type { Hono } from 'hono';
import { EDITABLE_VAULTS } from './access';
import type { AppEnv, Database } from './db';
import { PHOTOS_CHANGED, photosVersion } from './photoVersions';
import { stripPlace } from '../src/domain/exifPlace';
import { movieMeta } from '../src/domain/videoMeta';

/**
 * Where photos were taken, kept for whoever added each (`photo_places`, since 2026-12-05), and what the others in a
 * space get of a photo's file: everything, in a space that shares photo locations (its `sharePlaces`), else no place.
 */

/** The most a place's record holds: a point and what was taken out of a photo's files, a little sealed. */
const MAX_PLACE = 64 * 1024;
/** The largest original the server takes where it was taken out of as it sends it on; a bigger one isn't sent to others. */
export const MAX_STRIPPED_BYTES = 48 * 1024 * 1024;

/** Whether everyone in the space sees where photos were taken. */
export const SHARES_PLACES = (alias: string) => `coalesce(json_extract(${alias}.chat_settings, '$.sharePlaces'), 0) = 1`;

export interface PlaceRow {
  photo_id: string;
  vault_id: string;
  user_id: string;
  data: string;
  updated_at: number;
}

/** The places this account may read: its own, and the others' in spaces that share photo locations (masking anonymous/departed member IDs). */
export async function visiblePlaces(db: Database, userId: string): Promise<(PlaceRow & { mine: boolean })[]> {
  const { results } = await db
    .prepare(
      `SELECT p.photo_id, p.vault_id,
              CASE
                WHEN p.user_id = ?1 THEN p.user_id
                WHEN pm.user_id IS NULL THEN 'former'
                ELSE COALESCE(pm.alias_id, p.user_id)
              END AS user_id,
              (p.user_id = ?1) AS is_mine,
              p.data, p.updated_at
       FROM photo_places p
       JOIN vault_access a ON a.vault_id = p.vault_id AND a.user_id = ?1
       JOIN vaults v ON v.id = p.vault_id
       LEFT JOIN vault_members pm ON pm.vault_id = p.vault_id AND pm.user_id = p.user_id
       WHERE p.user_id = ?1 OR ${SHARES_PLACES('v')}`,
    )
    .bind(userId)
    .all<PlaceRow & { is_mine: number }>();
  return results.map(({ is_mine, ...r }) => ({ ...r, mine: !!is_mine }));
}

export function photoPlaceRoutes(app: Hono<AppEnv>, now: () => number) {
  /** With the `version` a device was last given, only `unchanged` when there's nothing new since (`photosVersion`). */
  app.get('/photo-places', async (c) => {
    const userId = c.get('user').id;
    const version = await photosVersion(c.env.DB, 'places', userId);
    if (c.req.query('version') === version) return c.json({ unchanged: true, version });
    return c.json({ places: await visiblePlaces(c.env.DB, userId), version });
  });

  /**
   * Keeps where a photo this account added was taken, in a space it can change: readable, or sealed on the device in
   * an encrypted space. Another's photo's place is theirs: refused.
   */
  app.put('/photo-places/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const body = await c.req.json<{ vault?: unknown; data?: unknown }>().catch(() => null);
    const vaultId = typeof body?.vault === 'string' ? body.vault : '';
    const data = typeof body?.data === 'string' ? body.data : '';
    if (!/^[\w-]{8,80}$/.test(id) || !data || data.length > MAX_PLACE) return c.json({ error: 'Invalid place' }, 400);
    const vault = await c.env.DB.prepare(
      `SELECT v.encryption FROM vaults v JOIN (${EDITABLE_VAULTS}) e ON e.vault_id = v.id WHERE v.id = ?`,
    )
      .bind(userId, vaultId)
      .first<{ encryption: string | null }>();
    if (!vault) return c.json({ error: 'Space not found' }, 404);
    if (vault.encryption && !data.startsWith('e1:')) return c.json({ error: 'Encrypted spaces only accept sealed photo places' }, 403);
    const theirs = await c.env.DB.prepare(`SELECT user_id FROM photo_places WHERE photo_id = ?`).bind(id).first<{ user_id: string }>();
    if (theirs && theirs.user_id !== userId) return c.json({ error: 'Not yours' }, 403);
    const attachment = await c.env.DB.prepare(`SELECT added_by, vault_id IN (${EDITABLE_VAULTS}) AS editable FROM attachments WHERE id = ?`)
      .bind(userId, id)
      .first<{ added_by: string | null; editable: number }>();
    if (attachment && ((attachment.added_by && attachment.added_by !== userId) || !attachment.editable)) return c.json({ error: 'Not yours' }, 403);
    await c.env.DB.batch([
      c.env.DB.prepare(PHOTOS_CHANGED('places', `SELECT vault_id FROM photo_places WHERE photo_id = ?1 UNION SELECT ?2`)).bind(id, vaultId),
      c.env.DB.prepare(
        `INSERT INTO photo_places (photo_id, user_id, vault_id, data, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(photo_id) DO UPDATE SET vault_id = excluded.vault_id, data = excluded.data, updated_at = excluded.updated_at`,
      ).bind(id, userId, vaultId, data, now()),
    ]);
    return c.json({ ok: true });
  });

  app.delete('/photo-places/:id', async (c) => {
    const mine = [c.req.param('id'), c.get('user').id];
    await c.env.DB.batch([
      c.env.DB.prepare(PHOTOS_CHANGED('places', `SELECT vault_id FROM photo_places WHERE photo_id = ? AND user_id = ?`)).bind(...mine),
      c.env.DB.prepare(`DELETE FROM photo_places WHERE photo_id = ? AND user_id = ?`).bind(...mine),
    ]);
    return c.json({ ok: true });
  });
}

/**
 * A photo's file as someone other than who added it gets it in a space that doesn't share photo locations: where it
 * was taken taken out (`stripPlace`). Null when that can't be done: too big to hold, or its EXIF doesn't read.
 */
export async function withoutPlaceFor(file: Response): Promise<Uint8Array | null> {
  const size = Number(file.headers.get('content-length'));
  if (Number.isFinite(size) && size > MAX_STRIPPED_BYTES) {
    await file.body?.cancel();
    return null;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length > MAX_STRIPPED_BYTES) return null;
  // Its own copy, changed in place, with nothing kept to put back: only its bytes go on.
  return stripPlace(bytes, { inPlace: true, keepPatch: false, strict: true })?.bytes ?? null;
}

/** The most of a movie's header the server reads, and the most pieces it asks Drive for to find it. */
const MAX_HEADER = 24 * 1024 * 1024;
const MAX_LOOKS = 24;

/**
 * A video's bytes that say where it was shot, for someone else in a space that doesn't share that: found in the
 * file's own header, a piece at a time from Drive, the first time they're needed, and kept (`place_bytes`), whichever
 * app added it and whenever (since 2026-12-08; before, from what the web app said of it, so a Live Photo's clip and a
 * native app's videos went out as they were). Null when that can't be told, so it isn't sent.
 */
export async function videoPlaceBytes(db: Database, video: { id: string; size: number; place_bytes: string | null }, piece: (range: string) => Promise<Response>): Promise<[number, number][] | null> {
  if (video.place_bytes !== null) return JSON.parse(video.place_bytes) as [number, number][];
  const read = async (from: number, to: number) => {
    const res = await piece(`bytes=${from}-${to - 1}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    return res.status === 206 ? bytes : bytes.subarray(from, to);
  };
  const meta = await movieMeta(video.size, read, { boxes: MAX_LOOKS, largest: MAX_HEADER });
  if (meta.unread) return null;
  await db.prepare(`UPDATE attachments SET place_bytes = ? WHERE id = ?`).bind(JSON.stringify(meta.placeBytes), video.id).run();
  return meta.placeBytes;
}

/**
 * The bytes of a file as they stream by, from `start` in it, with those in `ranges` blanked: a piece of a video at a
 * time, as a player asks for them, so where it was shot never goes out, and nothing is held.
 */
function blankingStream(start: number, ranges: readonly [number, number][]): TransformStream<Uint8Array, Uint8Array> {
  let at = start;
  return new TransformStream({
    transform(chunk, out) {
      const end = at + chunk.length;
      let copy: Uint8Array | null = null;
      for (const [from, length] of ranges) {
        const lo = Math.max(from, at);
        const hi = Math.min(from + length, end);
        if (lo >= hi) continue;
        copy ??= chunk.slice();
        copy.fill(0x20, lo - at, hi - at);
      }
      at = end;
      out.enqueue(copy ?? chunk);
    },
  });
}

/** What's sent of a file from Drive, whole or a piece of it, with `ranges` of the file blanked. */
export function blanked(file: Response, ranges: readonly [number, number][]): ReadableStream<Uint8Array> | null {
  if (!ranges.length || !file.body) return file.body;
  const start = file.status === 206 ? Number(/bytes (\d+)-/.exec(file.headers.get('content-range') ?? '')?.[1] ?? 0) : 0;
  return file.body.pipeThrough(blankingStream(start, ranges));
}
