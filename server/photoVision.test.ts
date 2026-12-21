import { describe, expect, it } from 'vitest';
import type { Vault } from '../src/domain/types';
import { removeExpired } from './cleanup';
import { DAILY_VISION_PHOTOS, EMBED_MODEL, imageMime, VISION_MODEL, type VisionRow } from './photoVision';
import { DAY, notePayload, rec, setup } from './testHarness';
import type { AiBinding } from './translate';

const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
const encryption = { version: 1, kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 }, wrapped: 'd3JhcHBlZA==', recovery: 'cmVjb3Zlcnk=' };

/** Minimal valid JPEG bytes (magic header + 16 bytes). */
const fakeJpeg = () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0xff, 0xd9]);

function fakeAi(reply?: unknown) {
  const calls: { model: string; input: unknown }[] = [];
  const ai: AiBinding = {
    run: async (model, input) => {
      calls.push({ model, input });
      if (model === EMBED_MODEL) {
        return { data: [[0.8, 0.4, 0.2, 0.1]] };
      }
      return (
        reply ?? {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: 'Red torii gates along a hillside path.',
                  labels: ['torii', 'shrine', 'red', 'Japan'],
                  ocr: '伏見稲荷',
                }),
              },
            },
          ],
        }
      );
    },
  };
  return { ai, calls };
}

async function signedIn(ai?: AiBinding) {
  const t = setup({ ai });
  const ann = await t.signIn('ann');
  const ben = await t.signIn('ben');
  const analyze = (cookie: string, photoId: string, vault: string, body: Uint8Array = fakeJpeg(), force = false) =>
    t.call(`/api/photo-vision/${photoId}?vault=${vault}${force ? '&force=1' : ''}`, { method: 'POST', body: body as BodyInit, headers: { 'content-type': 'image/jpeg' } }, cookie);
  const list = async (cookie: string) => (await (await t.call('/api/photo-vision', {}, cookie)).json()) as { items: VisionRow[] };
  return { ...t, ann, ben, analyze, list };
}

