import { describe, expect, it } from 'vitest';
import type { SharedResponse } from '../src/sync/protocol';
import type { Comment } from './comments';
import type { Vault } from '../src/domain/types';
import { people, rec } from './testHarness';

const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
const encryption = { version: 1, kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 }, wrapped: 'd3JhcHBlZA==', recovery: 'cmVjb3Zlcnk=' };

describe('comments', () => {
  it('lets commenters write, everyone read, and authors or editors delete', async () => {
    const { ann, ben, push, send, json } = await people();
    await push(ann.cookie, [rec(ann.vault, 'a1')]);
    await send(ann.cookie, 'POST', '/api/cards/a1/shares', { email: 'ben@example.com', role: 'view' });
    expect((await send(ben.cookie, 'POST', '/api/cards/a1/comments', { body: 'hi' })).status).toBe(404);
    await send(ann.cookie, 'POST', '/api/cards/a1/shares', { email: 'ben@example.com', role: 'comment' });
    const { comments } = await json<{ comments: Comment[] }>(send(ben.cookie, 'POST', '/api/cards/a1/comments', { body: '  Looks good  ' }));
    expect(comments).toMatchObject([{ author: 'ben', body: 'Looks good', resolved_at: null }]);
    const resolved = await json<{ comments: Comment[] }>(send(ann.cookie, 'PATCH', `/api/cards/a1/comments/${comments[0].id}`, { resolved: true }));
    expect(resolved.comments[0].resolved_at).not.toBeNull();
    await send(ann.cookie, 'POST', '/api/cards/a1/comments', { body: 'Thanks' });
    const listed = await json<{ comments: Comment[] }>(send(ben.cookie, 'GET', '/api/cards/a1/comments'));
    const annComment = listed.comments.find((k) => k.author === 'ann')!;
    expect((await json<{ comments: Comment[] }>(send(ben.cookie, 'DELETE', `/api/cards/a1/comments/${annComment.id}`))).comments).toHaveLength(2);
    expect((await json<{ comments: Comment[] }>(send(ann.cookie, 'DELETE', `/api/cards/a1/comments/${comments[0].id}`))).comments).toHaveLength(1);
    expect((await send(ann.cookie, 'POST', '/api/cards/a1/comments', { body: '' })).status).toBe(400);
  });

  it('counts open comments on the cards each person can see, for their cards', async () => {
    const { ann, ben, push, send, json } = await people();
    await push(ann.cookie, [rec(ann.vault, 'a1'), rec(ann.vault, 'a2')]);
    await send(ann.cookie, 'POST', '/api/cards/a1/shares', { email: 'ben@example.com', role: 'comment' });
    const { comments } = await json<{ comments: Comment[] }>(send(ben.cookie, 'POST', '/api/cards/a1/comments', { body: 'One' }));
    await send(ann.cookie, 'POST', '/api/cards/a1/comments', { body: 'Two' });
    await send(ann.cookie, 'POST', '/api/cards/a2/comments', { body: 'Private' });
    await send(ann.cookie, 'PATCH', `/api/cards/a1/comments/${comments[0].id}`, { resolved: true });
    expect((await json<SharedResponse>(send(ann.cookie, 'GET', '/api/shared'))).comments).toEqual([
      { card_id: 'a1', open: 1 },
      { card_id: 'a2', open: 1 },
    ]);
    // Ben sees only the card shared with him.
    expect((await json<SharedResponse>(send(ben.cookie, 'GET', '/api/shared'))).comments).toEqual([{ card_id: 'a1', open: 1 }]);
  });

  it('takes only sealed comments in an encrypted vault, and lets those who can change it store them again either way', async () => {
    const { ann, ben, push, send, json, signIn } = await people();
    const family = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await push(ann.cookie, [rec(family.id, 'f1')]);
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: 'ben@example.com', role: 'editor' });
    const { comments } = await json<{ comments: Comment[] }>(send(ben.cookie, 'POST', '/api/cards/f1/comments', { body: 'Readable' }));
    const { comments: withUpper } = await json<{ comments: Comment[] }>(send(ben.cookie, 'POST', '/api/cards/f1/comments', { body: 'E1: check this' }));
    const upperId = withUpper.find((k) => k.body === 'E1: check this')!.id;

    await send(ann.cookie, 'PATCH', `/api/vaults/${family.id}`, { pin, encryption });
    expect((await send(ann.cookie, 'POST', '/api/cards/f1/comments', { body: 'Plain' })).status).toBe(400);
    expect((await send(ann.cookie, 'POST', '/api/cards/f1/comments', { body: 'e1:c2VhbGVk' })).status).toBe(201);
    // Its owner's device seals the ones from before; only the owner, and only sealed.
    const listed = await json<{ comments: { id: string; card_id: string; body: string }[] }>(send(ann.cookie, 'GET', `/api/vaults/${family.id}/comments`));
    expect(listed.comments.map((k) => k.body).sort()).toEqual(['E1: check this', 'Readable', 'e1:c2VhbGVk']);
    // Ben can't, until he's let in, nor can anyone outside it.
    expect((await send(ben.cookie, 'GET', `/api/vaults/${family.id}/comments`)).status).toBe(404);
    const cat = await signIn('cat');
    expect((await send(cat.cookie, 'GET', `/api/vaults/${family.id}/comments`)).status).toBe(404);
    const asked = { kdf: encryption.kdf, wrapped: 'cHJpdmF0ZQ==', public: 'cHVibGlj' };
    await send(ben.cookie, 'PATCH', `/api/vaults/${family.id}`, { pin, encryption: { version: 1, member: asked } });
    await send(ann.cookie, 'PUT', `/api/vaults/${family.id}/members/${ben.user.id}/key`, { public: asked.public, grant: 'Z3JhbnQ=' });
    // Let in, as an editor he can: an entry he moves in has its comments sealed from his device.
    expect((await send(ben.cookie, 'GET', `/api/vaults/${family.id}/comments`)).status).toBe(200);
    expect((await send(ann.cookie, 'PUT', `/api/vaults/${family.id}/comments`, { comments: [{ id: comments[0].id, body: 'Still plain' }] })).status).toBe(400);
    expect(
      (
        await send(ann.cookie, 'PUT', `/api/vaults/${family.id}/comments`, {
          comments: [
            { id: comments[0].id, body: 'e1:bm93' },
            { id: upperId, body: 'e1:dXBwZXI=' },
          ],
        })
      ).status,
    ).toBe(200);
    const sealed = await json<{ comments: { body: string }[] }>(send(ann.cookie, 'GET', `/api/vaults/${family.id}/comments`));
    expect(sealed.comments.every((k) => k.body.startsWith('e1:'))).toBe(true);
    // One already sealed isn't sealed again: this route can't put other words in someone's comment.
    await send(ann.cookie, 'PUT', `/api/vaults/${family.id}/comments`, { comments: [{ id: comments[0].id, body: 'e1:b3RoZXI=' }] });
    expect((await json<{ comments: { body: string }[] }>(send(ann.cookie, 'GET', `/api/vaults/${family.id}/comments`))).comments.map((k) => k.body)).not.toContain('e1:b3RoZXI=');

    // Readable again, it takes them written out.
    await send(ann.cookie, 'PATCH', `/api/vaults/${family.id}`, { encryption: null });
    expect((await send(ann.cookie, 'PUT', `/api/vaults/${family.id}/comments`, { comments: [{ id: comments[0].id, body: 'Readable' }] })).status).toBe(200);
    expect((await json<{ comments: Comment[] }>(send(ben.cookie, 'GET', '/api/cards/f1/comments'))).comments.map((k) => k.body)).toContain('Readable');
    // Written out, it stays as its author wrote it: an editor can't rewrite it here.
    await send(ben.cookie, 'PUT', `/api/vaults/${family.id}/comments`, { comments: [{ id: comments[0].id, body: 'Ben was here' }] });
    expect((await json<{ comments: Comment[] }>(send(ben.cookie, 'GET', '/api/cards/f1/comments'))).comments.map((k) => k.body)).toContain('Readable');
  });

  it('masks departed anonymous commenters, restricts resolve permissions, and blocks deleted/expired/viewOnce cards', async () => {
    const { ann, ben, push, send, json, advance } = await people();
    const room = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Anon Room' }));
    const { link } = await json<{ link: { token: string } }>(
      send(ann.cookie, 'POST', `/api/vaults/${room.id}/invite-links`, { role: 'viewer', allowAnonymous: true }),
    );
    await send(ben.cookie, 'POST', `/api/join/${link.token}`, { anonymous: true, alias: 'Blue Otter' });
    await push(ann.cookie, [rec(room.id, 'r1')]);

    // Ann and anonymous Ben both comment; viewer Ben can resolve his own comment, NOT Ann's.
    const afterAnn = await json<{ comments: Comment[] }>(send(ann.cookie, 'POST', '/api/cards/r1/comments', { body: 'Owner note' }));
    const annCommentId = afterAnn.comments[0].id;
    const afterBen = await json<{ comments: Comment[] }>(send(ben.cookie, 'POST', '/api/cards/r1/comments', { body: 'Otter note' }));
    const benComment = afterBen.comments.find((k) => k.body === 'Otter note')!;
    expect(benComment.author).toBe('Blue Otter');
    expect(benComment.author_id).not.toBe(ben.user.id);

    expect((await send(ben.cookie, 'PATCH', `/api/cards/r1/comments/${annCommentId}`, { resolved: true })).status).toBe(403);
    expect((await send(ben.cookie, 'PATCH', `/api/cards/r1/comments/${benComment.id}`, { resolved: true })).status).toBe(200);

    // Once Blue Otter leaves the space, Ann MUST NOT see Ben's real name or user.id on his comment.
    expect((await send(ben.cookie, 'DELETE', `/api/vaults/${room.id}/members/${ben.user.id}`)).status).toBe(200);
    const afterLeave = await json<{ comments: Comment[] }>(send(ann.cookie, 'GET', '/api/cards/r1/comments'));
    const leftComment = afterLeave.comments.find((k) => k.body === 'Otter note')!;
    expect(leftComment.author).toBe('Former member');
    expect(leftComment.author_id).toBe('former');
    expect(JSON.stringify(afterLeave)).not.toContain(ben.user.id);

    // Expired disappearing cards and view-once cards block comment read/write and are hidden from vault comment dumps & open counts.
    await push(ann.cookie, [
      rec(room.id, 'exp1', { expires_at: 1_005_000, payload: JSON.stringify({ type: 'note', title: 'Exp', content: { type: 'doc' }, tags: [], createdAt: 1_000_000, expiresAt: 1_005_000 }) }),
      rec(room.id, 'vo1', { payload: JSON.stringify({ type: 'note', title: 'VO', content: { type: 'doc' }, tags: [], createdAt: 1_000_000, viewOnce: true }) }),
    ]);
    expect((await send(ann.cookie, 'POST', '/api/cards/vo1/comments', { body: 'nope' })).status).toBe(404);
    expect((await send(ann.cookie, 'POST', '/api/cards/exp1/comments', { body: 'before expiry' })).status).toBe(201);
    advance(10_000);
    expect((await send(ann.cookie, 'GET', '/api/cards/exp1/comments')).status).toBe(404);
    expect((await send(ann.cookie, 'POST', '/api/cards/exp1/comments', { body: 'after expiry' })).status).toBe(404);
    const vaultDump = await json<{ comments: { card_id: string }[] }>(send(ann.cookie, 'GET', `/api/vaults/${room.id}/comments`));
    expect(vaultDump.comments.map((k) => k.card_id)).not.toContain('exp1');
    const shared = await json<SharedResponse>(send(ann.cookie, 'GET', '/api/shared'));
    expect((shared.comments ?? []).map((k) => k.card_id)).not.toContain('exp1');
  });

  it('keeps comments on recoverable Trash cards available for E2EE sealing and preserves active vault-share commenter names', async () => {
    const { ann, ben, push, send, json } = await people();
    const targetSpace = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Team Space' }));
    await send(ann.cookie, 'POST', `/api/vaults/${targetSpace.id}/members`, { email: ben.user.email, role: 'editor' });

    // Ann shares a card from her Personal space into Team Space; Ben comments via the vault-level share.
    await push(ann.cookie, [rec(ann.vault, 'vs1')]);
    expect((await send(ann.cookie, 'POST', '/api/cards/vs1/shares', { vault_id: targetSpace.id, role: 'comment' })).status).toBe(200);
    expect((await send(ben.cookie, 'POST', '/api/cards/vs1/comments', { body: 'Vault share comment' })).status).toBe(201);
    const listForAnn = await json<{ comments: Comment[] }>(send(ann.cookie, 'GET', '/api/cards/vs1/comments'));
    expect(listForAnn.comments[0].author).toBe(ben.user.name);
    expect(listForAnn.comments[0].author_id).toBe(ben.user.id);

    // Trashed card's comments remain readable on GET (for /card/:id Trash view) and in /vaults/:id/comments for E2EE toggle,
    // while mutations (POST/PATCH/DELETE) stay rejected with 404.
    const sealSpace = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Sealable Space' }));
    await push(ann.cookie, [rec(sealSpace.id, 'tr1')]);
    const created = await json<{ comments: Comment[] }>(send(ann.cookie, 'POST', '/api/cards/tr1/comments', { body: 'Trash comment' }));
    const trashCommentId = created.comments[0].id;
    await push(ann.cookie, [rec(sealSpace.id, 'tr1', { deleted: true, updated_at: 2_000_000 })]);
    expect((await send(ann.cookie, 'GET', '/api/cards/tr1/comments')).status).toBe(200);
    expect((await send(ann.cookie, 'POST', '/api/cards/tr1/comments', { body: 'Blocked in trash' })).status).toBe(404);
    expect((await send(ann.cookie, 'PATCH', `/api/cards/tr1/comments/${trashCommentId}`, { resolved: true })).status).toBe(404);
    expect((await send(ann.cookie, 'DELETE', `/api/cards/tr1/comments/${trashCommentId}`)).status).toBe(404);
    const dump = await json<{ comments: { id: string; card_id: string }[] }>(send(ann.cookie, 'GET', `/api/vaults/${sealSpace.id}/comments`));
    expect(dump.comments.some((k) => k.id === trashCommentId && k.card_id === 'tr1')).toBe(true);
    expect((await send(ann.cookie, 'PATCH', `/api/vaults/${sealSpace.id}`, { pin, encryption })).status).toBe(200);
    expect((await send(ann.cookie, 'PUT', `/api/vaults/${sealSpace.id}/comments`, { comments: [{ id: trashCommentId, body: 'e1:dHJhc2g=' }] })).status).toBe(200);
    const afterSeal = await json<{ comments: { id: string; body: string }[] }>(send(ann.cookie, 'GET', `/api/vaults/${sealSpace.id}/comments`));
    expect(afterSeal.comments.find((k) => k.id === trashCommentId)?.body).toBe('e1:dHJhc2g=');
  });
});
