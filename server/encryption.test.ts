import { describe, expect, it } from 'vitest';
import type { Vault } from '../src/domain/types';
import type { PushResult, VersionsResponse } from '../src/sync/protocol';
import { people, rec } from './testHarness';

const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
const encryption = { version: 1, kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 }, wrapped: 'd3JhcHBlZA==', recovery: 'cmVjb3Zlcnk=' };
const seqOf = (r: PushResult) => (r as { seq: number }).seq;

async function encryptedVault() {
  const t = await people();
  const vault = await t.json<Vault>(t.send(t.ann.cookie, 'POST', '/api/vaults', { name: 'Diary', pin, encryption }));
  return { ...t, vault };
}

describe('encrypted vaults', () => {
  it('keeps the wrapped key with the vault, untouched, without storing a weaker PBKDF2 PIN hash', async () => {
    const { vault, me, ann } = await encryptedVault();
    expect(vault.encryption).toEqual(encryption);
    expect(vault.pin).toBeNull();
    expect((await me(ann.cookie)).vaults.find((v) => v.id === vault.id)?.encryption).toEqual(encryption);
  });
  it('only takes ciphertext', async () => {
    const { vault, push, ann } = await encryptedVault();
    const [plain, sealed] = await push(ann.cookie, [rec(vault.id, 'p', { payload: '{"title":"leak"}' }), rec(vault.id, 's', { payload: 'e1:abc' })]);
    expect([plain.status, sealed.status]).toEqual(['forbidden', 'ok']);
  });
  it('drops encryption only together with the PIN', async () => {
    const { vault, send, json, ann } = await encryptedVault();
    expect((await send(ann.cookie, 'PATCH', `/api/vaults/${vault.id}`, { pin: null })).status).toBe(400);
    const open = await json<Vault>(send(ann.cookie, 'PATCH', `/api/vaults/${vault.id}`, { pin: null, encryption: null }));
    expect(open).toMatchObject({ lock: 'none', encryption: null });
    expect((await send(ann.cookie, 'PATCH', `/api/vaults/${vault.id}`, { encryption: { nope: 1 } })).status).toBe(400);
  });
  it('can stop encrypting and stay locked by its PIN, taking readable cards again', async () => {
    const { vault, send, json, push, ann } = await encryptedVault();
    const locked = await json<Vault>(send(ann.cookie, 'PATCH', `/api/vaults/${vault.id}`, { pin, encryption: null }));
    expect(locked).toMatchObject({ lock: 'pin', pin, encryption: null });
    const [plain] = await push(ann.cookie, [rec(vault.id, 'p', { payload: '{"title":"readable"}' })]);
    expect(plain.status).toBe('ok');
  });
  it('makes a vault locked by its PIN alone, unencrypted', async () => {
    const { send, json, ann } = await people();
    const vault = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Health', pin }));
    expect(vault).toMatchObject({ lock: 'pin', encryption: null });
  });
  it('purges plaintext history once a vault is encrypted', async () => {
    const t = await people();
    const vault = await t.json<Vault>(t.send(t.ann.cookie, 'POST', '/api/vaults', { name: 'Diary', pin }));
    const [first] = await t.push(t.ann.cookie, [rec(vault.id, 'd', { payload: '{"title":"old"}' })]);
    await t.send(t.ann.cookie, 'PATCH', `/api/vaults/${vault.id}`, { encryption });
    await t.push(t.ann.cookie, [rec(vault.id, 'd', { seq: seqOf(first), updated_at: 1_000_500, payload: 'e1:new' })]);
    expect((await t.send(t.ann.cookie, 'POST', `/api/vaults/${vault.id}/purge-plaintext`)).status).toBe(200);
    const history = await t.json<VersionsResponse>(t.send(t.ann.cookie, 'GET', '/api/cards/d/versions'));
    expect(history.versions).toHaveLength(1);
    expect((await t.send(t.ben.cookie, 'POST', `/api/vaults/${vault.id}/purge-plaintext`)).status).toBe(404);
  });
  it('ends a card\'s sharing when its vault is encrypted, or it moves into one', async () => {
    const t = await people();
    const { send, call, push, ann, ben } = t;
    const open = (await t.me(ann.cookie)).vaults[0].id;
    const vault = await t.json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Diary', pin }));
    const payload = JSON.stringify({ type: 'note', title: 'Plain', content: { type: 'doc' }, tags: [], createdAt: 1 });
    const [, moving] = await push(ann.cookie, [rec(vault.id, 'd', { payload }), rec(open, 'm', { payload })]);
    const tokens: string[] = [];
    for (const id of ['d', 'm']) {
      tokens.push((await t.json<{ links: { token: string }[] }>(send(ann.cookie, 'POST', `/api/cards/${id}/links`, {}))).links[0].token);
      await send(ann.cookie, 'POST', `/api/cards/${id}/shares`, { email: 'ben@example.com', role: 'view' });
      await send(ann.cookie, 'POST', `/api/cards/${id}/shares`, { email: 'cat@example.com', role: 'view' });
    }
    const shared = async () => (await t.json<{ cards: { card_id: string }[] }>(send(ben.cookie, 'GET', '/api/shared'))).cards.map((c) => c.card_id).sort();
    expect(await shared()).toEqual(['d', 'm']);

    await send(ann.cookie, 'PATCH', `/api/vaults/${vault.id}`, { encryption });
    expect(await shared()).toEqual(['m']);
    expect((await call(`/api/public/${tokens[0]}`)).status).toBe(404);
    expect((await call(`/api/public/${tokens[1]}`)).status).toBe(200);

    await push(ann.cookie, [rec(vault.id, 'm', { seq: seqOf(moving), updated_at: 1_000_500, payload: 'e1:moved' })]);
    expect(await shared()).toEqual([]);
    expect((await call(`/api/public/${tokens[1]}`)).status).toBe(404);
    // Cat, invited by email, finds nothing shared at her first sign-in.
    const cat = await t.signIn('cat');
    expect((await t.json<{ cards: unknown[] }>(send(cat.cookie, 'GET', '/api/shared'))).cards).toEqual([]);
  });
  it('answers a public link to an encrypted card as turned off', async () => {
    const { vault, push, call, ann, db } = await encryptedVault();
    await push(ann.cookie, [rec(vault.id, 's', { payload: 'e1:abc' })]);
    await db.prepare(`INSERT INTO public_links (token, card_id, created_by, created_at) VALUES ('tok', 's', ?, 1)`).bind(ann.user.id).run();
    expect((await call('/api/public/tok')).status).toBe(404);
  });
  it('keeps encrypted cards out of sharing for now', async () => {
    const { vault, push, send, ann } = await encryptedVault();
    await push(ann.cookie, [rec(vault.id, 's', { payload: 'e1:abc' })]);
    expect((await send(ann.cookie, 'POST', '/api/cards/s/links', {})).status).toBe(404);
    expect((await send(ann.cookie, 'POST', '/api/cards/s/shares', { email: 'ben@example.com', role: 'view' })).status).toBe(404);
  });
  it('rejects ciphertext into unencrypted vaults and supports crash-safe decrypt-cards before clearing encryption', async () => {
    const t = await people();
    const { send, push, json, ann } = t;
    const openId = (await t.me(ann.cookie)).vaults[0].id;
    const [rejected] = await push(ann.cookie, [rec(openId, 'bad', { payload: 'e1:orphan' })]);
    expect(rejected.status).toBe('forbidden');

    const vault = await json<Vault>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Secret', encryption }));
    const [sealed] = await push(ann.cookie, [rec(vault.id, 'c1', { payload: 'e1:sealed-body' })]);
    expect(sealed.status).toBe('ok');
    const decRes = await send(ann.cookie, 'POST', `/api/vaults/${vault.id}/decrypt-cards`, {
      records: [{ id: 'c1', updated_at: 2_000_000, payload: '{"title":"Plain"}' }],
    });
    expect(decRes.status).toBe(200);
    const decBody = (await decRes.json()) as { ok: boolean; count: number };
    expect(decBody).toEqual({ ok: true, count: 1 });
    expect((await t.me(ann.cookie)).vaults.find((v) => v.id === vault.id)?.encryption).toBeTruthy();
    await send(ann.cookie, 'POST', `/api/vaults/${vault.id}/members`, { email: 'ben@example.com', role: 'editor' });
    expect((await send(t.ben.cookie, 'POST', `/api/vaults/${vault.id}/decrypt-cards`, { records: [] })).status).toBe(404);
  });
  it('stores locked_display disguise settings only while locked, rejects plaintext drafts in E2EE vaults, and protects reports-*', async () => {
    const t = await people();
    const { send, json, ann } = t;
    const vault = await json<Vault>(
      send(ann.cookie, 'POST', '/api/vaults', {
        name: 'Private',
        encryption,
        hidden: false,
        locked_display: { style: 'disguise', name: 'Groceries', icon: '🛒', preview: 'Milk, eggs' },
      }),
    );
    expect(vault.locked_display).toEqual({ style: 'disguise', name: 'Groceries', icon: '🛒', preview: 'Milk, eggs' });
    expect((await send(ann.cookie, 'PUT', '/api/drafts', { drafts: [{ kind: 'journal', key: `vault=${vault.id}`, value: { text: 'secret' } }] })).status).toBe(403);
    const opened = await json<Vault>(send(ann.cookie, 'PATCH', `/api/vaults/${vault.id}`, { pin: null, encryption: null }));
    expect(opened.locked_display).toBeUndefined();
    await t.db.batch([
      t.db.prepare(`INSERT INTO vaults (id, owner_id, name, created_at) VALUES (?, ?, 'Reports', 1)`).bind(`reports-${ann.user.id}`, ann.user.id),
      t.db.prepare(`INSERT INTO vault_members (vault_id, user_id, role) VALUES (?, ?, 'owner')`).bind(`reports-${ann.user.id}`, ann.user.id),
    ]);
    expect((await send(ann.cookie, 'PATCH', `/api/vaults/reports-${ann.user.id}`, { pin })).status).toBe(400);
    const badEnc = { ...encryption, kdf: { ...encryption.kdf, memory: 10_000_000 } };
    expect((await send(ann.cookie, 'POST', '/api/vaults', { name: 'Bomb', encryption: badEnc })).status).toBe(400);
  });
});
