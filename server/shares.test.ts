import { describe, expect, it } from 'vitest';
import { shownPhotoIds } from '../src/domain/content';
import type { Vault } from '../src/domain/types';
import type { PushResult } from '../src/sync/protocol';
import type { CardShares } from './shares';
import { DAY, notePayload as note, people, rec, setup } from './testHarness';

const seqOf = (r: PushResult) => (r as { seq: number }).seq;

describe('sharing one card', () => {
  it('shares with a person, who syncs only that card and edits it only if allowed', async () => {
    const { ann, ben, push, send, ids, json } = await people();
    const [first] = await push(ann.cookie, [rec(ann.vault, 'a1', { payload: note('Recipe') }), rec(ann.vault, 'a2', { payload: note('Private') })]);
    await send(ann.cookie, 'POST', '/api/cards/a1/shares', { email: 'ben@example.com', role: 'view' });
    expect(await ids(ben.cookie)).toEqual(['a1']);
    expect(await json(send(ben.cookie, 'GET', '/api/shared'))).toEqual({ cards: [{ card_id: 'a1', role: 'view', shared_by: 'ann' }], vaults: [], comments: [], folders: [], notify_default: null });
    const edit = rec(ann.vault, 'a1', { seq: seqOf(first), updated_at: 200, payload: note('Recipe v2') });
    expect((await push(ben.cookie, [edit]))[0].status).toBe('forbidden');

    await send(ann.cookie, 'POST', '/api/cards/a1/shares', { email: 'ben@example.com', role: 'edit' });
    expect((await push(ben.cookie, [edit]))[0].status).toBe('ok');
    const [trash] = await push(ben.cookie, [{ ...edit, seq: seqOf(first) + 10, deleted: true, updated_at: 300 }]);
    expect(trash.status).toBe('forbidden');
    expect((await push(ben.cookie, [rec(ben.vault, 'a1', { updated_at: 400 })]))[0].status).toBe('forbidden');

    await send(ann.cookie, 'DELETE', `/api/cards/a1/shares/user/${ben.user.id}`);
    expect(await json(send(ben.cookie, 'GET', '/api/shared'))).toEqual({ cards: [], vaults: [], comments: [], folders: [], notify_default: null });
    expect(await ids(ben.cookie)).toEqual([]);
  });
  it('shares with everyone in another vault', async () => {
    const { ann, ben, push, send, ids, json } = await people();
    const family = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: 'ben@example.com', role: 'viewer' });
    await push(ann.cookie, [rec(ann.vault, 'a1', { payload: note('Trip') })]);
    const shares = await json<CardShares>(send(ann.cookie, 'POST', '/api/cards/a1/shares', { vault_id: family.id, role: 'comment' }));
    expect(shares.vaults).toEqual([{ vault_id: family.id, name: 'Family', role: 'comment', members: 2 }]);
    expect(await ids(ben.cookie)).toEqual(['a1']);
    expect((await send(ann.cookie, 'POST', '/api/cards/a1/shares', { vault_id: ben.vault, role: 'view' })).status).toBe(404);
  });
  it("gives a vault's members no more than the vault gives them", async () => {
    const { ann, ben, push, send, json } = await people();
    const family = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: 'ben@example.com', role: 'viewer' });
    const [first] = await push(ann.cookie, [rec(ann.vault, 'a1', { payload: note('Trip') })]);
    await send(ann.cookie, 'POST', '/api/cards/a1/shares', { vault_id: family.id, role: 'edit' });
    const edit = rec(ann.vault, 'a1', { seq: seqOf(first), updated_at: 200, payload: note('Trip v2') });
    expect(await json(send(ben.cookie, 'GET', '/api/shared'))).toMatchObject({ cards: [{ card_id: 'a1', role: 'comment' }] });
    expect((await push(ben.cookie, [edit]))[0].status).toBe('forbidden');
    // A viewer can still comment.
    expect((await send(ben.cookie, 'POST', '/api/cards/a1/comments', { body: 'Looks good' })).status).toBe(201);

    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: 'ben@example.com', role: 'editor' });
    expect(await json(send(ben.cookie, 'GET', '/api/shared'))).toMatchObject({ cards: [{ card_id: 'a1', role: 'edit' }] });
    expect((await push(ben.cookie, [edit]))[0].status).toBe('ok');
  });
  it('lets only members who can edit share a card', async () => {
    const { ann, ben, push, send } = await people();
    await push(ann.cookie, [rec(ann.vault, 'a1')]);
    await send(ann.cookie, 'POST', '/api/cards/a1/shares', { email: 'ben@example.com', role: 'edit' });
    expect((await send(ben.cookie, 'POST', '/api/cards/a1/shares', { email: 'cat@example.com', role: 'view' })).status).toBe(404);
    expect((await send(ben.cookie, 'GET', '/api/cards/a1/shares')).status).toBe(404);
    // Even if Ben is also a viewer of Ann's vault, an edit share does not let him manage shares or links.
    await send(ann.cookie, 'POST', `/api/vaults/${ann.vault}/members`, { email: 'ben@example.com', role: 'viewer' });
    expect((await send(ben.cookie, 'GET', '/api/cards/a1/shares')).status).toBe(404);
    expect((await send(ben.cookie, 'POST', '/api/cards/a1/links', {})).status).toBe(404);
  });
  it('blocks a viewer from sharing their own card into a vault they cannot post in', async () => {
    const { ann, ben, push, send, json } = await people();
    const family = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: 'ben@example.com', role: 'viewer' });
    await push(ben.cookie, [rec(ben.vault, 'b1', { payload: note('Spam') })]);
    expect((await send(ben.cookie, 'POST', '/api/cards/b1/shares', { vault_id: family.id, role: 'view' })).status).toBe(404);
    // Promoting Ben to editor lets him share into it, unless broadcast mode is on.
    await send(ann.cookie, 'POST', `/api/vaults/${family.id}/members`, { email: 'ben@example.com', role: 'editor' });
    await send(ann.cookie, 'PATCH', `/api/vaults/${family.id}`, { chat: { onlyAdminsPost: true } });
    expect((await send(ben.cookie, 'POST', '/api/cards/b1/shares', { vault_id: family.id, role: 'view' })).status).toBe(404);
    await send(ann.cookie, 'PATCH', `/api/vaults/${family.id}`, { chat: { onlyAdminsPost: false } });
    expect((await send(ben.cookie, 'POST', '/api/cards/b1/shares', { vault_id: family.id, role: 'view' })).status).toBe(200);
  });
  it('holds a share for an email until that person signs up', async () => {
    const { ann, push, send, signIn, ids } = await people();
    await push(ann.cookie, [rec(ann.vault, 'a1')]);
    await send(ann.cookie, 'POST', '/api/cards/a1/shares', { email: 'cat@example.com', role: 'view' });
    const cat = await signIn('cat');
    expect(await ids(cat.cookie)).toEqual(['a1']);
  });
  it('shows history to people a card is shared with', async () => {
    const { ann, ben, push, send } = await people();
    await push(ann.cookie, [rec(ann.vault, 'a1')]);
    expect((await send(ben.cookie, 'GET', '/api/cards/a1/versions')).status).toBe(404);
    await send(ann.cookie, 'POST', '/api/cards/a1/shares', { email: 'ben@example.com', role: 'view' });
    expect((await send(ben.cookie, 'GET', '/api/cards/a1/versions')).status).toBe(200);
  });
});

