import { describe, expect, it } from 'vitest';
import { pruneExpiredDisappearingCards } from './disappearing';
import { notePayload as note, people, rec } from './testHarness';

describe('disappearing cards pruning & privacy scrubbing', () => {
  it('protects exempt pinned/tag cards with stale expires_at, scrubs unshared attachments/OCR/places/drafts, and wakes share recipients', async () => {
    const { ann, ben, db, push, send } = await people();

    const expContent = {
      type: 'doc',
      content: [
        { type: 'photo', attrs: { id: 'att-exp-only' } },
        { type: 'photo', attrs: { id: 'att-shared' } },
      ],
    };
    const keepContent = { type: 'doc', content: [{ type: 'photo', attrs: { id: 'att-shared' } }] };

    await push(ann.cookie, [
      rec(ann.vault, 'exp-1', { expires_at: 1_005_000, payload: note('Secret disappearing', { content: expContent, expiresAt: 1_005_000 }) }),
      rec(ann.vault, 'keep-1', { payload: note('Permanent card sharing a photo', { content: keepContent }) }),
      rec(ann.vault, 'pinned-stale', { payload: note('Pinned permanent', { pinnedAt: 1_000_000 }) }),
    ]);
    // Simulate a stale space-derived expires_at left on a pinned card (without explicit per-card expiresAt).
    await db.prepare(`UPDATE cards SET expires_at = 1_005_000 WHERE id = 'pinned-stale'`).run();

    // Share exp-1 with Ben so we verify Ben's live_mark gets woken even after unshare deletes card_shares.
    await send(ann.cookie, 'POST', '/api/cards/exp-1/shares', { email: ben.user.email, role: 'view' });

    // Seed attachments, photo_vision, photo_places, and a synced comment draft for exp-1.
    for (const attId of ['att-exp-only', 'att-shared']) {
      await db
        .prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at, sealed) VALUES (?, ?, ?, ?, 'image/jpeg', 100, 1, 0)`)
        .bind(attId, ann.user.id, ann.vault, `drive-${attId}`)
        .run();
      await db
        .prepare(`INSERT INTO photo_vision (photo_id, vault_id, summary, labels, ocr, updated_at) VALUES (?, ?, 'sum', '[]', 'secret ocr', 1)`)
        .bind(attId, ann.vault)
        .run();
      await db
        .prepare(`INSERT INTO photo_places (photo_id, user_id, vault_id, data, updated_at) VALUES (?, ?, ?, '{"lat":1,"lng":2}', 1)`)
        .bind(attId, ann.user.id, ann.vault)
        .run();
    }
    await db
      .prepare(`INSERT INTO drafts (user_id, kind, key, body, updated_at) VALUES (?, 'comment', 'exp-1', 'Secret comment draft', 1_000_000)`)
      .bind(ann.user.id)
      .run();

    const benMarkBefore = (await db.prepare(`SELECT live_mark FROM users WHERE id = ?`).bind(ben.user.id).first<{ live_mark: number }>())!.live_mark;
    const pruned = await pruneExpiredDisappearingCards(db, 1_010_000);
    expect(pruned).toBe(1);

    // Pinned card with stale space-derived expires_at was NOT deleted, and its stale expires_at was cleared.
    const pinnedRow = await db.prepare(`SELECT deleted, expires_at FROM cards WHERE id = 'pinned-stale'`).first<{ deleted: number; expires_at: number | null }>();
    expect(pinnedRow).toEqual({ deleted: 0, expires_at: null });

    // Expiring card's unreferenced attachment, photo_vision, photo_places, and comment draft are scrubbed; Drive deletion queued.
    expect(await db.prepare(`SELECT 1 FROM attachments WHERE id = 'att-exp-only'`).first()).toBeNull();
    expect(await db.prepare(`SELECT 1 FROM photo_vision WHERE photo_id = 'att-exp-only'`).first()).toBeNull();
    expect(await db.prepare(`SELECT 1 FROM photo_places WHERE photo_id = 'att-exp-only'`).first()).toBeNull();
    // For good, not to Drive's own trash.
    expect(await db.prepare(`SELECT erase FROM drive_deletions WHERE drive_file_id = 'drive-att-exp-only'`).first()).toEqual({ erase: 1 });
    const draftAfter = await db.prepare(`SELECT body FROM drafts WHERE user_id = ? AND kind = 'comment' AND key = 'exp-1'`).bind(ann.user.id).first<{ body: string | null }>();
    expect(draftAfter?.body).toBeNull();

    // Shared attachment referenced by live card `keep-1` is preserved untouched.
    expect(await db.prepare(`SELECT 1 FROM attachments WHERE id = 'att-shared'`).first()).toBeTruthy();
    expect(await db.prepare(`SELECT 1 FROM photo_vision WHERE photo_id = 'att-shared'`).first()).toBeTruthy();

    // Single-card share recipient Ben was woken via live_mark even though card_shares was deleted.
    const benMarkAfter = (await db.prepare(`SELECT live_mark FROM users WHERE id = ?`).bind(ben.user.id).first<{ live_mark: number }>())!.live_mark;
    expect(benMarkAfter).toBeGreaterThan(benMarkBefore);
  });

  it('never deletes attachments belonging to another vault, sealed attachments, or attachments held by recoverable Trash cards', async () => {
    const { ann, ben, db, push } = await people();

    // Seed Ben's attachment in Ben's vault, a sealed attachment in Ann's vault, and an attachment held by a recoverable Trash card in Ann's vault.
    await db
      .prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at, sealed) VALUES (?, ?, ?, ?, 'image/jpeg', 100, 1, 0)`)
      .bind('att-ben-victim', ben.user.id, ben.vault, 'drive-ben-victim')
      .run();
    await db
      .prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at, sealed) VALUES (?, ?, ?, ?, 'image/jpeg', 100, 1, 1)`)
      .bind('att-sealed', ann.user.id, ann.vault, 'drive-sealed')
      .run();
    await db
      .prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at, sealed) VALUES (?, ?, ?, ?, 'image/jpeg', 100, 1, 0)`)
      .bind('att-in-trash', ann.user.id, ann.vault, 'drive-in-trash')
      .run();

    // Ann pushes a recoverable Trash card referencing att-in-trash, plus an expiring card attempting to reference all three IDs.
    await push(ann.cookie, [
      rec(ann.vault, 'trash-holder', {
        deleted: true,
        payload: note('Trashed card', { content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'att-in-trash' } }] } }),
      }),
      rec(ann.vault, 'attacker-exp', {
        expires_at: 1_005_000,
        payload: note('Attack', {
          expiresAt: 1_005_000,
          content: {
            type: 'doc',
            content: [
              { type: 'photo', attrs: { id: 'att-ben-victim' } },
              { type: 'photo', attrs: { id: 'att-sealed' } },
              { type: 'photo', attrs: { id: 'att-in-trash' } },
            ],
          },
        }),
      }),
    ]);

    expect(await pruneExpiredDisappearingCards(db, 1_010_000)).toBe(1);

    // None of the three attachments may be deleted or queued for Drive deletion.
    for (const [attId, driveId] of [
      ['att-ben-victim', 'drive-ben-victim'],
      ['att-sealed', 'drive-sealed'],
      ['att-in-trash', 'drive-in-trash'],
    ]) {
      expect(await db.prepare(`SELECT 1 FROM attachments WHERE id = ?`).bind(attId).first()).toBeTruthy();
      expect(await db.prepare(`SELECT 1 FROM drive_deletions WHERE drive_file_id = ?`).bind(driveId).first()).toBeNull();
    }
  });

  it('preserves expiry across soft-delete and prevents editors from escaping explicit expiry via archive/pin', async () => {
    const { ann, db, push } = await people();

    const r1 = await push(ann.cookie, [
      rec(ann.vault, 'exp-trash', { expires_at: 1_005_000, payload: note('Trash bypass', { expiresAt: 1_005_000 }) }),
      rec(ann.vault, 'exp-archive', { expires_at: 1_005_000, payload: note('Archive bypass', { expiresAt: 1_005_000 }) }),
    ]);
    const seqTrash = (r1.find((r) => r.id === 'exp-trash') as { seq: number }).seq;
    const seqArchive = (r1.find((r) => r.id === 'exp-archive') as { seq: number }).seq;

    // 1. Soft-deleting exp-trash before expiry must keep its expires_at intact.
    await push(ann.cookie, [
      rec(ann.vault, 'exp-trash', { seq: seqTrash, deleted: true, updated_at: 1_002_000, payload: note('Trash bypass', { expiresAt: 1_005_000 }) }),
    ]);
    const trashedRow = await db.prepare(`SELECT deleted, expires_at FROM cards WHERE id = 'exp-trash'`).first<{ deleted: number; expires_at: number | null }>();
    expect(trashedRow).toEqual({ deleted: 1, expires_at: 1_005_000 });

    // 2. Stripping expiresAt and adding archived/pinnedAt on exp-archive must NOT escape expiry.
    await push(ann.cookie, [
      rec(ann.vault, 'exp-archive', {
        seq: seqArchive,
        updated_at: 1_002_000,
        payload: note('Archive bypass', { archived: true, pinnedAt: 1_002_000 }),
      }),
    ]);

    // After the deadline, BOTH cards are permanently scrubbed to '{}'.
    expect(await pruneExpiredDisappearingCards(db, 1_010_000)).toBe(2);
    const afterTrash = await db.prepare(`SELECT deleted, payload, expires_at FROM cards WHERE id = 'exp-trash'`).first<{ deleted: number; payload: string; expires_at: number | null }>();
    const afterArchive = await db.prepare(`SELECT deleted, payload, expires_at FROM cards WHERE id = 'exp-archive'`).first<{ deleted: number; payload: string; expires_at: number | null }>();
    expect(afterTrash).toEqual({ deleted: 1, payload: '{}', expires_at: null });
    expect(afterArchive).toEqual({ deleted: 1, payload: '{}', expires_at: null });

    // 3. Stripping viewOnce: true on an update is blocked monotonically in server/sync.ts.
    const rVo = await push(ann.cookie, [
      rec(ann.vault, 'vo-mono', { payload: note('One time', { viewOnce: true }) }),
    ]);
    const seqVo = (rVo.find((r) => r.id === 'vo-mono') as { seq: number }).seq;
    await push(ann.cookie, [
      rec(ann.vault, 'vo-mono', { seq: seqVo, updated_at: 1_003_000, payload: note('One time stripped') }),
    ]);
    const voRow = await db.prepare(`SELECT payload FROM cards WHERE id = 'vo-mono'`).first<{ payload: string }>();
    expect(JSON.parse(voRow!.payload).viewOnce).toBe(true);
  });
});