describe('photo vision indexing on the server', () => {
  it('analyzes a photo, caches the result, and returns it in GET /api/photo-vision', async () => {
    const { ai, calls } = fakeAi();
    const { ann, analyze, list } = await signedIn(ai);
    const res = await analyze(ann.cookie, 'photo-kyoto-1', ann.vault);
    expect(res.status).toBe(200);
    const row = (await res.json()) as VisionRow;
    expect(row.summary).toBe('Red torii gates along a hillside path.');
    expect(row.labels).toEqual(['torii', 'shrine', 'red', 'Japan']);
    expect(row.ocr).toBe('伏見稲荷');
    expect(row.embedding).toBeTruthy();
    expect(calls.filter((c) => c.model === VISION_MODEL)).toHaveLength(1);
    expect(calls.filter((c) => c.model === EMBED_MODEL)).toHaveLength(1);

    // Calling again without force=1 returns cached record without hitting AI again.
    const cached = await analyze(ann.cookie, 'photo-kyoto-1', ann.vault);
    expect(cached.status).toBe(200);
    expect(calls.filter((c) => c.model === VISION_MODEL)).toHaveLength(1);

    // Force rescan calls AI again.
    const forced = await analyze(ann.cookie, 'photo-kyoto-1', ann.vault, fakeJpeg(), true);
    expect(forced.status).toBe(200);
    expect(calls.filter((c) => c.model === VISION_MODEL)).toHaveLength(2);

    const listed = await list(ann.cookie);
    expect(listed.items.map((i) => i.photo_id)).toEqual(['photo-kyoto-1']);
    expect(listed.items[0].embedding).toBe(row.embedding);

    // Query embedding route returns a quantized embedding for semantic search.
    const qRes = await signedIn(ai).then((s) => s.call('/api/photo-vision/embed', { method: 'POST', body: JSON.stringify({ text: 'Japanese shrine' }) }, s.ann.cookie));
    expect(qRes.status).toBe(200);
    expect(((await qRes.json()) as { embedding?: string }).embedding).toBeTruthy();
  });

  it('refuses non-members and encrypted spaces, and purges vision rows when a space becomes encrypted', async () => {
    const { ai, calls } = fakeAi();
    const { ann, ben, analyze, list, call } = await signedIn(ai);

    // Non-member cannot analyze into Ann's space.
    expect((await analyze(ben.cookie, 'photo-other-1', ann.vault)).status).toBe(404);

    // Encrypted space is refused outright.
    const diary = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Diary', pin, encryption }) }, ann.cookie)).json()) as Vault;
    expect((await analyze(ann.cookie, 'photo-secret-1', diary.id)).status).toBe(403);
    expect(calls).toHaveLength(0);

    // Open space indexed, then encrypted -> vision rows purged immediately.
    const open = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Trips' }) }, ann.cookie)).json()) as Vault;
    expect((await analyze(ann.cookie, 'photo-trip-1', open.id)).status).toBe(200);
    expect((await list(ann.cookie)).items.map((i) => i.photo_id)).toContain('photo-trip-1');

    const encRes = await call(`/api/vaults/${open.id}`, { method: 'PATCH', body: JSON.stringify({ pin, encryption }) }, ann.cookie);
    expect(encRes.status).toBe(200);
    expect((await list(ann.cookie)).items.map((i) => i.photo_id)).not.toContain('photo-trip-1');
  });

  it('goes with an entry moved to another space, keeps working in Screen-Locked spaces, and is deleted when photo_ocr is off', async () => {
    const { ann, analyze, list, call, push } = await signedIn(fakeAi().ai);
    const space = async (body: object) => (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify(body) }, ann.cookie)).json()) as Vault;
    const trips = await space({ name: 'Trips' });
    const locked = await space({ name: 'Papers', pin });
    const noOcr = await space({ name: 'Quiet', pin, photo_ocr: false });
    const payload = notePayload('Passport', { content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'photo-pass-1' } }] } });
    const move = async (vault: string, seq: number) => ((await push(ann.cookie, [rec(vault, 'c1', { payload, seq, updated_at: 1_000_000 + seq })]))[0] as { seq: number }).seq;
    const first = await move(ann.vault, 0);
    await analyze(ann.cookie, 'photo-pass-1', ann.vault);
    const second = await move(trips.id, first);
    expect((await list(ann.cookie)).items.map((i) => i.vault_id)).toEqual([trips.id]);
    const third = await move(locked.id, second);
    expect((await list(ann.cookie)).items.map((i) => i.vault_id)).toEqual([locked.id]);
    await move(noOcr.id, third);
    expect((await list(ann.cookie)).items).toEqual([]);
  });

  it('validates image bytes and reports 501 when Workers AI is unbound', async () => {
    const { ann, analyze } = await signedIn();
    expect((await analyze(ann.cookie, 'photo-unbound-1', ann.vault)).status).toBe(501);

    const { ai, calls } = fakeAi();
    const withAi = await signedIn(ai);
    expect((await withAi.analyze(withAi.ann.cookie, 'photo-bad-1', withAi.ann.vault, new TextEncoder().encode('not an image at all'))).status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(imageMime(fakeJpeg())).toBe('image/jpeg');
  });

  it('enforces the daily per-account quota and resets the next UTC day', async () => {
    const { ai } = fakeAi();
    const { ann, ben, analyze, advance, db } = await signedIn(ai);
    const startDay = new Date(1_000_000).toISOString().slice(0, 10);
    // Seed today's count to DAILY_VISION_PHOTOS - 1 so we test the boundary without 200 requests.
    await db.prepare(`INSERT INTO vision_counts (user_id, day, count) VALUES (?, ?, ?)`).bind(ann.user.id, startDay, DAILY_VISION_PHOTOS - 1).run();

    expect((await analyze(ann.cookie, 'photo-cap-1', ann.vault)).status).toBe(200);
    expect((await analyze(ann.cookie, 'photo-cap-2', ann.vault)).status).toBe(429);
    // Another account still has its own quota.
    expect((await analyze(ben.cookie, 'photo-ben-1', ben.vault)).status).toBe(200);

    // Next day resets and cleanup clears old counts.
    advance(DAY * 2);
    await removeExpired(db, 1_000_000 + DAY * 2);
    expect((await analyze(ann.cookie, 'photo-cap-2', ann.vault)).status).toBe(200);
  });

  it('goes with its photo, isn’t another account’s to replace, allows Screen-Locked spaces, and skips spaces with photo_ocr off', async () => {
    const { ai, calls } = fakeAi();
    const { ann, ben, analyze, list, call, db } = await signedIn(ai);
    db.raw.exec(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at, trashed_at) VALUES ('photo-pass-1', '${ann.user.id}', '${ann.vault}', '', 'image/jpeg', 1, 1, 1)`);
    expect((await analyze(ann.cookie, 'photo-pass-1', ann.vault)).status).toBe(200);
    expect((await analyze(ben.cookie, 'photo-pass-1', ben.vault, fakeJpeg(), true)).status).toBe(404);
    expect((await list(ann.cookie)).items[0].vault_id).toBe(ann.vault);
    expect((await call('/api/attachments/photo-pass-1', { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    expect((await list(ann.cookie)).items).toEqual([]);
    // Screen-Locked space with photo_ocr enabled (default) still scans.
    const locked = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Health', pin }) }, ann.cookie)).json()) as Vault;
    expect((await analyze(ann.cookie, 'photo-pin-1', locked.id)).status).toBe(200);
    // ...and what it read is kept and listed.
    expect((await list(ann.cookie)).items.find((i) => i.photo_id === 'photo-pin-1')?.vault_id).toBe(locked.id);
    // Turning photo_ocr off blocks new scans without spending AI calls.
    const asked = calls.length;
    const noOcr = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'NoOCR', pin, photo_ocr: false }) }, ann.cookie)).json()) as Vault;
    expect((await analyze(ann.cookie, 'photo-noocr-1', noOcr.id)).status).toBe(403);
    expect(calls).toHaveLength(asked);
  });

  it('answers a device that has it all with nothing, until something it sees changes', async () => {
    const { ai } = fakeAi();
    const t = await signedIn(ai);
    const { ann, ben, analyze, call } = t;
    type Answer = { items?: VisionRow[]; places?: unknown[]; unchanged?: boolean; version: string };
    const ask = async (path: string, version = '', cookie = ann.cookie) => (await (await call(`/api/${path}?version=${version}`, {}, cookie)).json()) as Answer;
    let at = (await ask('photo-vision')).version;
    let placesAt = (await ask('photo-places')).version;
    /** Whether each is new to ann since last asked. */
    const changed = async () => {
      const [vision, places] = [await ask('photo-vision', at), await ask('photo-places', placesAt)];
      expect([!!vision.items, !!places.places]).toEqual([!vision.unchanged, !places.unchanged]);
      [at, placesAt] = [vision.version, places.version];
      return [!vision.unchanged, !places.unchanged];
    };
    expect(await changed()).toEqual([false, false]);
    await analyze(ann.cookie, 'photo-kyoto-1', ann.vault);
    expect(await changed()).toEqual([true, false]);
    const json = (method: string, body?: unknown) => ({ method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    await call('/api/photo-places/photo-kyoto-1', json('PUT', { vault: ann.vault, data: '{"lat":1,"lng":2}' }), ann.cookie);
    expect(await changed()).toEqual([false, true]);
    // Someone else's photos, in a space of their own.
    await analyze(ben.cookie, 'photo-osaka-1', ben.vault);
    expect(await changed()).toEqual([false, false]);
    await call('/api/photo-vision/photo-kyoto-1', { method: 'DELETE' }, ann.cookie);
    await call('/api/photo-places/photo-kyoto-1', { method: 'DELETE' }, ann.cookie);
    expect(await changed()).toEqual([true, true]);
    // Turning photo_ocr off and back on between two looks purges what was read in that space.
    const vault = (await (await call('/api/vaults', json('POST', { name: 'Trips' }), ann.cookie)).json()) as Vault;
    await analyze(ann.cookie, 'photo-nara-1', vault.id);
    await changed();
    await call(`/api/vaults/${vault.id}`, json('PATCH', { photo_ocr: false }), ann.cookie);
    await call(`/api/vaults/${vault.id}`, json('PATCH', { photo_ocr: true }), ann.cookie);
    expect(await changed()).toEqual([true, false]);
    expect((await ask('photo-vision')).items).toEqual([]);
  });

  it('blocks read-only viewers from hijacking vision rows and hides rows when photo_ocr is turned off', async () => {
    const { ai } = fakeAi();
    const { ann, ben, analyze, list, call, db } = await signedIn(ai);
    db.raw.exec(`INSERT INTO vault_members (vault_id, user_id, role) VALUES ('${ann.vault}', '${ben.user.id}', 'viewer')`);
    db.raw.exec(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at) VALUES ('photo-shared-1', '${ann.user.id}', '${ann.vault}', '', 'image/jpeg', 1, 1)`);
    expect((await analyze(ann.cookie, 'photo-shared-1', ann.vault)).status).toBe(200);

    // Read-only viewer cannot move or overwrite Ann's photo_vision row using their own writable vault.
    expect((await analyze(ben.cookie, 'photo-shared-1', ben.vault)).status).toBe(404);
    expect((await list(ann.cookie)).items.find((i) => i.photo_id === 'photo-shared-1')?.vault_id).toBe(ann.vault);

    // Turning photo_ocr off on the space removes vision rows for all members and blocks further scans.
    expect((await list(ben.cookie)).items.map((i) => i.photo_id)).toEqual(['photo-shared-1']);
    await call(`/api/vaults/${ann.vault}`, { method: 'PATCH', body: JSON.stringify({ photo_ocr: false }) }, ann.cookie);
    expect((await list(ben.cookie)).items).toEqual([]);
    db.raw.exec(`UPDATE vault_members SET role = 'editor' WHERE vault_id = '${ann.vault}' AND user_id = '${ben.user.id}'`);
    expect((await analyze(ben.cookie, 'photo-shared-2', ann.vault)).status).toBe(403);
  });

  it('bumps photo_versions when removeExpired purges orphaned photo_vision rows', async () => {
    const { ai } = fakeAi();
    const { ann, analyze, call, db } = await signedIn(ai);
    expect((await analyze(ann.cookie, 'photo-orphan-1', ann.vault)).status).toBe(200);
    const before = (await (await call('/api/photo-vision', {}, ann.cookie)).json()) as { version: string; items: VisionRow[] };
    expect(before.items.map((i) => i.photo_id)).toEqual(['photo-orphan-1']);
    await removeExpired(db, 1_000_000 + 8 * DAY);
    const after = (await (await call(`/api/photo-vision?version=${before.version}`, {}, ann.cookie)).json()) as { unchanged?: boolean; items?: VisionRow[] };
    expect(after.unchanged).toBeUndefined();
    expect(after.items).toEqual([]);
  });

  it('blocks cross-vault vision hijacking even when the caller can edit both vaults, and rejects oversized or failing AI calls cleanly', async () => {
    const { ai } = fakeAi();
    const { ann, analyze, call, db } = await signedIn(ai);
    const noOcr = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Private', photo_ocr: false }) }, ann.cookie)).json()) as Vault;
    db.raw.exec(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at) VALUES ('photo-priv-1', '${ann.user.id}', '${noOcr.id}', '', 'image/jpeg', 1, 1)`);

    // Caller edits both ann.vault (OCR on) and noOcr (OCR off), but must NOT scan photo-priv-1 under ann.vault.
    expect((await analyze(ann.cookie, 'photo-priv-1', ann.vault)).status).toBe(404);
    expect((await analyze(ann.cookie, 'photo-priv-1', noOcr.id)).status).toBe(403);

    // Oversized Content-Length returns 413 before buffering.
    const bigRes = await call(`/api/photo-vision/photo-big-1?vault=${ann.vault}`, {
      method: 'POST',
      body: fakeJpeg() as BodyInit,
      headers: { 'content-type': 'image/jpeg', 'content-length': String(10 * 1024 * 1024) },
    }, ann.cookie);
    expect(bigRes.status).toBe(413);

    // Upstream Workers AI throw returns 502 instead of an unhandled 500.
    const failingAi: AiBinding = { run: async () => { throw new Error('upstream boom'); } };
    const failed = await signedIn(failingAi);
    const errRes = await failed.analyze(failed.ann.cookie, 'photo-ai-fail', failed.ann.vault);
    expect(errRes.status).toBe(502);
  });

  it('blocks OCR indexing and visibility for view-once and expired photos and scrubs pre-indexed rows on view-once push', async () => {
    const { ann, call, db, push, analyze } = await signedIn(fakeAi().ai);
    // Pre-index a photo before the card is pushed (upload-before-push race).
    expect((await analyze(ann.cookie, 'photo-vo-race', ann.vault)).status).toBe(200);
    expect(await db.prepare(`SELECT 1 FROM photo_vision WHERE photo_id = 'photo-vo-race'`).first()).toBeTruthy();

    // Pushing a viewOnce card referencing photo-vo-race scrubs its pre-indexed photo_vision row immediately.
    await push(ann.cookie, [
      {
        id: 'card-vo-race',
        vault_id: ann.vault,
        updated_at: 2_000_000,
        deleted: false,
        seq: 0,
        payload: JSON.stringify({
          type: 'note',
          title: '',
          viewOnce: true,
          tags: [],
          createdAt: 2_000_000,
          content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'photo-vo-race' } }] },
        }),
      },
      {
        id: 'card-exp-vis',
        vault_id: ann.vault,
        updated_at: 2_000_000,
        deleted: false,
        seq: 0,
        expires_at: 500,
        payload: JSON.stringify({
          type: 'note',
          title: '',
          expiresAt: 500,
          tags: [],
          createdAt: 100,
          content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'photo-exp-vis' } }] },
        }),
      },
    ]);
    expect(await db.prepare(`SELECT 1 FROM photo_vision WHERE photo_id = 'photo-vo-race'`).first()).toBeNull();

    // Direct POST /photo-vision/:id for either viewOnce or expired photo is rejected with 403.
    expect((await analyze(ann.cookie, 'photo-vo-race', ann.vault)).status).toBe(403);
    expect((await analyze(ann.cookie, 'photo-exp-vis', ann.vault)).status).toBe(403);

    // Even if a stale photo_vision row existed in D1, GET /photo-vision hides it.
    await db
      .prepare(`INSERT INTO photo_vision (photo_id, vault_id, summary, labels, ocr, updated_at) VALUES (?, ?, 'secret', '[]', 'OTP 1234', 100)`)
      .bind('photo-exp-vis', ann.vault)
      .run();
    const listRes = (await (await call('/api/photo-vision', {}, ann.cookie)).json()) as { items: { photo_id: string }[] };
    expect(listRes.items.map((i) => i.photo_id)).not.toContain('photo-exp-vis');
  });
});