describe('public links', () => {
  it('lets out an edited photo only as edited, never what was cropped out of it', () => {
    const content = { type: 'doc', content: [{ type: 'photo', attrs: { id: 'p1', edited: 'p1-cropped' } }, { type: 'photo', attrs: { id: 'p2' } }] };
    expect(shownPhotoIds(content)).toEqual(['p1-cropped', 'p2']);
  });
  it('shows a card to anyone with the link until it expires or is turned off', async () => {
    const { ann, ben, push, send, call, json, advance } = await people();
    await push(ann.cookie, [rec(ann.vault, 'a1', { payload: note('Open letter') })]);
    expect((await send(ben.cookie, 'POST', '/api/cards/a1/links', {})).status).toBe(404);
    const shares = await json<CardShares>(send(ann.cookie, 'POST', '/api/cards/a1/links', { expires_in_days: 7 }));
    const { token } = shares.links[0];
    expect(await json(call(`/api/public/${token}`))).toMatchObject({ type: 'note', title: 'Open letter' });
    advance(8 * DAY);
    expect((await call(`/api/public/${token}`)).status).toBe(404);

    const again = await json<CardShares>(send(ann.cookie, 'POST', '/api/cards/a1/links', {}));
    const forever = again.links[0].token;
    expect((await call(`/api/public/${forever}`)).status).toBe(200);
    expect((await call(`/api/public/${forever}/photos/not-in-card`)).status).toBe(404);
    expect((await call(`/api/public/${forever}/files/not-in-card`)).status).toBe(404);
    await send(ann.cookie, 'DELETE', `/api/cards/a1/links/${forever}`);
    expect((await call(`/api/public/${forever}`)).status).toBe(404);
    expect((await call('/api/public/made-up')).status).toBe(404);
  });
  it('leaves out the titles of linked cards', async () => {
    const { ann, push, send, call, json } = await people();
    const content = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'cardLink', attrs: { id: 'secret', label: 'Secret plan' } }] }] };
    await push(ann.cookie, [rec(ann.vault, 'a1', { payload: note('Open', { content }) })]);
    const { links } = await json<CardShares>(send(ann.cookie, 'POST', '/api/cards/a1/links', {}));
    const text = await (await call(`/api/public/${links[0].token}`)).text();
    expect(text).not.toContain('Secret plan');
  });
  it('shows the pages behind its front, and an old back as its one page', async () => {
    const { ann, push, send, call, json } = await people();
    const page = (words: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: words }] }] });
    const blank = { type: 'doc', content: [{ type: 'paragraph' }] };
    await push(ann.cookie, [
      rec(ann.vault, 'a1', { payload: note('Paged', { pages: [page('Two'), blank, page('Three')] }) }),
      rec(ann.vault, 'a2', { payload: note('Backed', { back: page('Back') }) }),
    ]);
    const pagesOf = async (id: string) => {
      const { links } = await json<CardShares>(send(ann.cookie, 'POST', `/api/cards/${id}/links`, {}));
      return (await json<{ pages: unknown[] }>(call(`/api/public/${links[0].token}`))).pages;
    };
    expect(await pagesOf('a1')).toEqual([page('Two'), page('Three')]);
    expect(await pagesOf('a2')).toEqual([page('Back')]);
  });
  it('only serves unsealed display attachments from the card’s own vault (or a vault it moved from), never another vault’s or originals', async () => {
    const googleFetch = async (url: string) => new Response(`bytes:${url.split('/files/')[1].split('?')[0]}`, { headers: { 'content-type': 'image/jpeg' } });
    const t = setup({ googleFetch, clientSecret: 'shh' });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    const other = ((await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Other' }) }, ann.cookie)).json()) as Vault).id;
    for (const user of [ann, ben]) {
      await t.db.prepare(`INSERT INTO drive_accounts (user_id, refresh_token, access_token, access_expires_at, connected_at) VALUES (?, 'r', 'tok', ?, 0)`).bind(user.user.id, 10 ** 13).run();
    }
    const addAttachment = (id: string, ownerId: string, vaultId: string, driveFileId: string, sealed = 0) =>
      t.db
        .prepare(`INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, created_at, sealed) VALUES (?, ?, ?, ?, 'image/jpeg', 10, 0, ?)`)
        .bind(id, ownerId, vaultId, driveFileId, sealed)
        .run();
    await addAttachment('ann-secret-1', ann.user.id, ann.vault, 'drive-ann-secret');
    await addAttachment('ben-own-1', ben.user.id, ben.vault, 'drive-ben-own');
    await addAttachment('ben-own-1-original', ben.user.id, ben.vault, 'drive-ben-orig');
    await addAttachment('ben-sealed-1', ben.user.id, ben.vault, 'drive-ben-sealed', 1);
    await addAttachment('ann-moved-1', ann.user.id, other, 'drive-ann-moved');

    // Ben puts Ann's attachment ID, an original ID, and a sealed ID into his own publicly linked card.
    const malContent = {
      type: 'doc',
      content: [
        { type: 'photo', attrs: { id: 'ben-own-1' } },
        { type: 'photo', attrs: { id: 'ben-own-1-original' } },
        { type: 'photo', attrs: { id: 'ben-sealed-1' } },
        { type: 'photo', attrs: { id: 'ann-secret-1' } },
      ],
    };
    await t.push(ben.cookie, [rec(ben.vault, 'b1', { payload: note('Steal', { content: malContent }) })]);
    const benShares = (await (await t.call('/api/cards/b1/links', { method: 'POST', body: '{}' }, ben.cookie)).json()) as CardShares;
    const benToken = benShares.links[0].token;
    expect((await t.call(`/api/public/${benToken}/photos/ben-own-1`)).status).toBe(200);
    expect((await t.call(`/api/public/${benToken}/photos/ann-secret-1`)).status).toBe(404);
    expect((await t.call(`/api/public/${benToken}/photos/ben-own-1-original`)).status).toBe(404);
    expect((await t.call(`/api/public/${benToken}/photos/ben-sealed-1`)).status).toBe(404);

    // A card moved from `other` into `ann.vault` can still serve its photo from `other`.
    const movedContent = { type: 'doc', content: [{ type: 'photo', attrs: { id: 'ann-moved-1' } }] };
    const [created] = await t.push(ann.cookie, [rec(other, 'm1', { payload: note('Moved', { content: movedContent }) })]);
    await t.push(ann.cookie, [rec(ann.vault, 'm1', { seq: seqOf(created), updated_at: 200, payload: note('Moved', { content: movedContent }) })]);
    const annShares = (await (await t.call('/api/cards/m1/links', { method: 'POST', body: '{}' }, ann.cookie)).json()) as CardShares;
    expect((await t.call(`/api/public/${annShares.links[0].token}/photos/ann-moved-1`)).status).toBe(200);

    // A removed member cannot inject another attachment from `other` into a moved card to exfiltrate it via public link.
    await addAttachment('ann-other-secret', ann.user.id, other, 'drive-ann-other-secret');
    await t.call(`/api/vaults/${ann.vault}/members`, { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'editor' }) }, ann.cookie);
    const [m1After] = await t.push(ben.cookie, [
      rec(ann.vault, 'm1', {
        seq: seqOf(created) + 1,
        updated_at: 300,
        payload: note('Moved', { content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'ann-moved-1' } }, { type: 'photo', attrs: { id: 'ann-other-secret' } }] } }),
      }),
    ]);
    expect(m1After.status).toBe('ok');
    expect((await t.call(`/api/public/${annShares.links[0].token}/photos/ann-other-secret`)).status).toBe(404);
    const benNewLink = (await (await t.call('/api/cards/m1/links', { method: 'POST', body: '{}' }, ben.cookie)).json()) as CardShares;
    const benLinkToken = benNewLink.links.find((l) => l.token !== annShares.links[0].token)!.token;
    expect((await t.call(`/api/public/${benLinkToken}/photos/ann-other-secret`)).status).toBe(404);

    // Even if all card_versions are cleared (e.g. via ephemeral scrub), moved-card attachments fail closed instead of allowing exfiltration.
    await t.db.prepare(`DELETE FROM card_versions WHERE card_id = 'm1'`).run();
    expect((await t.call(`/api/public/${annShares.links[0].token}/photos/ann-other-secret`)).status).toBe(404);
  });

  it('strips private node metadata & unsafe links on public pages, enforces space autoDeleteSeconds, blocks encrypted/expired shares, and allows revoking view-once shares', async () => {
    const { ann, ben, db, push, send, call, json, advance } = await people();
    const richContent = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'cardLink', attrs: { id: 'private-uuid-999', label: 'Secret Card' } },
            { type: 'text', text: 'bad', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] },
            { type: 'text', text: 'good', marks: [{ type: 'link', attrs: { href: 'https://example.com', target: '_self', rel: 'opener' } }] },
          ],
        },
        {
          type: 'photo',
          attrs: {
            id: 'p-orig',
            edited: 'p-edit',
            alt: 'Pic',
            place: { lat: 35.68, lng: 139.76 },
            camera: 'iPhone',
            original: { id: 'p-orig-raw', name: 'IMG_1.DNG' },
          },
        },
        {
          type: 'file',
          attrs: { id: 'f-1', name: 'memo.m4a', mime: 'audio/mp4', size: 123, transcript: 'Secret voice transcript' },
        },
      ],
    };
    const [pushed] = await push(ann.cookie, [rec(ann.vault, 'pub1', { payload: note('Public', { content: richContent }) })]);
    const { links } = await json<CardShares>(send(ann.cookie, 'POST', '/api/cards/pub1/links', { expires_in_days: 1 }));
    const res = await call(`/api/public/${links[0].token}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.text();
    expect(body).not.toContain('private-uuid-999');
    expect(body).not.toContain('Secret Card');
    expect(body).not.toContain('javascript:alert');
    expect(body).not.toContain('35.68');
    expect(body).not.toContain('iPhone');
    expect(body).not.toContain('IMG_1.DNG');
    expect(body).not.toContain('p-orig');
    expect(body).not.toContain('Secret voice transcript');
    expect(body).toContain('p-edit');
    expect(body).toContain('https://example.com');

    // Space autoDeleteSeconds invalidates public links after expiry even when cards.expires_at is NULL.
    const autoSpace = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Ephemeral' }));
    await push(ann.cookie, [rec(autoSpace.id, 'ep1', { payload: note('Temp', { createdAt: 1_000_000 }) })]);
    const epLinks = await json<CardShares>(send(ann.cookie, 'POST', '/api/cards/ep1/links', {}));
    await send(ann.cookie, 'PATCH', `/api/vaults/${autoSpace.id}`, { chat: { autoDeleteSeconds: 60 } });
    advance(120_000);
    expect((await call(`/api/public/${epLinks.links[0].token}`)).status).toBe(404);
    expect((await send(ann.cookie, 'POST', '/api/cards/ep1/links', {})).status).toBe(404);

    // Sharing plaintext card into an encrypted space is rejected.
    const encVault = await json<Vault>(
      send(ann.cookie, 'POST', '/api/vaults', {
        name: 'Secret E2EE',
        pin: { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 },
        encryption: { version: 1, kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 }, wrapped: 'd3JhcHBlZA==', recovery: 'cmVjb3Zlcnk=' },
      }),
    );
    expect((await send(ann.cookie, 'POST', '/api/cards/pub1/shares', { vault_id: encVault.id, role: 'view' })).status).toBe(404);

    // If a shared card later becomes viewOnce, GET /api/shared hides it, POST /links fails, but owner can still GET & DELETE existing shares!
    await send(ann.cookie, 'POST', '/api/cards/pub1/shares', { email: ben.user.email, role: 'view' });
    expect((await json<{ cards: { card_id: string }[] }>(send(ben.cookie, 'GET', '/api/shared'))).cards.map((c) => c.card_id)).toContain('pub1');
    await db
      .prepare(`UPDATE cards SET payload = ? WHERE id = 'pub1'`)
      .bind(JSON.stringify({ ...JSON.parse(note('Public')), viewOnce: true }))
      .run();
    expect((await json<{ cards: { card_id: string }[] }>(send(ben.cookie, 'GET', '/api/shared'))).cards.map((c) => c.card_id)).not.toContain('pub1');
    expect((await send(ann.cookie, 'POST', '/api/cards/pub1/links', {})).status).toBe(404);
    expect((await send(ann.cookie, 'GET', '/api/cards/pub1/shares')).status).toBe(200);
    expect((await send(ann.cookie, 'DELETE', `/api/cards/pub1/shares/user/${ben.user.id}`)).status).toBe(200);
    void pushed;
  });
});
